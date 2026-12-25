// `divRound`, `avgRound` and `allocate`, run on Postgres and checked against
// bigint arithmetic: all ten rounding modes, next to a half, below zero, and
// with amounts a double cannot hold.

import { expect, it as test, layer } from "@effect/vitest"
import { BigDecimal, Effect, Layer } from "effect"
import * as CH from "../ch/index"
import * as Db from "../database"
import * as PG from "../postgres"
import { pgliteLayer } from "../__fixtures__/pglite"

const modes = ["ceil", "floor", "to-zero", "from-zero", "half-ceil", "half-floor", "half-to-zero", "half-from-zero", "half-even", "half-odd"] as const

/** The two whole numbers around the quotient, and the one the mode picks. */
const rounded = (dividend: bigint, divisor: bigint, mode: PG.RoundingMode): bigint => {
	const [n, d] = divisor < 0n ? [-dividend, -divisor] : [dividend, divisor]
	const above = ((n % d) + d) % d
	const low = (n - above) / d
	if (above === 0n) return low
	const high = low + 1n
	const [near, far] = low >= 0n ? [low, high] : [high, low]
	const even = low % 2n === 0n ? low : high
	const tie = { "half-ceil": high, "half-floor": low, "half-to-zero": near, "half-from-zero": far, "half-even": even, "half-odd": even === low ? high : low }
	if (mode === "ceil") return high
	if (mode === "floor") return low
	if (mode === "to-zero") return near
	if (mode === "from-zero") return far
	return 2n * above > d ? high : 2n * above < d ? low : tie[mode]
}

// The same pairs in every run: a failure can be run again.
let seed = 20261225
const random = () => {
	seed = (seed * 1103515245 + 12345) % 2147483648
	return seed / 2147483648
}
const whole = (digits: number): bigint => BigInt(Array.from({ length: 1 + Math.floor(random() * digits) }, () => Math.floor(random() * 10)).join(""))
const signed = (value: bigint): bigint => (random() < 0.5 ? -value : value)

const pairs: Array<{ id: number; n: bigint; d: bigint }> = []
const add = (n: bigint, d: bigint) => pairs.push({ id: pairs.length, n, d })
for (let n = -12n; n <= 12n; n++) for (const d of [-4n, -3n, -1n, 1n, 2n, 5n]) add(n, d)
for (let i = 0; i < 400; i++) add(signed(whole(18)), signed(whole(17) + 1n))
// Just under, on and just over a half, for quotients of every size.
for (let i = 0; i < 600; i++) {
	const digits = 1 + Math.floor(random() * 16)
	const d = 2n * (whole(digits) + 1n)
	add(signed(whole(17 - digits) * d + d / 2n + BigInt(Math.floor(random() * 3) - 1)), signed(d))
}

const Pairs = PG.table("pairs", { columns: { id: PG.int4, n: PG.int8Exact, d: PG.int8Exact }, primaryKey: ["id"] })
const Lines = PG.table("lines", {
	columns: { id: PG.int4, account: PG.text, total: PG.int8Exact, amount: PG.int8Exact, fee: PG.nullable(PG.int8Exact) },
	primaryKey: ["id"],
})

const Live = Layer.effectDiscard(
	Effect.gen(function* () {
		yield* Db.execute(Db.sql`CREATE TABLE pairs (id int4 PRIMARY KEY, n int8, d int8)`)
		yield* Db.execute(Db.sql`CREATE TABLE lines (id int4 PRIMARY KEY, account text, total int8, amount int8, fee int8)`)
		yield* Db.run(PG.insertInto(Pairs).values(pairs))
		yield* Db.run(
			PG.insertInto(Lines).values([
				{ id: 1, account: "rent", total: 10_000n, amount: 1n, fee: null },
				{ id: 2, account: "rent", total: 10_000n, amount: 1n, fee: 1n },
				{ id: 3, account: "rent", total: 10_000n, amount: 1n, fee: 2n },
				{ id: 4, account: "power", total: -101n, amount: 9_007_199_254_740_993n, fee: null },
				{ id: 5, account: "power", total: -101n, amount: 9_007_199_254_740_994n, fee: null },
			]),
		)
	}),
).pipe(Layer.provideMerge(Db.layerSqlClient({ dialect: PG.postgresDialect })), Layer.provideMerge(pgliteLayer()))

