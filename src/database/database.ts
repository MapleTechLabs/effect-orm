// Executing compiled statements, and transactions over them.
//
// The library still never opens a connection: a `Database` is built from the
// `SqlClient` the caller already has. Transactions are Effect's own
// `withTransaction`, which pins the connection through fiber context, plus what
// it does not do: settings, typed COMMIT/ROLLBACK failures, a guard against
// statements outliving their transaction, and contention retry. See
// `design/transactions.md`.

import { Array as Arr, Cause, Context, Effect, ErrorReporter, Exit, Layer, Option, References, Schedule, Schema, Stream } from "effect"
import { dual } from "effect/Function"
import * as SqlClient from "effect/sql/SqlClient"
import { isSqlError } from "effect/sql/SqlError"
import { compileCH, compileUnion, type CompiledQueryDecodeError, type CompiledQuery } from "../ch/compile"
import { decodeErrorFromCause } from "../ch/decode-error"
import { noTransactions, type Dialect, type IsolationLevel, type TransactionSettings } from "../ch/dialect"
import type { QueryBuilderError } from "../ch/errors"
import { fillDefaults, type RequirementsOf } from "../ch/client-defaults"
import type { AnyInsert } from "../ch/insert"
import type { CHDelete, CHUpdate } from "../ch/update"
import type { CHQuery, NeedsSelect } from "../ch/query"
import type { CHUnionQuery, QueryParams } from "../ch/union"
import type { DialectSatisfied, ParamsSatisfied, SourcesSatisfied } from "../ch/expr"
import { mapRows, settled } from "../sql/map-rows"
import {
	DatabaseError,
	ResultCardinalityError,
	TransactionClosed,
	TransactionCommitFailed,
	TransactionOptionsRejected,
	TenantScopeViolation,
	TransactionRollbackFailed,
	TransactionUnsupported,
	type TransactionError,
} from "./errors"
import { isSqlTemplate, renderTemplate, type SqlTemplate } from "./sql"
import { errorCodeOf, firstLine, lostToAnother, reasonOf, sqlStateOf, toDatabaseError } from "./sql-error"
import { traceBatch, traceStatement, traceStream, type StatementObservation, type TraceOptions, type TracedStatement } from "./tracing"

/** SQL and the values bound to its placeholders. A `CompiledQuery` is one. */
export interface Statement {
	readonly sql: string
	readonly parameters?: ReadonlyArray<unknown>
	/**
	 * The indexes in `parameters` of values that must not reach a span or a log:
	 * those given as `Redacted`. Set by `compile` and by `sql\`...\``.
	 */
	readonly sensitiveParameters?: ReadonlyArray<number>
}

/** What `query` and `execute` take: a `sql\`...\`` template, or SQL with its parameters. */
export type StatementInput = SqlTemplate | Statement

/** What `run` takes: a built query, a union, an insert, or one already compiled. */
export type Runnable =
	| CHQuery<any, any, any, any>
	| CHUnionQuery<any>
	| AnyInsert
	| CHUpdate<any, any, any, "ready", never, any, any>
	| CHDelete<any, any>
	| CompiledQuery<any, any>

/**
 * What `runWrite` takes: an insert, update or delete with no `returning`.
 * A write with RETURNING gives its rows to `run` instead.
 */
export type Write = AnyInsert<never> | CHUpdate<any, any, never, "ready", never, any, any> | CHDelete<any, never>

/**
 * What a write did, as the server counted it. See docs/database.md#write-results.
 */
export interface WriteResult {
	/**
	 * The rows the statement wrote, as the server counts them. Through mysql2,
	 * which connects with `CLIENT_FOUND_ROWS`, an UPDATE counts every row it
	 * matched, including those it left as they were; an
	 * `ON DUPLICATE KEY UPDATE` counts 2 for a row it updated, and 1 for a row
	 * inserted or matched and left as it was.
	 */
	readonly affectedRows: number
	/**
	 * The key of the row an insert wrote: MySQL's `AUTO_INCREMENT` value of the
	 * first row, generated or given explicitly (of the existing row, for an
	 * `ON DUPLICATE KEY UPDATE` that updated one), SQLite's and D1's rowid of the
	 * last. `undefined` for an update or delete, a MySQL insert into a table with
	 * no `AUTO_INCREMENT` column, a SQLite or D1 `onConflictDoUpdate`, and always
	 * on Postgres, where `returning` reads it.
	 */
	readonly insertId: number | undefined
}

/**
 * `unknown` when a `Runnable` can run as it is. A query with no SELECT list
 * cannot; a write without `where`/`allRows` is not a `Runnable` at all.
 */
export type RunCheck<Q> = Q extends CHQuery<any, infer Output, any, any> ? NeedsSelect<Output> : unknown

/** The decoded row of a `Runnable`. */
export type RowOf<Q> =
	Q extends CompiledQuery<infer Output, any> ? Output : Q extends { readonly _phantom?: { output: infer Output } } ? Output : never

/**
 * `unknown` when every statement of a batch can run as `run` would take it;
 * otherwise the first refusal (a missing param, a function of another
 * dialect, a query with no SELECT list), naming the statement's position.
 */
export type BatchCheck<Qs extends ReadonlyArray<Runnable>, Given, Functions extends string> = number extends Qs["length"]
	? // An array, not a tuple: its indexes are `number`, so check its element type as one statement.
		StatementCheck<Qs[number], Given, Functions> extends infer Check
		? unknown extends Check
			? unknown
			: { readonly batchStatementRefused: { readonly statement: number; readonly refused: Check } }
		: unknown
	: { readonly [K in keyof Qs]: StatementCheck<Qs[K], Given, Functions> } extends infer Checks
		? FirstRefusal<Checks>
		: unknown

/** What `run` checks of one statement. */
type StatementCheck<Q, Given, Functions extends string> = RunCheck<Q> &
	ParamsSatisfied<QueryParams<Q>, Given> &
	DialectSatisfied<QueryParams<Q>, Functions> &
	SourcesSatisfied<QueryParams<Q>>

type FirstRefusal<Checks> = {
	readonly [K in keyof Checks]: unknown extends Checks[K] ? never : { readonly statement: K; readonly refused: Checks[K] }
}[keyof Checks & `${number}`] extends infer R
	? [R] extends [never]
		? unknown
		: { readonly batchStatementRefused: R }
	: unknown

/** The decoded rows of each statement of a batch, in order. */
export type BatchRows<Qs extends ReadonlyArray<Runnable>> = { -readonly [K in keyof Qs]: ReadonlyArray<RowOf<Qs[K]>> }

/** A row codec for `query`. */
export type RowSchema<A> = Schema.Codec<A, unknown, never, never>

export interface RetryOptions {
	/** Retries after the first attempt. Default 3. */
	readonly times?: number
	/** Delay between attempts. Default exponential from 50 ms. */
	readonly schedule?: Schedule.Schedule<unknown>
}

