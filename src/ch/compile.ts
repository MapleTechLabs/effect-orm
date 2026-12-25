// BOUNDARY: This module owns unparsed external values and narrows them before domain use.
// Query Compilation
//
// Compiles a CHQuery + params into a SQL string by:
// 1. Creating a ColumnAccessor proxy for the table (+ joined tables)
// 2. Evaluating the selectFn to get aliased SqlFragments
// 3. Evaluating the whereFn (with params resolved) to get Conditions
// 4. Assembling into SqlQuery and calling the existing compileQuery()

import { compiled, compiledUnsafe, fail } from "./failure"
import { CHDateTimeFromString, CHDateTimeParam, CHFloatResult, CHNumber, columnSqlName, custom, dateTime, dateTime64, type CHType, type ColumnDefs } from "./types"
import type { CHQuery, CHQueryState, ColumnAccessor, NeedsSelect } from "./query"
import type { CHUnionQuery } from "./union"
import { isExcludedSet, isInsert, type AnyInsert, type CHInsert, type ConflictClause, type ConflictTarget, type ExcludedSet } from "./insert"
import { isDelete, isUpdate, type CHDelete, type CHDeleteState, type CHUpdate, type CHUpdateState } from "./update"
import type { Table } from "./table"
import { createColumnAccessor, createQualifiedColumnAccessor, createJoinedColumnAccessor, sourceAlias } from "./query"
import {
	aliased,
	columnTypeOf,
	isExprLike,
	makeColumnRef,
	makeExpr,
	type Condition,
	type DialectSatisfied,
	type Expr,
	type ParamsSatisfied,
	type SourcesSatisfied,
} from "./expr"
import { raw, known, quoteAlias, quoteIdent, quoteIdentPath, quoteTable, compile as compileSqlFragment, type SqlFragment } from "../sql/sql-fragment"
import { splitTerminalClauses } from "../sql/terminal-clauses"
import { activeLiteralBinder, withLiteralBinder } from "../sql/literal-binder"
import { compileQuery, type SqlQuery } from "../sql/sql-query"
import { track, untracked, type RenderTrack } from "../sql/render-tracker"
import { PARAM_MARKER_PREFIX, PARAM_PLACEHOLDER_PATTERN, param, paramColumnTypeOf, paramSchema, type ParamKind } from "./param"
import { mergeResultSchemas, schemaOf, withoutNull } from "./define-fn"
import { notNullFactsOf } from "./facts"
import { encodeValue, isSensitive, sqlLiteral, valueEncoder } from "./literal"
import { checkedLiteral, clickhouseDialect, currentDialect, withDialect, type Dialect } from "./dialect"
import { Context, Effect, Option, Schema, SchemaGetter } from "effect"
import { fiberLocal } from "../sql/fiber-local"
import { QueryBuilderDefect, QueryBuilderError } from "./errors"
import { withSubqueryCompiler } from "./subquery-context"
import { decodeErrorFromCause, type CompiledQueryDecodeError } from "./decode-error"
import { correlatedBound, correlatedTenantOf, tenantBoundOf, tenantColumnOf, tenantPredicatesOf, withTenantBound, type TenantPredicate } from "./tenant"

// `QueryBuilderError` moved to ./errors so `expr.ts` can raise it too; still
// exported from here, which is where every caller imports it from.
export { QueryBuilderError } from "./errors"

export { CompiledQueryDecodeError } from "./decode-error"

export class CompiledQueryEncodeError extends Schema.TaggedError<CompiledQueryEncodeError>()(
	"@maple-dev/effect-orm/CompiledQueryEncodeError",
	{
		message: Schema.String,
		rowIndex: Schema.Number,
		cause: Schema.optional(Schema.Unknown),
	},
) {}

/** `FOR UPDATE SKIP LOCKED` and the like, refused where the dialect has no locking. */
const lockClause = (lock: import("./query").LockClause | undefined): string | undefined => {
	if (lock === undefined) return undefined
	const dialect = currentDialect()
	const locking = dialect.clauses.locking
	if (locking === undefined) {
		return fail(new QueryBuilderDefect({
			message: `CHQuery: FOR ${lock.strength} has no meaning for the ${dialect.name} dialect, which has no row locks`,
		}), "")
	}
	if (!locking.strengths.includes(lock.strength)) {
		return fail(new QueryBuilderDefect({ message: `CHQuery: FOR ${lock.strength} has no meaning for the ${dialect.name} dialect` }), "")
	}
	if (!locking.of && (lock.of?.length ?? 0) > 0) {
		return fail(new QueryBuilderDefect({ message: `CHQuery: ${dialect.name} has no FOR ${lock.strength} OF; lock every table of the query` }), "")
	}
	if (lock.skipLocked === true && lock.noWait === true) {
		return fail(new QueryBuilderDefect({ message: "CHQuery: a lock takes skipLocked or noWait, not both" }), "")
	}
	// Postgres takes only unqualified names here, so `public.jobs` is refused, not quoted.
	for (const name of lock.of ?? []) {
		if (name.includes(".")) {
			return fail(new QueryBuilderDefect({
				message: `CHQuery: FOR ${lock.strength} OF ${JSON.stringify(name)}: name the table by its alias or unqualified name`,
			}), "")
		}
	}
	const of = lock.of !== undefined && lock.of.length > 0 ? ` OF ${lock.of.map(quoteAlias).join(", ")}` : ""
	const wait = lock.skipLocked === true ? " SKIP LOCKED" : lock.noWait === true ? " NOWAIT" : ""
	return lock.strength === "SHARE" && locking.shareSyntax === "LOCK IN SHARE MODE" ? `LOCK IN SHARE MODE${wait}` : `FOR ${lock.strength}${of}${wait}`
}

/** The LIMIT an OFFSET without one needs, where the dialect needs one. */
const limitForOffset = (): SqlFragment | undefined => {
	const limit = currentDialect().clauses.limitForOffset
	return limit === undefined ? undefined : raw(limit)
}

/** `orderBy` takes `[column, direction]` tuples. A bare string is the natural
 *  mistake (`.orderBy("count", "desc")`), and it is invisible without types:
 *  destructuring a string yields its first two characters, so `"count"` used to
 *  compile to `count -> "c O"`. Fail loudly instead of emitting invalid SQL —
 *  as a defect, because the specs are written at the query definition and no
 *  runtime value can steer them. */
const orderByClause = (specs: ReadonlyArray<[string, "asc" | "desc"]>): Array<string> =>
	specs.map((spec) => {
		if (!Array.isArray(spec) || spec.length !== 2) {
			return fail(new QueryBuilderDefect({
				message: `CHQuery: orderBy() takes [column, direction] tuples, got ${JSON.stringify(spec)}`,
			}), "")
		}
		const [column, direction] = spec
		if (direction !== "asc" && direction !== "desc") {
			return fail(new QueryBuilderDefect({
				message: `CHQuery: orderBy() direction must be "asc" or "desc", got ${JSON.stringify(direction)}`,
			}), "")
		}
		return `${quoteAlias(column)} ${direction.toUpperCase()}`
	})

/** The callback form of `orderBy`: each expression as it renders, then its direction. */
const orderByExprs = (specs: ReadonlyArray<readonly [Expr<any, any>, "asc" | "desc"]>, where = "CHQuery"): Array<string> =>
	specs.map(([expr, direction]) => {
		if (!isExprLike(expr) || (direction !== "asc" && direction !== "desc")) {
			return fail(new QueryBuilderDefect({ message: `${where}: orderBy(($) => ...) returns [expression, "asc" | "desc"] pairs` }), "")
		}
		return `${compileSqlFragment(expr.toFragment())} ${direction.toUpperCase()}`
	})

/**
 * A `limit` / `offset` value. It often comes from a request (a page size), so a
 * bad one is a failure, not a defect: `LIMIT -1` or `LIMIT NaN` is not SQL, and
 * rounding `1.5` would quietly change the page.
 */
const rowCount = (clause: "limit" | "offset", value: number | undefined) => {
	if (value == null) return undefined
	if (!Number.isSafeInteger(value) || value < 0) {
		return fail(new QueryBuilderError({
			code: "InvalidArguments",
			message: `${clause}(${value}): expected a non-negative integer`,
		}), raw("0"))
	}
	return raw(String(value))
}

/**
 * A `groupBy` key: the select alias where the dialect resolves aliases there,
 * otherwise the selected column's position. Postgres reads a bare name in
 * GROUP BY as an input column first, so `select({ Service: lower(…) })` grouped
 * by `"Service"` would group by the raw column; `GROUP BY 1` cannot be misread.
 */
const groupByKey = (key: string, selected: ReadonlyArray<string>): string => {
	const position = selected.indexOf(key)
	return currentDialect().clauses.groupByAlias || position === -1 ? quoteAlias(key) : String(position + 1)
}

/** `.format()`'s value, refused for a dialect that has no `FORMAT` clause:
 *  dropping it would hand the caller rows in a shape they did not ask for. A
 *  defect, because the format is written in the query definition. */
const formatClause = (format: string | undefined): string | undefined => {
	if (format === undefined) return undefined
	const dialect = currentDialect()
	if (!dialect.clauses.format) {
		return fail(new QueryBuilderDefect({
			message: `CHQuery: format(${JSON.stringify(format)}) has no meaning for the ${dialect.name} dialect, which has no FORMAT clause`,
		}),undefined)
	}
	return format
}

// CompiledQuery — bundles the SQL string with its output type so consumers
// never need to cast manually.

/**
 * How widely a compiled query reads across tenants.
 *
 * `"single-tenant"` means every tenanted source is confined to the same
 * tenant through constant bindings, tenant-key equalities, or scoped subqueries.
 * `"cross-tenant"` means a source has a tenant column
 * and this query did not pin it, so the read spans every tenant the credentials
 * can see. Executors are expected to refuse `"cross-tenant"` on their normal
 * read path and require an explicit privileged entry point instead — which is
 * why this is a derived fact on the compiled query rather than a convention in
 * a doc comment.
 *
 * `"untenanted"` is the third, different fact: the sources declare no
 * `tenantColumn` at all, so there is no row-level tenancy to pin and none to
 * leak. A dimension or lookup table is the usual case. It is deliberately not
 * folded into `"cross-tenant"` — an executor that refuses cross-tenant reads
 * would otherwise refuse every query over such a table, and "reads every
 * tenant" and "has no tenants" are not the same thing to audit.
 */
export type TenantScope = "single-tenant" | "cross-tenant" | "untenanted"

/** A CTE after its body is SQL and its scope is known. */
interface ResolvedCte {
	readonly name: string
	readonly sql: string
	readonly tenantScope: TenantScope | undefined
	readonly tenantBound?: string
}

interface CompiledQueryBase<Output> {
	readonly sql: string
	/**
	 * What the statement does. An `insert` without RETURNING sends back no rows,
	 * so an executor runs it the way it runs DDL (`Database.run` does), not
	 * through a client path that expects a result set.
	 */
	readonly kind: "select" | "insert" | "update" | "delete"
	/**
	 * The aliases of a write's RETURNING list, when it has one. A write
	 * without it sends back no rows; one with it is read like a query.
	 */
	readonly returning?: ReadonlyArray<string>
	/**
	 * The values a binding dialect sends beside `sql`, in placeholder order.
	 *
	 * Empty when the dialect writes params into the SQL as literals, which is
	 * what ClickHouse (the default) does.
	 */
	readonly parameters: ReadonlyArray<unknown>
	/**
	 * The indexes in `parameters` of the values given as `Redacted`: a
	 * comparison value, a param or a written value of a column whose schema is
	 * `Schema.RedactedFromValue(...)`. The driver gets the plain value; a span
	 * or a log must not. Absent when there are none, and on a dialect that
	 * writes params into the SQL.
	 */
	readonly sensitiveParameters?: ReadonlyArray<number>
	readonly tenantScope: TenantScope
	/**
	 * Set when the author asked for `"cross-tenant"`: `.crossTenant()` on the
	 * statement that runs, or an explicit `tenantScope: "cross-tenant"` on
	 * `rawCompiledQuery`. A query that is cross-tenant only because nothing
	 * scoped it leaves this unset, which is what an executor enforcing tenant
	 * scope refuses.
	 */
	readonly crossTenantDeclared?: true
	/**
	 * Where the query's row schema came from, or `"none"` if it has none.
	 *
	 * Lets a catalog sweep see the queries that decode nothing — a missing
	 * schema is otherwise invisible, because `decodeRows` degrades to an
	 * identity cast.
	 *
	 * `"derived"` is the normal case: every selected expression knew its own
	 * column type, so the row schema is the SELECT. `"declared"` means a caller
	 * passed one, which also lets it *narrow* what the builder inferred.
	 * `"none"` means at least one selected expression had no type to read —
	 * a `rawExpr`, a `dynamicColumn`, or an un-annotated custom function — and
	 * nothing validates the rows.
	 */
	readonly rowSchemaSource: "declared" | "derived" | "none"
	/**
	 * The selected aliases that had no type to read, when `rowSchemaSource` is
	 * `"none"`. Empty otherwise.
	 *
	 * Derivation is all-or-nothing — one untyped field means the builder cannot
	 * describe the row — so "this query decodes nothing" is otherwise a dead end
	 * for whoever has to fix it. This names the columns to type.
	 */
	readonly untypedColumns: ReadonlyArray<string>
	/**
	 * How a *declared* row schema disagrees with the SELECT, when it does.
	 *
	 * A declared schema replaces the derived one wholesale, which is what makes
	 * narrowing possible — and what makes drift invisible: a schema that has
	 * fallen behind the query it describes still decodes, silently dropping the
	 * columns it forgot and demanding ones the SELECT no longer emits. The
	 * builder knows both shapes at compile time, so it says so here rather than
	 * discarding the one it inferred.
	 *
	 * `undefined` when there is nothing to compare — no declared schema, or a
	 * SELECT with an untyped expression, where derivation is all-or-nothing —
	 * and when the two agree. Only field *names* are compared: a declared schema
	 * narrowing a column's type is the legitimate use, not drift.
	 */
	readonly rowSchemaMismatch: RowSchemaMismatch | undefined
	/**
	 * Why this query is handwritten SQL, when it is — set only by
	 * {@link rawCompiledQuery}, absent for a query the builder produced.
	 *
	 * On the compiled query rather than only at the call site, because that is
	 * what makes the reason auditable: a catalog sweep can count the handwritten
	 * queries and group them by reason, and an executor can log which one it is
	 * about to run. A required argument that nothing stores is a gate only a
	 * human reviewer can see.
	 */
	readonly rawSql?: { readonly reason: string; readonly justification: string }
	/**
	 * The `name` of the dialect the query was compiled for (`clickhouse`,
	 * `postgres`). Absent for handwritten SQL that did not say.
	 *
	 * Lets an executor refuse a query compiled for another database, the usual
	 * cause being the root `compile` (ClickHouse) where the Postgres one was
	 * meant: the SQL may even run, with ClickHouse quoting and inlined params.
	 */
	readonly dialect?: string
	/**
	 * The table the statement targets: a SELECT's `FROM` table, or the table an
	 * INSERT, UPDATE or DELETE writes. Absent when there is no single table, as
	 * for a `FROM` over a subquery, a union or a CTE, and for handwritten SQL.
	 *
	 * What a tracer reports as `db.collection.name`, and with `kind` the
	 * statement's `db.query.summary` (`SELECT events`), so a span names its
	 * table without parsing SQL.
	 */
	readonly collection?: string
	/** Runtime decode of raw query results. Queries built from handwritten SQL
	 *  should provide a row schema so schema drift is caught before consumers
	 *  read fields from `Record<string, unknown>`. Without a schema this is an
	 *  identity cast — there is deliberately no separate `castRows`: a cast that
	 *  looked type-safe hid wire-format drift (64-bit ints arriving as strings). */
	readonly decodeRows: (
		rows: ReadonlyArray<Record<string, unknown>>,
	) => Effect.Effect<ReadonlyArray<Output>, CompiledQueryDecodeError>
	/** Runtime decode of only the first row, returned as an Option so callers
	 *  don't need to hand-roll `rows[0] ?? null` at every point lookup. */
	readonly decodeFirstRow: (
		rows: ReadonlyArray<Record<string, unknown>>,
	) => Effect.Effect<Option.Option<Output>, CompiledQueryDecodeError>
	/**
	 * The row codec itself, when the query has one.
	 *
	 * `decodeRows` / `encodeRows` are the two directions as functions; this is
	 * the thing they are built from, for the callers that need a `Schema` rather
	 * than a call — a cache that round-trips values through JSON, a boundary that
	 * composes it into a larger schema. Without it those callers have to
	 * re-declare by hand the shape the builder already knows.
	 */
	readonly rowSchema: CompiledQueryRowSchema<Output> | undefined
	/**
	 * The other direction: decoded rows back to the wire shape ClickHouse sent.
	 *
	 * The row schema is a codec, so it runs backwards for free — and running it
	 * backwards is what lets a surface hold the *good* value in memory and still
	 * emit the byte-for-byte shape its own clients parse. A `DateTime` column
	 * decoded to a `DateTime.Utc` re-encodes to `'YYYY-MM-DD hh:mm:ss'`, not to
	 * ISO-8601, because that is what the column's codec says the wire form is.
	 *
	 * Without this, keeping a wire byte-stable means never parsing it — which is
	 * what `T.dateTimeString` is for, and why it exists. A query whose row schema
	 * is `"none"` has no codec to reverse, so this returns the rows unchanged —
	 * the same contract `decodeRows` has.
	 */
	// Method syntax, not a property with a function type, and deliberately:
	// `Output` in a parameter position would make `CompiledQuery<Output>`
	// invariant, and a builder that returns one of two row shapes for the same
	// logical query — the usage query and its compare variant — could no longer
	// be assigned to the wider of them. Method parameters stay bivariant.
	encodeRows(
		rows: ReadonlyArray<Output>,
	): Effect.Effect<ReadonlyArray<Record<string, unknown>>, CompiledQueryEncodeError>
}

