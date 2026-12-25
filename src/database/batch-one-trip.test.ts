// `Db.batch` over @effect/sql-pg from Effect 4.2, whose `batch` sends a list of
// statements in one round trip. The driver needs a server, so PGlite stands in
// for it here: the real statements and transactions, with each trip recorded.

import { assert, expect, layer } from "@effect/vitest"
import { Effect, Schema } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import type { Statement } from "effect/sql/Statement"
import * as Db from "../database"
import * as PG from "../postgres"
import { pgliteLayer } from "../__fixtures__/pglite"

const Items = PG.table("items", { columns: { id: PG.int4, n: PG.int4 }, primaryKey: ["id"] })
// Reads the column as text, which its integers are not.
const Mistyped = PG.table("items", { columns: { id: PG.int4, n: PG.text }, primaryKey: ["id"] })

const item = (id: number) => PG.from(Items).select("id", "n").where(($) => [$.id.eq(id)])
const setTo = (id: number, n: number) => PG.update(Items).set({ n }).where(($) => [$.id.eq(id)])
const duplicate = PG.insertInto(Items).values({ id: 2, n: 0 })

/** Two rows, a database, and what it sent: a string per statement, a list per trip of `batch`. */
const setup = (driver: string) =>
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		yield* sql.unsafe(`DROP TABLE IF EXISTS items`)
		yield* sql.unsafe(`CREATE TABLE items (id int4 PRIMARY KEY, n int4 NOT NULL)`)
		yield* sql.unsafe(`INSERT INTO items VALUES (1, 10), (2, 20)`)
		const trips: Array<string | ReadonlyArray<string>> = []
		const client = Object.assign(Object.create(sql) as SqlClient.SqlClient, {
			driver,
			withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
				Effect.suspend(() => {
					trips.push("transaction")
					return sql.withTransaction(effect)
				}),
			batch: (statements: ReadonlyArray<Statement<object>>) =>
				Effect.suspend(() => {
					trips.push(statements.map((statement) => statement.compile()[0].split(/\s/)[0]!))
					return Effect.forEach(statements, (statement) => statement)
				}),
		})
		const db = Db.fromSqlClient(client, { dialect: PG.postgresDialect })
		const values = Effect.map(sql.unsafe<{ n: number }>(`SELECT n FROM items ORDER BY id`), (rows) => rows.map((row) => row.n))
		return { db, trips, values }
	})

layer(pgliteLayer(), { excludeTestServices: true })("batch in one round trip", (it) => {
	it.effect("sends reads together, with no transaction around them", () =>
		Effect.gen(function* () {
			const { db, trips } = yield* setup("pg")
			expect(yield* db.batch([item(1), item(3), item(2)])).toEqual([[{ id: 1, n: 10 }], [], [{ id: 2, n: 20 }]])
			expect(trips).toEqual([["SELECT", "SELECT", "SELECT"]])
		}),
	)

	it.effect("sends writes together inside a transaction, and returns rows only where asked", () =>
		Effect.gen(function* () {
			const { db, trips, values } = yield* setup("pg")
			expect(yield* db.batch([setTo(1, 11), setTo(2, 21).returning("n"), item(1)])).toEqual([[], [{ n: 21 }], [{ id: 1, n: 11 }]])
			expect(trips).toEqual(["transaction", ["UPDATE", "UPDATE", "SELECT"]])
			expect(yield* values).toEqual([11, 21])
		}),
	)

	it.effect("rolls every write back when a later statement fails, or its rows do not decode", () =>
		Effect.gen(function* () {
			const { db, values } = yield* setup("pg")
			const refused = yield* Effect.flip(db.batch([setTo(1, 11), duplicate]))
			assert(refused instanceof Db.DatabaseError)
			expect(refused.reason).toBe("UniqueViolation")
			const undecodable = yield* Effect.flip(db.batch([setTo(1, 11), PG.from(Mistyped).select("n")]))
			expect(undecodable._tag).toContain("CompiledQueryDecodeError")
			expect(yield* values).toEqual([10, 20])
		}),
	)

	it.effect("keeps handwritten SQL in a transaction, as it may write", () =>
		Effect.gen(function* () {
			const { db, trips, values } = yield* setup("pg")
			const written = PG.rawCompiledQuery<{ readonly n: string }>({
				sql: `UPDATE items SET n = 11 WHERE id = 1 RETURNING n`,
				tenantScope: "cross-tenant",
				reason: "test",
				justification: "a write that returns rows",
				rowSchema: Schema.Struct({ n: Schema.String }),
			})
			const undecodable = yield* Effect.flip(db.batch([written, item(2)]))
			expect(undecodable._tag).toContain("CompiledQueryDecodeError")
			expect(trips).toEqual(["transaction", ["UPDATE", "SELECT"]])
			expect(yield* values).toEqual([10, 20])
		}),
	)

	it.effect("keeps a built query in a transaction when SQL inside it may write", () =>
		Effect.gen(function* () {
			const { db, trips, values } = yield* setup("pg")
			const writes = PG.from(Items).select("id").withCTE("changed", "UPDATE items SET n = 11 WHERE id = 1 RETURNING id")
			const undecodable = yield* Effect.flip(db.batch([writes, PG.from(Mistyped).select("n")]))
			expect(undecodable._tag).toContain("CompiledQueryDecodeError")
			expect(trips).toEqual(["transaction", ["WITH", "SELECT"]])
			expect(yield* values).toEqual([10, 20])
		}),
	)

	it.effect("keeps an open transaction usable after a failed batch, reads included", () =>
		Effect.gen(function* () {
			const { db, trips, values } = yield* setup("pg")
			yield* db.transaction(
				Effect.gen(function* () {
					yield* db.run(setTo(1, 12))
					yield* Effect.flip(db.batch([setTo(1, 13), duplicate]))
					expect(yield* db.batch([item(1), item(2)])).toEqual([[{ id: 1, n: 12 }], [{ id: 2, n: 20 }]])
				}),
			)
			expect(trips).toEqual(["transaction", "transaction", ["UPDATE", "INSERT"], "transaction", ["SELECT", "SELECT"]])
			expect(yield* values).toEqual([12, 20])
		}),
	)

	it.effect("uses a transaction, statement by statement, on a client whose batch is not one trip", () =>
		Effect.gen(function* () {
			const { db, trips } = yield* setup("pglite")
			expect(yield* db.batch([item(1), item(2)])).toEqual([[{ id: 1, n: 10 }], [{ id: 2, n: 20 }]])
			expect(trips).toEqual(["transaction"])
		}),
	)
})