export interface TransactionOptions extends TransactionSettings {
	/**
	 * Re-run the whole transaction, with a fresh BEGIN, on a serialization
	 * failure or deadlock. Outermost transaction only. `"contention"` uses the
	 * defaults of `retryContention`.
	 */
	readonly retry?: "contention" | RetryOptions | undefined
}

/** The open transaction, as `Transaction` describes it inside the body. */
export interface TransactionInfo {
	/** 0 for the outermost transaction, 1 for its first savepoint, ... */
	readonly depth: number
	/** What the outermost transaction set; `undefined` is the server default. */
	readonly isolationLevel: IsolationLevel | undefined
	readonly accessMode: "read write" | "read only" | undefined
}

/**
 * The open transaction. Present only inside `transaction`, which also removes
 * it from the requirements of its body. `requireTransaction` adds it, which is
 * how a helper says it must run inside a transaction. Read it for the depth or
 * the settings of the transaction you are in.
 */
export class Transaction extends Context.Service<Transaction, TransactionInfo>()("@maple-dev/effect-orm/Transaction") {}

/**
 * A database. `Functions` is its dialect's function set (`"postgres"` for a
 * `Database` built with `postgresDialect`): `run` refuses, in the type, a query
 * that uses another set's functions. `string`, the `Database` in context, does
 * not check the set, only that a query does not mix two.
 */
export interface DatabaseApi<Functions extends string = string> {
	readonly dialect: Dialect<Functions>
	/**
	 * Compile a query for this database's dialect, run it, and decode its rows.
	 * A write returns its RETURNING rows, or none without `returning`.
	 * `params` fills the query's `param.*` markers. A query compiled elsewhere
	 * runs as it is, if it was compiled for this dialect. A write first runs
	 * its table's client defaults (`fillDefaults`), so it requires what they need.
	 */
	readonly run: <Q extends Runnable, const Given extends object = {}>(
		query: Q &
			RunCheck<Q> &
			ParamsSatisfied<QueryParams<Q>, Given> &
			DialectSatisfied<QueryParams<Q>, Functions> &
			SourcesSatisfied<QueryParams<Q>>,
		params?: Given,
	) => Effect.Effect<ReadonlyArray<RowOf<Q>>, DatabaseError | QueryBuilderError | CompiledQueryDecodeError, RequirementsOf<Q>>
	/**
	 * `run` as a stream: rows come out one at a time, each decoded by the
	 * query's row schema, so a large result never has to fit in memory. The
	 * statement is sent when the stream runs, and again each time it runs.
	 * Rows arrive as the driver reads them: a cursor where the driver has one,
	 * otherwise the whole result first. A write runs its client defaults first,
	 * as `run` does.
	 */
	/**
	 * Run a fixed list of statements as one atomic unit and decode each one's
	 * rows: a tuple, in order. On D1 it is one `batch` request (D1 has no
	 * transactions); elsewhere it runs the statements in a transaction (a
	 * savepoint inside an open one). `params` fills every statement's `param.*`
	 * markers. Each write first runs its table's client defaults, as `run` does.
	 * A dialect with neither fails with `TransactionUnsupported`.
	 */
	readonly batch: <const Qs extends ReadonlyArray<Runnable>, const Given extends object = {}>(
		queries: Qs & BatchCheck<Qs, Given, Functions>,
		params?: Given,
	) => Effect.Effect<BatchRows<Qs>, DatabaseError | QueryBuilderError | CompiledQueryDecodeError | TransactionError, RequirementsOf<Qs[number]>>
	readonly stream: <Q extends Runnable, const Given extends object = {}>(
		query: Q &
			RunCheck<Q> &
			ParamsSatisfied<QueryParams<Q>, Given> &
			DialectSatisfied<QueryParams<Q>, Functions> &
			SourcesSatisfied<QueryParams<Q>>,
		params?: Given,
	) => Stream.Stream<RowOf<Q>, DatabaseError | QueryBuilderError | CompiledQueryDecodeError, RequirementsOf<Q>>
	/**
	 * Run an insert, update or delete and return what it did: the rows it
	 * changed and, for an insert, the key it generated. A write first runs its
	 * table's client defaults, as `run` does. ClickHouse reports neither, so a
	 * write there is refused before it is sent.
	 */
	readonly runWrite: <Q extends Write, const Given extends object = {}>(
		query: Q &
			ParamsSatisfied<QueryParams<Q>, Given> &
			DialectSatisfied<QueryParams<Q>, Functions> &
			SourcesSatisfied<QueryParams<Q>>,
		params?: Given,
	) => Effect.Effect<WriteResult, DatabaseError | QueryBuilderError, RequirementsOf<Q>>
	/** Run a statement and return its rows, decoded through `schema` when given. */
	readonly query: {
		(statement: StatementInput): Effect.Effect<ReadonlyArray<Record<string, unknown>>, DatabaseError>
		<A>(statement: StatementInput, schema: RowSchema<A>): Effect.Effect<ReadonlyArray<A>, DatabaseError | CompiledQueryDecodeError>
	}
	/** Run a statement whose rows are not wanted: DDL, an advisory lock, a write without RETURNING. */
	readonly execute: (statement: StatementInput) => Effect.Effect<void, DatabaseError>
	/**
	 * Run `body` in a transaction. Nested calls become savepoints. A failure,
	 * defect or interruption in `body` rolls back; domain errors pass through
	 * unchanged.
	 */
	readonly transaction: <A, E, R>(
		body: Effect.Effect<A, E, R>,
		options?: TransactionOptions,
	) => Effect.Effect<A, E | DatabaseError | TransactionError, Exclude<R, Transaction>>
	/**
	 * Re-run `effect` when it fails with a serialization failure or deadlock
	 * (SQLSTATE 40001 / 40P01), including one found at COMMIT. Domain errors are
	 * never retried. Inside an open transaction it refuses, because only the
	 * outermost transaction can start again.
	 */
	readonly retryContention: <A, E, R>(
		effect: Effect.Effect<A, E, R>,
		options?: RetryOptions,
	) => Effect.Effect<A, E | TransactionOptionsRejected, R>
}

export class Database extends Context.Service<Database, DatabaseApi>()("@maple-dev/effect-orm/Database") {}