/**
 * Route is a type-level fact as well as runtime metadata, so a query tagged
 * for one backend cannot be passed accidentally to an API that reads from
 * another.
 */
export type CompiledQuery<
	Output,
	Route extends string | undefined = string | undefined,
> = CompiledQueryBase<Output> &
	(Route extends string ? { readonly route: Route } : { readonly route?: undefined })

/**
 * A query's row codec.
 *
 * Pinned to a service-free codec, not left as `Schema.Schema<Output>`: rows
 * arrive from a socket with nothing to provide, so a schema that needs a
 * service to decode could never run here. Saying so is what lets `decodeRows`
 * and `encodeRows` build their decoders without casting the services away —
 * the cost is that a caller assembling one out of generic `Schema.Struct.Fields`
 * has to carry the same constraint on its own type parameter.
 */
export type CompiledQueryRowSchema<Output> = Schema.Codec<Output, unknown, never, never>

/**
 * A compiled query, or the unrun compile that produces one.
 *
 * `compile` reports in the Effect channel, so an executor accepting this in
 * place of a `CompiledQuery` becomes the single place that decides what a
 * `QueryBuilderError` means — instead of every call site deciding again on the
 * way in, which is how a codebase ends up with one `Effect.orDie` per query.
 */
export type CompiledQueryInput<Output, Routing extends string | undefined = string | undefined> =
	| CompiledQuery<Output, Routing>
	| Effect.Effect<CompiledQuery<Output, Routing>, QueryBuilderError>

/**
 * A declared row schema's field names against the ones the SELECT emits.
 *
 * Both directions matter and they fail differently: an `undeclared` column is a
 * value the query produces and nothing validates, while an `unselected` field
 * is one the declared schema insists on and the query cannot supply — the
 * second decodes as a hard `ParseError` the first time it runs.
 */
export interface RowSchemaMismatch {
	/** Selected aliases the declared schema does not describe. */
	readonly undeclared: ReadonlyArray<string>
	/** Declared fields the SELECT does not emit. */
	readonly unselected: ReadonlyArray<string>
}

/** The field names of a struct codec, or `undefined` if it is not one. */
const structFieldNames = (schema: unknown): ReadonlyArray<string> | undefined => {
	const ast = (schema as { readonly ast?: { readonly _tag?: string } } | undefined)?.ast
	if (ast?._tag !== "Objects") return undefined
	const signatures = (
		ast as { readonly propertySignatures?: ReadonlyArray<{ readonly name: PropertyKey }> }
	).propertySignatures
	return signatures?.map((signature) => String(signature.name))
}

/**
 * Compare a declared schema against the derived one by field name.
 *
 * Silent — `undefined` — unless both are structs and the names differ. A
 * declared schema that is not a struct (a codec wrapping one, a union) has no
 * field list to read, and inventing a complaint from that would make the gate
 * built on this untrustworthy.
 */
const compareRowSchemas = (declared: unknown, derived: unknown): RowSchemaMismatch | undefined => {
	const declaredNames = structFieldNames(declared)
	const derivedNames = structFieldNames(derived)
	if (declaredNames === undefined || derivedNames === undefined) return undefined

	const declaredSet = new Set(declaredNames)
	const derivedSet = new Set(derivedNames)
	const undeclared = derivedNames.filter((name) => !declaredSet.has(name))
	const unselected = declaredNames.filter((name) => !derivedSet.has(name))
	return undeclared.length === 0 && unselected.length === 0 ? undefined : { undeclared, unselected }
}

const makeCompiledQuery = <Output, Route extends string | undefined>(
	sql: string,
	parameters: ReadonlyArray<unknown>,
	tenantScope: TenantScope,
	rowSchemaSource: "declared" | "derived" | "none",
	/** Built on first decode: a derived schema costs a `Schema.Struct` per
	 *  compile otherwise, and most compiled queries are never decoded. */
	getRowSchema: (() => CompiledQueryRowSchema<Output> | undefined) | undefined,
	route?: Route,
	untypedColumns: ReadonlyArray<string> = [],
	rawSql?: { readonly reason: string; readonly justification: string },
	rowSchemaMismatch?: RowSchemaMismatch,
	dialect?: string,
	kind: CompiledQueryBase<Output>["kind"] = "select",
	returning?: ReadonlyArray<string>,
	crossTenantDeclared = false,
	collection?: string,
	sensitiveParameters: ReadonlyArray<number> = [],
): CompiledQuery<Output, Route> => {
	let cachedDecodeRow: ((row: unknown) => Effect.Effect<Output, unknown, never>) | undefined
	let decoderBuilt = false
	const decodeRow = () => {
		if (!decoderBuilt) {
			decoderBuilt = true
			const rowSchema = getRowSchema?.()
			cachedDecodeRow = rowSchema ? Schema.decodeUnknownEffect(rowSchema) : undefined
		}
		return cachedDecodeRow
	}

	const decodeRows: CompiledQueryBase<Output>["decodeRows"] = (rows) => {
		const decode = decodeRow()
		if (!decode) return Effect.succeed(rows as ReadonlyArray<Output>)

		return Effect.forEach(rows, (row, index) =>
			decode(row).pipe(
				Effect.mapError(
					(cause) =>
						decodeErrorFromCause({
							prefix: `Compiled query row ${index} did not match its declared output schema`,
							rowIndex: index,
							cause,
							dialect,
							collection,
						}),
				),
			),
		).pipe(Effect.map((decodedRows) => decodedRows as ReadonlyArray<Output>))
	}

	let cachedEncodeRow: ((row: Output) => Effect.Effect<unknown, unknown, never>) | undefined
	let encoderBuilt = false
	const encodeRow = () => {
		if (!encoderBuilt) {
			encoderBuilt = true
			const rowSchema = getRowSchema?.()
			cachedEncodeRow = rowSchema ? Schema.encodeUnknownEffect(rowSchema) : undefined
		}
		return cachedEncodeRow
	}

	const encodeRows: CompiledQueryBase<Output>["encodeRows"] = (rows) => {
		const encode = encodeRow()
		if (!encode) return Effect.succeed(rows as ReadonlyArray<Record<string, unknown>>)

		return Effect.forEach(rows, (row, index) =>
			encode(row).pipe(
				Effect.mapError(
					(cause) =>
						new CompiledQueryEncodeError({
							message: `Compiled query row ${index} could not be encoded to its wire shape`,
							rowIndex: index,
							cause,
						}),
				),
			),
		).pipe(Effect.map((encoded) => encoded as ReadonlyArray<Record<string, unknown>>))
	}

	return {
		sql,
		kind,
		...(returning !== undefined ? { returning } : undefined),
		parameters,
		...(sensitiveParameters.length > 0 ? { sensitiveParameters } : undefined),
		tenantScope,
		...(crossTenantDeclared ? { crossTenantDeclared: true } : undefined),
		// Resolved eagerly only here, where the getter is already memoised by
		// `decodeRow`/`encodeRow` below; reading it does not build a second one.
		get rowSchema() {
			return getRowSchema?.()
		},
		rowSchemaSource,
		untypedColumns: rowSchemaSource === "none" ? untypedColumns : [],
		rowSchemaMismatch,
		...(rawSql !== undefined ? { rawSql } : undefined),
		...(dialect !== undefined ? { dialect } : undefined),
		...(collection !== undefined ? { collection } : undefined),
		...(!(route === undefined) ? { route } : undefined),
		decodeRows,
		encodeRows,
		decodeFirstRow: (rows) => {
			const row = rows[0]
			if (row == null) return Effect.succeed(Option.none<Output>())
			const decode = decodeRow()
			if (!decode) return Effect.succeed(Option.some(row as Output))

			return decode(row).pipe(
				Effect.map(Option.some),
				Effect.mapError(
					(cause) =>
						decodeErrorFromCause({
							prefix: "Compiled query row 0 did not match its declared output schema",
							rowIndex: 0,
							cause,
							dialect,
							collection,
						}),
				),
			)
		},
	} as CompiledQuery<Output, Route>
}

/**
 * Explicit constructor for SQL that cannot be expressed through the typed DSL.
 *
 * Prefer `compile(CH.from(...))`. `tenantScope` here is taken at face value —
 * there is no query AST to inspect, only a string — which is exactly why this
 * is the one place tenant scope can be *asserted* rather than derived, and why
 * every use has to name a `reason` and say why in a `justification`. Left out,
 * it is `"cross-tenant"`: unknown SQL is the refused case under
 * `requireTenantScope`, and irrelevant to a database without it.
 *
 * DDL, migrations, and another engine's file formats don't reach this function
 * at all; they never produce a `CompiledQuery`.
 */
export const rawCompiledQuery = <
	Output,
	Route extends string | undefined = undefined,
	Reason extends string = string,
>(args: {
	readonly sql: string
	readonly tenantScope?: TenantScope
	readonly reason: Reason
	/** One sentence, at the call site, on why this instance qualifies. */
	readonly justification: string
	readonly rowSchema?: CompiledQueryRowSchema<Output>
	readonly route?: Route
	/** The `name` of the dialect the SQL is written for, so an executor can check it. */
	readonly dialect?: string
	/** `insert`, `update` or `delete` for a write that returns no rows. Default `select`. */
	readonly kind?: "select" | "insert" | "update" | "delete"
}): CompiledQuery<Output, Route> =>
	makeCompiledQuery(
		args.sql,
		[],
		args.tenantScope ?? "cross-tenant",
		args.rowSchema === undefined ? "none" : "declared",
		() => args.rowSchema,
		args.route,
		[],
		{ reason: args.reason, justification: args.justification },
		undefined,
		args.dialect,
		args.kind,
		undefined,
		args.tenantScope === "cross-tenant",
	)

/** What a failed compile returns while the failure it recorded waits for the entry point. */
const failedQuery = <Output, Route extends string | undefined>(): CompiledQuery<Output, Route> =>
	makeCompiledQuery<Output, Route>("", [], "untenanted", "none", undefined)

/**
 * Compile a query, with failures in the error channel.
 *
 * Nothing in the builder throws: a check that fails records its error (see
 * `failure.ts`), a `QueryBuilderError` becomes this Effect's failure and a
 * `QueryBuilderDefect` its defect. {@link compileCHUnsafe} runs it with
 * `Effect.runSync`, for a fixture that should fail its test loudly.
 */
export const compileCH: Compile<"clickhouse"> = compileQueryOrWrite as Compile<"clickhouse">

function compileQueryOrWrite(
	query: CHQuery<any, any, any, any> | CHWrite<any>,
	params?: Record<string, unknown>,
	options?: any,
): Effect.Effect<CompiledQuery<any, any>, QueryBuilderError> {
	return compiled(() => compileCHRaw(query, params, options))
}

/**
 * The type of {@link compileCH}, with `Default` the function set of the
 * entry's own dialect: what the query's functions are checked against when no
 * `options.dialect` is given. `/postgres` exports a `compile` of `Compile<"postgres">`.
 *
 * The query signature is the last one, so a refused query reports its own
 * reason (a missing param, a function of another dialect) rather than why it
 * is not a write.
 */
export interface Compile<Default extends string> {
	/** An INSERT, UPDATE or DELETE. `params` fills the `param.*` markers among its values. */
	<Output, Params = never, const Given extends object = {}, Functions extends string = Default>(
		insert: CHWrite<Output, Params> &
			ParamsSatisfied<Params, Given> &
			DialectSatisfied<Params, Functions> &
			SourcesSatisfied<Params>,
		params?: Given,
		options?: InsertCompileOptions<Functions>,
	): Effect.Effect<CompiledQuery<Output, undefined>, QueryBuilderError>
	<
		Cols extends ColumnDefs,
		Output extends Record<string, any>,
		Joins extends Record<string, ColumnDefs>,
		Route extends string | undefined,
		Params = never,
		const Given extends object = {},
		Decoded extends Output = Output,
		Functions extends string = Default,
	>(
		query: CHQuery<Cols, Output, Joins, Route, Params> &
			NeedsSelect<Output> &
			ParamsSatisfied<Params, Given> &
			DialectSatisfied<Params, Functions> &
			SourcesSatisfied<Params>,
		/** Values for the query's `param.*` markers: required, and typed, when it has any. */
		params?: Given,
		options?: QueryCompileOptions<Decoded, Functions>,
	): Effect.Effect<CompiledQuery<Decoded, Route>, QueryBuilderError>
}

/** The type of {@link compileCHUnsafe}, with `Default` as in {@link Compile}. */
export interface CompileUnsafe<Default extends string> {
	/** An INSERT, UPDATE or DELETE. `params` fills the `param.*` markers among its values. */
	<Output, Params = never, const Given extends object = {}, Functions extends string = Default>(
		insert: CHWrite<Output, Params> &
			ParamsSatisfied<Params, Given> &
			DialectSatisfied<Params, Functions> &
			SourcesSatisfied<Params>,
		params?: Given,
		options?: InsertCompileOptions<Functions>,
	): CompiledQuery<Output, undefined>
	<
		Cols extends ColumnDefs,
		Output extends Record<string, any>,
		Joins extends Record<string, ColumnDefs>,
		Route extends string | undefined,
		Params = never,
		const Given extends object = {},
		Decoded extends Output = Output,
		Functions extends string = Default,
	>(
		query: CHQuery<Cols, Output, Joins, Route, Params> &
			NeedsSelect<Output> &
			ParamsSatisfied<Params, Given> &
			DialectSatisfied<Params, Functions> &
			SourcesSatisfied<Params>,
		/** Values for the query's `param.*` markers: required, and typed, when it has any. */
		params?: Given,
		options?: QueryCompileOptions<Decoded, Functions>,
	): CompiledQuery<Decoded, Route>
}

/** A write statement: what `compile` takes besides a query. */
export type CHWrite<Output, Params = never> =
	| AnyInsert<Output, Params>
	| CHUpdate<any, any, Output, "ready", Params, any, any>
	| CHDelete<any, Output, "ready", Params>

/**
 * What compiling a query takes. `dialect` is also what the query's functions
 * are checked against in the type: its `Functions`, or the entry's own
 * dialect when it is absent (see `DialectSatisfied`).
 */
export interface QueryCompileOptions<Decoded = any, Functions extends string = string> {
	readonly skipFormat?: boolean
	readonly rowSchema?: CompiledQueryRowSchema<Decoded>
	/** Leave `__PARAM_…__` placeholders in the SQL instead of resolving them.
	 *  For fragments spliced into a larger query — a subquery condition — whose
	 *  params are resolved by the outer compilation pass. */
	readonly deferParams?: boolean
	/** The dialect to write for. The entry's dialect, or `CurrentDialect`, when omitted. */
	readonly dialect?: Dialect<Functions>
}

/** What compiling a write takes: only the dialect. */
export interface InsertCompileOptions<Functions extends string = string> {
	readonly dialect?: Dialect<Functions>
}

/** What compiling a union takes. */
export interface UnionCompileOptions<Output = any, Functions extends string = string> {
	readonly rowSchema?: CompiledQueryRowSchema<Output>
	readonly deferParams?: boolean
	readonly dialect?: Dialect<Functions>
}

/** {@link compileCH} for a `UNION ALL`, with `Default` the function set of the entry's dialect. */
export type CompileUnion<Default extends string> = <
	Output extends Record<string, any>,
	Params = never,
	const Given extends object = {},
	Functions extends string = Default,
>(
	union: CHUnionQuery<Output, Params> &
		ParamsSatisfied<Params, Given> &
		DialectSatisfied<Params, Functions> &
		SourcesSatisfied<Params>,
	params?: Given,
	options?: UnionCompileOptions<Output, Functions>,
) => Effect.Effect<CompiledQuery<Output, undefined>, QueryBuilderError>

/** {@link compileUnion} without the Effect, with `Default` as there. */
export type CompileUnionUnsafe<Default extends string> = <
	Output extends Record<string, any>,
	Params = never,
	const Given extends object = {},
	Functions extends string = Default,
>(
	union: CHUnionQuery<Output, Params> &
		ParamsSatisfied<Params, Given> &
		DialectSatisfied<Params, Functions> &
		SourcesSatisfied<Params>,
	params?: Given,
	options?: UnionCompileOptions<Output, Functions>,
) => CompiledQuery<Output, undefined>

