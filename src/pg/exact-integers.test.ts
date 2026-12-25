// `int8Exact`: a bigint from the column, through arithmetic, sums and windows,
// to the row, checked against Postgres with amounts a double cannot hold.

import { expect, layer } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import * as Db from "../database"
import * as PG from "../postgres"
import { pgliteLayer } from "../__fixtures__/pglite"

const Cents = Schema.BigInt.pipe(Schema.check(Schema.makeFilter((value: bigint) => value >= -(10n ** 17n))), Schema.brand("Cents"))

const Lines = PG.table("lines", {
	columns: {
		id: PG.int4,
		account: PG.text,
		debit: PG.int8Exact,
		credit: PG.int8Exact,
		fee: PG.nullable(PG.int8Exact),
		tax: PG.brand(PG.int8Exact, Cents),
	},
	primaryKey: ["id"],
})

// One more than a double holds, so a value that was ever a number shows.
const large = 9_007_199_254_740_993n

const Live = Layer.effectDiscard(
	Effect.gen(function* () {
		yield* Db.execute(Db.sql`CREATE TABLE lines (id int4 PRIMARY KEY, account text, debit int8, credit int8, fee int8, tax int8)`)
		yield* Db.run(
			PG.insertInto(Lines).values([
				{ id: 1, account: "bank", debit: large, credit: 0n, fee: null, tax: Cents.make(large) },
				{ id: 2, account: "bank", debit: 0n, credit: 250n, fee: 5n, tax: Cents.make(-1n) },
				{ id: 3, account: "sales", debit: 100n, credit: 0n, fee: 7n, tax: Cents.make(0n) },
			]),
		)
	}),
).pipe(Layer.provideMerge(Db.layerSqlClient({ dialect: PG.postgresDialect })), Layer.provideMerge(pgliteLayer()))

layer(Live, { excludeTestServices: true })("exact integers on PGlite", (it) => {
	it.effect("a column gives back the bigint it was given", () =>
		Effect.gen(function* () {
			const rows = yield* Db.run(PG.from(Lines).select("debit", "fee", "tax").where(($) => [$.debit.eq(large)]))
			expect(rows).toEqual([{ debit: large, fee: null, tax: large }])
		}),
	)

	it.effect("+, - and * stay exact, with a column, a value, a brand and NULL", () =>
		Effect.gen(function* () {
			const rows = yield* Db.run(
				PG.from(Lines)
					.select(($) => ({
						net: $.debit.sub($.credit),
						plus: $.debit.add(1n),
						twice: $.credit.mul(2n),
						fee: $.debit.add($.fee),
						tax: $.tax.sub($.credit),
						grouped: $.debit.sub($.credit.add(1n)),
					}))
					.orderBy(["net", "asc"]),
			)
			expect(rows).toEqual([
				{ net: -250n, plus: 1n, twice: 500n, fee: 5n, tax: -251n, grouped: -251n },
				{ net: 100n, plus: 101n, twice: 0n, fee: 107n, tax: 0n, grouped: 99n },
				{ net: large, plus: large + 1n, twice: 0n, fee: null, tax: large, grouped: large - 1n },
			])
		}),
	)

	it.effect("a sum is exact, can be subtracted from another, and is NULL over no rows", () =>
		Effect.gen(function* () {
			const balance = PG.from(Lines)
				.select(($) => ({
					account: $.account,
					balance: PG.sum($.debit).sub(PG.sum($.credit)),
					fees: PG.sumIf($.fee, $.id.gt(2)),
				}))
				.groupBy("account")
				.orderBy(["account", "asc"])
			expect(yield* Db.run(balance)).toEqual([
				{ account: "bank", balance: large - 250n, fees: null },
				{ account: "sales", balance: 100n, fees: 7n },
			])
			const none = PG.from(Lines).select(($) => ({ total: PG.sum($.debit), filled: PG.coalesce(PG.sum($.debit), PG.lit(0n)) })).where(($) => [$.id.eq(0)])
			expect(yield* Db.run(none)).toEqual([{ total: null, filled: 0n }])
		}),
	)

	it.effect("a running total and min and max are exact", () =>
		Effect.gen(function* () {
			const running = PG.from(Lines)
				.select(($) => ({ id: $.id, total: PG.over(PG.sum($.debit), PG.windowSpec({ orderBy: [[$.id, "asc"]] })) }))
				.orderBy(["id", "asc"])
			expect(yield* Db.run(running)).toEqual([
				{ id: 1, total: large },
				{ id: 2, total: large },
				{ id: 3, total: large + 100n },
			])
			expect(yield* Db.run(PG.from(Lines).select(($) => ({ most: PG.max($.debit), least: PG.min($.debit) })))).toEqual([{ most: large, least: 0n }])
		}),
	)

	it.effect("filters by an expression, and an update adds to the stored amount", () =>
		Effect.gen(function* () {
			const over = PG.from(Lines).select("id").where(($) => [$.debit.sub($.credit).gt(100n)])
			expect(yield* Db.run(over)).toEqual([{ id: 1 }])
			const added = PG.update(Lines).set(($) => ({ debit: $.debit.add(1n) })).where(($) => [$.id.eq(3)]).returning("debit")
			expect(yield* Db.run(added)).toEqual([{ debit: 101n }])
			yield* Db.run(PG.update(Lines).set({ debit: 100n }).where(($) => [$.id.eq(3)]))
		}),
	)

	it.effect("refuses a rounded number instead of reading it as exact", () =>
		Effect.gen(function* () {
			const decode = Schema.decodeUnknownEffect(PG.int8Exact.schema)
			expect(yield* decode(5)).toBe(5n)
			expect(yield* decode("5")).toBe(5n)
			yield* Effect.flip(decode(2 ** 53 + 2))
			yield* Effect.flip(decode(1.5))
		}),
	)
})
