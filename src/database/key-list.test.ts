// Long key lists on D1: one JSON array instead of many lists of 100. Runs
// `d1Dialect`'s SQL on node:sqlite, against the same read with `sqliteDialect`,
// which binds each key.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import * as Db from "../database"
import * as SQLite from "../sqlite"

const Parents = SQLite.table("parents", { columns: { id: SQLite.integer, code: SQLite.text, at: SQLite.real }, primaryKey: ["id"] })
const Children = SQLite.table("children", { columns: { id: SQLite.integer, code: SQLite.text, at: SQLite.real }, primaryKey: ["id"] })
const schema = Db.defineRelations({ parents: Parents, children: Children }, (r) => ({
	parents: {
		byId: r.many("children", { from: "id", to: "id" }),
		byCode: r.many("children", { from: "code", to: "code" }),
		byFraction: r.many("children", { from: "at", to: "at" }),
	},
}))

const COUNT = 2_300
// Text that a wrong escape, a type conversion or a collation would change.
const odd = ["1", "01", "1.0", "1e3", "", " ", "null", "true", "a", "A", 'say "hi"', "it's", "back\\slash", "[1]", "{}", "é", "e\u0301", "日本", "🙂", "\u2028", "\n\t", "?", "%"]
// `odd` has up to four keys that a collation could call equal (`\u2028`, `\n\t`, a space and
// nothing), so its keys go in four lists, where one was enough for the others.
const MORE_LISTS = 3
const rows = Array.from({ length: COUNT }, (_, i) => ({
	id: i === 0 ? Number.MAX_SAFE_INTEGER : i === 1 ? -5 : i,
	code: odd[i] ?? `code-${i}`,
	at: i + 0.1,
}))

const read = <A, E>(dialect: typeof SQLite.sqliteDialect, effect: Effect.Effect<A, E, Db.Database>) =>
	Effect.gen(function* () {
		const sent: Array<string> = []
		const db = Db.fromSqlClient(yield* SqlClient.SqlClient, { dialect, observe: (statement) => Effect.sync(() => void sent.push(statement.sql)) })
		yield* db.execute({ sql: "CREATE TABLE parents (id INTEGER PRIMARY KEY, code TEXT NOT NULL, at REAL NOT NULL)" })
		yield* db.execute({ sql: "CREATE TABLE children (id INTEGER PRIMARY KEY, code TEXT NOT NULL, at REAL NOT NULL)" })
		yield* db.execute({ sql: "CREATE INDEX children_code ON children (code)" })
		for (let i = 0; i < rows.length; i += 30) yield* db.run(SQLite.insertInto(Parents).values(rows.slice(i, i + 30)))
		yield* db.execute({ sql: "INSERT INTO children SELECT * FROM parents" })
		sent.length = 0
		const result = yield* Effect.provideService(effect, Db.Database, db)
		const plans: Array<string> = []
		for (const sql of sent.filter((text) => text.includes("json_each")).slice(0, 1)) {
			const plan = yield* (yield* SqlClient.SqlClient).unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ["[]"])
			plans.push(...plan.map((step) => step.detail))
		}
		return { result, sent, plans }
	}).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })))

describe("long key lists on D1", () => {
	for (const [relation, statements] of [["byId", 3], ["byCode", 3 + MORE_LISTS], ["byFraction", 24]] as const)
		it.effect(`${relation}: reads what bound keys read, in ${statements} statements`, () =>
			Effect.gen(function* () {
				const find = Db.findMany(schema.parents, { orderBy: ($) => [[$.id, "asc"]], with: { [relation]: relation === "byFraction" ? { where: ($: any) => [$.id.gt(-10)] } : true } as unknown as { byCode: true } })
				const bound = yield* read(SQLite.sqliteDialect, find)
				const d1 = yield* read(SQLite.d1Dialect, find)
				expect(d1.result).toEqual(bound.result)
				expect(d1.result.every((row) => (row as any)[relation].length === 1)).toBe(true)
				expect(bound.sent).toHaveLength(relation === "byCode" ? 2 + MORE_LISTS : 2)
				expect(d1.sent).toHaveLength(1 + statements)
				// Fractions are not sent as JSON: they keep lists, of 99 next to the `where` value.
				expect(d1.sent.slice(1, 4).every((sql) => sql.includes("json_each"))).toBe(relation !== "byFraction")
				if (relation === "byCode") expect(d1.plans.join("\n")).toMatch(/SEARCH children USING INDEX children_code/)
			}),
		)

	it.effect("batched lookups find each key's own row", () =>
		Effect.gen(function* () {
			const byCode = Db.findAllBy(SQLite.from(Children).select("id", "code"), { key: "code" })
			const { result, sent } = yield* read(
				SQLite.d1Dialect,
				Effect.forEach([...rows.map((row) => row.code), "missing"], (code) => byCode(code), { concurrency: "unbounded" }),
			)
			expect(result).toEqual([...rows.map((row) => [{ id: row.id, code: row.code }]), []])
			expect(sent).toHaveLength(3 + MORE_LISTS)
		}),
	)

	it.effect("keeps a plain list up to 100 keys", () =>
		Effect.gen(function* () {
			const { result, sent } = yield* read(SQLite.d1Dialect, Db.findMany(schema.parents, { where: ($) => [$.id.between(100, 199)], with: { byId: true } }))
			expect(result).toHaveLength(100)
			expect(sent).toHaveLength(2)
			expect(sent[1]).not.toContain("json_each")
		}),
	)
})
