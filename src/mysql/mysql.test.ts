import * as MysqlClient from "@effect/sql-mysql2/MysqlClient"
import { DateTime, Effect, Redacted, Schema, Stream } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { describe, expect, it } from "vitest"
import type { Dialect } from "../ch/dialect"
import * as Db from "../database"
import * as CH from "../clickhouse"
import * as MySQL from "../mysql"
import * as PG from "../postgres"
import * as SQLite from "../sqlite"

const Items = MySQL.table("items", {
	id: MySQL.bigint,
	note: MySQL.text,
	enabled: MySQL.boolean,
	score: MySQL.nullable(MySQL.double),
	at: MySQL.datetime,
})

describe("the MySQL dialect", () => {
	it("selects a condition as a boolean, NULL (unknown) as false", () => {
		const compiled = MySQL.compileUnsafe(
			MySQL.from(Items).select(($) => ({ set: MySQL.asBoolean($.note.isNotNull().and($.note.neq(""))) })),
		)
		expect(compiled.sql.replace(/\s+/g, " ").trim()).toBe(
			"SELECT (((`items`.`note` IS NOT NULL AND `items`.`note` != ?)) IS TRUE) AS `set` FROM `items`",
		)
		expect(compiled.parameters).toEqual([""])
		// The type refuses it for another dialect, and so does the compile.
		// @ts-expect-error -- asBoolean is MySQL's
		expect(() => PG.compileUnsafe(PG.from(Items as any).select(($: any) => ({ set: MySQL.asBoolean($.id.eq(1)) })))).toThrow()
	})

	it("decodes coalesce as either argument", async () => {
		const Jobs = MySQL.table("jobs", { at: MySQL.nullable(MySQL.datetime) })
		const compiled = MySQL.compileUnsafe(
			MySQL.from(Jobs).select(($) => ({ at: MySQL.coalesce($.at, MySQL.param.dateTime("since")) })),
			{ since: new Date("2026-02-01T00:00:00Z") },
		)
		// mysql2 sends a DATETIME as a `Date`, and the text param as text.
		const rows = await Effect.runPromise(compiled.decodeRows([{ at: new Date("2026-01-01T00:00:00.250Z") }, { at: compiled.parameters[0] }]))
		expect(rows.map((row) => DateTime.formatIso(row.at))).toEqual(["2026-01-01T00:00:00.250Z", "2026-02-01T00:00:00.000Z"])

		// Without a decoder for the first argument, the fallback's is used.
		expect(MySQL.coalesce(MySQL.untypedExpr<number>("x"), MySQL.lit(2)).schema).toBeDefined()
	})

	it("writes backtick identifiers and positional placeholders", () => {
		const compiled = MySQL.compileUnsafe(
			MySQL.from(Items).select("id", "note").where(($) => [$.note.eq(MySQL.param.string("note")), $.id.gt(MySQL.param.int("id"))]),
			{ note: "a", id: 1 },
		)
		expect(compiled.sql).toContain("FROM `items`")
		expect(compiled.sql).toContain("`items`.`note` = ?")
		expect(compiled.parameters).toEqual(["a", 1])
	})

	it("escapes backslashes in literals and keeps the param marker out of the SQL text", () => {
		const compiled = MySQL.compileUnsafe(MySQL.from(Items).select(() => ({ v: MySQL.lit("a\\b'\n__PARAM_x") })))
		expect(compiled.sql).toContain(`CONCAT('a\\\\b\\'\\n', '__PA', 'RAM_', 'x')`)
		expect(compiled.sql).not.toContain("__PARAM_")
	})

	it("casts a selected small integer, or a numeric param, so ORDER BY cannot read it as a position", () => {
		const sql = MySQL.compileUnsafe(
			MySQL.from(Items).select(() => ({ one: MySQL.lit(1), big: MySQL.lit(1e20), n: MySQL.param.int("n"), f: MySQL.param.float("f"), s: MySQL.param.string("s") })),
			{ n: 1, f: 1, s: "1" },
		).sql
		expect(sql).toContain("CAST(1 AS SIGNED) AS `one`")
		// Past 2^63 a literal is a DECIMAL to MySQL, and no position: a cast would overflow it.
		expect(sql).toContain("100000000000000000000 AS `big`")
		expect(sql).toContain("CAST(? AS SIGNED) AS `n`")
		expect(sql).toContain("CAST(? AS DOUBLE) AS `f`")
		expect(sql).toContain("? AS `s`")
	})

	// MariaDB sizes an integer literal a digit short in a union branch that is a derived table,
	// and cuts it down to fit a DECIMAL in the same column: `97` beside DECIMAL(5,4) was 9.9999.
	it("writes a selected integer as a sum on MariaDB, which has the digits a literal lacks", () => {
		const query = MySQL.from(Items).select(() => ({ one: MySQL.lit(97), n: MySQL.param.int("n") }))
		const sql = MySQL.compileUnsafe(query, { n: 1 }, { dialect: MySQL.mariadbDialect }).sql
		expect(sql).toContain("CAST(97 AS SIGNED) + 0 AS `one`")
		expect(sql).toContain("CAST(? AS SIGNED) AS `n`")
	})

	it("compares a JSON column with CAST(? AS JSON) on MySQL, and as text on MariaDB", () => {
		const Docs = MySQL.table("docs", { id: MySQL.int, body: MySQL.json(Schema.Struct({ a: Schema.Number })) })
		const query = MySQL.from(Docs).select("id").where(($) => [$.body.eq({ a: 1 })])
		expect(MySQL.compileUnsafe(query).sql).toContain("`docs`.`body` = CAST(? AS JSON)")
		expect(MySQL.compileUnsafe(query, {}, { dialect: MySQL.mariadbDialect }).sql).toContain("`docs`.`body` = ?")
	})

	it("writes OFFSET with the largest LIMIT", () => {
		const compiled = MySQL.compileUnsafe(MySQL.from(Items).select("id").where(($) => [$.score.gt(MySQL.lit(0.5))]).offset(2))
		expect(compiled.sql).toContain("`items`.`score` > 0.5")
		expect(compiled.sql).toContain("LIMIT 18446744073709551615")
	})

	it("casts a selected param to MySQL's CAST types, and JSON to CHAR on MariaDB", () => {
		const Docs = MySQL.table("docs", { id: MySQL.int, body: MySQL.json(Schema.Struct({ a: Schema.Number })) })
		const query = MySQL.from(Docs).select(() => ({ n: MySQL.param.of(MySQL.bigint, "n"), body: MySQL.param.of(Docs.columns.body, "body") }))
		expect(MySQL.compileUnsafe(query, { n: 1, body: { a: 1 } }).sql).toMatch(/CAST\(\? AS SIGNED\)[\s\S]*CAST\(\? AS JSON\)/)
		expect(MySQL.compileUnsafe(query, { n: 1, body: { a: 1 } }, { dialect: MySQL.mariadbDialect }).sql).toMatch(/CAST\(\? AS CHAR\) AS `body`/)
	})

	it("writes text matches that do not depend on the collation", () => {
		const sql = MySQL.compileUnsafe(MySQL.from(Items).select("id").where(($) => [$.note.contains("50%"), $.note.startsWith("a", { insensitive: true })])).sql
		expect(sql).toContain("CAST(`items`.`note` AS BINARY) LIKE CAST(? AS BINARY)")
		expect(sql).toContain("lower(`items`.`note`) LIKE lower(?)")
		const param = MySQL.compileUnsafe(MySQL.from(Items).select("id").where(($) => [$.note.contains(MySQL.param.string("q"))]), { q: "x" }).sql
		expect(param).toContain("CONCAT('%', replace(")
	})

	it("writes MySQL's and MariaDB's row locks, and refuses the Postgres-only ones", () => {
		const base = MySQL.from(Items).select("id")
		expect(MySQL.compileUnsafe(base.forUpdate({ skipLocked: true })).sql).toMatch(/FOR UPDATE SKIP LOCKED$/)
		expect(MySQL.compileUnsafe(base.forShare({ of: ["items"] })).sql).toMatch(/FOR SHARE OF `items`$/)
		expect(MySQL.compileUnsafe(base.forShare({ noWait: true }), {}, { dialect: MySQL.mariadbDialect }).sql).toMatch(/LOCK IN SHARE MODE NOWAIT$/)
		expect(() => MySQL.compileUnsafe(base.forShare({ of: ["items"] }), {}, { dialect: MySQL.mariadbDialect })).toThrow(/no FOR SHARE OF/)
		// @ts-expect-error -- FOR NO KEY UPDATE has no meaning for the mysql dialect
		expect(() => MySQL.compileUnsafe(base.forNoKeyUpdate())).toThrow(/FOR NO KEY UPDATE/)
	})

	it("refuses what MySQL does not have while compiling, before sending SQL", () => {
		expect(() => MySQL.compileUnsafe(MySQL.from(Items).select("id").distinctOn("id"))).toThrow(/DISTINCT ON/)
		expect(() => MySQL.compileUnsafe(MySQL.from(Items).select("id").where(($) => [$.note.ilike("a%")]))).toThrow(/ILIKE/)
		const row = { id: 1, note: "a", enabled: true, score: null, at: DateTime.makeUnsafe(0) }
		expect(() => MySQL.compileUnsafe(MySQL.insertInto(Items).values(row).returning("id"))).toThrow(/RETURNING/)
		expect(() => MySQL.compileUnsafe(MySQL.insertInto(Items).values(row).onConflictDoNothing())).toThrow(/ON CONFLICT/)
	})

	describe("ORDER BY and LIMIT on a single-table UPDATE or DELETE", () => {
		const Runs = MySQL.table("runs", {
			columns: { id: MySQL.bigint, orgId: MySQL.column(MySQL.varchar(36), { name: "org_id" }), runId: MySQL.column(MySQL.varchar(36), { name: "run_id" }), n: MySQL.int },
			tenantColumn: "orgId",
		})
		const ofRun = MySQL.deleteFrom(Runs).where(($) => [$.orgId.eq(MySQL.param.string("org")), $.runId.eq(MySQL.param.string("run"))])

		it("writes the limit as a literal after the WHERE, on MySQL and MariaDB", () => {
			for (const dialect of [MySQL.mysqlDialect, MySQL.mariadbDialect]) {
				const compiled = MySQL.compileUnsafe(ofRun.orderBy(["id", "asc"]).limit(20000), { org: "o", run: "r" }, { dialect })
				expect(compiled.sql).toBe("DELETE FROM `runs`\nWHERE `org_id` = ?\n  AND `run_id` = ?\nORDER BY `id` ASC\nLIMIT 20000")
				expect(compiled.parameters).toEqual(["o", "r"])
			}
		})

		it("writes an UPDATE's ORDER BY by database column name, its SET params first", () => {
			const compiled = MySQL.compileUnsafe(
				MySQL.update(Runs).set({ n: 1 }).where(($) => [$.orgId.eq("o")]).orderBy(($) => [[$.runId, "desc"], [$.id, "asc"]]).limit(5),
			)
			expect(compiled.sql).toBe("UPDATE `runs` SET `n` = ?\nWHERE `org_id` = ?\nORDER BY `run_id` DESC, `id` ASC\nLIMIT 5")
			expect(compiled.parameters).toEqual([1, "o"])
		})

		it("takes ORDER BY or LIMIT alone, and a later orderBy replaces the earlier one", () => {
			expect(MySQL.compileUnsafe(MySQL.deleteFrom(Runs).allRows().limit(0).crossTenant()).sql).toBe("DELETE FROM `runs`\nLIMIT 0")
			expect(MySQL.compileUnsafe(MySQL.update(Runs).set({ id: 1 }).allRows().orderBy(["n", "asc"]).orderBy(["id", "desc"]).crossTenant()).sql).toBe(
				"UPDATE `runs` SET `id` = ?\nORDER BY `id` DESC",
			)
		})

		it("keeps the write's tenant scope: the WHERE decides it, not the LIMIT", () => {
			const pinned = MySQL.compileUnsafe(ofRun.limit(10), { org: "o", run: "r" })
			expect(pinned.tenantScope).toBe("single-tenant")
			expect(MySQL.compileUnsafe(MySQL.deleteFrom(Runs).where(($) => [$.runId.eq("r")]).limit(10)).tenantScope).toBe("cross-tenant")
			// A subquery in ORDER BY is a read, and one over every tenant widens the write.
			const Other = MySQL.table("other", { id: MySQL.bigint, orgId: MySQL.varchar(36) }, { tenantColumn: "orgId" })
			const read = MySQL.compileUnsafe(ofRun.orderBy(($) => [[MySQL.subqueryExpr(MySQL.from(Other).select("id").limit(1), MySQL.bigint).add($.n), "asc"]]).limit(1), { org: "o", run: "r" })
			expect(read.sql).toContain("ORDER BY (SELECT")
			expect(read.tenantScope).toBe("cross-tenant")
		})

		it("refuses a limit that is not a non-negative integer, as a failure the caller can report", () => {
			// `undefined` is a value missing at run time: dropping it would delete without a bound.
			for (const n of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, undefined]) {
				expect(() => MySQL.compileUnsafe(ofRun.limit(n as number), { org: "o", run: "r" })).toThrow(/limit\(.*\): expected a non-negative integer/)
			}
		})

		it("never lets the limit stand in for a param the statement names but was not given", () => {
			// The limit is a literal, so a WHERE param of any name still has to be given.
			const byId = MySQL.deleteFrom(Runs).where(($) => [$.id.eq(MySQL.param.int("$$limit"))]).limit(10).crossTenant()
			expect(() => MySQL.compileUnsafe(byId as any, {})).toThrow(/no value given for param '\$\$limit'/)
			expect(MySQL.compileUnsafe(byId as any, { $$limit: 3 }).parameters).toEqual([3])
		})

		it("refuses an orderBy naming no column of the table", () => {
			expect(() => MySQL.compileUnsafe(ofRun.orderBy(["run_id" as "runId", "asc"]), { org: "o", run: "r" })).toThrow(/naming the table's columns/)
			expect(() => MySQL.compileUnsafe(ofRun.orderBy(["id", "up" as "asc"]), { org: "o", run: "r" })).toThrow(/naming the table's columns/)
			expect(() => MySQL.compileUnsafe(ofRun.orderBy(($) => [[$.id, "up" as "asc"]]), { org: "o", run: "r" })).toThrow(/^deleteFrom\(runs\): orderBy/)
		})

		it("refuses them on a dialect without them, and on a multi-table UPDATE ... FROM", () => {
			for (const dialect of [PG.postgresDialect, SQLite.sqliteDialect, CH.clickhouseDialect]) {
				// @ts-expect-error -- the write carries a MySQL-only clause
				expect(() => MySQL.compileUnsafe(ofRun.limit(1), { org: "o", run: "r" }, { dialect })).toThrow(/limit\(\) has no meaning for the/)
				// @ts-expect-error -- the write carries a MySQL-only clause
				expect(() => MySQL.compileUnsafe(ofRun.orderBy(["id", "asc"]), { org: "o", run: "r" }, { dialect })).toThrow(/orderBy\(\) has no meaning for the/)
			}
			// MySQL refuses ORDER BY and LIMIT on a multi-table write; a dialect with both is refused the same way.
			const both: Dialect<"mysql"> = { ...MySQL.mysqlDialect, clauses: { ...MySQL.mysqlDialect.clauses, updateFrom: true } }
			const joined = MySQL.update(Runs).from(Items, "i").set({ n: 1 }).where(($) => [$.id.eq($.i.id)]).limit(1).crossTenant()
			// @ts-expect-error -- no dialect writes both UPDATE ... FROM and LIMIT
			expect(() => MySQL.compileUnsafe(joined, {}, { dialect: both })).toThrow(/an UPDATE \.\.\. FROM takes neither/)
		})
	})

	it("starts a transaction with its settings before START TRANSACTION", () => {
		const begin = MySQL.mysqlDialect.transactions!.beginTransaction!
		expect(begin({})).toBeUndefined()
		expect(begin({ accessMode: "read only" })).toBe("START TRANSACTION READ ONLY")
		expect(begin({ isolationLevel: "serializable", accessMode: "read write" })).toBe("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE; START TRANSACTION READ WRITE")
	})

	it("refuses a timestamp on a day that does not exist, which Date.parse would move on", () => {
		const query = MySQL.from(Items).select("id").where(($) => [$.at.gt(MySQL.param.dateTime("t"))])
		expect(() => MySQL.compileUnsafe(query, { t: "2023-02-30 10:00:00" })).toThrow()
		expect(MySQL.compileUnsafe(query, { t: "2023-02-28 10:00:00" }).parameters).toEqual(["2023-02-28 10:00:00.000"])
	})

	it("refuses a DATETIME outside 1000-9999", () => {
		expect(() => MySQL.compileUnsafe(MySQL.from(Items).select("id").where(($) => [$.at.gt(DateTime.makeUnsafe(Date.UTC(999, 0, 1)))]))).toThrow(/1000-9999/)
	})
})

// Live: the Database layer over @effect/sql-mysql2, against each server whose URL is set.
const servers = [
	["mysql", process.env.EFFECT_ORM_MYSQL_URL, MySQL.mysqlDialect],
	["mariadb", process.env.EFFECT_ORM_MARIADB_URL, MySQL.mariadbDialect],
] as const

for (const [name, url, dialect] of servers) {
	describe.skipIf(url === undefined)(`Database on ${name} through @effect/sql-mysql2`, () => {
		const table = `items_${name}_${process.pid}`
		const T = MySQL.table(table, { id: MySQL.bigint, note: MySQL.text, enabled: MySQL.boolean, score: MySQL.nullable(MySQL.double), at: MySQL.datetime })
		const client = (prepared: boolean) =>
			MysqlClient.layer({ url: Redacted.make(`${url}${url?.includes("?") ? "&" : "?"}timezone=Z`), disablePreparedStatements: !prepared })
		const run = <A, E>(prepared: boolean, body: (db: Db.DatabaseApi<"mysql">) => Effect.Effect<A, E>) =>
			Effect.runPromise(
				Effect.gen(function* () {
					const db = Db.fromSqlClient(yield* SqlClient.SqlClient, { dialect })
					yield* db.execute({ sql: `DROP TABLE IF EXISTS \`${table}\`` })
					yield* db.execute({ sql: `DROP TABLE IF EXISTS \`${table}_docs\`` })
					yield* db.execute({ sql: `CREATE TABLE \`${table}\` (id BIGINT PRIMARY KEY, note TEXT NOT NULL, enabled BOOLEAN NOT NULL, score DOUBLE, at DATETIME(3) NOT NULL)` })
					const drop = (name: string) => Effect.orDie(db.execute({ sql: `DROP TABLE IF EXISTS \`${name}\`` }))
					return yield* body(db).pipe(Effect.ensuring(Effect.andThen(drop(table), drop(`${table}_docs`))))
				}).pipe(Effect.provide(client(prepared))),
			)
		const at = DateTime.makeUnsafe("2026-10-01T10:00:00.123Z")

		for (const prepared of [true, false]) {
			it(`runs, streams and aggregates (${prepared ? "prepared" : "text protocol"})`, async () => {
				const seen = await run(prepared, (db) =>
					Effect.gen(function* () {
						yield* db.run(MySQL.insertInto(T).values([
							{ id: 1, note: "O'Reilly\\notes", enabled: true, score: 1.5, at },
							{ id: 2, note: "😀", enabled: false, score: null, at },
						]))
						const rows = yield* db.run(MySQL.from(T).select().where(($) => [$.enabled.eq(MySQL.param.bool("on"))]), { on: true })
						const streamed = yield* Stream.runCollect(db.stream(MySQL.from(T).select("id").orderBy(["id", "asc"])))
						const totals = yield* db.run(MySQL.from(T).select(($) => ({ n: MySQL.count(), total: MySQL.sum($.id), avg: MySQL.avg($.score) })))
						return { rows, streamed: Array.from(streamed), totals }
					}),
				)
				expect(seen).toEqual({
					rows: [{ id: 1, note: "O'Reilly\\notes", enabled: true, score: 1.5, at }],
					streamed: [{ id: 1 }, { id: 2 }],
					totals: [{ n: 2, total: 3, avg: 1.5 }],
				})
			})
		}

		for (const prepared of [true, false]) {
			it(`orders by a selected number and compares JSON (${prepared ? "prepared" : "text protocol"})`, async () => {
				const seen = await run(prepared, (db) =>
					Effect.gen(function* () {
						yield* db.run(MySQL.insertInto(T).values([1, 2].map((id) => ({ id, note: `${id}`, enabled: true, score: null, at }))))
						// The text protocol writes the param into the SQL: MySQL would read a bare `10` in the merged
						// derived table's ORDER BY as column position 10 (an error), and `1` as the first column.
						const inner = MySQL.from(T).select(($) => ({ id: $.id, n: MySQL.param.int("n") })).orderBy(["n", "asc"], ["id", "desc"])
						const rows = yield* db.run(MySQL.fromQuery(inner, "w").select("id", "n"), { n: 10 })
						// A derived table's order is not the outer query's (MariaDB drops it), so compare the rows.
						const ordered = [...rows].sort((a, b) => a.id - b.id)
						const Docs = MySQL.table(`${table}_docs`, { id: MySQL.int, body: MySQL.json(Schema.Struct({ a: Schema.Number })) })
						yield* db.execute({ sql: `CREATE TABLE \`${table}_docs\` (id INT, body JSON)` })
						yield* db.run(MySQL.insertInto(Docs).values({ id: 1, body: { a: 1 } }))
						const found = yield* db.run(MySQL.from(Docs).select("id").where(($) => [$.body.eq({ a: 1 })]))
						// A literal holding the reserved marker is a CONCAT; MariaDB's replace() misreads adjacent literals.
						yield* db.run(MySQL.insertInto(T).values({ id: 3, note: "a__PARAM_b", enabled: true, score: null, at }))
						const marker = yield* db.run(MySQL.from(T).select("id").where(($) => [$.note.contains(MySQL.lit("__PARAM_")), $.note.startsWith(MySQL.lit("A__param_"), { insensitive: true })]))
						return { ordered, found, marker }
					}),
				)
				expect(seen).toEqual({ ordered: [{ id: 1, n: 10 }, { id: 2, n: 10 }], found: [{ id: 1 }], marker: [{ id: 3 }] })
			})
		}

		for (const prepared of [true, false]) {
			it(`compares a subquery's param.dateTime column to the millisecond (${prepared ? "prepared" : "text protocol"})`, async () => {
				const [whole, before, quarter] = ["2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.249Z", "2026-01-01T00:00:00.250Z"]
				const seen = await run(prepared, (db) =>
					Effect.gen(function* () {
						yield* db.run(MySQL.insertInto(T).values([whole, quarter].map((at, id) => ({ id, note: "", enabled: true, score: null, at: DateTime.makeUnsafe(at) }))))
						const set = MySQL.from(T).select(($) => ({ id: $.id, at: MySQL.coalesce($.at, MySQL.param.dateTime("p")) }))
						const param = MySQL.from(T).select(($) => ({ id: $.id, at: MySQL.param.dateTime("p") }))
						const found: Array<unknown> = []
						for (const inner of [set, param]) {
							for (const text of [before, quarter]) {
								for (const value of [new Date(text), DateTime.makeUnsafe(text)]) {
									const after = yield* db.run(MySQL.fromQuery(inner, "s").select("id").where(($) => [$.at.gt(value)]), { p: new Date(quarter) })
									const same = yield* db.run(MySQL.fromQuery(inner, "s").select("id").where(($) => [$.at.eq(value)]), { p: new Date(quarter) })
									found.push([after, same].map((rows) => rows.map((row) => row.id).sort()))
								}
							}
						}
						return found
					}),
				)
				const twice = <A>(value: A) => [value, value]
				expect(seen).toEqual([
					// The set column: after and at .249, then .250.
					...twice([[1], []]),
					...twice([[], [1]]),
					// The param on its own is .250 on both rows.
					...twice([[0, 1], []]),
					...twice([[], [0, 1]]),
				])
			})

			it(`still matches a whole second in a DATETIME without a fraction (${prepared ? "prepared" : "text protocol"})`, async () => {
				const seen = await run(prepared, (db) =>
					Effect.gen(function* () {
						yield* db.execute({ sql: `ALTER TABLE \`${table}\` MODIFY at DATETIME` })
						const at = DateTime.makeUnsafe("2026-01-01T00:00:00Z")
						yield* db.run(MySQL.insertInto(T).values([{ id: 1, note: "", enabled: true, score: null, at }]))
						const inner = MySQL.from(T).select(($) => ({ id: $.id, at: MySQL.coalesce($.at, MySQL.param.dateTime("p")) }))
						const found: Array<unknown> = []
						for (const op of ["eq", "gte", "lte", "gt", "lt"] as const) {
							found.push((yield* db.run(MySQL.fromQuery(inner, "s").select("id").where(($) => [$.at[op](new Date(at.epochMilliseconds))]), { p: at })).length)
						}
						return found
					}),
				)
				expect(seen).toEqual([1, 1, 1, 0, 0])
			})
		}

		// SET TRANSACTION and START TRANSACTION go as one statement: a READ ONLY insert failing proves both ran.
		it("starts a transaction with its settings and rolls back a failed one", async () => {
			const seen = await run(true, (db) =>
				Effect.gen(function* () {
					const readOnly = yield* db
						.transaction(db.run(MySQL.insertInto(T).values({ id: 4, note: "no", enabled: true, score: null, at })), { isolationLevel: "serializable", accessMode: "read only" })
						.pipe(Effect.flip, Effect.map((error) => String(error)))
					const aborted = yield* db
						.transaction(Effect.andThen(db.run(MySQL.insertInto(T).values({ id: 3, note: "gone", enabled: true, score: null, at })), Effect.fail("abort" as const)))
						.pipe(Effect.flip)
					const left = yield* db.run(MySQL.from(T).select("id"))
					return { readOnly: readOnly.includes("Cannot execute statement in a READ ONLY transaction"), aborted, left }
				}),
			)
			expect(seen).toEqual({ readOnly: true, aborted: "abort", left: [] })
		})
	})
}