export interface FromSqlClientOptions<Functions extends string = string> {
	/** The dialect the database speaks: `clickhouseDialect`, `postgresDialect`, `sqliteDialect`, `d1Dialect`, `mysqlDialect` or `mariadbDialect`. */
	readonly dialect: Dialect<Functions>
	/**
	 * Wraps statements run by `execute`. Pass the ClickHouse client's
	 * `asCommand`, whose query path asks for a JSON result a DDL statement does
	 * not have; leave unset for Postgres.
	 */
	readonly command?: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
	/**
	 * Called with every statement before it runs, including the `BEGIN ...`
	 * (effect 4.0.6 and later) or `SET TRANSACTION` a transaction's settings
	 * become. For collecting statements into one span or log line per request.
	 */
	readonly observe?: (statement: Statement) => Effect.Effect<void>
	/**
	 * Keep the SQL driver's own span inside each statement span. Off by default:
	 * the statement span already carries the query text, so the driver's span is
	 * a second span per statement with nothing new. Turn it on to also get what
	 * only the driver records, such as `server.address` or connection waits.
	 */
	readonly driverSpans?: boolean
	/**
	 * Called with every statement once it has ended: its names, duration, row
	 * count or `error.type`. Values given as `Redacted` stay `Redacted` in its
	 * `parameters`. For metrics, slow-query logs, or a statement collector.
	 */
	readonly observeExit?: (observation: StatementObservation) => Effect.Effect<void>
	/**
	 * Put each bound value on the statement span as
	 * `db.query.parameter.<index>`, as the OpenTelemetry conventions allow. Off
	 * by default, so spans carry no values. A value given as `Redacted` is
	 * written `<redacted>`.
	 */
	readonly spanParameters?: boolean
	/**
	 * Refuse, as a `TenantScopeViolation` defect, any compiled statement whose
	 * `tenantScope` is `"cross-tenant"` unless it was declared with
	 * `.crossTenant()`. Off by default. Plain SQL given to `query` and
	 * `execute` has no scope to check and is not refused; see
	 * docs/tenant-scoping.md.
	 */
	readonly requireTenantScope?: boolean
}

// Whether the transaction a fiber's context belongs to is still open. Keyed by
// client so a closed transaction on one database does not flag another.
interface OpenState {
	open: boolean
	readonly client: SqlClient.SqlClient
	/** Shared by a transaction and its savepoints. */
	readonly server: ServerState
}

// What the statements' errors say of the transaction on the server, which can
// have ended it while the body goes on because it caught the error.
interface ServerState {
	/** MySQL's deadlock, or MariaDB's changed record: the server rolled back the whole transaction, and what follows would commit on its own. */
	rolledBack: DatabaseError | undefined
	/** A statement failed. Postgres then refuses to commit, unless a savepoint took the failure back. */
	failed: boolean
}
/** @internal — also read by `resolver.ts` to keep batches inside one transaction. */
export class TransactionOpen extends Context.Service<TransactionOpen, OpenState>()("@maple-dev/effect-orm/TransactionOpen") {}

// A defect from the body, carried through `withTransaction` as a failure so the
// transaction still rolls back and any defect that comes out of it is known to
// be COMMIT's or ROLLBACK's.
class BodyDefect {
	readonly _tag = "@maple-dev/effect-orm/BodyDefect"
	constructor(readonly cause: Cause.Cause<unknown>) {}
}

const CONTENTION_STATES = new Set(["40001", "40P01"])

/** A serialization failure, a deadlock or MariaDB's changed record: safe to replay as a fresh transaction. */
export const isContention = (error: unknown): boolean =>
	(error instanceof DatabaseError || error instanceof TransactionCommitFailed) &&
	(error.reason === "SerializationError" || lostToAnother(error) || (error.sqlState !== undefined && CONTENTION_STATES.has(error.sqlState)))

const settingsOf = (options: TransactionOptions): TransactionSettings => ({
	isolationLevel: options.isolationLevel,
	accessMode: options.accessMode,
	deferrable: options.deferrable,
})

const hasSettings = (settings: TransactionSettings): boolean =>
	settings.isolationLevel !== undefined || settings.accessMode !== undefined || settings.deferrable !== undefined

const committed = (state: OpenState) =>
	Effect.sync(() => {
		state.open = false
	})

// What a `Database` was made from, for code that must see the client's own
// transactions. A property, not a `WeakMap`, so a copy (`{ ...db }`) keeps it.
const MadeFrom: unique symbol = Symbol.for("@maple-dev/effect-orm/Database/madeFrom")

interface MadeFrom {
	readonly client: SqlClient.SqlClient
	readonly run: unknown
}

/**
 * The `SqlClient` a `Database` runs its queries on, when `fromSqlClient` made
 * it. Not for a copy with another `run`, which may use another client, nor for
 * a mock that answers every property.
 */
export const clientOf = (database: DatabaseApi | undefined): SqlClient.SqlClient | undefined => {
	const made = (database as { readonly [MadeFrom]?: MadeFrom } | undefined)?.[MadeFrom]
	return made !== undefined && made.run === database?.run ? made.client : undefined
}

