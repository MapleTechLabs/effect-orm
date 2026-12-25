// `withRecursiveCTE` on Postgres and SQLite, against a tree of accounts.

import { describe, expect, it } from "@effect/vitest"
import { SqliteClient } from "@effect/sql-sqlite-node"
import { Effect, Layer } from "effect"
import * as CH from "../clickhouse"
import * as Db from "../database"
import * as PG from "../postgres"
import * as SQLite from "../sqlite"
import { pgliteLayer } from "../__fixtures__/pglite"

const setup = Effect.gen(function* () {
	yield* Db.execute(Db.sql`CREATE TABLE accounts (org text, number text, parent text)`)
	yield* Db.execute(Db.sql`
		INSERT INTO accounts VALUES
			('o', '1', NULL), ('o', '19', '1'), ('o', '193', '19'), ('o', '1930', '193'), ('o', '2', NULL),
			('p', '1999', '19'), ('o', 'a', 'b'), ('o', 'b', 'a')`)
})

type Module = Pick<typeof PG, "from" | "table" | "lit" | "text" | "int4" | "nullable" | "param">

const cases: ReadonlyArray<{ name: string; module: Module; layer: Layer.Layer<Db.Database, unknown> }> = [
	{
		name: "Postgres",
		module: PG,
		layer: Db.layerSqlClient({ dialect: PG.postgresDialect, requireTenantScope: true }).pipe(Layer.provideMerge(pgliteLayer())),
	},
	{
		name: "SQLite",
		module: { ...SQLite, int4: SQLite.integer } as unknown as Module,
		layer: Db.layerSqlClient({ dialect: SQLite.sqliteDialect, requireTenantScope: true }).pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" }))),
	},
]

for (const { name, module: M, layer } of cases) {
	const Accounts = M.table("accounts", {
		external: true,
		tenantColumn: "org",
		columns: { org: M.text, number: M.text, parent: M.nullable(M.text) },
	})
	const Tree = M.table("tree", { external: true, columns: { number: M.text, depth: M.int4 } })
	const Seen = M.table("seen", { external: true, columns: { number: M.text } })

	const top = (number: string) =>
		M.from(Accounts)
			.select(($) => ({ number: $.number, depth: M.lit(0) }))
			.where(($) => [$.org.eq("o"), $.number.eq(number)])
	// The keys in another order than the base has them.
	const children = M.from(Accounts, "a")
		.innerJoin(Tree, "t", (a, t) => a.parent.eq(t.number))
		.select(($) => ({ depth: $.t.depth.add(1), number: $.number }))

	describe(`withRecursiveCTE on ${name}`, () => {
		it.effect("walks a tree to its leaves, within one tenant", () =>
			Effect.gen(function* () {
				yield* setup
				const under = M.from(Tree)
					.withRecursiveCTE("tree", top("1"), children.where(($) => [$.org.eq("o")]))
					.select("number", "depth")
					.orderBy(["depth", "asc"])
				expect(yield* Db.run(under)).toEqual([
					{ number: "1", depth: 0 },
					{ number: "19", depth: 1 },
					{ number: "193", depth: 2 },
					{ number: "1930", depth: 3 },
				])
			}).pipe(Effect.provide(layer)),
		)

		it.effect("ends on a cycle when it is distinct, and takes params in both parts", () =>
			Effect.gen(function* () {
				yield* setup
				const seen = M.from(Seen)
					.withRecursiveCTE(
						"seen",
						M.from(Accounts).select("number").where(($) => [$.org.eq(M.param.string("org")), $.number.eq(M.param.string("start"))]),
						M.from(Accounts, "a")
							.innerJoin(Seen, "s", (a, s) => a.parent.eq(s.number))
							.select(($) => ({ number: $.number }))
							.where(($) => [$.org.eq(M.param.string("org"))]),
						{ distinct: true },
					)
					.select("number")
					.orderBy(["number", "asc"])
				expect(yield* Db.run(seen, { org: "o", start: "a" })).toEqual([{ number: "a" }, { number: "b" }])
			}).pipe(Effect.provide(layer)),
		)

		it.effect("is refused when a round can leave the tenant", () =>
			Effect.gen(function* () {
				yield* setup
				for (const step of [children, children.where(($) => [$.org.eq("p")])]) {
					const exit = yield* Effect.exit(Db.run(M.from(Tree).withRecursiveCTE("tree", top("1"), step).select("number")))
					expect(String(exit)).toContain("not confined to one tenant")
				}
			}).pipe(Effect.provide(layer)),
		)
	})
}

describe("withRecursiveCTE", () => {
	const Events = CH.table("events", { external: true, columns: { Name: CH.string } })
	const names = CH.from(Events).select("Name")

	it("refuses a dialect that is not known to write it, and ordering inside", () => {
		expect(() => CH.compileUnsafe(names.withRecursiveCTE("x", names, names), {})).toThrow("is not written for the clickhouse dialect")
		expect(() => PG.compileUnsafe(names.withRecursiveCTE("x", names, names.limit(1)), {})).toThrow("belong on the query that reads the CTE")
	})

	it("reads the same data-last", () => {
		const first = PG.compileUnsafe(names.withRecursiveCTE("x", names, names, { distinct: true }), {})
		expect(PG.compileUnsafe(names.pipe(CH.Query.withRecursiveCTE("x", names, names, { distinct: true })), {}).sql).toBe(first.sql)
		expect(first.sql).toMatch(/^WITH RECURSIVE "x" AS \(/)
	})
})

// @ts-expect-error the step selects another column than the base
void (() => PG.from(CH.table("t", { external: true, columns: { a: PG.text, b: PG.text } })).withRecursiveCTE("x", PG.from(CH.table("t", { external: true, columns: { a: PG.text } })).select("a"), PG.from(CH.table("t", { external: true, columns: { b: PG.text } })).select("b")))