/** {@link compileCH} for a `UNION ALL`. */
export const compileUnion: CompileUnion<"clickhouse"> = (union, params, options) =>
	compiled(() => compileUnionRaw(union, params, options))

/** {@link compileCH} without the Effect: a failure throws. */
export const compileCHUnsafe: CompileUnsafe<"clickhouse"> = compileQueryOrWriteUnsafe as CompileUnsafe<"clickhouse">

function compileQueryOrWriteUnsafe(
	query: CHQuery<any, any, any, any> | CHWrite<any>,
	params?: Record<string, unknown>,
	options?: any,
): CompiledQuery<any, any> {
	return compiledUnsafe(() => compileCHRaw(query, params, options))
}

/**
 * The compile behind {@link compileCH}: never throws, and records a failure in the
 * enclosing compile's slot (see `failure.ts`). For the library's own nested compiles.
 */
export function compileCHRaw(
	query: CHQuery<any, any, any, any> | CHWrite<any>,
	params?: Record<string, unknown>,
	options?: any,
): CompiledQuery<any, any> {
	const dialect = options?.dialect ?? currentDialect()
	return withDialect(dialect, () => withBoundLiterals(dialect, () =>
		isInsert(query)
			? compileInsert(query, params ?? {})
			: isUpdate(query) || isDelete(query)
				? compileUpdateOrDelete(query, params ?? {})
				: compileInner(query as CHQuery<any, any, any, any>, params ?? {}, options),
	))
}

/**
 * The recursion behind {@link compileCHUnsafe}.
 *
 * Separate only so `enclosingCtes` — which `compile` sets for itself as it walks
 * a query's CTEs, and which no caller has any reason to pass — stays off the
 * published signature, along with the `ResolvedCte` shape it names.
 */
function compileInner<
	Cols extends ColumnDefs,
	Output extends Record<string, any>,
	Joins extends Record<string, ColumnDefs>,
	Route extends string | undefined,
	Params extends Record<string, any>,
	// The row schema, not the SELECT inference, is what actually produces values
	// at runtime, so it decides the compiled query's output type. `extends Output`
	// keeps it honest: a schema may *narrow* what the builder inferred (a String
	// column decoded as a literal union) but never contradict it.
	Decoded extends Output = Output,
>(
	query: CHQuery<Cols, Output, Joins, Route>,
	params: Params,
	options?: {
		selectKeys?: ReadonlyArray<string>
		skipFormat?: boolean
		rowSchema?: CompiledQueryRowSchema<Decoded>
		/** Leave `__PARAM_…__` placeholders in the SQL instead of resolving them.
		 *  For fragments spliced into a larger query — a subquery condition — whose
		 *  params are resolved by the outer compilation pass. */
		deferParams?: boolean
		/**
		 * Set by a compile that splices this query's SQL into its own: the
		 * outer one resolves params once over the whole statement, which a
		 * dialect that numbers its placeholders depends on.
		 */
		nested?: boolean
		/**
		 * The tenant scopes of CTEs an enclosing query has already resolved.
		 *
		 * Set by `compile` itself as it walks a query's own CTEs, so a CTE that
		 * reads an earlier sibling — the usual `WITH a AS (…), b AS (SELECT … FROM a)`
		 * chain — inherits that sibling's scope instead of reading as
		 * `"cross-tenant"` because it names a table this compilation cannot see.
		 * FROM-subqueries and joins receive the same visible CTE scopes.
		 * There is no reason to pass it by hand.
		 */
		enclosingCtes?: ReadonlyArray<ResolvedCte>
		/**
		 * Set for a correlated subquery that `markCorrelatedTenant` marked: its
		 * main table's tenant column is bound to this enclosing column, and the
		 * enclosing compile resolves that binding (see `tenant.ts`).
		 */
		correlatedTenant?: string
	},
): CompiledQuery<Decoded, Route> {
	// A nested query's columns are its own: nothing it renders reaches an
	// enclosing query's render track.
	return untracked(() => {
		const state = query._state
		const deferParams = options?.deferParams === true

		// The one accessor factory — shared with `selectExprsOf`, which reads a
		// query's output schemas without compiling it. Building a second one here is
		// what silently dropped every joined and subquery column's type: this path
		// passed `state.columns` (empty for a `fromQuery`/`fromUnion`) and no join
		// columns at all, so `$.p.ServiceName` and `$.bucket` compiled to correct SQL
		// with no schema, and the query derived nothing.
		assertDistinctNames(state)
		const $ = makeAccessor(state)

		// SELECT
		const selectExprs = selectRecordOf(state, $) ?? {}
		const keys = Object.keys(selectExprs)
		if (
			options?.selectKeys &&
			(keys.length !== options.selectKeys.length ||
				options.selectKeys.some((key) => !Object.hasOwn(selectExprs, key)))
		) {
			return fail(new QueryBuilderDefect({
				message: "unionAll: every branch must select the same column aliases",
			}), failedQuery<Decoded, Route>())
		}
		const selectKeys = options?.selectKeys ?? keys

		if (selectKeys.length === 0) {
			return fail(new QueryBuilderDefect({ message: "CHQuery: select() is required" }), failedQuery<Decoded, Route>())
		}

		// WHERE — resolve params by injecting values into the accessor
		const whereConditions = state.whereFn ? state.whereFn($) : []
		const presentWhere = whereConditions.filter((c): c is NonNullable<typeof c> => c != null)

		// CTEs — resolved before the FROM below, which reads their scope. A CTE given
		// as a query is compiled here and its scope derived; one given as a string
		// carries whatever scope the caller declared.
		// Sequential, not `map`: each CTE is compiled with the ones before it in
		// scope, which is the only way `WITH a AS (…), b AS (SELECT … FROM a)` can
		// see that `b` reads a tenant-confined source.
		const resolvedCtes: Array<ResolvedCte> = []
		for (const c of state.ctes) {
			if (c.query) {
				const compiled = compileInner(c.query, params, {
					skipFormat: true,
					deferParams,
					nested: true,
					enclosingCtes: [...(options?.enclosingCtes ?? []), ...resolvedCtes],
				})
				resolvedCtes.push({
					name: c.name,
					sql: compiled.sql,
					tenantScope: compiled.tenantScope,
					tenantBound: tenantBoundOf(compiled),
				})
			} else {
				resolvedCtes.push({ name: c.name, sql: c.sql ?? "", tenantScope: c.tenantScope })
			}
		}

		const visibleCtes = [...resolvedCtes, ...(options?.enclosingCtes ?? [])]
		const sourceForTable = (name: string, column?: string): TenantSource => {
			const cte = visibleCtes.find((c) => c.name === name)
			return {
				// A projected CTE column need not be the original tenant key.
				column: cte ? undefined : column,
				scope: cte ? (cte.tenantScope ?? "cross-tenant") : column ? "cross-tenant" : "untenanted",
				bound: cte?.tenantBound,
			}
		}
		const sourceOf = (compiled: CompiledQuery<any>): TenantSource => ({
			scope: compiled.tenantScope,
			bound: tenantBoundOf(compiled),
		})
		const mainAlias = sourceAlias(state)
		const mainColumn =
			state.tenantColumn === undefined
				? undefined
				: `${mainAlias}.${state.tenantColumn}`
		let fromFragment
		let fromSource: TenantSource
		if (state.fromQuery) {
			const inner = compileInner(state.fromQuery, params, {
				skipFormat: true,
				deferParams,
				nested: true,
				enclosingCtes: visibleCtes,
			})
			fromSource = sourceOf(inner)
			fromFragment = raw(`(${inner.sql}) AS ${quoteAlias(state.fromQueryAlias ?? "")}`)
		} else if (state.fromUnion) {
			const inner = compileUnionInner(state.fromUnion, params, { deferParams, nested: true, enclosingCtes: visibleCtes })
			fromSource = sourceOf(inner)
			const body = currentDialect().clauses.format ? splitTerminalClauses(inner.sql).body : inner.sql
			fromFragment = raw(`(\n${body}\n) AS ${quoteAlias(state.fromQueryAlias ?? "")}`)
		} else if (state.noFrom === true) {
			fromSource = { scope: "untenanted" }
			fromFragment = currentDialect().clauses.fromlessSelect === undefined ? undefined : raw(currentDialect().clauses.fromlessSelect!)
		} else if (state.tableFragment !== undefined) {
			// A table-valued function has no tenant column: what it reads is its arguments.
			const fragment = state.tableFragment
			fromSource = { scope: "untenanted" }
			fromFragment = known(() => `${compileSqlFragment(fragment)} AS ${quoteIdentPath(mainAlias)}`)
		} else {
			fromSource = sourceForTable(state.tableName, mainColumn)
			if (options?.correlatedTenant !== undefined && fromSource.column !== undefined) {
				fromSource = { ...fromSource, bound: correlatedBound(options.correlatedTenant) }
			}
			// Written the way the columns' qualifier is, so a table named for a word the
			// qualifier quotes (`select`) is quoted here too.
			fromFragment = raw(mainAlias !== state.tableName ? `${quoteTable(state.tableName)} AS ${quoteIdentPath(mainAlias)}` : quoteTable(state.tableName))
		}

		const sources: TenantSource[] = [fromSource]
		const wherePredicates = whereConditions.flatMap((c) => (c ? tenantPredicatesOf(c) : []))
		const joinPredicates: Array<{ predicates: ReadonlyArray<TenantPredicate>; target?: string }> = []
		let sql = withSubqueryCompiler((subquery) => {
			if (typeof subquery === "string") {
				sources.push({ scope: "cross-tenant" })
				return subquery
			}
			const correlatedTenant = correlatedTenantOf(subquery)
			const compiled = compileInner(subquery, params, {
				skipFormat: true,
				deferParams,
				nested: true,
				enclosingCtes: visibleCtes,
				correlatedTenant,
			})
			// A correlated subquery bound only through the enclosing tenant column
			// reads the tenant that column is bound to: it is that column's source.
			sources.push(
				correlatedTenant !== undefined && compiled.tenantScope === "single-tenant" &&
					tenantBoundOf(compiled) === correlatedBound(correlatedTenant)
					? { column: correlatedTenant, scope: "cross-tenant" }
					: sourceOf(compiled),
			)
			return compiled.sql
		}, () => {
			const joins = state.typedJoins.map((j, index) => {
				if (j.strictness === "ANY" && currentDialect().name !== "clickhouse") {
					fail(new QueryBuilderDefect({ message: `${currentDialect().name} has no LEFT ANY JOIN` }), undefined)
				}
				let tableSql: string
				let source: TenantSource
				// The sources before this join: what its ON and a table-valued function read.
				const prior = makeAccessor({ ...state, typedJoins: state.typedJoins.slice(0, index) })
				if (j.sourceFn !== undefined || j.fragment !== undefined) {
					tableSql = compileSqlFragment(j.sourceFn !== undefined ? j.sourceFn(prior).fragment : j.fragment!)
					source = { scope: "untenanted" }
				} else if (j.innerQuery) {
					const compiled = compileInner(j.innerQuery, params, {
						skipFormat: true,
						deferParams,
						nested: true,
						enclosingCtes: visibleCtes,
					})
					tableSql = `(${compiled.sql})`
					source = sourceOf(compiled)
				} else if (j.tableName) {
					tableSql = quoteTable(j.tableName)
					source = sourceForTable(
						j.tableName,
						j.tenantColumn === undefined ? undefined : `${j.alias}.${j.tenantColumn}`,
					)
				} else {
					tableSql = fail(new QueryBuilderDefect({ message: "TypedJoin: missing table or query" }), "")
					source = sourceForTable("")
				}
				sources.push(source)
				const on = j.on?.(prior, createQualifiedColumnAccessor(j.alias, j.tenantColumn, joinColumnsOf(j)))
				if (on) {
					// A LEFT JOIN's ON clause can constrain only its right side. It
					// cannot remove unmatched rows from the preserved left side.
					if (j.type !== "LEFT" || source.column !== undefined) {
						joinPredicates.push({
							predicates: tenantPredicatesOf(on),
							target: j.type === "LEFT" ? source.column : undefined,
						})
					}
				}
				return {
					type: j.strictness === "ANY" ? "LEFT ANY" as const : j.type,
					table: tableSql,
					alias: quoteAlias(j.alias),
					on: on ? rowFilter(`the ON clause of join ${JSON.stringify(j.alias)}`, on) : undefined,
				}
			})

			// Rendered one clause at a time, each under its own track, so the
			// GROUP BY rules below know what each part reads and aggregates.
			const selected = selectKeys.map((alias) => {
				const expr = selectExprs[alias]
				if (!isExprLike(expr)) {
					const [sql, found] = track(() =>
						fail(new QueryBuilderDefect({ message: `CHQuery: select(($) => ...) must map each alias to an expression; ${JSON.stringify(alias)} is not one` }), "NULL"),
					)
					return { alias, sql, found, column: undefined }
				}
				const fragment = expr.toFragment()
				const [sql, found] = track(() => compileSqlFragment(fragment))
				return { alias, sql: positionSafe(castSelectedParam(expr, sql)), found, column: plainColumn(fragment) }
			})
			const where = presentWhere.map((c) => raw(rowFilter("WHERE", c)))
			const having = (state.havingFn ? state.havingFn($) : [])
				.filter((c): c is NonNullable<typeof c> => c != null)
				.map((c) => {
					const [sql, found] = track(() => compileSqlFragment(c.toFragment()))
					return { sql, found }
				})
			assertGrouping(selected, state.groupByKeys, having)

			const sqlQuery: SqlQuery = {
				distinct: state.distinct !== undefined,
				distinctOn: Array.isArray(state.distinct)
					? (currentDialect().clauses.distinctOn === false
						? fail<ReadonlyArray<string>>(new QueryBuilderDefect({ message: `${currentDialect().name} has no DISTINCT ON clause` }), [])
						: state.distinct.length === 0
							? fail<ReadonlyArray<string>>(new QueryBuilderDefect({ message: "CHQuery: distinctOn() needs at least one key" }), [])
							: state.distinct
						).map((key: string) => {
							if (!(options?.selectKeys ?? keys).includes(key)) {
								return fail(new QueryBuilderDefect({ message: `CHQuery: distinctOn(${JSON.stringify(key)}) is not a selected alias` }), raw(""))
							}
							return raw(quoteAlias(key))
						})
					: undefined,
				lock: (() => {
					// Postgres refuses a lock on rows that are no longer table rows; say so here.
					if (state.lock !== undefined && (state.distinct !== undefined || state.groupByKeys.length > 0 || state.havingFn !== undefined)) {
						return fail(new QueryBuilderDefect({
							message: `CHQuery: FOR ${state.lock.strength} cannot lock rows of a query with DISTINCT, GROUP BY or HAVING`,
						}), undefined)
					}
					return lockClause(state.lock)
				})(),
				select: selected.map(({ alias, sql }) => raw(`${sql} AS ${quoteAlias(alias)}`)),
				from: fromFragment,
				joins,
				where,
				groupBy: state.groupByKeys.map((k) => raw(groupByKey(k, options?.selectKeys ?? keys))),
				// Deliberately excluded from tenant evidence: by HAVING time the
				// rows are already aggregated, so the scan that produced them crossed
				// tenants no matter what this filters out.
				having: having.map(({ sql }) => raw(sql)),
				orderBy: state.orderByFn === undefined
					? orderByClause(state.orderBySpecs).map(raw)
					: orderByExprs(state.orderByFn($)).map(raw),
				limit: state.limitValue == null && state.offsetValue != null
					? limitForOffset()
					: rowCount("limit", state.limitValue),
				offset: rowCount("offset", state.offsetValue),
				format: options?.skipFormat ? undefined : formatClause(state.formatValue),
			}

			return compileQuery(sqlQuery)
		})

		// Prepend CTE definitions
		if (resolvedCtes.length > 0) {
			const cteDefs = resolvedCtes.map((c) => `${quoteAlias(c.name)} AS (\n${c.sql}\n)`).join(",\n")
			sql = `WITH ${cteDefs}\n${sql}`
		}

		// Once, at the top: a nested query's SQL is spliced into this one, and a
		// dialect that binds numbers its placeholders across the whole statement.
		let parameters: ReadonlyArray<unknown> = []
		let sensitiveParameters: ReadonlyArray<number> = []
		if (!deferParams && options?.nested !== true) {
			const rendered = renderParams(sql, params, currentDialect())
			sql = rendered.sql
			parameters = rendered.parameters
			sensitiveParameters = rendered.sensitiveParameters
		}

		const scope = deriveTenantScope(sources, [{ predicates: wherePredicates }, ...joinPredicates], (value) =>
			deferParams ? compileSqlFragment(value) : inlineParams(compileSqlFragment(value), params),
		)
		const tenantScope = state.crossTenant === true ? "cross-tenant" : scope.scope

		const derived = deriveRowSchema(selectExprs)
		const derivedSchema = "schema" in derived ? derived.schema : undefined

		return withTenantBound(
			makeCompiledQuery<Decoded, Route>(
				sql,
				parameters,
				tenantScope,
				options?.rowSchema !== undefined ? "declared" : derivedSchema ? "derived" : "none",
				() => options?.rowSchema ?? (derivedSchema as CompiledQueryRowSchema<Decoded> | undefined),
				state.routeValue as Route,
				"untyped" in derived ? derived.untyped : [],
				undefined,
				options?.rowSchema === undefined
					? undefined
					: compareRowSchemas(options.rowSchema, derivedSchema),
				currentDialect().name,
				"select",
				undefined,
				state.crossTenant === true,
				// A table, not a CTE of the same name and not a subquery or union.
				state.fromQuery || state.fromUnion || state.tableFragment !== undefined || state.noFrom === true || visibleCtes.some((c) => c.name === state.tableName)
					? undefined
					: state.tableName,
				sensitiveParameters,
			),
			tenantScope === "single-tenant" ? scope.bound : undefined,
		)
	})
}