/** A `Database` over an Effect `SqlClient`, typed with its dialect's function set. */
export const fromSqlClient = <Functions extends string = string>(
	sql: SqlClient.SqlClient,
	options: FromSqlClientOptions<Functions>,
): DatabaseApi<Functions> => {
	const { dialect } = options
	const capabilities = dialect.transactions ?? noTransactions
	const command = options.command ?? ((effect) => effect)
	const observe = options.observe ?? (() => Effect.void)
	// The statement span is the span: the driver's own runs untraced unless asked for.
	const driver = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
		options.driverSpans === true ? effect : Effect.withTracerEnabled(effect, false)
	const driverStream = <A, E, R>(stream: Stream.Stream<A, E, R>): Stream.Stream<A, E, R> =>
		options.driverSpans === true ? stream : Stream.provideService(stream, References.TracerEnabled, false)
	const traceOptions: TraceOptions = { spanParameters: options.spanParameters, observeExit: options.observeExit }
	// Result names exactly as the server sent them: the compiled decoder reads
	// the aliases it wrote.
	const raw = sql.withoutTransforms()

	// A statement carrying the context of a transaction that has ended would run
	// on a connection already back in the pool. That is a bug (a fiber forked in
	// the transaction and never joined), so it is a defect, not an error to handle.
	const guard = (statement: Statement): Effect.Effect<void, DatabaseError> =>
		Effect.flatMap(openState, (state) => {
			if (state === undefined) return observe(statement)
			if (!state.open) {
				return Effect.die(
					new TransactionClosed({
						message: "a statement ran after its transaction ended; join fibers forked inside a transaction before it returns",
						sql: statement.sql,
					}),
				)
			}
			return state.server.rolledBack === undefined ? observe(statement) : Effect.fail(state.server.rolledBack)
		})

	/** The transaction of this database the fiber is in, open or ended. */
	const openState = Effect.map(Effect.serviceOption(TransactionOpen), (state) =>
		Option.isSome(state) && state.value.client === sql ? state.value : undefined,
	)

	/** The driver's error as a `DatabaseError`, noted on the transaction it happened in. */
	const failed = (statement: string) => (cause: unknown): Effect.Effect<never, DatabaseError> =>
		Effect.flatMap(openState, (state) => {
			const error = toDatabaseError(statement)(cause)
			if (state !== undefined) {
				state.server.failed = true
				if (dialect.functions === "mysql" && lostToAnother(error)) state.server.rolledBack ??= error
			}
			return Effect.fail(error)
		})

	// A plain Statement has no scope, so only a compiled one can be refused.
	const checkScope = <S extends Statement & Partial<Pick<CompiledQuery<unknown>, "tenantScope" | "crossTenantDeclared">>>(
		statement: S,
	): Effect.Effect<S> =>
		options.requireTenantScope === true && statement.tenantScope === "cross-tenant" && statement.crossTenantDeclared !== true
			? Effect.die(
					new TenantScopeViolation({
						message:
							"this statement is not confined to one tenant; filter the tenant column with eq or a one-value in_, or declare it with .crossTenant()",
						sql: statement.sql,
					}),
				)
			: Effect.succeed(statement)

	const resolve = (statement: StatementInput): Effect.Effect<Statement, DatabaseError> =>
		isSqlTemplate(statement) ? renderTemplate(statement, dialect) : checkScope(statement)

	const rows = (statement: Statement & TracedStatement) =>
		traceStatement(
			dialect,
			statement,
			guard(statement).pipe(
				Effect.andThen(Effect.catch(driver(raw.unsafe<Record<string, unknown>>(statement.sql, statement.parameters ?? [])), failed(statement.sql))),
				Effect.map((rows): ReadonlyArray<Record<string, unknown>> => rows),
			),
			(rows) => rows.length,
			traceOptions,
		)

	const decodeWith =
		<A>(schema: RowSchema<A>) =>
		(wire: ReadonlyArray<Record<string, unknown>>) => {
			const decode = Schema.decodeUnknownEffect(schema)
			return Effect.forEach(wire, (row, rowIndex) =>
				decode(row).pipe(
					Effect.mapError(
						(cause) =>
							decodeErrorFromCause({
								prefix: `row ${rowIndex} did not match the schema`,
								rowIndex,
								cause,
								dialect: dialect.name,
							}),
					),
				),
			)
		}

	const query = ((statement: StatementInput, schema?: RowSchema<unknown>) =>
		Effect.flatMap(
			resolve(statement),
			(resolved): Effect.Effect<ReadonlyArray<unknown>, DatabaseError | CompiledQueryDecodeError> =>
				schema === undefined ? rows(resolved) : Effect.flatMap(rows(resolved), decodeWith(schema)),
		)) as DatabaseApi["query"]

	const execute: DatabaseApi["execute"] = (statement) =>
		Effect.flatMap(resolve(statement), (resolved: Statement & TracedStatement) =>
			traceStatement(
				dialect,
				resolved,
				guard(resolved).pipe(
					Effect.andThen(Effect.catch(driver(command(raw.unsafe(resolved.sql, resolved.parameters ?? []))), failed(resolved.sql))),
					Effect.asVoid,
				),
				undefined,
				traceOptions,
			),
		)

	const compileFor = (
		runnable: Runnable,
		params: Record<string, unknown>,
	): Effect.Effect<CompiledQuery<any, any>, QueryBuilderError> => {
		if ("decodeRows" in runnable) {
			return runnable.dialect !== undefined && runnable.dialect !== dialect.name
				? Effect.die(
						new DatabaseError({
							message: `a query compiled for ${runnable.dialect} cannot run on a ${dialect.name} database; pass the query to run instead of compiling it`,
							sql: runnable.sql,
							reason: "DialectMismatch",
							cause: undefined,
						}),
					)
				: Effect.succeed(runnable)
		}
		if ("_tag" in runnable && runnable._tag === "CHUnionQuery") return compileUnion(runnable, params, { dialect })
		if ("_tag" in runnable && (runnable._tag === "CHInsert" || runnable._tag === "CHUpdate" || runnable._tag === "CHDelete")) {
			return compileCH(runnable, params, { dialect })
		}
		return compileCH(runnable as CHQuery<any, any, any, any>, params, { dialect })
	}

	// A write without RETURNING sends back no rows, so it runs the way `execute`
	// does: through `command`, which a ClickHouse client needs for a statement
	// with no result set.
	const run: DatabaseApi["run"] = (runnable, params) =>
		Effect.flatMap(fillDefaults(runnable as Runnable), (filled) =>
			Effect.flatMap(Effect.flatMap(compileFor(filled, params ?? {}), checkScope), (compiled) =>
				compiled.kind !== "select" && compiled.returning === undefined
					? Effect.as(execute(compiled), [])
					: Effect.flatMap(rows(compiled), (wire) => compiled.decodeRows(wire)),
			),
		) as Effect.Effect<any, any, any>

	// Whether the driver's insert id is this write's key. Postgres reports none.
	// SQLite's and D1's last rowid is the connection's, not the statement's: an
	// upsert that updated, or a WITHOUT ROWID table, leaves an earlier insert's,
	// so it is not read for an `onConflictDoUpdate`.
	const readsKey = (write: Runnable, kind: string): boolean =>
		kind === "insert" &&
		dialect.name !== "postgres" &&
		!(dialect.functions === "sqlite" && "_state" in write && (write as AnyInsert)._state.conflict?.action === "update")

	// The driver's own result of a write, which `unsafe(...).raw` returns: mysql2's
	// ResultSetHeader, @effect/sql-pg's and PGlite's results, node:sqlite's
	// `{ changes, lastInsertRowid }`, D1's result with its `meta`.
	const runWrite: DatabaseApi["runWrite"] = (write, params) =>
		Effect.flatMap(fillDefaults(write as Runnable), (filled) =>
			Effect.flatMap(Effect.flatMap(compileFor(filled, params ?? {}), checkScope), (compiled) =>
				dialect.name === "clickhouse"
					? Effect.die(
							new DatabaseError({
								message: "ClickHouse reports no affected rows or generated keys; use run for a ClickHouse write",
								sql: compiled.sql,
								reason: "WriteResultUnsupported",
								cause: undefined,
							}),
						)
					: traceStatement(
							dialect,
							compiled,
							guard(compiled).pipe(
								Effect.andThen(Effect.catch(driver(raw.unsafe(compiled.sql, compiled.parameters ?? []).raw), failed(compiled.sql))),
								Effect.flatMap((result) => writeResultOf(result, readsKey(filled, compiled.kind), compiled.sql)),
							),
							undefined,
							traceOptions,
						),
			),
		) as Effect.Effect<any, any, any>

	// Effect's SQLite drivers (node:sqlite, D1, …) have no streaming read: their
	// `.stream` dies with "executeStream not implemented". A SQLite-family
	// dialect reads the whole result as `run` does and emits it row by row.
	const cursorless = dialect.functions === "sqlite"

	const wireStream = (statement: Statement & TracedStatement): Stream.Stream<Record<string, unknown>, DatabaseError> =>
		cursorless
			? Stream.fromIterableEffect(rows(statement))
			: traceStream(
					dialect,
					statement,
					Stream.unwrap(
						Effect.as(
							guard(statement),
							driverStream(raw.unsafe<Record<string, unknown>>(statement.sql, statement.parameters ?? []).stream).pipe(
								Stream.catch((cause) => Stream.fromEffect(failed(statement.sql)(cause))),
							),
						),
					),
					traceOptions,
				)

	// Each row through the query's row schema, as `decodeRows` does for a whole result.
	const decodeStream = (
		compiled: CompiledQuery<any, any>,
		wire: Stream.Stream<Record<string, unknown>, DatabaseError>,
	): Stream.Stream<unknown, DatabaseError | CompiledQueryDecodeError> => {
		const schema = compiled.rowSchema
		if (schema === undefined) return wire
		const decode = Schema.decodeUnknownEffect(schema)
		return wire.pipe(
			mapRows((row, rowIndex) => {
				const decoded = decode(row)
				const exit = settled(decoded)
				if (exit !== undefined && Exit.isSuccess(exit)) return Effect.succeed(exit.value)
				return Effect.mapError(decoded, (cause) =>
					decodeErrorFromCause({
						prefix: `Compiled query row ${rowIndex} did not match its declared output schema`,
						rowIndex,
						cause,
						dialect: dialect.name,
						collection: compiled.collection,
					}),
				)
			}),
		)
	}

	const stream: DatabaseApi["stream"] = (runnable, params) =>
		Stream.unwrap(
			Effect.flatMap(fillDefaults(runnable as Runnable), (filled) =>
				Effect.map(Effect.flatMap(compileFor(filled, params ?? {}), checkScope), (compiled) =>
					compiled.kind !== "select" && compiled.returning === undefined
						? Stream.fromEffectDrain(execute(compiled))
						: decodeStream(compiled, wireStream(compiled)),
				),
			),
		) as Stream.Stream<any, any, any>

	// D1's client sends a list of statements as one atomic request. It is read
	// off the client, as D1 offers no transaction to run them in otherwise.
	// Every client has a `batch` from Effect 4.2, but most run the statements
	// one at a time, so elsewhere it is no substitute for a transaction.
	const clientBatch = (sql as { readonly batch?: unknown }).batch
	const nativeBatch = dialect.functions === "sqlite" ? clientBatch : undefined
	// @effect/sql-pg's sends them in one write and reads every result in one
	// round trip, on the open transaction's connection when there is one.
	const oneTrip = dialect.name === "postgres" && sql.driver === "pg" && typeof clientBatch === "function"
	const batch: DatabaseApi["batch"] = (queries, params) => {
		const list = queries as unknown as ReadonlyArray<Runnable>
		const prepared = Effect.forEach(list, (runnable) =>
			Effect.flatMap(fillDefaults(runnable), (filled) => Effect.flatMap(compileFor(filled, params ?? {}), checkScope)),
		)
		const decodeAll = (compiled: ReadonlyArray<CompiledQuery<any, any>>, wire: ReadonlyArray<ReadonlyArray<Record<string, unknown>>>) =>
			Effect.forEach(compiled, (query, index) =>
				query.kind !== "select" && query.returning === undefined ? Effect.succeed([]) : query.decodeRows(wire[index] ?? []),
			)
		const viaBatch = (compiled: ReadonlyArray<CompiledQuery<any, any>>) =>
			Effect.gen(function* () {
				for (const statement of compiled) yield* guard(statement)
				const statements = compiled.map((statement) => raw.unsafe<Record<string, unknown>>(statement.sql, statement.parameters))
				const wire = yield* traceBatch(
					dialect,
					compiled,
					driver(
						(clientBatch as (statements: ReadonlyArray<unknown>) => Effect.Effect<ReadonlyArray<ReadonlyArray<Record<string, unknown>>>, unknown>).call(
							sql,
							statements,
						),
					).pipe(Effect.mapError(toDatabaseError(compiled.map((statement) => statement.sql).join(";\n")))),
					traceOptions,
				) as Effect.Effect<ReadonlyArray<ReadonlyArray<Record<string, unknown>>>, DatabaseError>
				return yield* decodeAll(compiled, wire)
			})
		const inTransaction = (compiled: ReadonlyArray<CompiledQuery<any, any>>) =>
			transaction(
				Effect.forEach(compiled, (query) =>
					query.kind !== "select" && query.returning === undefined
						? Effect.as(execute(query), [])
						: Effect.flatMap(rows(query), (wire) => query.decodeRows(wire)),
				),
			)
		return Effect.flatMap(prepared, (compiled): Effect.Effect<unknown, unknown, unknown> =>
			typeof nativeBatch === "function" && capabilities.support === "none"
				? viaBatch(compiled)
				: oneTrip && compiled.length > 1
					? // Reads too: the client's transaction may carry an isolation level or a role.
						transaction(viaBatch(compiled))
					: inTransaction(compiled),
		).pipe(
			Effect.withSpan("effect_orm.batch", { attributes: { "db.operation.batch.size": list.length } }),
		) as Effect.Effect<any, any, any>
	}

	const retryContention = <A, E, R>(effect: Effect.Effect<A, E, R>, retry?: RetryOptions) =>
		Effect.flatMap(Effect.serviceOption(sql.transactionService), (open): Effect.Effect<A, E | TransactionOptionsRejected, R> =>
			Option.isSome(open)
				? Effect.fail(
						new TransactionOptionsRejected({
							message:
								"retryContention inside an open transaction cannot retry: a serialization failure aborts the whole transaction. Retry the outermost transaction instead",
						}),
					)
				: Effect.retry(effect, {
						while: isContention,
						times: retry?.times ?? 3,
						schedule: retry?.schedule ?? Schedule.exponential("50 millis"),
					}),
		)

	// Postgres answers the COMMIT of an aborted transaction with ROLLBACK and no
	// error. `@effect/sql-pg` checks for that; `@effect/sql-pglite` does not. Any
	// statement in one is refused with 25P02.
	const refuseAborted = Effect.catch(Effect.asVoid(driver(raw.unsafe("SELECT 1"))), (cause) =>
		Effect.fail(
			new TransactionCommitFailed({
				message: "COMMIT failed: a statement failed and its error was caught, so the server rolled the transaction back; run a statement that may fail in a nested transaction",
				reason: reasonOf(cause),
				sqlState: sqlStateOf(cause),
				cause,
			}),
		),
	)

	const once = <A, E, R>(
		body: Effect.Effect<A, E, R>,
		options: TransactionOptions,
	): Effect.Effect<A, E | DatabaseError | TransactionError, Exclude<R, Transaction>> =>
		Effect.gen(function* () {
			if (capabilities.support === "none") {
				return yield* new TransactionUnsupported({
					dialect: dialect.name,
					message: `${dialect.name} has no transactions; nothing was sent`,
				})
			}
			const parent = yield* Effect.serviceOption(sql.transactionService)
			const depth = Option.isSome(parent) ? parent.value[1] + 1 : 0
			const settings = settingsOf(options)
			if (depth > 0) {
				if (hasSettings(settings) || options.retry !== undefined) {
					return yield* new TransactionOptionsRejected({
						message:
							"a nested transaction cannot set isolationLevel, accessMode, deferrable or retry; they belong to the outermost transaction",
					})
				}
				if (!capabilities.savepoints) {
					return yield* new TransactionUnsupported({
						dialect: dialect.name,
						message: `${dialect.name} has no savepoints, so transactions cannot nest`,
					})
				}
			} else {
				if (settings.isolationLevel !== undefined && !capabilities.isolationLevels.includes(settings.isolationLevel)) {
					return yield* new TransactionOptionsRejected({
						message: `${dialect.name} does not support isolation level ${settings.isolationLevel}`,
					})
				}
				if (settings.accessMode !== undefined && !capabilities.accessModes) {
					return yield* new TransactionOptionsRejected({ message: `${dialect.name} does not support access modes` })
				}
				if (settings.deferrable !== undefined && !capabilities.deferrable) {
					return yield* new TransactionOptionsRejected({ message: `${dialect.name} does not support deferrable transactions` })
				}
			}

			const outer = yield* Effect.serviceOption(Transaction)
			const info: TransactionInfo =
				depth === 0 || Option.isNone(outer)
					? { depth, isolationLevel: settings.isolationLevel, accessMode: settings.accessMode }
					: { ...outer.value, depth }
			// Settings travel in BEGIN when the dialect can write one, else as a
			// `SET TRANSACTION` run first. Top level only: a savepoint takes no
			// settings. Without settings the client keeps its own BEGIN (SQLite's
			// `BEGIN IMMEDIATE`, for one).
			const beginHook = capabilities.beginTransaction
			const begin = depth === 0 && beginHook !== undefined ? beginHook(settings) : undefined
			const setTransaction = depth === 0 && beginHook === undefined ? capabilities.setTransaction(settings) : undefined
			const enclosing = depth > 0 ? yield* openState : undefined
			const server: ServerState = enclosing?.server ?? { rolledBack: undefined, failed: false }
			// A savepoint in a transaction the server has ended would commit what it holds.
			if (server.rolledBack !== undefined) return yield* server.rolledBack
			const state: OpenState = { open: true, client: sql, server }
			let bodyExit: Exit.Exit<unknown, unknown> | undefined

			const inner = Effect.gen(function* () {
				if (setTransaction !== undefined) yield* execute({ sql: setTransaction })
				const value = yield* body
				// The body caught the error, but nothing it wrote is left to commit.
				if (server.rolledBack !== undefined) return yield* server.rolledBack
				if (depth === 0 && server.failed && dialect.functions === "postgres") yield* refuseAborted
				return value
			}).pipe(
				// The reference applies to every top-level transaction started while it
				// is provided; clear it for the body, so a transaction on another client
				// keeps that client's BEGIN.
				(effect) => (begin === undefined ? effect : Effect.provideService(effect, SqlClient.BeginTransaction, undefined)),
				Effect.provideService(Transaction, info),
				Effect.provideService(TransactionOpen, state),
				Effect.onExit((exit) =>
					Effect.sync(() => {
						bodyExit = exit
					}),
				),
				Effect.catchCause((cause): Effect.Effect<never, unknown> =>
					Cause.hasDies(cause) && !Cause.hasInterrupts(cause) ? Effect.fail(new BodyDefect(cause)) : Effect.failCause(cause),
				),
			)

			const transaction =
				begin === undefined
					? sql.withTransaction(inner)
					: Effect.andThen(
							observe({ sql: begin }),
							sql.withTransaction(inner).pipe(Effect.provideService(SqlClient.BeginTransaction, begin)),
						)
			const exit = yield* Effect.exit(transaction.pipe(Effect.ensuring(committed(state))))
			if (Exit.isSuccess(exit)) return exit.value
			return yield* restoreCause<E>(exit.cause, bodyExit, depth, begin, depth > 0 ? state.server.rolledBack : undefined)
		}).pipe(
			Effect.withSpan("effect_orm.transaction", {
				// Semconv defines no transaction attributes, and `db.*` is reserved for it.
				attributes: {
					...(options.isolationLevel !== undefined && { "effect_orm.transaction.isolation_level": options.isolationLevel }),
					...(options.accessMode !== undefined && { "effect_orm.transaction.access_mode": options.accessMode }),
				},
			}),
		) as Effect.Effect<A, E | DatabaseError | TransactionError, Exclude<R, Transaction>>

	const transaction: DatabaseApi["transaction"] = (body, options = {}) =>
		options.retry === undefined
			? once(body, options)
			: retryContention(once(body, options), options.retry === "contention" ? undefined : options.retry)

	const database: DatabaseApi<Functions> = { dialect, run, runWrite, batch, stream, query, execute, transaction, retryContention }
	const madeFrom: MadeFrom = { client: sql, run }
	return Object.assign(database, { [MadeFrom]: madeFrom })
}