test("the modes are Effect's: `rounded` agrees with BigDecimal.round", () => {
	for (const mode of modes) {
		for (let n = -1000n; n <= 1000n; n += 5n) {
			expect([mode, n, rounded(n, 100n, mode)]).toEqual([mode, n, BigInt(BigDecimal.format(BigDecimal.round(BigDecimal.make(n, 2), { mode })))])
		}
	}
})

layer(Live, { excludeTestServices: true })("exact division on PGlite", (it) => {
	for (const mode of modes) {
		it.effect(`divRound rounds ${mode}`, () =>
			Effect.gen(function* () {
				const rows = yield* Db.run(PG.from(Pairs).select(($) => ({ n: $.n, d: $.d, q: PG.divRound($.n, $.d, { mode }) })))
				expect(rows).toHaveLength(pairs.length)
				expect(rows.filter(({ n, d, q }) => q !== rounded(n, d, mode))).toEqual([])
			}),
		)
	}

	it.effect("rounds once, where round(a / b) rounds twice", () =>
		Effect.gen(function* () {
			const [n, d] = [249_388_949_906_373_380n, 26_251_468_411_197_198n]
			const twice = yield* Db.query(Db.sql`SELECT round(${String(n)}::numeric / ${String(d)}::numeric)::text AS q`)
			expect(twice).toEqual([{ q: "10" }])
			const once = yield* Db.run(PG.from(Lines).select(() => ({ q: PG.divRound(n, d) })).where(($) => [$.id.eq(1)]))
			expect(once).toEqual([{ q: 9n }])
		}),
	)

	it.effect("keeps as many decimals as asked for, as text", () =>
		Effect.gen(function* () {
			const rows = yield* Db.run(
				PG.from(Lines)
					.select(($) => ({
						third: PG.divRound($.amount, 3n, { scale: 4 }),
						twoThirds: PG.divRound($.amount.mul(-2n), 3n, { scale: 2 }),
						half: PG.divRound($.amount, 2n, { scale: 1 }),
						even: PG.divRound($.amount, 8n, { scale: 2, mode: "half-even" }),
						none: PG.divRound($.amount, 3n, { scale: 0 }),
						long: PG.divRound($.amount, 3n, { scale: 40 }),
					}))
					.where(($) => [$.id.eq(1)]),
			)
			expect(rows).toEqual([{ third: "0.3333", twoThirds: "-0.67", half: "0.5", even: "0.12", none: "0", long: `0.${"3".repeat(40)}` }])
		}),
	)

	it.effect("is one operand: arithmetic, a sum and a filter over it, and NULL through it", () =>
		Effect.gen(function* () {
			const rows = yield* Db.run(
				PG.from(Lines)
					.select(($) => ({ id: $.id, twice: PG.lit(2n).mul(PG.divRound($.total, 3n)), fee: PG.divRound($.total, $.fee) }))
					.where(($) => [PG.divRound($.total, 3n).gt(0n)])
					.orderBy(["id", "asc"]),
			)
			expect(rows).toEqual([
				{ id: 1, twice: 6666n, fee: null },
				{ id: 2, twice: 6666n, fee: 10_000n },
				{ id: 3, twice: 6666n, fee: 5_000n },
			])
			const totals = yield* Db.run(PG.from(Lines).select(($) => ({ sum: PG.sum(PG.divRound($.total, 3n)), share: PG.divRound(PG.sum($.total), PG.sum($.fee)) })))
			expect(totals).toEqual([{ sum: 9999n - 68n, share: 9933n }])
		}),
	)

	it.effect("an average is exact, skips NULL, and is NULL over no rows", () =>
		Effect.gen(function* () {
			const rows = yield* Db.run(
				PG.from(Lines)
					.select(($) => ({ account: $.account, amount: PG.avgRound($.amount), down: PG.avgRound($.amount, { mode: "floor" }), fee: PG.avgRound($.fee, { scale: 2 }) }))
					.groupBy("account")
					.orderBy(["account", "asc"]),
			)
			expect(rows).toEqual([
				{ account: "power", amount: 9_007_199_254_740_994n, down: 9_007_199_254_740_993n, fee: null },
				{ account: "rent", amount: 1n, down: 1n, fee: "1.50" },
			])
			const none = yield* Db.run(PG.from(Lines).select(($) => ({ amount: PG.avgRound($.amount) })).where(($) => [$.id.eq(0)]))
			expect(none).toEqual([{ amount: null }])
		}),
	)

	it.effect("a divisor of 0 fails, as `/` does", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(Db.run(PG.from(Lines).select(($) => ({ q: PG.divRound($.total, 0n) }))))
			expect(String(error)).toContain("division by zero")
		}),
	)

	it.effect("allocated parts add up to the total, in every partition", () =>
		Effect.gen(function* () {
			const rows = yield* Db.run(
				PG.from(Lines)
					.select(($) => ({
						id: $.id,
						part: PG.allocate($.total, $.amount, { partitionBy: [$.account], orderBy: [[$.id, "asc"]] }),
						fees: PG.allocate(100n, $.fee, { orderBy: [[$.id, "desc"]] }),
					}))
					.orderBy(["id", "asc"]),
			)
			expect(rows).toEqual([
				{ id: 1, part: 3333n, fees: 0n },
				{ id: 2, part: 3334n, fees: 33n },
				{ id: 3, part: 3333n, fees: 67n },
				{ id: 4, part: -50n, fees: 0n },
				{ id: 5, part: -51n, fees: 0n },
			])
		}),
	)

	it.effect("weights that add up to 0 fail, instead of parts that do not add up", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(Db.run(PG.from(Lines).select(($) => ({ part: PG.allocate(5n, $.fee, { orderBy: [[$.id, "asc"]] }) })).where(($) => [$.id.eq(1)])))
			expect(String(error)).toContain("division by zero")
		}),
	)

	it.effect("each part is less than one unit from its exact share", () =>
		Effect.gen(function* () {
			for (const total of [1n, 100n, -99_999n, 9_007_199_254_740_993n]) {
				// Weights of every size, the same for all four totals.
				const rows = yield* Db.run(
					PG.from(Pairs)
						.select(($) => ({ weight: $.d.mul($.d), part: PG.allocate(total, $.d.mul($.d), { orderBy: [[$.id, "asc"]] }) }))
						.where(($) => [$.id.lt(150)]),
				)
				const weights = rows.reduce((sum, row) => sum + row.weight, 0n)
				expect(rows.reduce((sum, row) => sum + row.part, 0n)).toBe(total)
				for (const { weight, part } of rows) {
					const off = part * weights - total * weight
					expect(off < weights && off > -weights).toBe(true)
				}
			}
		}),
	)
})

test("refuses a scale, a mode and an operand that make no sense, and another dialect", () => {
	const compiled = (expr: PG.Expr<unknown, any>) => () => PG.compileUnsafe(PG.from(Lines).select(() => ({ q: expr as PG.Expr<bigint> })), {})
	expect(compiled(PG.divRound(1n, 3n, { scale: 1.5 }))).toThrow("scale must be a whole number from 0 to 1000, got 1.5")
	expect(compiled(PG.divRound(1n, 3n, { scale: -1 }))).toThrow("scale must be a whole number")
	expect(compiled(PG.divRound(1n, 3n, { mode: "up" as never }))).toThrow("`up` is not a rounding mode")
	expect(compiled(PG.divRound(1.5 as never, 3n))).toThrow("takes a bigint or a bigint expression, not number")
	expect(compiled(PG.divRound("1; drop table lines" as never, 3n))).toThrow("takes a bigint or a bigint expression, not string")
	const elsewhere = () => CH.compileUnsafe(CH.from(CH.table("lines", { columns: { id: CH.int32 }, external: true })).select(() => ({ q: PG.divRound(1n, 3n) as never })), {})
	expect(elsewhere).toThrow("divRound() is a Postgres function")
})
