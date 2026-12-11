// Keyset pagination: walking every page gives the query's own rows, in order.
//
// The oracle is the query itself. `paginate` adds a seek, an ORDER BY and a
// LIMIT; the pages it returns, concatenated, must be exactly what the same
// query returns ordered by the same key in one go. Nothing is skipped or
// repeated, and no column changes value because it was read a page at a time.
//
// Two properties:
//
//   pages match the query   generated fixtures, any non-NULL sort key ending in
//                           the unique id, sometimes with a window column over
//                           the whole result (a running count), on every target
//   sub-millisecond keys    timestamps that share a millisecond and differ below
//                           it (DateTime64(9), timestamptz's microseconds), the
//                           precision a JS instant cannot hold
import { DateTime, Effect, Option } from "effect"
import { afterAll, describe, expect, it } from "vitest"
import * as CH from "@maple-dev/effect-orm/clickhouse"
import * as Db from "@maple-dev/effect-orm/database"
import * as MySQL from "@maple-dev/effect-orm/mysql"
import * as PG from "@maple-dev/effect-orm/postgres"
import * as SQLite from "@maple-dev/effect-orm/sqlite"
import { Gen } from "../../effect-prop/src/index"
import { closeAll, targets, type FuzzDialect, type FuzzTarget } from "./dialects"
import { fixture, fixtureContext } from "./fixtures"
import { FuzzFailure, property, withContext } from "./harness"
import { normalize } from "./values"

afterAll(closeAll)

const sqlDialects: Record<string, CH.Dialect<any>> = {
	clickhouse: CH.clickhouseDialect,
	postgres: PG.postgresDialect,
	sqlite: SQLite.sqliteDialect,
	d1: SQLite.d1Dialect,
	mysql: MySQL.mysqlDialect,
	mariadb: MySQL.mariadbDialect,
}

/** `count() OVER (ORDER BY Id)`, a running count over the whole result, where the builder has windows. */
const windows: Record<string, ((count: CH.Expr<number>, id: CH.Expr<number>) => CH.Expr<number>) | undefined> = {
	clickhouse: (count, id) => CH.over(count, CH.windowSpec({ orderBy: [[id, "asc"]] })),
	postgres: (count, id) => PG.over(count as never, PG.windowSpec({ orderBy: [[id, "asc"]] })) as never,
	sqlite: (count, id) => SQLite.over(count as never, SQLite.windowSpec({ orderBy: [[id, "asc"]] })) as never,
	d1: (count, id) => SQLite.over(count as never, SQLite.windowSpec({ orderBy: [[id, "asc"]] })) as never,
}

/** A `Database` whose `run` compiles for the dialect and runs on the target: what `paginate` reads through. */
const databaseFor = (dialect: FuzzDialect, target: FuzzTarget, sent: Array<string>): Db.DatabaseApi =>
	({
		dialect: sqlDialects[dialect.name]!,
		run: (query: any, params?: Record<string, unknown>) =>
			Effect.gen(function* () {
				const compiled = yield* Effect.orDie(dialect.module.compile(query, params))
				sent.push(compiled.sql)
				const outcome = yield* Effect.promise(() => target.run(compiled))
				if (outcome._tag !== "Rows") return yield* Effect.die(new FuzzFailure(`a page failed: ${outcome._tag}: ${outcome.message}`, { sql: compiled.sql, parameters: compiled.parameters, outcome }))
				return outcome.rows
			}),
	}) as never

type Direction = "asc" | "desc"

/** Every page of `query` under `orderBy`, concatenated; fails on a walk longer than `bound` pages. */
const walk = (db: Db.DatabaseApi, query: any, orderBy: ReadonlyArray<readonly [string, Direction]>, limit: number, params: Record<string, unknown>, bound: number) =>
	Effect.gen(function* () {
		const rows: Array<unknown> = []
		let after: string | undefined
		for (let pages = 1; ; pages++) {
			if (pages > bound) return yield* Effect.die(new FuzzFailure(`paginate did not finish within ${bound} pages`, { rows }))
			const page = yield* Db.paginate(query, { orderBy: orderBy as never, limit, after }, params as never)
			rows.push(...page.rows)
			if (Option.isNone(page.nextCursor)) return rows
			after = page.nextCursor.value
		}
	}).pipe(Effect.provideService(Db.Database, db))

const pick = (rows: ReadonlyArray<unknown>, aliases: ReadonlyArray<string>) =>
	rows.map((row) => normalize(Object.fromEntries(aliases.map((alias) => [alias, (row as Record<string, unknown>)[alias]]))))

// Pages match the query

const KEYS = ["amount", "customer", "status", "created"] as const
const direction = Gen.element<ReadonlyArray<Direction>>("asc", "desc")
const keyset = Gen.gen(function* () {
	const keys: Array<readonly [string, Direction]> = []
	for (const key of yield* Gen.subsequence(KEYS)) keys.push([key, yield* direction])
	keys.push(["id", yield* direction])
	return keys
})

