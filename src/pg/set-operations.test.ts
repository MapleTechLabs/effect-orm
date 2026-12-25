// UNION, EXCEPT and INTERSECT on Postgres and SQLite, against real rows.

import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer } from "effect"
import * as CH from "../clickhouse"
import * as Db from "../database"
import * as PG from "../postgres"
import * as SQLite from "../sqlite"
import { pgliteLayer } from "../__fixtures__/pglite"

const setup = Effect.gen(function* () {
	yield* Db.execute(Db.sql`CREATE TABLE a (org text, name text, n integer)`)
	yield* Db.execute(Db.sql`CREATE TABLE b (org text, name text, n integer)`)
	yield* Db.execute(Db.sql`INSERT INTO a VALUES ('o', 'x', 1), ('o', 'x', 1), ('o', 'y', 2), ('o', 'z', NULL), ('p', 'x', 9)`)
	yield* Db.execute(Db.sql`INSERT INTO b VALUES ('o', 'y', 2), ('o', 'z', NULL), ('o', 'w', 4)`)
})

const cases = [
	{
		name: "Postgres",
		module: PG as Pick<typeof PG, "from" | "union" | "except" | "intersect" | "fromUnion" | "count">,
		tables: ["a", "b"].map((name) =>
			PG.table(name, { external: true, tenantColumn: "org", columns: { org: PG.text, name: PG.text, n: PG.nullable(PG.int4) } }),
		),
		layer: Db.layerSqlClient({ dialect: PG.postgresDialect, requireTenantScope: true }).pipe(Layer.provideMerge(pgliteLayer())),
	},
	{
		name: "SQLite",
		module: SQLite as unknown as Pick<typeof PG, "from" | "union" | "except" | "intersect" | "fromUnion" | "count">,
		tables: ["a", "b"].map((name) =>
			SQLite.table(name, { external: true, tenantColumn: "org", columns: { org: SQLite.text, name: SQLite.text, n: SQLite.nullable(SQLite.integer) } }),
		) as never,
		layer: Db.layerSqlClient({ dialect: SQLite.sqliteDialect, requireTenantScope: true }).pipe(
			Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
		),
	},
]

for (const { name, module: M, tables, layer } of cases) {
	const [A, B] = tables as [(typeof tables)[number], (typeof tables)[number]]
	const a = M.from(A).select("name", "n").where(($) => [$.org.eq("o")])
	// Another key order, and its own ORDER BY and LIMIT.
	const b = M.from(B).select(($) => ({ n: $.n, name: $.name })).where(($) => [$.org.eq("o")])

	describe(`set operations on ${name}`, () => {
		it.effect("give each row once, match by alias, and take NULL as equal to NULL", () =>
			Effect.gen(function* () {
				yield* setup
				expect(yield* Db.run(M.union(a, b).orderBy(["name", "asc"]))).toEqual([
					{ name: "w", n: 4 },
					{ name: "x", n: 1 },
					{ name: "y", n: 2 },
					{ name: "z", n: null },
				])
				expect(yield* Db.run(M.except(a, b))).toEqual([{ name: "x", n: 1 }])
				expect(yield* Db.run(M.intersect(a, b).orderBy(["name", "desc"]).limit(1))).toEqual([{ name: "z", n: null }])
				const top = M.from(B).select("name", "n").where(($) => [$.org.eq("o")]).orderBy(["name", "asc"]).limit(1)
				expect(yield* Db.run(M.union(top, top))).toEqual([{ name: "w", n: 4 }])
				const counted = M.fromUnion(M.except(a, b), "left").select(() => ({ rows: M.count() }))
				expect(yield* Db.run(counted)).toEqual([{ rows: 1 }])
			}).pipe(Effect.provide(layer)),
		)

		it.effect("need every branch bound to one tenant, also the one that is taken away", () =>
			Effect.gen(function* () {
				yield* setup
				const everyone = M.from(B).select("name", "n")
				const other = M.from(B).select("name", "n").where(($) => [$.org.eq("p")])
				for (const query of [M.except(a, everyone), M.except(a, other), M.intersect(a, everyone)]) {
					const exit = yield* Effect.exit(Db.run(query))
					expect(String(exit)).toContain("not confined to one tenant")
				}
			}).pipe(Effect.provide(layer)),
		)
	})
}

describe("set operations elsewhere", () => {
	it("are refused by a dialect that is not known to write them as these do", () => {
		const Events = CH.table("events", { external: true, columns: { Name: CH.string } })
		const names = CH.from(Events).select("Name")
		expect(() => CH.compileUnionUnsafe(PG.except(names, names), {})).toThrow("EXCEPT is not written for the clickhouse dialect")
	})
})
