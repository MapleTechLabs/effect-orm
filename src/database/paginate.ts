// Keyset (cursor) pagination over a built query.
//
// A page is the query with a seek added: `WHERE (a, b) > (?, ?)` from the
// cursor, `ORDER BY a, b` and `LIMIT n + 1`. The extra row says whether there is
// a next page and is not returned. The cursor holds the last row's key values,
// encoded through the key columns' own schemas, so reading one back is a
// decode: a cursor the caller changed is an `InvalidCursor`, not bad SQL.
//
// Unlike OFFSET, the database seeks to the cursor through an index on the key
// instead of reading and dropping every earlier row, and a row inserted ahead
// of the cursor does not shift later pages. See docs/database.md#pagination.

import { DateTime, Effect, Option, Schema } from "effect"
import { selectExprsOf, selectRecordOf, type CompiledQueryDecodeError } from "../ch/compile"
import { QueryBuilderDefect, QueryBuilderError } from "../ch/errors"
import { and, isExprLike, makeCond, makeExpr, operandOf, or, type Condition, type Expr, type ParamsSatisfied } from "../ch/expr"
import { encodeLiteral } from "../ch/literal"
import { fromQuery, withoutOrdering, type CHQuery } from "../ch/query"
import type { QueryParams } from "../ch/union"
import { track } from "../sql/render-tracker"
import { compile, known } from "../sql/sql-fragment"
import { Database, type RowOf, type RunCheck } from "./database"
import { InvalidCursor, type DatabaseError } from "./errors"

export type KeysetDirection = "asc" | "desc"

/**
 * An output alias that can be part of a keyset: one that is never NULL. A NULL
 * key has no place in `(a, b) > (?, ?)`, so the rows holding one would be
 * skipped or repeated.
 */
export type KeysetColumn<Row> = {
	[K in keyof Row & string]-?: null extends Row[K] ? never : undefined extends Row[K] ? never : K
}[keyof Row & string]

/** The sort key of a page: one or more selected aliases, each with its direction. */
export type KeysetOrder<Row> = readonly [
	readonly [KeysetColumn<Row>, KeysetDirection],
	...ReadonlyArray<readonly [KeysetColumn<Row>, KeysetDirection]>,
]

export interface PaginateOptions<Row> {
	/**
	 * The sort key. Together its columns must be unique, so end it with a unique
	 * column (the primary key) as a tiebreaker: rows that tie on the whole key
	 * can be skipped at a page boundary. `paginate` cannot check this.
	 */
	readonly orderBy: KeysetOrder<Row>
	/** The `nextCursor` of the previous page; leave out for the first page. */
	readonly after?: string | undefined
	/** Rows per page: a positive integer. */
	readonly limit: number
}

export interface Page<Row> {
	readonly rows: ReadonlyArray<Row>
	/** The cursor for the next page, or `none` when this page is the last. */
	readonly nextCursor: Option.Option<string>
}

const defect = (message: string) => Effect.die(new QueryBuilderDefect({ message: `paginate: ${message}` }))

/**
 * The cursor: base64url of `{ k, v }`, where `k` names the sort key and `v`
 * holds the key values in their JSON form. A cursor for another sort key fails
 * on `k`, so it cannot seek on the wrong columns.
 */
const cursorCodec = (sortKey: string, schemas: ReadonlyArray<Schema.Top>) =>
	Schema.StringFromBase64Url.pipe(
		Schema.decodeTo(
			Schema.fromJsonString(
				Schema.toCodecJson(
					Schema.Struct({
						k: Schema.Literal(sortKey),
						v: Schema.Tuple(schemas.map((schema) => Schema.toType(schema))),
					}),
				),
			),
		),
	) as unknown as Schema.Codec<{ readonly k: string; readonly v: ReadonlyArray<unknown> }, string>

const after = (expr: Expr<any, any>, direction: KeysetDirection, value: unknown): Condition =>
	direction === "asc" ? expr.gt(value as never) : expr.lt(value as never)

/** A value compared as it is written: an exact key's text, read back by the database as the key's own type. */
const textLiteral = (text: string): Expr<string> =>
	makeExpr(known(() => encodeLiteral(Schema.String, text, "paginate: the cursor")), Schema.String)

/**
 * Whether a key is a timestamp, whose decoded instant can be coarser than what
 * the database stores: `DateTime64(9)`'s nanoseconds and `timestamptz`'s
 * microseconds do not survive a JS instant. Such a key's cursor holds the
 * database's own text for it (`Dialect.keysetText`).
 */