describe("paginate walks the query's rows", () => {
	for (const { dialect, target } of targets) {
		const name = `pages match the query (${target.name})`
		const window = windows[dialect.name]
		const input = Gen.struct({
			fixture,
			orderBy: keyset,
			limit: Gen.int(1, 4),
			window: window === undefined ? Gen.constant(false) : Gen.boolean,
			tenant: Gen.boolean,
		})
		it.skipIf(!target.available)(name, () =>
			property(
				name,
				input,
				async ({ fixture: data, orderBy, limit, window: wanted, tenant }) => {
					// A pinned input may ask for a window on a dialect whose builder has none (MySQL).
					const windowed = wanted && window !== undefined
					const ctx = fixtureContext(dialect, data)
					const aliases = ["id", "amount", "customer", "status", "created", ...(windowed ? ["running"] : [])]
					let query: any = ctx.from(ctx.orders).select(($: any) => ({
						id: $.Id,
						amount: $.Amount,
						customer: $.Customer,
						status: $.Status,
						created: $.Created,
						...(windowed ? { running: window!(ctx.fn.count(), $.Id) } : {}),
					}))
					if (tenant) query = query.where(($: any) => [$.OrgId.eq(dialect.module.param.string("orgId"))])
					const params = tenant ? { orgId: "org_1" } : {}
					const whole = await Effect.runPromise(Effect.orDie(dialect.module.compile(query.orderBy(...orderBy), params)))
					const expected = await target.run(whole)
					const sent: Array<string> = []
					const exit = await Effect.runPromiseExit(walk(databaseFor(dialect, target, sent), query, orderBy, limit, params, data.orders.length + 2))
					await withContext({ sql: whole.sql, pages: sent, expected }, () => {
						expect(expected._tag).toBe("Rows")
						if (expected._tag !== "Rows") return
						expect(exit._tag, String(exit._tag === "Failure" ? exit.cause : "")).toBe("Success")
						if (exit._tag !== "Success") return
						expect(pick(exit.value, aliases)).toEqual(pick(expected.rows, aliases))
					})
				},
				{ runs: 40 },
			), 300_000)
	}
})

// Sub-millisecond keys

/** Timestamps in four milliseconds, each with digits below the millisecond, so many share one. */
const instants = Gen.array(Gen.struct({ ms: Gen.int(0, 3), below: Gen.int(0, 999_999) }), { minLength: 1, maxLength: 10 })

interface Precise {
	readonly sql: string
	/** The fraction of a second's digits this type keeps. */
	readonly digits: 6 | 9
	readonly table: CH.Table<"events", any>
	/** The rows as a CTE body, `Id` and `At`. */
	readonly source: (rows: ReadonlyArray<readonly [number, string]>) => string
}

const precise: Record<string, Precise> = {
	clickhouse: {
		sql: "DateTime64(9)",
		digits: 9,
		table: CH.table("events", { external: true, columns: { Id: CH.uint32, At: CH.precision(CH.dateTime64, 9) } }),
		source: (rows) => `SELECT * FROM values('Id UInt32, At DateTime64(9, \\'UTC\\')', ${rows.map(([id, at]) => `(${id}, '${at}')`).join(", ")})`,
	},
	postgres: {
		sql: "timestamptz",
		digits: 6,
		table: PG.table("events", { external: true, columns: { Id: PG.int4, At: PG.timestamptz } }) as never,
		source: (rows) => `SELECT * FROM (VALUES ${rows.map(([id, at]) => `(${id}, '${at}+00'::timestamptz)`).join(", ")}) AS t("Id", "At")`,
	},
}

describe("paginate keeps sub-millisecond keys", () => {
	for (const { dialect, target } of targets) {
		const types = precise[dialect.name]
		if (types === undefined) continue
		const name = `sub-millisecond keys (${target.name}, ${types.sql})`
		const input = Gen.struct({ instants, at: direction, id: direction, limit: Gen.int(1, 3) })
		it.skipIf(!target.available)(name, () =>
			property(
				name,
				input,
				async ({ instants: data, at, id, limit }) => {
					const below = (n: number) => String(n).padStart(6, "0").slice(0, types.digits - 3)
					const rows = data.map((t, i) => [i + 1, `2026-01-01 00:00:00.${String(t.ms).padStart(3, "0")}${below(t.below)}`] as const)
					const query: any = dialect.module.from(types.table).withCTE("events", types.source(rows)).select("Id", "At")
					const order = (x: number, y: number, dir: Direction) => (dir === "asc" ? x - y : y - x)
					const expected = rows
						.map(([rowId, text]) => ({ id: rowId, at: Number(text.slice(20)) }))
						.sort((a, b) => order(a.at, b.at, at) || order(a.id, b.id, id))
						.map((row) => row.id)
					const sent: Array<string> = []
					const exit = await Effect.runPromiseExit(walk(databaseFor(dialect, target, sent), query, [["At", at], ["Id", id]], limit, {}, rows.length + 2))
					await withContext({ rows, pages: sent }, () => {
						expect(exit._tag, String(exit._tag === "Failure" ? exit.cause : "")).toBe("Success")
						if (exit._tag !== "Success") return
						expect(exit.value.map((row) => (row as { Id: number }).Id)).toEqual(expected)
						// The decoded instant is the key's millisecond, whatever digits follow it.
						for (const row of exit.value as ReadonlyArray<{ Id: number; At: DateTime.Utc }>) {
							const text = rows[row.Id - 1]![1]
							expect(DateTime.toEpochMillis(row.At)).toBe(Date.parse(`${text.slice(0, 23).replace(" ", "T")}Z`))
						}
					})
				},
				{ runs: 60 },
			), 300_000)
	}
})