/** `qualifier.name` when a fragment is a bare column, as the render tracker names it. */
const plainColumn = (fragment: SqlFragment): string | undefined =>
	fragment._tag === "Ident" ? (fragment.qualifier === undefined ? fragment.name : `${fragment.qualifier}.${fragment.name}`) : undefined

/**
 * A condition that filters rows before they are grouped (WHERE, a join's ON).
 * An aggregate has no value there yet: both databases refuse it.
 */
const rowFilter = (clause: string, condition: Condition): string => {
	const [sql, found] = track(() => compileSqlFragment(condition.toFragment()))
	if (found.aggregate) {
		return fail(new QueryBuilderDefect({
			message: `CHQuery: ${clause} has an aggregate, which has no value before rows are grouped; filter on it in having()`,
		}), "")
	}
	return sql
}

/**
 * The GROUP BY rule both databases enforce: once a query groups or aggregates,
 * every column it reads outside an aggregate must be a grouping key. A
 * selected alias may also repeat a grouped expression exactly. Only what the
 * builder rendered itself is checked (see `render-tracker.ts`), so SQL it did
 * not write can hide an error from this, never cause one.
 */
function assertGrouping(
	selected: ReadonlyArray<{ readonly alias: string; readonly sql: string; readonly found: RenderTrack; readonly column?: string }>,
	groupByKeys: ReadonlyArray<string>,
	having: ReadonlyArray<{ readonly found: RenderTrack }>,
): void {
	const grouped = new Set(groupByKeys)
	const aggregates = selected.some((s) => s.found.aggregate) || having.some((h) => h.found.aggregate)
	if (grouped.size === 0 && !aggregates) return
	for (const key of grouped) {
		if (selected.find((s) => s.alias === key)?.found.aggregate === true) {
			return fail(new QueryBuilderDefect({ message: `CHQuery: groupBy(${JSON.stringify(key)}) names an aggregate, which cannot be a grouping key` }), undefined)
		}
	}
	const keys = selected.filter((s) => grouped.has(s.alias))
	const keyColumns = new Set(keys.flatMap((s) => (s.column === undefined ? [] : [s.column])))
	const keySql = new Set(keys.map((s) => s.sql))
	const ungrouped = (columns: ReadonlySet<string>) => [...columns].find((column) => !keyColumns.has(column))
	for (const s of selected) {
		if (grouped.has(s.alias) || keySql.has(s.sql)) continue
		const column = ungrouped(s.found.columns)
		if (column !== undefined) {
			return fail(new QueryBuilderDefect({
				message: `CHQuery: select alias ${JSON.stringify(s.alias)} reads ${column}, which is neither a groupBy() key nor inside an aggregate`,
			}), undefined)
		}
	}
	for (const h of having) {
		const column = ungrouped(h.found.columns)
		if (column !== undefined) {
			return fail(new QueryBuilderDefect({
				message: `CHQuery: having() reads ${column}, which is neither a groupBy() key nor inside an aggregate`,
			}), undefined)
		}
	}
}

/**
 * Every source in a query needs its own name. Two joins under one alias, or a
 * join named like the FROM source, make every qualified column ambiguous; a
 * join named like a FROM column hides that column from `$`; two CTEs under one
 * name are refused by both databases. The join cases are type errors too
 * (`FreshAlias`); this catches the ones the type cannot see.
 */
function assertDistinctNames(state: CHQueryState): void {
	const fromAlias = sourceAlias(state)
	const columns = new Set(Object.keys(columnsOf(state)))
	const seen = new Set<string>([fromAlias])
	for (const join of state.typedJoins) {
		if (seen.has(join.alias)) {
			return fail(new QueryBuilderDefect({
				message: `CHQuery: join alias ${JSON.stringify(join.alias)} is already the name of another source in this query`,
			}), undefined)
		}
		if (columns.has(join.alias)) {
			return fail(new QueryBuilderDefect({
				message: `CHQuery: join alias ${JSON.stringify(join.alias)} is also a column of the FROM source; pick another alias`,
			}), undefined)
		}
		seen.add(join.alias)
	}
	const ctes = new Set<string>()
	for (const cte of state.ctes) {
		if (ctes.has(cte.name)) {
			return fail(new QueryBuilderDefect({ message: `CHQuery: withCTE(${JSON.stringify(cte.name)}) is defined twice` }), undefined)
		}
		ctes.add(cte.name)
	}
}

interface TenantSource {
	readonly column?: string
	readonly scope: TenantScope
	readonly bound?: string
}

function deriveTenantScope(
	sources: ReadonlyArray<TenantSource>,
	conditions: ReadonlyArray<{ predicates: ReadonlyArray<TenantPredicate>; target?: string }>,
	render: (value: import("../sql/sql-fragment").SqlFragment) => string,
): { scope: TenantScope; bound?: string } {
	const tenanted = sources.filter((source) => source.scope !== "untenanted")
	if (tenanted.length === 0) return { scope: "untenanted" }
	const columns = new Set(tenanted.flatMap((s) => (s.column === undefined ? [] : [s.column])))
	const bounds = new Map<string, string>()
	for (const source of tenanted) {
		if (source.column !== undefined && source.bound !== undefined) bounds.set(source.column, source.bound)
	}
	const edges: Array<readonly [string, string]> = []
	for (const { predicates, target } of conditions) {
		for (const p of predicates) {
			if ("column" in p) {
				if (columns.has(p.column) && (target === undefined || target === p.column)) {
					bounds.set(p.column, render(p.value))
				}
			} else if (columns.has(p.left) && columns.has(p.right)) {
				if (target === undefined || target === p.right) edges.push([p.left, p.right])
				if (target === undefined || target === p.left) edges.push([p.right, p.left])
			}
		}
	}
	let changed = true
	while (changed) {
		changed = false
		for (const [left, right] of edges) {
			const value = bounds.get(left)
			if (value !== undefined && !bounds.has(right)) {
				bounds.set(right, value)
				changed = true
			}
		}
	}
	const values = new Set<string>()
	for (const source of tenanted) {
		const bound = source.column === undefined ? source.bound : (bounds.get(source.column) ?? source.bound)
		if (source.scope !== "single-tenant" && bound === undefined) return { scope: "cross-tenant" }
		if (bound !== undefined) values.add(bound)
	}
	return values.size > 1 ? { scope: "cross-tenant" } : { scope: "single-tenant", bound: [...values][0] }
}

/**
 * The column accessor a query's callbacks see.
 *
 * Shared with `selectExprsOf` below, which needs the same accessor to read a
 * query's output schemas without compiling it.
 */
function makeAccessor(
	state: CHQueryState,
	/** Joined columns proven not NULL, as `alias` → column keys. */
	notNull?: ReadonlyMap<string, ReadonlySet<string>>,
): any {
	const joinAliases = state.typedJoins.map((j) => j.alias)
	const hasJoins = joinAliases.length > 0
	const mainAlias = sourceAlias(state)
	const mainColumns = narrowColumns(columnsOf(state), notNull?.get(mainAlias))
	if (!hasJoins) return createQualifiedColumnAccessor(mainAlias, state.tenantColumn, mainColumns, mainAlias)

	return createJoinedColumnAccessor(
		mainColumns,
		joinAliases,
		mainAlias,
		state.tenantColumn,
		Object.fromEntries(state.typedJoins.map((j) => [j.alias, j.tenantColumn])),
		Object.fromEntries(state.typedJoins.map((j) => [j.alias, joinColumnsOf(j, notNull?.get(j.alias))])),
	)
}

/**
 * The joined columns the WHERE conditions before `select` prove not NULL,
 * `undefined` when none. Read off the same top-level AND list whose type
 * `where` narrows, so the row schema drops `null` exactly where the type does.
 */
function selectNotNullOf(state: CHQueryState): ReadonlyMap<string, ReadonlySet<string>> | undefined {
	if (state.selectWhereFn === undefined) return undefined
	const proven = new Map<string, Set<string>>()
	for (const condition of state.selectWhereFn(makeAccessor(state))) {
		if (condition == null) continue
		for (const fact of notNullFactsOf(condition)) {
			const columns = proven.get(fact.source) ?? new Set<string>()
			columns.add(fact.column)
			proven.set(fact.source, columns)
		}
	}
	return proven.size === 0 ? undefined : proven
}

/** The FROM source's columns, those proven not NULL without their NULL. */
function narrowColumns(columns: ColumnDefs, notNull: ReadonlySet<string> | undefined): ColumnDefs {
	if (notNull === undefined) return columns
	return Object.fromEntries(Object.entries(columns).map(([name, type]) => [name, notNull.has(name) ? nonNullColumn(type) : type]))
}

/** A column type proven not NULL: a `Nullable` column's inner type, or its schema without the `null` member. */
function nonNullColumn(type: CHType<string, any, any>): CHType<string, any, any> {
	if (type._tag === "Nullable" && type.element !== undefined) {
		return type.sqlName === undefined ? type.element : { ...type.element, sqlName: type.sqlName }
	}
	const schema = withoutNull(type.schema)
	return schema === undefined
		? type
		: { ...type, schema, literalSchema: withoutNull(type.literalSchema) ?? type.literalSchema }
}

/**
 * A join's columns: its table's, or — for a joined subquery — the schemas of
 * the SELECT it will compile to.
 *
 * `innerJoinQuery` records no columns (there is no table to read them from), so
 * without this every `$.alias.field` off a joined subquery is untyped.
 */
function joinColumnsOf(
	join: {
		readonly type: "INNER" | "LEFT" | "CROSS"
		readonly columns?: ColumnDefs
		readonly innerQuery?: CHQuery<any, any, any>
	},
	/** The columns a WHERE condition proves not NULL: they lose `null`, the LEFT JOIN's included. */
	notNull?: ReadonlySet<string>,
): ColumnDefs | undefined {
	const exprs = join.innerQuery === undefined ? undefined : selectExprsOf(join.innerQuery)
	const columns = join.columns ?? (exprs === undefined ? undefined : synthesizeColumns(exprs))
	if (columns === undefined || (join.type !== "LEFT" && notNull === undefined)) return columns
	return Object.fromEntries(
		Object.entries(columns).map(([name, type]) => [
			name,
			notNull?.has(name) === true
				? nonNullColumn(type)
				: join.type !== "LEFT"
					? type
					: {
							...type,
							schema: Schema.NullOr(type.schema),
							literalSchema: Schema.NullOr(type.literalSchema),
						},
		]),
	)
}

/**
 * A FROM-subquery's columns are its inner SELECT, which only exists as
 * expressions. Reading their schemas back out is what lets a query built on a
 * subquery still derive a row schema instead of falling off at the boundary.
 */
function columnsOf(state: CHQueryState): ColumnDefs {
	if (Object.keys(state.columns).length > 0) return state.columns

	const innerExprs = state.fromUnion
		? unionExprsOf(state.fromUnion._state.queries)
		: state.fromQuery
			? selectExprsOf(state.fromQuery)
			: undefined
	if (innerExprs === undefined) return state.columns

	return synthesizeColumns(innerExprs)
}

/**
 * Column definitions for a derived source, from the expressions its SELECT
 * produced. An expression with no schema of its own contributes no column, so
 * the outer query's reference to it stays untyped rather than being invented.
 */
function synthesizeColumns(exprs: Record<string, unknown>): ColumnDefs {
	const synthesized: ColumnDefs = {}
	for (const [alias, expr] of Object.entries(exprs)) {
		const schema = (expr as { readonly schema?: Schema.Codec<any, any> } | null)?.schema
		if (schema === undefined) continue
		synthesized[alias] = columnTypeOf(expr as import("./expr").Expr<any>) ?? { _tag: "Inferred", sql: "", schema, literalSchema: derivedLiteralSchema(schema) }
	}
	return synthesized
}

/**
 * The values a column read from `param.dateTime` compares with. ClickHouse's
 * `DateTime` is whole seconds; another dialect writes a `Date` or `DateTime.Utc`
 * as it writes the param. Text is the caller's own form and stays as given.
 */
function paramDateTimeLiteral(): Schema.Codec<any, any> {
	const own = currentDialect().paramCodecs?.dateTime
	if (own === undefined) return dateTime.literalSchema
	// Where timestamps compare as text, `00:00:00.000` would not equal a stored `00:00:00`.
	const written = Schema.String.pipe(
		Schema.decodeTo(own as Schema.Codec<any, string>, {
			decode: SchemaGetter.passthrough(),
			encode: SchemaGetter.transform((text: string) => text.replace(/\.000$/, "")),
		}),
	)
	return Schema.Union([CHDateTimeFromString, written, dateTime.literalSchema])
}

/** Built-in DateTime expressions accept the same comparison values as columns. */
function derivedLiteralSchema(schema: Schema.Codec<any, any>): Schema.Codec<any, any> {
	if (schema.ast === CHDateTimeParam.ast) return paramDateTimeLiteral()
	if (schema.ast === dateTime.schema.ast) return dateTime.literalSchema
	if (schema.ast === dateTime64.schema.ast) return dateTime64.literalSchema
	// Preserve custom outer transformations; only unwrap a plain union.
	if (schema.ast._tag === "Union" && schema.ast.encoding === undefined) {
		return Schema.Union(schema.ast.types.map((ast) => derivedLiteralSchema(Schema.make(ast))))
	}
	return schema
}

/**
 * A `param.of(type)` selected on its own, cast to its type where the dialect
 * binds. A bound placeholder has no type of its own and a select list gives it
 * none, so Postgres sends it back as text: a boolean as `'false'`, an array as
 * `'{}'`, which the type's codec rejects. Anywhere else the column it is
 * compared with types it, and a cast there could only cost an index.
 */
const castSelectedParam = (expr: unknown, sql: string): string => {
	const sqlType = paramColumnTypeOf(expr)?.sql
	const dialect = currentDialect()
	// Only a lowercase type name: that is how Postgres types are spelled, and a
	// ClickHouse type (`String`, `Nullable(…)`) handed to a Postgres query would
	// otherwise become a cast the server rejects.
	if (!sqlType || !/^[a-z_]/.test(sqlType) || dialect.params._tag !== "bind") return sql
	const target = dialect.castType === undefined ? sqlType : dialect.castType(sqlType)
	return target === undefined ? sql : `CAST(${sql} AS ${target})`
}

/** A selected integer below 2^63; a larger one is a DECIMAL to MySQL, and no position. */
const isSmallInteger = (sql: string): boolean => /^\d{1,19}$/.test(sql) && BigInt(sql) <= 9223372036854775807n
const NUMERIC_PARAM = new RegExp(`^${PARAM_MARKER_PREFIX}(int|float|bool)_.*__$`)

/** A selected number cast where the dialect could read a bare one as a column position (see `selectedNumberCast`). */
const positionSafe = (sql: string): string => {
	const cast = currentDialect().clauses.selectedNumberCast
	if (cast === undefined) return sql
	if (isSmallInteger(sql)) return `CAST(${sql} AS ${cast.integer})${cast.widen === true ? " + 0" : ""}`
	const kind = NUMERIC_PARAM.exec(sql)?.[1]
	return kind === undefined ? sql : `CAST(${sql} AS ${kind === "float" ? cast.float : cast.integer})`
}

/** The aliases a query selects, read without compiling it; `undefined` before `select()`. */
export function selectedAliasesOf(query: CHQuery<any, any, any>): ReadonlyArray<string> | undefined {
	const exprs = selectExprsOf(query)
	return exprs === undefined ? undefined : Object.keys(exprs)
}

/** Evaluate a query's SELECT callback without compiling it. */
export function selectExprsOf(query: CHQuery<any, any, any>): Record<string, unknown> | undefined {
	return selectRecordOf(query._state, makeAccessor(query._state))
}

/**
 * A query's SELECT list against accessor `$`: its callback's record, or for a
 * bare `select()` over a subquery or union, every alias that source selects.
 */
export function selectRecordOf(state: CHQueryState, $: any): Record<string, any> | undefined {
	const notNull = selectNotNullOf(state)
	if (notNull !== undefined) $ = makeAccessor(state, notNull)
	if (state.selectAll) {
		const source = state.fromUnion ? unionExprsOf(state.fromUnion._state.queries) : state.fromQuery ? selectExprsOf(state.fromQuery) : undefined
		return source === undefined ? undefined : Object.fromEntries(Object.keys(source).map((alias) => [alias, $[alias]]))
	}
	return state.selectFn?.($)
}

