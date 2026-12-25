// `date` and `decimal` on Postgres: a day never moves, and no digit is lost.

import { expect, it, layer } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import * as Db from "../database"
import * as PG from "../postgres"
import { pgliteLayer } from "../__fixtures__/pglite"

const Bookings = PG.table("bookings", {
	columns: {
		id: PG.int4,
		label: PG.text,
		day: PG.date,
		paid: PG.nullable(PG.date),
		rate: PG.decimal(12, 6),
		cents: PG.int8,
	},
	primaryKey: ["id"],
})

const Live = Layer.effectDiscard(
	Effect.gen(function* () {
		yield* Db.execute(Db.sql`CREATE TABLE bookings (id int4 PRIMARY KEY, label text, day date, paid date, rate numeric(12, 6), cents int8)`)
		yield* Db.run(
			PG.insertInto(Bookings).values([
				{ id: 1, label: "2026-01-31", day: "2026-01-31", paid: null, rate: "0.100000", cents: 10 },
				{ id: 2, label: "a", day: "2026-01-01", paid: "2026-02-28", rate: "123456.789012", cents: 20 },
				{ id: 3, label: "b", day: "2026-03-29", paid: "2024-02-29", rate: "-1.500000", cents: 30 },
			]),
		)
	}),
).pipe(Layer.provideMerge(Db.layerSqlClient({ dialect: PG.postgresDialect })), Layer.provideMerge(pgliteLayer()))

layer(Live, { excludeTestServices: true })("date and decimal on PGlite", (it) => {
	it.effect("give back what was stored", () =>
		Effect.gen(function* () {
			const rows = yield* Db.run(PG.from(Bookings).select("day", "paid", "rate").orderBy(($) => [[$.id, "asc"]]))
			expect(rows).toEqual([
				{ day: "2026-01-31", paid: null, rate: "0.100000" },
				{ day: "2026-01-01", paid: "2026-02-28", rate: "123456.789012" },
				{ day: "2026-03-29", paid: "2024-02-29", rate: "-1.500000" },
			])
		}),
	)

	it.effect("filter and sort as a day and as a number, beside a text that looks the same", () =>
		Effect.gen(function* () {
			const ids = (where: ($: PG.ColumnAccessor<(typeof Bookings)["columns"]>) => ReadonlyArray<PG.Condition<any>>) =>
				Effect.map(Db.run(PG.from(Bookings).select("id").where(where as never).orderBy(["id", "asc"])), (rows) => rows.map((row) => (row as { id: number }).id))
			expect(yield* ids(($) => [$.day.between("2026-01-01", "2026-01-31")])).toEqual([1, 2])
			expect(yield* ids(($) => [$.day.eq("2026-01-31"), $.label.eq("2026-01-31")])).toEqual([1])
			expect(yield* ids(($) => [$.rate.gt("1.5")])).toEqual([2])
			const byRate = yield* Db.run(PG.from(Bookings).select("id", "rate").orderBy(["rate", "asc"]))
			expect(byRate.map((row) => row.id)).toEqual([3, 1, 2])
		}),
	)

	it.effect("startOf groups days by month, quarter and week, and keeps NULL", () =>
		Effect.gen(function* () {
			const byMonth = PG.from(Bookings)
				.select(($) => ({ month: PG.startOf("month", $.day), cents: PG.sum($.cents) }))
				.groupBy("month")
				.orderBy(["month", "asc"])
			expect(yield* Db.run(byMonth)).toEqual([
				{ month: "2026-01-01", cents: 30 },
				{ month: "2026-03-01", cents: 30 },
			])
			const starts = PG.from(Bookings)
				.select(($) => ({ week: PG.startOf("week", $.day), quarter: PG.startOf("quarter", $.day), year: PG.startOf("year", $.paid) }))
				.orderBy(($) => [[$.id, "asc"]])
			expect(yield* Db.run(starts)).toEqual([
				{ week: "2026-01-26", quarter: "2026-01-01", year: null },
				{ week: "2025-12-29", quarter: "2026-01-01", year: "2026-01-01" },
				{ week: "2026-03-23", quarter: "2026-01-01", year: "2024-01-01" },
			])
		}),
	)

	it.effect("refuse what is not a day or a decimal", () =>
		Effect.gen(function* () {
			for (const day of ["2026-02-30", "2026-1-1", "infinity", "2026-01-31T00:00:00Z"]) {
				yield* Effect.flip(Schema.decodeUnknownEffect(PG.date.schema)(day))
			}
			yield* Effect.flip(Schema.decodeUnknownEffect(PG.date.schema)(new Date(Number.NaN)))
			for (const rate of ["NaN", "Infinity", "1e5", ""]) {
				yield* Effect.flip(Schema.decodeUnknownEffect(PG.decimal(5, 2).schema)(rate))
			}
			expect(yield* Schema.decodeUnknownEffect(PG.decimal(5, 2).schema)(1.5)).toBe("1.5")
		}),
	)
})

// A driver's `Date` for a day is midnight in UTC (PGlite, postgres.js) or in the host's zone (node-postgres).
it("reads the same day from a Date at midnight in UTC or on the host, in any zone", () => {
	const zone = process.env.TZ
	try {
		for (const host of ["UTC", "Europe/Stockholm", "America/Los_Angeles", "Pacific/Auckland", "Asia/Beirut"]) {
			process.env.TZ = host
			const decode = Schema.decodeUnknownSync(PG.date.schema)
			for (const day of ["2026-01-31", "2026-03-29", "2026-07-01", "2024-02-29"]) {
				const [year, month, date] = day.split("-").map(Number) as [number, number, number]
				expect(decode(new Date(`${day}T00:00:00.000Z`)), `${host}, UTC midnight`).toBe(day)
				expect(decode(new Date(year, month - 1, date)), `${host}, local midnight`).toBe(day)
			}
		}
	} finally {
		if (zone === undefined) delete process.env.TZ
		else process.env.TZ = zone
	}
})
