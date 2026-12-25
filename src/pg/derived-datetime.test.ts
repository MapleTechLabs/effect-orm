import { describe, expect, it, layer } from "@effect/vitest"
import { DateTime, Effect, Layer } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import * as CH from "../clickhouse"
import * as Db from "../database"
import * as MySQL from "../mysql"
import * as PG from "../postgres"
import * as SQLite from "../sqlite"
import { pgliteLayer } from "../__fixtures__/pglite"

const Jobs = PG.table("jobs", { columns: { id: PG.text, at: PG.nullable(PG.timestamptz) }, primaryKey: ["id"] })

const Live = Layer.effect(
	Db.Database,
	Effect.gen(function* () {
		return Db.fromSqlClient(yield* SqlClient.SqlClient, { dialect: PG.postgresDialect })
	}),
).pipe(Layer.provideMerge(pgliteLayer()))

const text = "2026-01-01 00:00:00.250"
const date = new Date("2026-01-01T00:00:00.250Z")
const instant = DateTime.makeUnsafe(date)
const since = new Date("2026-02-01T00:00:00Z")

// `param.dateTime` decodes with ClickHouse's DateTime codec, whose comparison values are whole seconds.
describe("a subquery column read from param.dateTime", () => {
	layer(Live)((it) => {
		it.effect("compares to the millisecond on Postgres", () =>
			Effect.gen(function* () {
				yield* Db.execute(Db.sql`CREATE TABLE jobs (id text PRIMARY KEY, at timestamptz)`)
				yield* Db.run(PG.insertInto(Jobs).values([{ id: "exact", at: instant }, { id: "unset" }]))
				const jobs = PG.from(Jobs).select(($) => ({ id: $.id, at: PG.coalesce($.at, PG.param.dateTime("since")) }))
				for (const value of [date, instant, text]) {
					const later = PG.fromQuery(jobs, "j").select("id").where(($) => [$.at.gt(value)])
					expect(yield* Db.run(later, { since })).toEqual([{ id: "unset" }])
					const same = PG.fromQuery(jobs, "j").select("id").where(($) => [$.at.eq(value)])
					expect(yield* Db.run(same, { since })).toEqual([{ id: "exact" }])
				}
			}),
		)
	})

	it("writes the compared value as each dialect writes the param", () => {
		const One = CH.table("one", { external: true, columns: { id: CH.string } })
		const query = CH.fromQuery(CH.from(One).select(() => ({ at: CH.param.dateTime("at") })), "o").select("at")
		for (const value of [date, instant]) {
			const later = query.where(($) => [$.at.gt(value)])
			expect(PG.compileUnsafe(later, { at: date }).parameters).toEqual(["2026-01-01T00:00:00.250Z", "2026-01-01T00:00:00.250Z"])
			expect(MySQL.compileUnsafe(later, { at: date }).parameters).toEqual([text, text])
			expect(SQLite.compileUnsafe(later, { at: date }).parameters).toEqual([text, text])
			// A ClickHouse DateTime refuses a fraction.
			expect(CH.compileUnsafe(later, { at: date }).sql).toContain("> '2026-01-01 00:00:00'")
		}
	})
})