const isTimestampKey = (expr: Expr<any, any>): boolean => {
	const type = Schema.is(Schema.toType(expr.schema!))
	const columnType = (expr as { readonly _columnType?: { readonly sql?: string } })._columnType?.sql ?? ""
	return (!type("") && (type(DateTime.makeUnsafe(0)) || type(new Date(0)))) || /^(timestamp|DateTime64)/i.test(columnType)
}

/** Whether `exprs` render a window function, which a seek in WHERE would narrow to the rows after the cursor. */
const hasWindow = (exprs: ReadonlyArray<unknown>): boolean => {
	try {
		return track(() => exprs.filter(isExprLike).forEach((expr) => compile(expr.toFragment())))[1].window
	} catch {
		// What cannot be rendered here cannot be inspected: wrapping is correct either way.
		return true
	}
}

/**
 * The rows after `values` in the order of `exprs`. With one direction it is a
 * row comparison, `(a, b) > (x, y)`, which Postgres and SQLite serve from an
 * index on `(a, b)`. With mixed directions, two equal values (which share a
 * bound param), or a dialect that does not seek with a row comparison
 * (`rowSeek`), it is `a >= x AND (a > x OR (a = x AND b < y))`: the leading
 * bound keeps the seek on the index's first column.
 */
const seek = (
	exprs: ReadonlyArray<Expr<any, any>>,
	directions: ReadonlyArray<KeysetDirection>,
	values: ReadonlyArray<unknown>,
	rowSeek: boolean,
): Condition => {
	if (exprs.length === 1) return after(exprs[0]!, directions[0]!, values[0])
	// Equal values bind one shared param, and Postgres cannot type `($1, $1)` against keys of
	// different types (`int8`, `int4`): "inconsistent types deduced". The expanded form compares
	// each key on its own, where a shared param is fine.
	const plain = values.filter((value) => !isExprLike(value)).map((value) => (typeof value === "bigint" ? String(value) : JSON.stringify(value)))
	const distinct = new Set(plain).size === plain.length
	if (rowSeek && distinct && directions.every((direction) => direction === directions[0])) {
		return makeCond(
			known(() => {
				const left = exprs.map((expr) => compile(expr.toFragment())).join(", ")
				const right = exprs.map((expr, i) => compile(isExprLike(values[i]) ? (values[i] as Expr<any, any>).toFragment() : operandOf(expr, values[i]))).join(", ")
				return `(${left}) ${directions[0] === "asc" ? ">" : "<"} (${right})`
			}),
		)
	}
	const first = directions[0] === "asc" ? exprs[0]!.gte(values[0]) : exprs[0]!.lte(values[0])
	const branches = exprs.map(
		(expr, i) => and(...exprs.slice(0, i).map((prefix, j) => prefix.eq(values[j])), after(expr, directions[i]!, values[i]))!,
	)
	return and(first, or(...branches))
}

/**
 * One page of `query`, in `orderBy` order, after the `after` cursor.
 *
 * The query keeps its own `where`; `paginate` adds the seek and replaces its
 * `orderBy` and `limit`. A query with `offset`, `groupBy`, `having` or
 * `distinctOn` is refused: a keyset seeks over rows, not over groups.
 *
 * A query that selects a window function is paged as a subquery, so the window
 * still sees every row the query reads, not only those after the cursor. A
 * timestamp key's cursor holds the database's text for it where the dialect
 * keeps more than milliseconds, so rows that share the cursor's millisecond are
 * neither skipped nor repeated.
 */
export const paginate = <Q extends CHQuery<any, any, any, any>, const Given extends object = {}>(
	query: Q & RunCheck<Q> & ParamsSatisfied<QueryParams<Q>, Given>,
	options: PaginateOptions<RowOf<Q>>,
	params?: Given,
): Effect.Effect<
	Page<RowOf<Q>>,
	InvalidCursor | DatabaseError | QueryBuilderError | CompiledQueryDecodeError,
	Database