const field = (value: unknown, key: string): unknown =>
	typeof value === "object" && value !== null && key in value ? (value as Record<string, unknown>)[key] : undefined

// A count or key as a driver sends it: a number, a bigint (node:sqlite), or a
// string past 2^53 (mysql2 with `supportBigNumbers`). Past 2^53 it is not
// exact as a number, so it fails rather than being rounded.
const integerOf = (value: unknown, what: string, sql: string): Effect.Effect<number | undefined, DatabaseError> => {
	if (value === undefined || value === null) return Effect.succeed(undefined)
	const n = typeof value === "number" ? value : typeof value === "bigint" || typeof value === "string" ? Number(value) : Number.NaN
	return Number.isSafeInteger(n) && String(value) === String(n)
		? Effect.succeed(n)
		: Effect.fail(
				new DatabaseError({
					message: `the driver reported ${what} ${String(value)}, which is not a safe JavaScript integer`,
					sql,
					reason: "UnsafeInteger",
					cause: undefined,
				}),
			)
}

/** @internal — what a driver's raw write result says, whichever driver sent it. */
export const writeResultOf = (result: unknown, readKey: boolean, sql: string): Effect.Effect<WriteResult, DatabaseError> =>
	Effect.gen(function* () {
		const meta = field(result, "meta")
		const affected = field(result, "affectedRows") ?? field(result, "rowCount") ?? field(result, "changes") ?? field(meta, "changes")
		const affectedRows = yield* integerOf(affected, "affected rows", sql)
		// The write has already run, and outside a transaction it is committed, so this
		// is an error in the channel, not a defect that would read as "nothing happened".
		if (affectedRows === undefined) {
			return yield* new DatabaseError({
				message:
					"the write ran, but the SQL client returned no affected-row count; runWrite reads @effect/sql-mysql2, @effect/sql-pg, PGlite, node:sqlite and D1 results",
				sql,
				reason: "WriteResultUnsupported",
				cause: undefined,
			})
		}
		// node:sqlite's and D1's last rowid outlives the insert that set it, so it is
		// read only for an insert that wrote a row. mysql2 reports 0 for no key; 0 is
		// a valid SQLite rowid, so only mysql2's 0 means none.
		if (!readKey || affectedRows === 0) return { affectedRows, insertId: undefined }
		const mysqlKey = yield* integerOf(field(result, "insertId"), "insert id", sql)
		if (mysqlKey !== undefined) return { affectedRows, insertId: mysqlKey === 0 ? undefined : mysqlKey }
		const insertId = yield* integerOf(field(result, "lastInsertRowid") ?? field(meta, "last_row_id"), "insert id", sql)
		return { affectedRows, insertId }
	})