/**
 * Fold the selected expressions' own schemas into the query's row schema.
 *
 * All or nothing on purpose: one field without a schema — a `rawExpr`, a
 * `dynamicColumn`, a custom function that never declared its result type —
 * means the builder cannot describe the row, and inventing a permissive schema
 * for that field would hand back something that looks validated and is not.
 */
const deriveRowSchema = (
	selectExprs: Record<string, unknown>,
): { readonly schema: Schema.Codec<any, any> } | { readonly untyped: ReadonlyArray<string> } => {
	const fields: Record<string, Schema.Codec<any, any>> = {}
	const untyped: Array<string> = []
	for (const [alias, expr] of Object.entries(selectExprs)) {
		const schema = (expr as { readonly schema?: Schema.Codec<any, any> } | null)?.schema
		if (schema === undefined) untyped.push(alias)
		else fields[alias] = schema
	}
	// Every alias is collected before returning, rather than bailing at the
	// first: naming one column at a time turns a ten-column fix into ten
	// compile-and-look cycles.
	return untyped.length > 0 ? { untyped } : { schema: Schema.Struct(fields) }
}

/**
 * Fold every branch's SELECT into one row schema, widening per column.
 *
 * All-or-nothing like the single-query case: one branch that cannot describe a
 * column means the union cannot either. Identical schemas collapse rather than
 * becoming a one-member union, so the common case — every branch selecting the
 * same column type — costs nothing.
 */
const unionExprsOf = (
	branches: ReadonlyArray<CHQuery<any, any, any>>,
): Record<string, { readonly schema?: Schema.Codec<any, any> }> | undefined => {
	if (branches.length === 0) return undefined

	const perColumn = new Map<string, Array<Schema.Codec<any, any>>>()
	const untyped = new Set<string>()
	for (const branch of branches) {
		const exprs = selectExprsOf(branch)
		if (exprs === undefined) return undefined
		for (const [alias, expr] of Object.entries(exprs)) {
			const schema = (expr as { readonly schema?: Schema.Codec<any, any> } | null)?.schema
			if (schema === undefined) {
				untyped.add(alias)
				continue
			}
			const seen = perColumn.get(alias) ?? []
			if (!seen.includes(schema)) seen.push(schema)
			perColumn.set(alias, seen)
		}
	}
	const fields: Record<string, { readonly schema?: Schema.Codec<any, any> }> = {}
	for (const alias of untyped) fields[alias] = {}
	for (const [alias, schemas] of perColumn) {
		if (!untyped.has(alias)) fields[alias] = { schema: mergeResultSchemas(schemas) }
	}
	return fields
}

// UNION ALL compilation

export const compileUnionUnsafe: CompileUnionUnsafe<"clickhouse"> = (union, params, options) =>
	compiledUnsafe(() => compileUnionRaw(union, params, options))

/** {@link compileCHRaw} for a union. */
export function compileUnionRaw<Output extends Record<string, any>>(
	union: CHUnionQuery<Output, any>,
	params?: object,
	options?: { rowSchema?: CompiledQueryRowSchema<Output>; deferParams?: boolean; dialect?: Dialect },
): CompiledQuery<Output, undefined> {
	const dialect = options?.dialect ?? currentDialect()
	return withDialect(dialect, () => withBoundLiterals(dialect, () => compileUnionInner(union, params ?? {}, options)))
}

/** The recursion behind {@link compileUnionUnsafe}; see {@link compileInner}. */
/** A JS-number schema: every numeric ClickHouse type and arithmetic result decodes through one of these. */
const isNumberSchema = (schema: unknown): boolean => {
	if (schema === CHNumber || schema === CHFloatResult) return true
	// NullOr(CHNumber): a nullable column or arithmetic over one.
	const members = (schema as { members?: ReadonlyArray<unknown> } | undefined)?.members
	return Array.isArray(members) && members.some((m) => m === CHNumber || m === CHFloatResult) && members.every((m) => m === CHNumber || m === CHFloatResult || m === Schema.Null)
}

/**
 * The union columns a dialect with `unionNumberOrderKeys` orders through those
 * keys: every branch selects a number, and their types may differ, because the
 * branches declare different column types or compute it differently
 * (arithmetic has no declared type: `Id + 1` is UInt64, `Id - 1` Int64).
 */
function mixedNumberColumns(queries: ReadonlyArray<CHQuery<any, any, any, any>>, selectKeys: ReadonlyArray<string>): ReadonlySet<string> {
	const casts = new Set<string>()
	if (currentDialect().unionNumberOrderKeys === undefined || queries.length < 2) return casts
	for (const alias of selectKeys) {
		const exprs = queries.map((q) => (selectExprsOf(q) as Record<string, unknown> | undefined)?.[alias])
		const kinds = exprs.map((expr) => {
			if (!isExprLike(expr)) return undefined
			const declared = columnTypeOf(expr as Expr<any>)
			if (declared !== undefined) return isNumberSchema(declared.schema) ? declared.sql : undefined
			return isNumberSchema(schemaOf(expr)) ? "computed" : undefined
		})
		if (kinds.some((kind) => kind === undefined)) continue
		if (new Set(kinds).size > 1) casts.add(alias)
		// The same computation in every branch (a `sum` over one column) has one type; different ones may not.
		else if (kinds[0] === "computed" && new Set(exprs.map((expr) => compileSqlFragment((expr as Expr<any>).toFragment()))).size > 1) casts.add(alias)
	}
	return casts
}

/** Column types MySQL and MariaDB order the same way in a table and in a union of it. */
const ORDERED_ALIKE = /^(tinyint|smallint|int|int unsigned|bigint|boolean|double|date|datetime\(3\)|decimal\(\d+,\d+\))$/

/**
 * The declared type an order key is ordered as, or `undefined` when a branch
 * might order it unlike the union: keys that agree in every branch sort alike
 * there. Text never does: its collation is not declared, and a column declared
 * `varchar` may be an ENUM, which its table sorts by position.
 */
const orderedAs = (expr: unknown): string | undefined => {
	if (!isExprLike(expr)) return undefined
	const type = columnTypeOf(expr as Expr<any>)
	return type !== undefined && plainColumn(expr.toFragment()) !== undefined && ORDERED_ALIKE.test(type.sql) ? type.sql : undefined
}

/** The most rows a branch is cut to. A page near a large table's end sorts most of it in the branch and again in the union, slower than once. */
const MAX_BRANCH_ROWS = 10_000

/**
 * A union's branches, each cut to the rows its `ORDER BY … LIMIT` can return,
 * where the dialect does not do that itself: the first `limit + offset` rows of
 * the union are among the first `limit + offset` of each branch. Only for a
 * union whose keys every branch orders alike, and only the branches that read
 * one whole table. A filtered one is left as it is: given a LIMIT, the server
 * may walk the sort key's index looking for the few rows that match, which is
 * slower than reading the table, and nothing here knows which index it has.
 */
const limitedBranches = (state: CHUnionQuery<any>["_state"]): ReadonlyArray<CHQuery<any, any, any, any>> => {
	const { queries, outerOrderBySpecs: specs, outerLimitValue: limit, outerOffsetValue: offset = 0 } = state
	if (currentDialect().clauses.limitUnionBranches !== true || limit == null || specs.length === 0) return queries
	const rows = limit + offset
	if (rows > MAX_BRANCH_ROWS || ![limit, offset].every((n) => Number.isSafeInteger(n) && n >= 0)) return queries
	const alike = specs.every((spec) => {
		// A malformed spec is reported where the union's own ORDER BY is written.
		if (!Array.isArray(spec) || (spec[1] !== "asc" && spec[1] !== "desc")) return false
		const kinds = queries.map((q) => orderedAs(selectExprsOf(q)?.[spec[0]]))
		return kinds[0] !== undefined && kinds.every((kind) => kind === kinds[0])
	})
	if (!alike) return queries
	return queries.map((q) => {
		const own = q._state
		const wholeTable = own.whereFn === undefined && own.typedJoins.length === 0 && !own.fromQuery && !own.fromUnion && own.tableFragment === undefined && own.ctes.length === 0 && !own.noFrom
		if (!wholeTable || own.limitValue != null || own.offsetValue != null || own.distinct !== undefined || own.groupByKeys.length > 0 || own.havingFn !== undefined) return q
		const orderByFn = ($: any) => {
			const selected = selectRecordOf(own, $) ?? {}
			return specs.map(([alias, direction]) => [selected[alias], direction] as const)
		}
		return { ...q, _state: { ...own, orderBySpecs: [], orderByFn, limitValue: rows } }
	})
}

function compileUnionInner<Output extends Record<string, any>, Params extends Record<string, any>>(
	union: CHUnionQuery<Output>,
	params: Params,
	options?: {
		rowSchema?: CompiledQueryRowSchema<Output>
		deferParams?: boolean
		/** Set by a compile that splices this union's SQL into its own, and so
		 *  resolves its params itself. */
		nested?: boolean
		/** A union in a later CTE's FROM must still see its earlier scoped
		 *  siblings. See `compileInner`'s option of the same name. */
		enclosingCtes?: ReadonlyArray<ResolvedCte>
	},
): CompiledQuery<Output, undefined> {
	const state = union._state
	const deferParams = options?.deferParams === true
	const enclosingCtes = options?.enclosingCtes

	// Compile each sub-query without FORMAT
	const first = state.queries[0]
	if (first === undefined) return fail(new QueryBuilderDefect({ message: "unionAll requires at least one query" }),failedQuery<Output, undefined>())
	const selectKeys = Object.keys(selectExprsOf(first) ?? {})
	if (state.queries.some((q) => q._state.lock !== undefined)) {
		return fail(new QueryBuilderDefect({ message: "unionAll: a branch cannot take a row lock; lock in a query over the union instead" }),failedQuery<Output, undefined>())
	}
	const subQueries = limitedBranches(state).map((q) =>
		compileInner(q, params, { skipFormat: true, deferParams, nested: true, selectKeys, enclosingCtes }),
	)
	const mixedNumbers = mixedNumberColumns(state.queries, selectKeys)
	const bounds = new Set(
		subQueries.flatMap((q) => {
			const bound = tenantBoundOf(q)
			return bound === undefined ? [] : [bound]
		}),
	)

	// UNION ALL is a disjunction: one unscoped branch leaks every tenant into the
	// result regardless of how tightly the others are filtered.
	const tenantScope: TenantScope =
		state.crossTenant === true
			? "cross-tenant"
			: bounds.size <= 1 &&
		subQueries.length > 0 &&
		subQueries.every((q) => q.tenantScope === "single-tenant")
			? "single-tenant"
			: // All-untenanted branches read nothing tenanted, so the union does not
				// either. Any other mix has at least one branch that spans tenants.
				subQueries.length > 0 && subQueries.every((q) => q.tenantScope === "untenanted")
				? "untenanted"
				: "cross-tenant"

	const parenthesize = currentDialect().clauses.parenthesizeUnionBranches
	let sql = subQueries.map((q) => currentDialect().clauses.wrapUnionBranches === true
		? `SELECT * FROM (\n${q.sql}\n) AS ${quoteIdent("__union_branch")}`
		: parenthesize ? `(\n${q.sql}\n)` : q.sql).join("\nUNION ALL\n")

	// Wrap in outer SELECT if ordering/pagination is needed
	const hasOuter =
		state.outerOrderBySpecs.length > 0 || state.outerLimitValue != null || state.outerOffsetValue != null

	if (hasOuter) {
		sql = `SELECT * FROM (\n${sql}\n)${currentDialect().clauses.derivedTableAlias ? ` AS ${quoteIdent("__union")}` : ""}`
		if (state.outerOrderBySpecs.length > 0) {
			const orderKeys = currentDialect().unionNumberOrderKeys
			const clause = orderByClause(state.outerOrderBySpecs).map((rendered, i) => {
				const [column, direction] = state.outerOrderBySpecs[i]!
				return orderKeys !== undefined && mixedNumbers.has(column)
					? orderKeys(quoteAlias(column)).map((key) => `${key} ${direction.toUpperCase()}`).join(", ")
					: rendered
			})
			sql += `\nORDER BY ${clause.join(", ")}`
		}
		if (state.outerLimitValue != null) {
			sql += `\nLIMIT ${compileSqlFragment(rowCount("limit", state.outerLimitValue)!)}`
		} else if (state.outerOffsetValue != null && currentDialect().clauses.limitForOffset !== undefined) {
			sql += `\nLIMIT ${currentDialect().clauses.limitForOffset}`
		}
		if (state.outerOffsetValue != null) {
			sql += `\nOFFSET ${compileSqlFragment(rowCount("offset", state.outerOffsetValue)!)}`
		}
	}

	const format = formatClause(state.formatValue)
	if (format) {
		sql += `\nFORMAT ${format}`
	}

	let parameters: ReadonlyArray<unknown> = []
	let sensitiveParameters: ReadonlyArray<number> = []
	if (!deferParams && options?.nested !== true) {
		const rendered = renderParams(sql, params, currentDialect())
		sql = rendered.sql
		parameters = rendered.parameters
		sensitiveParameters = rendered.sensitiveParameters
	}

	// A union decodes as its branches do — but not as its FIRST branch does.
	// The branches share an Output *shape*, not a column type: ClickHouse widens
	// across them, so a column that is `String` in one branch and nullable in
	// another resolves to `Nullable(String)` for the whole union. Deriving from
	// branch 0 alone produced a schema that rejected rows the query can really
	// return.
	const exprs = unionExprsOf(state.queries)
	const derived = exprs === undefined ? undefined : deriveRowSchema(exprs)
	const derivedSchema = derived && "schema" in derived ? derived.schema : undefined

	return withTenantBound(
		makeCompiledQuery<Output, undefined>(
			sql,
			parameters,
			tenantScope,
			options?.rowSchema !== undefined ? "declared" : derivedSchema ? "derived" : "none",
			() => options?.rowSchema ?? (derivedSchema as CompiledQueryRowSchema<Output> | undefined),
			undefined,
			derived && "untyped" in derived ? derived.untyped : [],
			undefined,
			options?.rowSchema === undefined
				? undefined
				: compareRowSchemas(options.rowSchema, derivedSchema),
			currentDialect().name,
			"select",
			undefined,
			state.crossTenant === true,
			undefined,
			sensitiveParameters,
		),
		tenantScope === "single-tenant" ? [...bounds][0] : undefined,
	)
}

/**
 * Substitute every `__PARAM_<kind>_<name>__` placeholder, the way the dialect
 * sends params: as literals written into the SQL, or as bind placeholders whose
 * encoded values come back in `parameters`.
 *
 * Params are resolved here rather than handed to the driver unchecked, so a
 * value that never arrives, or arrives as the wrong type, would otherwise
 * become part of the SQL text: a missing param used to ship the placeholder
 * itself to the server, and a `Date` handed to a dateTime param used to
 * stringify as `Thu Jan 01 2026 …`. Both are compile-time failures, whichever
 * way the dialect sends values.
 *
 * Params the query doesn't mention are ignored — one bag of params is commonly
 * shared across a family of queries.
 */
interface RenderedParams {
	readonly sql: string
	readonly parameters: ReadonlyArray<unknown>
	readonly sensitiveParameters: ReadonlyArray<number>
}

function renderParams(
	sql: string,
	params: Record<string, unknown>,
	dialect: Dialect,
	/** What the text before `sql` bound already: `sql`'s values number on from there. */
	before?: Omit<RenderedParams, "sql">,
): RenderedParams {
	const missing: Array<string> = []
	const parameters: Array<unknown> = before === undefined ? [] : [...before.parameters]
	const sensitiveParameters: Array<number> = before === undefined ? [] : [...before.sensitiveParameters]
	// Keyed by kind and name: `dateTime` and `dateTimeSeconds` read one value
	// and encode it differently, so they are two bound values, not one.
	const bound = new Map<string, string>()
	const style = dialect.params

	const resolved = sql.replace(PARAM_PLACEHOLDER_PATTERN, (placeholder, kind: string, name: string) => {
		const literal = boundLiterals.get()?.get(name)
		if (!(name in params) && literal === undefined) {
			missing.push(name)
			return placeholder
		}
		const value = literal !== undefined ? literal.wire : encodeParam(dialect, kind as ParamKind, name, params[name])
		if (style._tag === "inline") return checkedLiteral(dialect, value, paramContext(kind, name))

		if (style.nulInText === false && typeof value === "string" && value.includes("\0")) {
			return fail(new QueryBuilderError({
				code: "InvalidLiteral",
				message: `compile: ${paramContext(kind, name)} contains U+0000, which ${dialect.name} drivers end text at; the value would arrive cut short`,
			}), "NULL")
		}
		const key = `${kind}\0${name}`
		const existing = style.reuse ? bound.get(key) : undefined
		if (existing !== undefined) return existing
		if (sensitiveLiterals.get()?.has(name) === true || (literal === undefined && isSensitive(params[name]))) {
			sensitiveParameters.push(parameters.length)
		}
		parameters.push(value)
		const marker = style.placeholder(parameters.length, kind)
		bound.set(key, marker)
		return marker
	})

	if (style._tag === "bind" && style.maxParameters !== undefined && parameters.length > style.maxParameters) {
		return fail(new QueryBuilderError({
			code: "InvalidArguments",
			message: `compile: the statement binds ${parameters.length} values, over the ${style.maxParameters} ${dialect.name} allows in one statement; send fewer rows per statement`,
		}), { sql: "", parameters: [], sensitiveParameters: [] })
	}

	if (missing.length > 0) {
		return fail(new QueryBuilderError({
			code: "UnresolvedParam",
			message: `compile: no value given for param${missing.length > 1 ? "s" : ""} ${missing
				.map((n) => `'${n}'`)
				.join(", ")}`,
		}), { sql: "", parameters: [], sensitiveParameters: [] })
	}

	// Nothing placeholder-shaped may survive a resolved compile. The loop above
	// only reports the names it recognised, so a marker naming a kind the pattern
	// matches but `paramSchema` cannot resolve — or one a value smuggled past the
	// escaper — would otherwise reach the warehouse as query text.
	if (resolved.includes(PARAM_MARKER_PREFIX)) {
		return fail(new QueryBuilderError({
			code: "UnresolvedParam",
			message: "compile: unresolved param placeholder remains in the compiled SQL",
		}), { sql: "", parameters: [], sensitiveParameters: [] })
	}

	return { sql: resolved, parameters, sensitiveParameters }
}

