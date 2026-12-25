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

	layer(Live)((it) => {
		it.effect("reads a Date as its instant, and text as before, in a session that is not in UTC", () =>
			Effect.gen(function* () {
				yield* Db.execute(Db.sql`SET TIME ZONE 'America/New_York'`)
				yield* Db.execute(Db.sql`CREATE TABLE jobs (id text PRIMARY KEY, at timestamptz)`)
				const midnight = new Date("2026-01-01T00:00:00Z")
				yield* Db.run(PG.insertInto(Jobs).values([{ id: "midnight", at: midnight }, { id: "unset" }]))
				const jobs = PG.from(Jobs).select(($) => ({ id: $.id, at: PG.coalesce($.at, PG.param.dateTime("since")) }))
				const at = (value: Date | DateTime.Utc | string) => Db.run(PG.fromQuery(jobs, "j").select("id").where(($) => [$.at.eq(value)]), { since })
				for (const value of [midnight, DateTime.makeUnsafe(midnight), "2026-01-01T00:00:00Z", "2025-12-31T19:00:00-05:00"]) {
					expect(yield* at(value)).toEqual([{ id: "midnight" }])
				}
				// Text without a zone is still Postgres's to read: in the session's.
				expect(yield* at("2025-12-31 19:00:00")).toEqual([{ id: "midnight" }])
			}),
		)
	})

	const One = CH.table("one", { external: true, columns: { id: CH.string } })
	const later = <P>(at: CH.Expr<DateTime.Utc, P>, value: Date | DateTime.Utc | string) =>
		CH.fromQuery(CH.from(One).select(() => ({ at })), "o").select("at").where(($) => [$.at.gt(value)]) as CH.CHQuery<any, any, any>
	const compared = <P>(at: CH.Expr<DateTime.Utc, P>, value: Date | DateTime.Utc | string) =>
		[PG, MySQL, SQLite].map((dialect) => (dialect.compileUnsafe as typeof CH.compileUnsafe)(later(at, value), { at: date } as never).parameters.at(-1))

	it("writes a compared Date as each dialect writes the param, and text as given", () => {
		const param = CH.param.dateTime("at")
		for (const value of [date, instant]) expect(compared(param, value)).toEqual(["2026-01-01T00:00:00.250Z", text, text])
		expect(compared(param, "2026-01-01 00:00:00")).toEqual(["2026-01-01 00:00:00", "2026-01-01 00:00:00", "2026-01-01 00:00:00"])
		// SQLite, and MySQL at times, compare text: `.000` would not equal a stored `00:00:00`.
		expect(compared(param, new Date("2026-01-01T00:00:00Z"))).toEqual(["2026-01-01T00:00:00.000Z", "2026-01-01 00:00:00", "2026-01-01 00:00:00"])
		// Outside the years MySQL's DATETIME covers, as before.
		expect(compared(param, new Date("0500-01-01T00:00:00Z"))[1]).toBe("0500-01-01 00:00:00")
	})

	it("leaves other DateTime expressions, and ClickHouse, in whole seconds", () => {
		const whole = "2026-01-01 00:00:00"
		const other = CH.rawExpr("datetime(x)", CH.dateTime)
		for (const value of [date, instant]) {
			expect(compared(other, value)).toEqual([whole, whole, whole])
			// A ClickHouse DateTime refuses a fraction.
			for (const query of [later(other, value), later(CH.param.dateTime("at"), value)]) {
				expect(CH.compileUnsafe(query, { at: date } as never).sql).toContain(`> '${whole}'`)
			}
		}
	})
})