/**
 * Turn what came out of `withTransaction` back into what the caller should see.
 * Effect fails with the `SqlError` of a failed COMMIT (or dies, when cleanup
 * after it failed too), and dies on a failed ROLLBACK, which replaces the body's
 * own exit. Body defects were carried through as `BodyDefect`, so any other
 * defect that is a `SqlError` came from transaction control. `begin` is the
 * statement that started the transaction, when it was not the client's BEGIN.
 * `deadlock` ended the transaction this savepoint was in: ROLLBACK TO SAVEPOINT
 * then fails too, so the cause is the deadlock, or the body's own defect or
 * interruption.
 */
const restoreCause = <E>(
	cause: Cause.Cause<unknown>,
	bodyExit: Exit.Exit<unknown, unknown> | undefined,
	depth: number,
	begin: string | undefined,
	deadlock: DatabaseError | undefined,
): Effect.Effect<never, E | DatabaseError | TransactionCommitFailed | TransactionRollbackFailed> => {
	if (deadlock !== undefined && !Cause.hasInterrupts(cause)) {
		return bodyExit !== undefined && Exit.isFailure(bodyExit) && (Cause.hasDies(bodyExit.cause) || Cause.hasInterrupts(bodyExit.cause))
			? Effect.failCause(bodyExit.cause as Cause.Cause<E>)
			: Effect.fail(deadlock)
	}
	const failure = Cause.findError(cause)
	if (failure._tag === "Success" && failure.success instanceof BodyDefect) {
		return Effect.failCause(failure.success.cause as Cause.Cause<E>)
	}
	const defect = Cause.findDefect(cause)
	// The body succeeded, so a `SqlError` here came from COMMIT or RELEASE.
	if (bodyExit !== undefined && Exit.isSuccess(bodyExit)) {
		const error =
			failure._tag === "Success" && isSqlError(failure.success)
				? failure.success
				: defect._tag === "Success" && isSqlError(defect.success)
					? defect.success
					: undefined
		if (error === undefined) return Effect.failCause(cause as Cause.Cause<E>)
		const sqlState = sqlStateOf(error)
		const errorCode = errorCodeOf(error)
		return Effect.fail(
			new TransactionCommitFailed({
				message: `${depth === 0 ? "COMMIT" : "releasing the savepoint"} failed: ${firstLine(error)}`,
				reason: reasonOf(error),
				...(sqlState === undefined ? undefined : { sqlState }),
				...(errorCode === undefined ? undefined : { errorCode }),
				cause: error,
			}),
		)
	}
	if (defect._tag === "Success" && isSqlError(defect.success)) {
		const error = defect.success
		// The body never ran: BEGIN or SAVEPOINT died, not ROLLBACK.
		if (bodyExit === undefined) return Effect.fail(toDatabaseError(depth === 0 ? (begin ?? "BEGIN") : "SAVEPOINT")(error))
		// An interrupted transaction whose ROLLBACK died stays interrupted.
		if (Cause.hasInterrupts(bodyExit.cause)) return Effect.failCause(bodyExit.cause as Cause.Cause<E>)
		return Effect.fail(
			new TransactionRollbackFailed({
				message: `ROLLBACK failed after the transaction body failed: ${firstLine(error)}`,
				bodyCause: bodyExit.cause,
				cause: error,
			}),
		)
	}
	// BEGIN or SAVEPOINT failed before the body ran.
	if (bodyExit === undefined && failure._tag === "Success" && isSqlError(failure.success)) {
		return Effect.fail(toDatabaseError(depth === 0 ? (begin ?? "BEGIN") : "SAVEPOINT")(failure.success))
	}
	return Effect.failCause(cause as Cause.Cause<E>)
}