/**
 * A fragment with its params written in as ClickHouse literals.
 *
 * Only for tenant bounds, which are compared with each other as text and never
 * sent anywhere, so they render the same whatever the query's dialect.
 */
const inlineParams = (sql: string, params: Record<string, unknown>): string =>
	renderParams(sql, params, clickhouseDialect).sql

const paramContext = (kind: string, name: string): string => `param '${name}' (${kind})`

/**
 * A param value encoded to its wire form, through its declared type's codec.
 *
 * The same schema that decodes a column of that type runs backwards here, so
 * the two directions cannot drift: a `DateTime` param and a `DateTime` column
 * agree on the literal by construction, not by two functions being kept in sync.
 */
function encodeParam(dialect: Dialect, kind: ParamKind, name: string, value: unknown): unknown {
	const schema = dialect.paramCodecs?.[kind] ?? paramSchema(kind)
	if (schema === undefined) {
		// Only reachable from a hand-written placeholder naming a kind nothing
		// declared: `param.of` registers its type before it can reach any SQL —
		// which is why it is a defect and not a failure a caller could report.
		return fail(new QueryBuilderDefect({
			message: `compile: param '${name}' has an unknown type '${kind}'`,
		}), "")
	}
	return encodeValue(schema, value, paramContext(kind, name))
}

// INSERT

/**
 * The column type an insert's literal values are bound as. The value is
 * encoded through its own column's codec first (so a failure names the row and
 * column), and this passes the wire value on unchanged: ClickHouse writes it as
 * a literal, Postgres binds it. A Postgres placeholder in `VALUES` needs no
 * cast: the server coerces it to the target column.
 */
const insertWireValue = custom("insert value", Schema.Unknown)

/** Prefix of the params an insert's literal values become. */
const VALUE_PARAM = "$$v"

/** Prefix of the params a compared value becomes on a dialect that binds. */
const LITERAL_PARAM = "$$l"

/** The values bound by the enclosing compile, by param name; see `withBoundLiterals`. */
const boundLiterals = fiberLocal(
	Context.Reference<Map<string, { readonly wire: unknown }> | undefined>("@maple-dev/effect-orm/internal/BoundLiterals", {
		defaultValue: () => undefined,
	}),
)

/** The params of the enclosing compile whose values were given as `Redacted`. */
const sensitiveLiterals = fiberLocal(
	Context.Reference<Set<string> | undefined>("@maple-dev/effect-orm/internal/SensitiveLiterals", {
		defaultValue: () => undefined,
	}),
)

/**
 * Run a compile with its literal values bound, on a dialect that binds params:
 * each value becomes a param of its own, the same value the same param, so the
 * statement text carries no values and renders the same way every time it is
 * rendered. A nested compile shares the outer one's values.
 */
function withBoundLiterals<A>(dialect: Dialect, body: () => A): A {
	if (dialect.params._tag !== "bind" || activeLiteralBinder() !== undefined) return body()
	const values = new Map<string, { readonly wire: unknown }>()
	const names = new Map<string, string>()
	return boundLiterals.with(values, () =>
		sensitiveLiterals.with(new Set(), () =>
			withLiteralBinder((wire, sensitive) => {
				const key = `${typeof wire}\0${JSON.stringify(wire)}`
				let name = names.get(key)
				if (name === undefined) {
					name = `${LITERAL_PARAM}${names.size}`
					names.set(key, name)
					values.set(name, { wire })
				}
				// One value given both ways is one param: it is sensitive.
				if (sensitive === true) sensitiveLiterals.get()?.add(name)
				return compileSqlFragment(param.of(insertWireValue, name).toFragment())
			}, body),
		),
	)
}

const EMPTY_ROW = Schema.Struct({}) as unknown as CompiledQueryRowSchema<never>

/**
 * The ON CONFLICT clause, or `""` without one. `$` in SET and WHERE is the
 * existing row, qualified with the table name: an unqualified column there
 * would be ambiguous with `excluded`.
 */
const onConflictClause = (
	insert: CHInsert<any, any, any, any>,
	cell: (column: string, value: unknown, context: string) => string,
	wrote: (column: string, value: unknown, sql: string) => void,
	checked: (predicates: ReadonlyArray<TenantPredicate>) => void,
	/** The columns the INSERT writes, which `excludedAll` sets. */
	columns: ReadonlyArray<string>,
	/** A proposed-row column no row writes, read by `onDuplicateKeyUpdate`: the insert adds it with DEFAULT cells. */
	unwritten: (column: string) => void = () => {},
): string => {
	const { table, conflict } = insert._state
	if (conflict === undefined) return ""
	const where = `insertInto(${table.name})`
	if (conflict.action === "duplicateKeyUpdate" || conflict.action === "duplicateKeyNothing") {
		return onDuplicateKeyClause(insert, conflict, cell, wrote, columns, unwritten)
	}
	const dialect = currentDialect()
	if (dialect.clauses.onConflict !== true) {
		return fail(new QueryBuilderDefect({
			message: `${where}: onConflict has no meaning for the ${dialect.name} dialect, which has no ON CONFLICT clause${
				dialect.clauses.onDuplicateKey === undefined ? "" : conflict.action === "nothing" ? "; use onDuplicateKeyDoNothing" : "; use onDuplicateKeyUpdate"
			}`,
		}), "")
	}

	let target = ""
	if (conflict.target !== undefined) {
		if ("constraint" in conflict.target) {
			if (dialect.clauses.onConflictConstraint === false) {
				return fail(new QueryBuilderDefect({ message: `${where}: ${dialect.name} has no ON CONSTRAINT conflict target; name its columns instead` }), "")
			}
			if (conflict.targetWhere !== undefined) {
				return fail(new QueryBuilderDefect({ message: `${where}: targetWhere needs a column target, not a constraint` }), "")
			}
			target = ` ON CONSTRAINT ${quoteIdent(conflict.target.constraint)}`
		} else {
			const targetColumns = conflict.target
			if (targetColumns.length === 0 || targetColumns.some((column) => !Object.hasOwn(table.columns, column))) {
				return fail(new QueryBuilderDefect({ message: `${where}: the conflict target must name columns of the table` }), "")
			}
			const predicate = conflict.targetWhere?.(createColumnAccessor(table.columns))
			// Inline, never bound: Postgres infers the partial unique index from this predicate's text.
			const predicateSql = predicate === undefined ? undefined : withLiteralBinder(undefined, () => compileSqlFragment(predicate.toFragment()))
			target = ` (${targetColumns.map((column) => quoteIdent(columnSqlName(table.columns, column))).join(", ")})${
				predicateSql === undefined ? "" : ` WHERE ${predicateSql}`
			}`
		}
	} else if (conflict.targetWhere !== undefined) {
		return fail(new QueryBuilderDefect({ message: `${where}: targetWhere needs a target` }), "")
	}
	if (conflict.action === "nothing") return `\nON CONFLICT${target} DO NOTHING`

	const existing = createQualifiedColumnAccessor(table.name, table.tenantColumn, table.columns)
	const excluded = proposedRowAccessor(table)
	const set =
		typeof conflict.set === "function"
			? conflict.set(existing, excluded)
			: isExcludedSet(conflict.set)
				? excludedSetRecord(table, conflict.set, excluded, columns, targetColumnsOf(conflict.target), where)
				: conflict.set
	// `col = excluded.col` writes the value the rows already gave the column, so
	// it adds nothing to the tenant evidence the rows hold.
	const fromProposedRow = (column: string, value: unknown, sql: string) => {
		if (value !== excluded[column]) wrote(column, value, sql)
	}
	const assignments = setAssignments(table, set as Record<string, unknown>, cell, fromProposedRow, where, "onConflictDoUpdate")
	const condition = conflict.where?.(existing, excluded)
	checked(condition === undefined ? [] : tenantPredicatesOf(condition))
	return `\nON CONFLICT${target} DO UPDATE SET ${assignments.join(", ")}${
		condition === undefined ? "" : ` WHERE ${compileSqlFragment(condition.toFragment())}`
	}`
}

/** The name the proposed row goes by: Postgres's and SQLite's own, and MySQL's row alias. */
const PROPOSED_ROW = "excluded"

/**
 * The row proposed for insertion, as `onConflictDoUpdate`'s and
 * `onDuplicateKeyUpdate`'s SET read it. Postgres, SQLite and MySQL write
 * `excluded.col`; MariaDB reads it as `VALUES(col)`. The callback form and
 * `excluded` / `excludedAll` all go through this accessor.
 */
const proposedRowAccessor = (table: Table<string, ColumnDefs>, style: "qualified" | "valuesFunction" = "qualified"): ColumnAccessor<any, any> =>
	style === "qualified" ? createQualifiedColumnAccessor(PROPOSED_ROW, table.tenantColumn, table.columns) : valuesFunctionAccessor(table.columns)

/**
 * MariaDB's proposed row: `VALUES(col)` for each column, typed as the column,
 * so the callback form can compute with it.
 */
const valuesFunctionAccessor = (columns: ColumnDefs): ColumnAccessor<any, any> => {
	const cache = new Map<string, Expr<unknown>>()
	return new Proxy<ColumnAccessor<any, any>>({} as ColumnAccessor<any, any>, {
		get: (_target, prop) => {
			if (typeof prop !== "string" || !Object.hasOwn(columns, prop)) return undefined
			let expr = cache.get(prop)
			if (expr === undefined) {
				const column = makeColumnRef(prop, undefined, undefined, columns[prop])
				expr = makeExpr(known(() => `VALUES(${compileSqlFragment(column.toFragment())})`), columns[prop]!.schema)
				cache.set(prop, expr)
			}
			return expr
		},
	})
}

/** A column target's columns, which are equal in the existing and proposed rows. */
const targetColumnsOf = (target: ConflictTarget<any> | undefined): ReadonlyArray<string> =>
	target !== undefined && !("constraint" in target) ? target : []

/**
 * The keys of the table's declared primary key, read from its DDL (a
 * `MySQL.table` with `primaryKey`); none for an external table.
 */
const primaryKeyColumnsOf = (table: Table<string, ColumnDefs>): ReadonlyArray<string> => {
	const ddl = (table as { readonly ddl?: { readonly table?: { readonly primaryKey?: { readonly columns: ReadonlyArray<string> } | null } } }).ddl
	const declared = ddl?.table?.primaryKey?.columns
	if (declared === undefined) return []
	return Object.keys(table.columns).filter((column) => declared.includes(columnSqlName(table.columns, column)))
}

/**
 * The proposed row, reporting each column it is read for that no row writes.
 * The insert adds those to its column list with a DEFAULT cell in every row,
 * so the proposed row holds the column's default, as Postgres's `excluded`
 * does: MySQL's row alias would have no such column (a server error), and
 * MariaDB's `VALUES(col)` of one is NULL. A name that is not a column is
 * `undefined` on both dialects.
 */
const proposedRowReads = (
	accessor: ColumnAccessor<any, any>,
	table: Table<string, ColumnDefs>,
	written: ReadonlyArray<string>,
	unwritten: (column: string) => void,
): ColumnAccessor<any, any> =>
	new Proxy(accessor, {
		get: (target, prop, receiver) => {
			if (typeof prop !== "string") return Reflect.get(target, prop, receiver)
			if (!Object.hasOwn(table.columns, prop)) return undefined
			if (!written.includes(prop)) unwritten(prop)
			return Reflect.get(target, prop, receiver)
		},
	})

/**
 * MySQL's and MariaDB's `ON DUPLICATE KEY UPDATE`. MySQL names the VALUES rows
 * with a row alias (8.0.19+; it deprecates `VALUES(col)`); MariaDB has no row
 * alias and reads `VALUES(col)`. `$` is the existing row, qualified with the
 * table name. `excludedAll` leaves out the declared primary key and the tenant
 * column: the conflict may have been on another unique key, where copying the
 * proposed row's key would change the existing row's key, and its tenant would
 * move another tenant's row into this one. Without a declared key, a bare
 * `excludedAll()` is refused rather than copying a key it cannot see.
 */
const onDuplicateKeyClause = (
	insert: CHInsert<any, any, any, any>,
	conflict: Extract<ConflictClause, { readonly action: "duplicateKeyUpdate" | "duplicateKeyNothing" }>,
	cell: (column: string, value: unknown, context: string) => string,
	wrote: (column: string, value: unknown, sql: string) => void,
	columns: ReadonlyArray<string>,
	unwritten: (column: string) => void,
): string => {
	const { table } = insert._state
	const where = `insertInto(${table.name})`
	const dialect = currentDialect()
	const style = dialect.clauses.onDuplicateKey
	const method = conflict.action === "duplicateKeyNothing" ? "onDuplicateKeyDoNothing" : "onDuplicateKeyUpdate"
	if (style === undefined) {
		return fail(new QueryBuilderDefect({
			message: `${where}: ${method} has no meaning for the ${dialect.name} dialect, which has no ON DUPLICATE KEY UPDATE clause${
				dialect.clauses.onConflict !== true ? "" : conflict.action === "duplicateKeyNothing" ? "; use onConflictDoNothing" : "; use onConflictDoUpdate"
			}`,
		}), "")
	}
	if (insert._state.selectQuery !== undefined) {
		return fail(new QueryBuilderDefect({ message: `${where}: ${method} takes values() rows, not select()` }), "")
	}
	const existing = createQualifiedColumnAccessor(table.name, table.tenantColumn, table.columns)
	if (conflict.action === "duplicateKeyNothing") {
		// An update that changes nothing: MySQL leaves the row, and its ON UPDATE
		// columns, as they are. It is still an UPDATE of the matched row, so a
		// BEFORE UPDATE trigger runs, and whatever it sets is written.
		const first = columns[0]!
		return `\nON DUPLICATE KEY UPDATE ${quoteIdent(columnSqlName(table.columns, first))} = ${compileSqlFragment(existing[first]!.toFragment())}`
	}
	// MySQL compares table aliases without case on some platforms.
	if (style === "rowAlias" && table.name.split(".").at(-1)?.toLowerCase() === PROPOSED_ROW) {
		return fail(new QueryBuilderDefect({
			message: `${where}: onDuplicateKeyUpdate names the proposed row ${PROPOSED_ROW}, which is also this table's name`,
		}), "")
	}
	const excluded = proposedRowReads(proposedRowAccessor(table, style === "rowAlias" ? "qualified" : "valuesFunction"), table, columns, unwritten)
	const primaryKey = primaryKeyColumnsOf(table)
	if (isExcludedSet(conflict.set) && conflict.set._tag === "ExcludedAll" && conflict.set.except.length === 0 && primaryKey.length === 0) {
		return fail(new QueryBuilderDefect({
			message: `${where}: excludedAll() in onDuplicateKeyUpdate would copy the proposed row's key over the existing row's, and this table declares no primaryKey to leave out; name the key in except: excludedAll(["id"])`,
		}), "")
	}
	const skipped = table.tenantColumn === undefined ? primaryKey : [...primaryKey, table.tenantColumn]
	const set =
		typeof conflict.set === "function"
			? conflict.set(existing, excluded)
			: isExcludedSet(conflict.set)
				? excludedSetRecord(table, conflict.set, excluded, columns, skipped, where)
				: conflict.set
	const assignments = setAssignments(table, set as Record<string, unknown>, cell, wrote, where, "onDuplicateKeyUpdate")
	return `${style === "rowAlias" ? ` AS ${quoteIdent(PROPOSED_ROW)}` : ""}\nON DUPLICATE KEY UPDATE ${assignments.join(", ")}`
}

/**
 * The SET record of `excluded(columns)` / `excludedAll(except)`. A column
 * name that is not a column maps to `null`, so `setAssignments` reports it.
 */