> =>
	Effect.gen(function* () {
		const state = query._state
		const orderBy: ReadonlyArray<readonly [string, KeysetDirection]> = options.orderBy
		if (orderBy.length === 0) return yield* defect("orderBy needs at least one key")
		if (state.offsetValue !== undefined) return yield* defect("the cursor replaces offset(); remove it")
		if (state.groupByKeys.length > 0 || state.havingFn !== undefined) {
			return yield* defect("a keyset pages over rows; a query with groupBy or having is not supported")
		}
		if (Array.isArray(state.distinct)) return yield* defect("distinctOn sets its own ORDER BY; it cannot be paged by a keyset")
		if (!Number.isInteger(options.limit) || options.limit < 1) {
			return yield* new QueryBuilderError({
				code: "InvalidArguments",
				message: `paginate: limit must be a positive integer, not ${String(options.limit)}`,
			})
		}

		const db = yield* Database
		// A seek in WHERE runs before the window: page the query's whole result instead.
		const base: CHQuery<any, any, any, any> = hasWindow(Object.values(selectExprsOf(query) ?? {}))
			? fromQuery(withoutOrdering(query) as never, "paginated").select()
			: query
		const selected = selectExprsOf(base) ?? {}
		const keys = orderBy.map(([key]) => key)
		if (new Set(keys).size !== keys.length) return yield* defect("orderBy names a key twice")
		const schemas: Array<Schema.Top> = []
		for (const key of keys) {
			const expr = selected[key]
			if (!isExprLike(expr)) return yield* defect(`${JSON.stringify(key)} is not a selected alias`)
			if (expr.schema === undefined) return yield* defect(`${JSON.stringify(key)} has no type, so its cursor value cannot be encoded`)
			// The type check already refuses this; an untyped caller is caught here.
			// A NULL key drops out of the seek, and dialects disagree on where NULLs
			// sort (ascending, SQLite puts them first, Postgres and ClickHouse last).
			if (Schema.is(Schema.toType(expr.schema))(null)) {
				return yield* defect(`${JSON.stringify(key)} can be NULL, and a NULL key has no place in the seek`)
			}
			schemas.push(expr.schema)
		}
		const keysetText = db.dialect.keysetText
		const exact = keys.map((key) => keysetText !== undefined && isTimestampKey(selected[key] as Expr<any, any>))
		const textAlias = (i: number) => `__paginate_key_${i}`
		for (const [i, isExact] of exact.entries()) if (isExact) schemas[i] = Schema.String
		const sortKey = orderBy.map(([key, direction]) => `${key} ${direction}`).join(",")
		const codec = cursorCodec(sortKey, schemas)

		const from =
			options.after === undefined
				? undefined
				: yield* Schema.decodeUnknownEffect(codec)(options.after).pipe(
						Effect.mapError((cause) => new InvalidCursor({ message: "paginate: the cursor is not one this query wrote", cause })),
					)

		const keyExprs = ($: any): ReadonlyArray<Expr<any, any>> => {
			const record = selectRecordOf(base._state, $) ?? {}
			return keys.map((key) => record[key])
		}
		// Each exact key is also selected as text, under an alias the page does not return.
		const keyed = exact.includes(true)
			? base.select(($: any) => {
					const record = selectRecordOf(base._state, $) ?? {}
					const texts = keys.flatMap((key, i) =>
						exact[i] ? [[textAlias(i), makeExpr(known(() => keysetText!(compile(record[key].toFragment()))), Schema.String)] as const] : [],
					)
					return { ...record, ...Object.fromEntries(texts) }
				})
			: base
		const directions = orderBy.map(([, direction]) => direction)
		const values = from === undefined ? undefined : from.v.map((value, i) => (exact[i] ? textLiteral(value as string) : value))
		const paged = keyed
			.where(($: any) => [values === undefined ? undefined : seek(keyExprs($), directions, values, db.dialect.keysetRowSeek !== false)])
			.orderBy(($: any) => keyExprs($).map((expr, i) => [expr, directions[i]!] as const))
			.limit(options.limit + 1)

		const fetched = (yield* db.run(paged as never, params as never)) as ReadonlyArray<Record<string, unknown>>
		const strip = (row: Record<string, unknown>) =>
			(exact.includes(true) ? Object.fromEntries(Object.entries(row).filter(([alias]) => !alias.startsWith("__paginate_key_"))) : row) as RowOf<Q>
		if (fetched.length <= options.limit) return { rows: fetched.map(strip), nextCursor: Option.none() }
		const page = fetched.slice(0, options.limit)
		const last = page[page.length - 1]!
		const cursor = yield* Schema.encodeEffect(codec)({ k: sortKey, v: keys.map((key, i) => last[exact[i] ? textAlias(i) : key]) }).pipe(Effect.orDie)
		return { rows: page.map(strip), nextCursor: Option.some(cursor) }
	})