/** A `Database` layer over the `SqlClient` in context. */
export const layerSqlClient = (options: FromSqlClientOptions): Layer.Layer<Database, never, SqlClient.SqlClient> =>
	Layer.effect(
		Database,
		Effect.gen(function* () {
			return fromSqlClient<string>(yield* SqlClient.SqlClient, options)
		}),
	)

/** `run` on the `Database` in context. */
export const run = <Q extends Runnable, const Given extends object = {}>(
	query: Q &
		RunCheck<Q> &
		ParamsSatisfied<QueryParams<Q>, Given> &
		DialectSatisfied<QueryParams<Q>, string> &
		SourcesSatisfied<QueryParams<Q>>,
	params?: Given,
): Effect.Effect<
	ReadonlyArray<RowOf<Q>>,
	DatabaseError | QueryBuilderError | CompiledQueryDecodeError,
	Database | RequirementsOf<Q>
> => Effect.flatMap(Effect.service(Database), (db) => db.run(query, params))

/** `batch` on the `Database` in context. */
export const batch = <const Qs extends ReadonlyArray<Runnable>, const Given extends object = {}>(
	queries: Qs & BatchCheck<Qs, Given, string>,
	params?: Given,
): Effect.Effect<
	BatchRows<Qs>,
	DatabaseError | QueryBuilderError | CompiledQueryDecodeError | TransactionError,
	Database | RequirementsOf<Qs[number]>
> => Effect.flatMap(Effect.service(Database), (db) => db.batch(queries as never, params))

/** What `run` can fail with. */
type RunError = DatabaseError | QueryBuilderError | CompiledQueryDecodeError

const cardinalityError = (expected: ResultCardinalityError["expected"], rows: number) =>
	new ResultCardinalityError({
		message: `expected ${expected === "one" ? "exactly one row" : expected === "atMostOne" ? "at most one row" : "at least one row"}, got ${rows}`,
		expected,
		rows,
	})

/**
 * `run`, for a query that must return exactly one row. Zero rows or more than
 * one fail with `ResultCardinalityError`. No `LIMIT` is added, so a duplicate
 * is found, not hidden.
 */
export const runOne = <Q extends Runnable, const Given extends object = {}>(
	query: Q &
		RunCheck<Q> &
		ParamsSatisfied<QueryParams<Q>, Given> &
		DialectSatisfied<QueryParams<Q>, string> &
		SourcesSatisfied<QueryParams<Q>>,
	params?: Given,
): Effect.Effect<RowOf<Q>, RunError | ResultCardinalityError, Database | RequirementsOf<Q>> =>
	Effect.flatMap(run(query, params), (rows) =>
		Arr.isReadonlyArrayNonEmpty(rows) && rows.length === 1 ? Effect.succeed(rows[0]) : Effect.fail(cardinalityError("one", rows.length)),
	)

/**
 * `run`, for a query that returns at most one row: `Option.none()` for zero
 * rows, `Option.some(row)` for one. More than one fails with
 * `ResultCardinalityError`. No `LIMIT` is added.
 */
export const runOption = <Q extends Runnable, const Given extends object = {}>(
	query: Q &
		RunCheck<Q> &
		ParamsSatisfied<QueryParams<Q>, Given> &
		DialectSatisfied<QueryParams<Q>, string> &
		SourcesSatisfied<QueryParams<Q>>,
	params?: Given,
): Effect.Effect<Option.Option<RowOf<Q>>, RunError | ResultCardinalityError, Database | RequirementsOf<Q>> =>
	Effect.flatMap(run(query, params), (rows) =>
		rows.length > 1 ? Effect.fail(cardinalityError("atMostOne", rows.length)) : Effect.succeed(Arr.head(rows)),
	)