const excludedSetRecord = (
	table: Table<string, ColumnDefs>,
	set: ExcludedSet,
	excluded: Record<string, unknown>,
	written: ReadonlyArray<string>,
	/** Columns `excludedAll` leaves out besides its exceptions. */
	skipped: ReadonlyArray<string>,
	where: string,
): Record<string, unknown> => {
	// Checked here, not in setAssignments: a mistyped exception would otherwise widen the SET.
	const unknown = set._tag === "ExcludedAll" ? set.except.find((column) => !Object.hasOwn(table.columns, column)) : undefined
	if (unknown !== undefined) {
		return fail(new QueryBuilderError({
			code: "InvalidArguments",
			message: `${where}: excludedAll excepts ${JSON.stringify(unknown)}, which is not a column of the table`,
		}), {})
	}
	const columns = set._tag === "ExcludedColumns" ? set.columns : allButSkipped(written, [...set.except, ...skipped])
	return Object.fromEntries(
		columns.map((column) => [column, Object.hasOwn(table.columns, column) ? excluded[column] : null]),
	)
}

/** `excludedAll`'s columns: those the insert writes, but the skipped ones. */
const allButSkipped = (written: ReadonlyArray<string>, skipped: ReadonlyArray<string>): ReadonlyArray<string> => {
	const skip = new Set<string>(skipped)
	return written.filter((column) => !skip.has(column))
}

/** The RETURNING clause and its row schema, or none without `returning`. */
const returningOf = (
	table: Table<string, ColumnDefs>,
	returningFn: (($: any) => Record<string, Expr<any>>) | undefined,
	where: string,
) => {
	if (returningFn === undefined) return undefined
	const dialect = currentDialect()
	if (dialect.clauses.returning !== true) {
		return fail(new QueryBuilderDefect({
			message: `${where}: returning() has no meaning for the ${dialect.name} dialect, which has no RETURNING clause`,
		}), undefined)
	}
	const exprs = returningFn(createColumnAccessor(table.columns))
	const aliases = Object.keys(exprs)
	if (aliases.length === 0) {
		return fail(new QueryBuilderDefect({ message: `${where}: returning() needs at least one column` }), undefined)
	}
	const sql = `\nRETURNING ${aliases.map((alias) => compileSqlFragment(aliased(exprs[alias]!, alias))).join(", ")}`
	return { exprs, aliases, sql, derived: deriveRowSchema(exprs) }
}

/** A write's compiled query, with the row schema its RETURNING list derives. */
const writeCompiledQuery = (
	rendered: RenderedParams,
	kind: "insert" | "update" | "delete",
	tenantScope: TenantScope,
	tenantBound: string | undefined,
	returning: ReturnType<typeof returningOf>,
	crossTenant: boolean | undefined,
	collection: string,
): CompiledQuery<any, undefined> => {
	const returnedSchema = returning !== undefined && "schema" in returning.derived ? returning.derived.schema : undefined
	return withTenantBound(
		makeCompiledQuery<any, undefined>(
			rendered.sql,
			rendered.parameters,
			crossTenant === true ? "cross-tenant" : tenantScope,
			returning === undefined || returnedSchema !== undefined ? "derived" : "none",
			() => (returning === undefined ? EMPTY_ROW : returnedSchema),
			undefined,
			returning !== undefined && "untyped" in returning.derived ? returning.derived.untyped : [],
			undefined,
			undefined,
			currentDialect().name,
			kind,
			returning?.aliases,
			crossTenant === true,
			collection,
			rendered.sensitiveParameters,
		),
		crossTenant === true ? undefined : tenantBound,
	)
}

/**
 * Literal values of a write as params of their column's type: encoded by the
 * column's codec (so a failure names the column), then sent the way the
 * dialect sends params. `values` is the params bag to render with.
 */
const valueCells = (table: Table<string, ColumnDefs>, params: Record<string, unknown>, where: string) => {
	const values: Record<string, unknown> = { ...params }
	const dialect = currentDialect()
	// ClickHouse gets values as SQL text. Written here, a cell skips the
	// placeholder and the map entry a param needs: most of a large insert's time.
	const written = dialect.params._tag === "inline" && dialect.literal === sqlLiteral
	const encoders = new Map<string, ReturnType<typeof valueEncoder>>()
	const encoderOf = (column: string): ReturnType<typeof valueEncoder> => {
		let encode = encoders.get(column)
		if (encode === undefined) encoders.set(column, (encode = valueEncoder(table.columns[column]!.literalSchema)))
		return encode
	}
	let next = 0
	const cell = (column: string, value: unknown, context: string): string => {
		if (value === undefined) return dialect.clauses.defaultInValues === false
			? fail(new QueryBuilderDefect({ message: `${where}: ${dialect.name} has no per-cell DEFAULT in VALUES; group rows by their present columns` }), "NULL")
			: "DEFAULT"
		if (isExprLike(value)) return compileSqlFragment(value.toFragment())
		const place = () => `${where}: ${context}, column ${column}`
		const wire = encoderOf(column)(value, place)
		if (written) {
			// Text and safe integers, most cells, always have a literal; only the rest need the place in a message.
			return checkedLiteral(dialect, wire, typeof wire === "string" || Number.isSafeInteger(wire) ? "" : place())
		}
		let name = `${VALUE_PARAM}${next++}`
		while (Object.hasOwn(params, name)) name = `${VALUE_PARAM}${next++}`
		values[name] = wire
		if (isSensitive(value)) sensitiveLiterals.get()?.add(name)
		return compileSqlFragment(param.of(insertWireValue, name).toFragment())
	}
	return { values, cell, encoderOf }
}

const INSERT_VALUE_KIND = (param.of(insertWireValue, "v") as unknown as { readonly _paramKind: string })._paramKind

/**
 * A VALUES list with its values bound in place: the text and parameters that
 * `cell` and `renderParams` give, without a param and a placeholder per value,
 * which is most of a large insert's time. The list must be the first text of
 * its statement that binds anything. `undefined` when a value needs the other
 * way: an expression, or text the driver would cut short.
 */
const bindRows = (
	rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
	columns: ReadonlyArray<string>,
	{ cell, encoderOf }: Pick<ReturnType<typeof valueCells>, "cell" | "encoderOf">,
	where: string,
	wrote: (column: string, value: unknown, wire: unknown) => void,
): RenderedParams | undefined => {
	const style = currentDialect().params
	if (style._tag !== "bind") return undefined
	const parameters: Array<unknown> = []
	const sensitiveParameters: Array<number> = []
	const encoders = columns.map(encoderOf)
	const tuples: Array<string> = []
	for (let index = 0; index < rows.length; index++) {
		const row = rows[index]!
		let tuple = ""
		for (let i = 0; i < columns.length; i++) {
			const column = columns[i]!
			const value = row[column]
			if (i > 0) tuple += ", "
			if (value === undefined) {
				tuple += cell(column, value, `row ${index}`)
				wrote(column, value, undefined)
				continue
			}
			if (isExprLike(value)) return undefined
			const wire = encoders[i]!(value, () => `${where}: row ${index}, column ${column}`)
			if (style.nulInText === false && typeof wire === "string" && wire.includes("\0")) return undefined
			if (isSensitive(value)) sensitiveParameters.push(parameters.length)
			parameters.push(wire)
			tuple += style.placeholder(parameters.length, INSERT_VALUE_KIND)
			wrote(column, value, wire)
		}
		tuples.push(`(${tuple})`)
	}
	return { sql: `VALUES ${tuples.join(", ")}`, parameters, sensitiveParameters }
}

/**
 * The subquery compiler a write's expressions render under, recording what
 * each subquery reads: a write that reads another tenant's rows through a
 * subquery is cross-tenant, as a query that does is. A string subquery could
 * read anything.
 */
const recordingSubqueries = (values: Record<string, unknown>, reads: Array<TenantSource>) =>
	(subquery: Parameters<Parameters<typeof withSubqueryCompiler>[0]>[0]): string => {
		if (typeof subquery === "string") {
			reads.push({ scope: "cross-tenant" })
			return subquery
		}
		const compiled = compileInner(subquery, values, { skipFormat: true, nested: true })
		reads.push({ scope: compiled.tenantScope, bound: tenantBoundOf(compiled) })
		return compiled.sql
	}

/** A write's own scope combined with what its subqueries read. */
const withReads = (
	own: { readonly scope: TenantScope; readonly bound: string | undefined },
	reads: ReadonlyArray<TenantSource>,
): { readonly scope: TenantScope; readonly bound: string | undefined } => {
	if (reads.length === 0) return own
	const derived = deriveTenantScope([{ scope: own.scope, bound: own.bound }, ...reads], [], (value) =>
		compileSqlFragment(value),
	)
	return { scope: derived.scope, bound: derived.scope === "single-tenant" ? derived.bound : undefined }
}

/** `column = value, ...` for a SET record, which may come from data, so a bad key is a failure. */
const setAssignments = (
	table: Table<string, ColumnDefs>,
	set: Record<string, unknown>,
	cell: (column: string, value: unknown, context: string) => string,
	wrote: (column: string, value: unknown, sql: string) => void,
	where: string,
	context: string,
): ReadonlyArray<string> => {
	const computed = new Set<string>(table.computed ?? [])
	const assignments = Object.entries(set).flatMap(([column, value]) => {
		if (value === undefined) return []
		if (!Object.hasOwn(table.columns, column) || computed.has(column)) {
			return fail(new QueryBuilderError({
				code: "InvalidArguments",
				message: `${where}: ${context} sets ${JSON.stringify(column)}, which is not an insertable column of the table`,
			}),[])
		}
		const sql = cell(column, value, `${context} set`)
		wrote(column, value, sql)
		return [`${quoteIdent(columnSqlName(table.columns, column))} = ${sql}`]
	})
	if (assignments.length === 0) {
		return fail(new QueryBuilderError({ code: "InvalidArguments", message: `${where}: ${context} sets no columns` }),[])
	}
	return assignments
}

/**
 * The column list and SQL of an `INSERT ... SELECT` source. The selected
 * aliases name the columns, in select order, which is also the order the
 * SELECT writes them in, so positional and named matching agree.
 */
const insertSelectSource = (
	insert: CHInsert<any, any, any, any>,
	query: CHQuery<any, any, any, any> | CHUnionQuery<any>,
	values: Record<string, unknown>,
) => {
	const { table } = insert._state
	const isUnion = "_tag" in query && query._tag === "CHUnionQuery"
	const exprs = selectExprsOf(isUnion ? (query as CHUnionQuery<any>)._state.queries[0]! : (query as CHQuery<any, any, any, any>)) ?? {}
	const columns = Object.keys(exprs)
	const computed = new Set<string>(table.computed ?? [])
	// The query is written in source, so a column the table cannot take is a
	// defect, as the type error on `select` says.
	for (const column of columns) {
		if (!Object.hasOwn(table.columns, column) || computed.has(column)) {
			fail(new QueryBuilderDefect({
				message: `insertInto(${table.name}): the query selects ${JSON.stringify(column)}, which is not an insertable column of the table`,
			}), undefined)
		}
	}
	// No row exists before the SELECT runs, so a client default cannot fill a
	// column the query leaves out; it would be NULL or the database default.
	const unselected = Object.keys(table.clientDefaults?.insert ?? {}).filter((column) => !columns.includes(column))
	if (unselected.length > 0) {
		fail(new QueryBuilderDefect({
			message: `insertInto(${table.name}): the query does not select ${unselected.join(", ")}, which ${unselected.length === 1 ? "has" : "have"} a client default (defaultFn / onUpdate) that INSERT ... SELECT cannot run; select the column`,
		}), undefined)
	}
	const omitted = (table.undefinedDefaults ?? []).filter((column) => !columns.includes(column))
	if (omitted.length > 0) {
		fail(new QueryBuilderDefect({ message: undefinedDefaultsMessage(`insertInto(${table.name})`, omitted) }), undefined)
	}
	const inner = isUnion
		? compileUnionInner(query as CHUnionQuery<any>, values, { nested: true })
		: compileInner(query as CHQuery<any, any, any, any>, values, { skipFormat: true, nested: true })
	const sql = isUnion && currentDialect().clauses.format ? splitTerminalClauses(inner.sql).body : inner.sql
	return { columns, exprs, inner, sql }
}

/** `SETTINGS a = 1, b = 'x'`, or `""` without settings. */
const writeSettingsClause = (
	table: Table<string, ColumnDefs>,
	settings: Readonly<Record<string, unknown>> | undefined,
	where: string,
): string => {
	const entries = Object.entries(settings ?? {})
	if (entries.length === 0) return ""
	const dialect = currentDialect()
	if (dialect.clauses.writeSettings !== true) {
		return fail(new QueryBuilderDefect({
			message: `${where}: settings() has no meaning for the ${dialect.name} dialect, which has no SETTINGS on writes`,
		}), "")
	}
	return ` SETTINGS ${entries
		.map(([name, value]) => {
			if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
				return fail(new QueryBuilderDefect({ message: `${where}: ${JSON.stringify(name)} is not a setting name` }), "")
			}
			return `${name} = ${checkedLiteral(dialect, value, `setting ${name}`)}`
		})
		.join(", ")}`
}

/**
 * An INSERT ... VALUES or INSERT ... SELECT. For VALUES, columns are written in
 * table order, so two rows with their keys in different orders cannot swap
 * values, and a column some rows leave out is `DEFAULT` in those rows, which
 * both dialects accept.
 */
function compileInsert(insert: CHInsert<any, any, any, any>, params: Record<string, unknown>): CompiledQuery<any, undefined> {
	const { table, rows, selectQuery } = insert._state
	const where = `insertInto(${table.name})`
	if (rows === undefined && selectQuery === undefined) {
		return fail(new QueryBuilderDefect({ message: `${where}: values() or select() is required` }),failedQuery<any, undefined>())
	}
	const unfilled = rows?.flatMap((row, index) => missingClientDefaults(table.clientDefaults?.insert, row).map((column) => `${column} in row ${index}`))
	if (unfilled !== undefined && unfilled.length > 0) {
		return fail(new QueryBuilderDefect({ message: clientDefaultsMessage(where, "insert", unfilled) }), failedQuery<any, undefined>())
	}
	const undefinedDefaults = table.undefinedDefaults
	if (rows !== undefined && undefinedDefaults !== undefined) {
		const omitted = rows.flatMap((row, index) =>
			undefinedDefaults.filter((column) => row[column] === undefined).map((column) => `${column} in row ${index}`),
		)
		if (omitted.length > 0) return fail(new QueryBuilderDefect({ message: undefinedDefaultsMessage(where, omitted) }), failedQuery<any, undefined>())
	}
	const dialect = currentDialect()
	const writer = valueCells(table, params, where)
	const { values, cell } = writer

	// Every inserted row and any SET of its tenant must pin the same value.
	// An upsert must also prove the tenant of the existing conflict row below.
	const tenant = table.tenantColumn
	const bounds = new Set<string>()
	let pinned = tenant !== undefined
	let lastPinned: string | undefined
	const pin = (value: unknown, sql: string): void => {
		if (!pinned) return
		if (value === undefined || value === null || (isExprLike(value) && !("_paramName" in value))) pinned = false
		else if (sql !== lastPinned) {
			lastPinned = sql
			bounds.add(inlineParams(sql, values))
		}
	}

	const head = (columns: ReadonlyArray<string>): string =>
		`INSERT INTO ${quoteTable(table.name)} (${columns.map((column) => quoteIdent(columnSqlName(table.columns, column))).join(", ")})${writeSettingsClause(table, insert._state.settings, where)}\n`
	/** The VALUES list, when its values are bound already. */
	let boundRows: RenderedParams | undefined

	const reads: Array<TenantSource> = []
	let readBound: string | undefined
	let conflictPredicates: ReadonlyArray<TenantPredicate> = []
	const [columns, source, conflictSql, readScope] = withSubqueryCompiler(
		recordingSubqueries(values, reads),
		() => {
			let columns: ReadonlyArray<string>
			let source: string
			// What the statement reads, besides what it writes: an INSERT ... SELECT
			// into any table reads with the SELECT's scope.
			let readScope: TenantScope | undefined
			let conflictSql: string
			const wroteSet = (column: string, value: unknown, sql: string) => {
				if (column === tenant) pin(value, sql)
			}
			const checkedConflict = (predicates: ReadonlyArray<TenantPredicate>) => {
				conflictPredicates = predicates
			}
			if (rows !== undefined) {
				const written = valuesColumns(table, rows)
				// The conflict clause first: its SET may read a proposed-row column no
				// row writes, which joins the column list with a DEFAULT cell in every
				// row. Positional params follow the SQL text, so the order is free.
				const unwritten = new Set<string>()
				conflictSql = onConflictClause(insert, cell, wroteSet, checkedConflict, written, (column) => unwritten.add(column))
				columns = unwritten.size === 0 ? written : Object.keys(table.columns).filter((column) => written.includes(column) || unwritten.has(column))
				if (tenant !== undefined && !columns.includes(tenant)) pinned = false
				const boundTenants = new Map<unknown, string>()
				let tenantPinned = true
				boundRows = bindRows(rows, columns, writer, where, (column, value, wire) => {
					if (column !== tenant) return
					if (value === undefined || value === null) tenantPinned = false
					else if (pinned && tenantPinned && !boundTenants.has(wire)) boundTenants.set(wire, checkedLiteral(clickhouseDialect, wire, `${where}: column ${column}`))
				})
				if (boundRows !== undefined) {
					if (!tenantPinned) pinned = false
					if (pinned) for (const literal of boundTenants.values()) bounds.add(literal)
					return [columns, boundRows.sql, conflictSql, readScope] as const
				}
				const tuples = rows.map((row, index) => {
					const context = `row ${index}`
					const cells = columns.map((column) => {
						const value = row[column]
						const sql = cell(column, value, context)
						if (column === tenant) pin(value, sql)
						return sql
					})
					return `(${cells.join(", ")})`
				})
				source = `VALUES ${tuples.join(", ")}`
			} else {
				const selected = insertSelectSource(insert, selectQuery!, values)
				columns = selected.columns
				source = insert._state.conflict !== undefined && dialect.clauses.insertSelectNeedsWhere === true
					? `SELECT * FROM (\n${selected.sql}\n) AS ${quoteIdent("__insert_source")} WHERE 1`
					: selected.sql
				readScope = selected.inner.tenantScope
				const bound = tenantBoundOf(selected.inner)
				readBound = bound
				if (tenant !== undefined) {
					// The written tenant is pinned when the read is, and the row takes its
					// tenant from a tenant column of the source or from that same value.
					const expr = selected.exprs[tenant] as Expr<unknown> | undefined
					const fromSource = expr !== undefined && isExprLike(expr) && tenantColumnOf(expr) !== undefined
					const sameValue =
						expr !== undefined &&
						isExprLike(expr) &&
						"_paramName" in expr &&
						inlineParams(compileSqlFragment(expr.toFragment()), values) === bound
					if (readScope !== "single-tenant" || bound === undefined || !(fromSource || sameValue)) pinned = false
					else bounds.add(bound)
				}
				conflictSql = onConflictClause(insert, cell, wroteSet, checkedConflict, columns)
			}
			return [columns, source, conflictSql, readScope] as const
		},
	)

	const returning = returningOf(table, insert._state.returningFn, where)
	const tail = `${conflictSql}${returning?.sql ?? ""}`
	let rendered: RenderedParams
	if (boundRows === undefined) rendered = renderParams(`${head(columns)}${source}${tail}`, values, dialect)
	else {
		// Names are all the text before VALUES holds here, and a dialect cannot write a param marker into one.
		const rest = renderParams(tail, values, dialect, boundRows)
		rendered = { ...rest, sql: `${head(columns)}${source}${rest.sql}` }
	}
	let tenantScope: TenantScope =
		tenant === undefined
			? (readScope ?? "untenanted")
			: pinned && bounds.size === 1
				? "single-tenant"
				: "cross-tenant"
	const conflict = insert._state.conflict
	// ON DUPLICATE KEY UPDATE fires on any unique key, which need not hold the
	// tenant column, and has no WHERE: it can update another tenant's row.
	if (tenant !== undefined && conflict?.action === "duplicateKeyUpdate") tenantScope = "cross-tenant"
	if (tenant !== undefined && tenantScope === "single-tenant" && conflict?.action === "update") {
		const bound = [...bounds][0]!
		const existingColumn = `${table.name}.${tenant}`
		const excludedColumn = `excluded.${tenant}`
		// A column target containing the tenant can only conflict on that same
		// tenant. A constraint name alone says nothing about its columns.
		const targetPins = conflict.target !== undefined && !("constraint" in conflict.target) && conflict.target.includes(tenant)
		const updateScope = deriveTenantScope([
			{ column: existingColumn, scope: "cross-tenant", bound: targetPins ? bound : undefined },
			{ column: excludedColumn, scope: "single-tenant", bound },
		], [{ predicates: conflictPredicates }], (value) => inlineParams(compileSqlFragment(value), values))
		// SQLite resolves identifiers without case; a table named excluded can
		// make the apparent existing/excluded equality a tautology.
		if (table.name.split(".").at(-1)?.toLowerCase() === "excluded" || updateScope.scope !== "single-tenant" || updateScope.bound !== bound) tenantScope = "cross-tenant"
	}
	const own = withReads(
		{
			scope: tenantScope,
			bound: tenantScope !== "single-tenant" ? undefined : tenant === undefined ? readBound : [...bounds][0],
		},
		reads,
	)
	return writeCompiledQuery(rendered, "insert", own.scope, own.bound, returning, insert._state.crossTenant, table.name)
}

/** The columns with a client default that a row or SET record leaves out. */
const missingClientDefaults = (
	defaults: Readonly<Record<string, unknown>> | undefined,
	record: Readonly<Record<string, unknown>>,
): ReadonlyArray<string> => (defaults === undefined ? [] : Object.keys(defaults).filter((column) => record[column] === undefined))

const undefinedDefaultsMessage = (where: string, columns: ReadonlyArray<string>): string =>
	`${where}: ${columns.join(", ")} left out, but the column's default is undefined, so ClickHouse would store the type's empty value; write the column, or give its definition a default`

const clientDefaultsMessage = (where: string, kind: "insert" | "update", columns: ReadonlyArray<string>): string =>
	`${where}: ${columns.join(", ")} ${columns.length === 1 ? "has" : "have"} a client default (defaultFn / onUpdate) that has not run; run the ${kind} with Database.run, or pass it through fillDefaults before compile`

/** The VALUES rows' columns, in table order, after checking every key. */
const valuesColumns = (
	table: CHInsert<any, any, any, any>["_state"]["table"],
	rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
): ReadonlyArray<string> => {
	const where = `insertInto(${table.name})`
	// The rows usually come from data, so their number and keys are failures, not defects.
	if (rows.length === 0) {
		return fail(new QueryBuilderError({ code: "InvalidArguments", message: `${where}: values() was given no rows` }), [])
	}
	const computed = new Set<string>(table.computed ?? [])
	const present = new Set<string>()
	rows.forEach((row, index) => {
		for (const [column, value] of Object.entries(row)) {
			if (value === undefined) continue
			if (!Object.hasOwn(table.columns, column)) {
				return fail(new QueryBuilderError({
					code: "InvalidArguments",
					message: `${where}: row ${index} has ${JSON.stringify(column)}, which is not a column of the table`,
				}), undefined)
			}
			if (computed.has(column)) {
				return fail(new QueryBuilderError({
					code: "InvalidArguments",
					message: `${where}: row ${index} writes ${column}, which the database computes (MATERIALIZED or ALIAS)`,
				}), undefined)
			}
			present.add(column)
		}
	})
	const columns = Object.keys(table.columns).filter((column) => present.has(column))
	if (columns.length === 0) {
		return fail(new QueryBuilderError({ code: "InvalidArguments", message: `${where}: every row is empty; give at least one column` }), [])
	}
	return columns
}

// UPDATE and DELETE

/** Whether `limit` was called: `limit(undefined)` (a missing value at run time) is refused, not dropped. */
const hasLimit = (state: CHUpdateState | CHDeleteState): boolean => Object.hasOwn(state, "limitValue")

/**
 * A write's `ORDER BY ... LIMIT ?`, or "" without either. Order specs name the
 * table's columns, which render as `$` does (so a renamed column is written by
 * its database name); the limit is checked and written as a query's is, a
 * literal, so no generated param name can stand in for one the statement names.
 */
const writeOrderLimit = (
	state: CHUpdateState | CHDeleteState,
	$: Record<string, unknown>,
	where: string,
): string => {
	let sql = ""
	const order =
		state.orderByFn !== undefined
			? orderByExprs(state.orderByFn($), where)
			: (state.orderBySpecs ?? []).map((spec) => {
					const [column, direction] = Array.isArray(spec) ? spec : []
					if (typeof column !== "string" || !Object.hasOwn(state.table.columns, column) || (direction !== "asc" && direction !== "desc")) {
						return fail(new QueryBuilderDefect({
							message: `${where}: orderBy() takes [column, "asc" | "desc"] tuples naming the table's columns, got ${JSON.stringify(spec)}`,
						}), "")
					}
					return `${compileSqlFragment(($[column] as Expr<any>).toFragment())} ${direction.toUpperCase()}`
				})
	if ((state.orderBySpecs !== undefined || state.orderByFn !== undefined) && order.length === 0) {
		return fail(new QueryBuilderDefect({ message: `${where}: orderBy() needs at least one column` }), "")
	}
	if (order.length > 0) sql += `\nORDER BY ${order.join(", ")}`
	if (hasLimit(state)) {
		const value: unknown = state.limitValue
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
			return fail(new QueryBuilderError({ code: "InvalidArguments", message: `${where}: limit(${String(value)}): expected a non-negative integer` }), "")
		}
		sql += `\nLIMIT ${compileSqlFragment(rowCount("limit", value)!)}`
	}
	return sql
}

/**
 * An UPDATE or DELETE. Postgres writes `UPDATE t SET ... WHERE ...` and
 * `DELETE FROM t WHERE ...`; ClickHouse an `ALTER TABLE t UPDATE ... WHERE ...`
 * mutation and a lightweight `DELETE FROM t WHERE ...`, both of which need a
 * WHERE, so `allRows()` writes `WHERE 1` there.
 */
function compileUpdateOrDelete(
	write: CHUpdate<any, any, any, any, any, any, any> | CHDelete<any, any>,
	params: Record<string, unknown>,
): CompiledQuery<any, undefined> {
	const state = write._state
	const { table } = state
	const kind = write._tag === "CHUpdate" ? "update" : "delete"
	const where = `${kind === "update" ? "update" : "deleteFrom"}(${table.name})`
	const dialect = currentDialect()
	const { values, cell } = valueCells(table, params, where)
	const from = write._tag === "CHUpdate" ? (write as CHUpdate<any, any, any, any, any, any, any>)._state.from : undefined
	if ((write as CHUpdate<any, any, any, any, any, any, any>)._state.fromTwice === true) {
		return fail(new QueryBuilderDefect({ message: `${where}: from() was called twice; an UPDATE has one FROM source` }), failedQuery<any, undefined>())
	}
	if (from !== undefined && dialect.clauses.updateFrom !== true) {
		return fail(new QueryBuilderDefect({ message: `${where}: UPDATE ... FROM has no meaning for the ${dialect.name} dialect` }), failedQuery<any, undefined>())
	}
	if (from !== undefined && (from.alias === table.name || Object.hasOwn(table.columns, from.alias))) {
		return fail(new QueryBuilderDefect({ message: `${where}: the from() alias ${JSON.stringify(from.alias)} is the table's name or one of its columns; pick another alias` }), failedQuery<any, undefined>())
	}
	// With a FROM source every column is qualified: the target's by its table
	// name, the source's by its alias. Without one the target's columns are
	// bare, and qualify themselves only inside a subquery, where a bare name
	// would bind to the subquery's own table.
	const fromColumns = from === undefined ? undefined : from.query !== undefined ? synthesizeColumns(selectExprsOf(from.query) ?? {}) : from.columns
	const $ = from === undefined
		? createColumnAccessor(table.columns, table.tenantColumn, table.name)
		: createJoinedColumnAccessor(table.columns, [from.alias], table.name, table.tenantColumn, { [from.alias]: from.tenantColumn }, { [from.alias]: fromColumns })

	// No WHERE at all is a mistake in the source; a WHERE whose conditions all
	// came out undefined is data, and would otherwise turn a filtered write into
	// one over every row.
	if (state.whereFn === undefined && state.allRows !== true) {
		return fail(new QueryBuilderDefect({ message: `${where}: no where(); call allRows() to write every row` }), failedQuery<any, undefined>())
	}
	const conditions = (state.whereFn?.($) ?? []).filter((c): c is NonNullable<typeof c> => c != null)

	// ORDER BY and LIMIT: MySQL's single-table UPDATE and DELETE. A multi-table
	// write (a FROM source) refuses them there, so it is refused here too.
	const ordered = state.orderBySpecs !== undefined || state.orderByFn !== undefined
	const limited = hasLimit(state)
	if ((ordered || limited) && dialect.clauses.writeOrderLimit !== true) {
		const named = ordered && limited ? "orderBy() and limit() have" : ordered ? "orderBy() has" : "limit() has"
		return fail(new QueryBuilderDefect({
			message: `${where}: ${named} no meaning for the ${dialect.name} dialect, whose ${kind === "update" ? "UPDATE" : "DELETE"} takes no ORDER BY or LIMIT`,
		}), failedQuery<any, undefined>())
	}
	if ((ordered || limited) && from !== undefined) {
		return fail(new QueryBuilderDefect({ message: `${where}: orderBy() and limit() write a single-table UPDATE; an UPDATE ... FROM takes neither` }), failedQuery<any, undefined>())
	}

	const tenant = table.tenantColumn
	const setWrites: Array<{ readonly value: unknown; readonly sql: string }> = []

	const reads: Array<TenantSource> = []
	const [assignments, whereSql, fromSql, orderLimitSql] = withSubqueryCompiler(
		recordingSubqueries(values, reads),
		() => {
			let fromSql = ""
			if (from !== undefined) {
				if (from.query !== undefined) {
					const inner = compileInner(from.query, values, { skipFormat: true, nested: true })
					reads.push({ scope: inner.tenantScope, bound: tenantBoundOf(inner) })
					fromSql = `\nFROM (${inner.sql}) AS ${quoteAlias(from.alias)}`
				} else if (from.fragment !== undefined) {
					fromSql = `\nFROM ${compileSqlFragment(from.fragment)} AS ${quoteAlias(from.alias)}`
				} else {
					fromSql = `\nFROM ${quoteTable(from.tableName ?? "")} AS ${quoteAlias(from.alias)}`
				}
			}
			let assignments: ReadonlyArray<string> = []
			if (write._tag === "CHUpdate") {
				const set = (write as CHUpdate<any, any, any>)._state.set
				if (set === undefined) return fail(new QueryBuilderDefect({ message: `${where}: set() is required` }), [assignments, "", "", ""] as const)
				const record = typeof set === "function" ? set($) : set
				const unfilled = missingClientDefaults(table.clientDefaults?.update, record as Record<string, unknown>)
				if (unfilled.length > 0) {
					return fail(new QueryBuilderDefect({ message: clientDefaultsMessage(where, "update", unfilled) }), [assignments, "", "", ""] as const)
				}
				assignments = setAssignments(table, record as Record<string, unknown>, cell, (column, value, sql) => {
					if (column === tenant) setWrites.push({ value, sql })
				}, where, "update")
			}
			// An empty rendering (a `rawCond("")`) filters nothing, so it does not count.
			const rendered = conditions.map((c) => compileSqlFragment(c.toFragment())).filter((sql) => sql.trim() !== "")
			if (state.whereFn !== undefined && rendered.length === 0 && state.allRows !== true) {
				return fail(new QueryBuilderError({
					code: "InvalidArguments",
					message: `${where}: where() gave no conditions (each was undefined or empty), which would write every row; call allRows() if that is meant`,
				}), [assignments, "", "", ""] as const)
			}
			const whereSql =
				rendered.length > 0
					? `\nWHERE ${rendered.join("\n  AND ")}`
					: dialect.clauses.alterTableUpdate === true
						? "\nWHERE 1"
						: ""
			return [assignments, whereSql, fromSql, writeOrderLimit(state, $, where)] as const
		},
	)

	// Scope as for a query over the table, from the WHERE; an UPDATE that moves
	// rows to another tenant reaches past it.
	let tenantScope: TenantScope = "untenanted"
	let tenantBound: string | undefined
	// A FROM table with a tenant column is a source of the same scope, tied to
	// the target's tenant (or pinned) through the WHERE, as a join would be.
	const fromTenant =
		from?.tenantColumn === undefined || from.tableName === undefined
			? []
			: [{ column: `${from.alias}.${from.tenantColumn}`, scope: "cross-tenant" as const }]
	if (tenant !== undefined || fromTenant.length > 0) {
		const derived = deriveTenantScope(
			[
				...(tenant === undefined ? [] : [{ column: from === undefined ? tenant : `${table.name}.${tenant}`, scope: "cross-tenant" as const }]),
				...fromTenant,
			],
			[{ predicates: conditions.flatMap((c) => tenantPredicatesOf(c)) }],
			(value) => inlineParams(compileSqlFragment(value), values),
		)
		tenantScope = derived.scope
		tenantBound = derived.bound
		for (const { value, sql } of setWrites) {
			const pinned = value !== null && (!isExprLike(value) || "_paramName" in value)
			if (!pinned || inlineParams(sql, values) !== tenantBound) {
				tenantScope = "cross-tenant"
				tenantBound = undefined
			}
		}
	}

	const returning = returningOf(table, state.returningFn, where)
	const settings = writeSettingsClause(table, state.settings, where)
	const target = quoteTable(table.name)
	const head =
		kind === "delete"
			? `DELETE FROM ${target}`
			: dialect.clauses.alterTableUpdate === true
				? `ALTER TABLE ${target} UPDATE ${assignments.join(", ")}`
				: `UPDATE ${target} SET ${assignments.join(", ")}`
	const rendered = renderParams(`${head}${fromSql}${whereSql}${orderLimitSql}${returning?.sql ?? ""}${settings}`, values, dialect)
	const scope = withReads({ scope: tenantScope, bound: tenantScope === "single-tenant" ? tenantBound : undefined }, reads)
	return writeCompiledQuery(rendered, kind, scope.scope, scope.bound, returning, state.crossTenant, table.name)
}