/**
 * `run`, for a query that must return at least one row. Zero rows fail with
 * `ResultCardinalityError`; otherwise every row comes back, typed as a
 * non-empty array.
 */
export const runNonEmpty = <Q extends Runnable, const Given extends object = {}>(
	query: Q &
		RunCheck<Q> &
		ParamsSatisfied<QueryParams<Q>, Given> &
		DialectSatisfied<QueryParams<Q>, string> &
		SourcesSatisfied<QueryParams<Q>>,
	params?: Given,
): Effect.Effect<Arr.NonEmptyReadonlyArray<RowOf<Q>>, RunError | ResultCardinalityError, Database | RequirementsOf<Q>> =>
	Effect.flatMap(run(query, params), (rows) =>
		Arr.isReadonlyArrayNonEmpty(rows) ? Effect.succeed(rows) : Effect.fail(cardinalityError("nonEmpty", 0)),
	)

/** `runWrite` on the `Database` in context. */
export const runWrite = <Q extends Write, const Given extends object = {}>(
	query: Q &
		ParamsSatisfied<QueryParams<Q>, Given> &
		DialectSatisfied<QueryParams<Q>, string> &
		SourcesSatisfied<QueryParams<Q>>,
	params?: Given,
): Effect.Effect<WriteResult, DatabaseError | QueryBuilderError, Database | RequirementsOf<Q>> =>
	Effect.flatMap(Effect.service(Database), (db) => db.runWrite(query, params))

/** `stream` on the `Database` in context. */
export const stream = <Q extends Runnable, const Given extends object = {}>(
	query: Q &
		RunCheck<Q> &
		ParamsSatisfied<QueryParams<Q>, Given> &
		DialectSatisfied<QueryParams<Q>, string> &
		SourcesSatisfied<QueryParams<Q>>,
	params?: Given,
): Stream.Stream<RowOf<Q>, DatabaseError | QueryBuilderError | CompiledQueryDecodeError, Database | RequirementsOf<Q>> =>
	Stream.unwrap(Effect.map(Effect.service(Database), (db) => db.stream(query, params)))

/** `query` on the `Database` in context. */
export const query: {
	(statement: StatementInput): Effect.Effect<ReadonlyArray<Record<string, unknown>>, DatabaseError, Database>
	<A>(
		statement: StatementInput,
		schema: RowSchema<A>,
	): Effect.Effect<ReadonlyArray<A>, DatabaseError | CompiledQueryDecodeError, Database>
} = ((statement: StatementInput, schema?: RowSchema<unknown>) =>
	Effect.flatMap(
		Effect.service(Database),
		(db): Effect.Effect<ReadonlyArray<unknown>, DatabaseError | CompiledQueryDecodeError> =>
			schema === undefined ? db.query(statement) : db.query(statement, schema),
	)) as typeof query

/** `execute` on the `Database` in context. */
export const execute = (statement: StatementInput): Effect.Effect<void, DatabaseError, Database> =>
	Effect.flatMap(Effect.service(Database), (db) => db.execute(statement))

/**
 * Mark an effect as correct only inside a transaction. It adds `Transaction`
 * to the requirements, so it does not compile until `transaction` wraps it, as
 * an `Effect.fn` pipe argument or with `.pipe`:
 *
 * ```ts
 * const revokeFamily = Effect.fn("revokeFamily")(function* (family: string) { ... }, Db.requireTransaction)
 * ```
 */
export const requireTransaction = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | Transaction> =>
	Effect.andThen(Effect.service(Transaction), self)

/**
 * Queue `effect` to run after the outermost transaction commits, and never if
 * it rolls back: an SMS, an HTTP call, a job enqueue. Effect's own
 * `SqlClient.afterCommit` does the queueing (savepoints, ordering, rollback);
 * this adds `Transaction` to the requirements, like `requireTransaction`, so
 * work queued outside a transaction does not compile instead of running at once.
 *
 * A hook that fails does not fail the committed transaction: its cause goes to
 * the `ErrorReporter`s in context and to an error log. Hooks run at most once;
 * work that must happen belongs in an outbox table written in the transaction.
 *
 * ```ts
 * yield* Db.afterCommit(sms.send(phone, text))
 * ```
 */
export const afterCommit = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<void, never, R | Transaction> =>
	Effect.gen(function* () {
		yield* Transaction
		const state = yield* Effect.serviceOption(TransactionOpen)
		if (Option.isNone(state)) {
			return yield* Effect.die(new Error("Db.afterCommit: no transaction opened by Db.transaction is open"))
		}
		yield* state.value.client.afterCommit(
			effect.pipe(
				Effect.catchCause((cause) =>
					ErrorReporter.report(cause).pipe(
						Effect.andThen(Effect.logError("afterCommit hook failed after the transaction committed", cause)),
					),
				),
				Effect.asVoid,
				// Effect drops its own transaction from the hook's context; drop ours too,
				// so a statement in the hook does not trip the closed-transaction guard.
				Effect.updateContext((context: Context.Context<R>) => Context.omit(TransactionOpen, Transaction)(context) as Context.Context<R>),
			),
		)
	})

/**
 * `transaction` on the `Database` in context. Data-first or pipeable, so it
 * also fits as an `Effect.fn` pipe argument:
 *
 * ```ts
 * const rotate = Effect.fn("rotate")(function* () { ... }, Db.transaction({ retry: "contention" }))
 * ```
 */
export const transaction: {
	(
		options?: TransactionOptions,
	): <A, E, R>(
		body: Effect.Effect<A, E, R>,
	) => Effect.Effect<A, E | DatabaseError | TransactionError, Exclude<R, Transaction> | Database>
	<A, E, R>(
		body: Effect.Effect<A, E, R>,
		options?: TransactionOptions,
	): Effect.Effect<A, E | DatabaseError | TransactionError, Exclude<R, Transaction> | Database>
} = dual(
	(args) => Effect.isEffect(args[0]),
	<A, E, R>(body: Effect.Effect<A, E, R>, options?: TransactionOptions) =>
		Effect.flatMap(Effect.service(Database), (db) => db.transaction(body, options)),
)

/** `retryContention` on the `Database` in context. Data-first or pipeable. */
export const retryContention: {
	(
		options?: RetryOptions,
	): <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E | TransactionOptionsRejected, R | Database>
	<A, E, R>(effect: Effect.Effect<A, E, R>, options?: RetryOptions): Effect.Effect<A, E | TransactionOptionsRejected, R | Database>
} = dual(
	(args) => Effect.isEffect(args[0]),
	<A, E, R>(effect: Effect.Effect<A, E, R>, options?: RetryOptions) =>
		Effect.flatMap(Effect.service(Database), (db) => db.retryContention(effect, options)),
)
