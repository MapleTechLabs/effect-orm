import { expectTypeOf } from "expect-type"
import type { InferQueryOutput } from "../ch/query"
import * as PG from "../postgres"

const Lines = PG.table("lines", { columns: { id: PG.int8, debit: PG.int8Exact, fee: PG.nullable(PG.int8Exact) }, primaryKey: ["id"] })
const query = PG.from(Lines).select(($) => ({
	whole: PG.divRound($.debit, 3n),
	even: PG.divRound($.debit, 3n, { mode: "half-even" }),
	text: PG.divRound($.debit, 3n, { scale: 2 }),
	perFee: PG.divRound($.debit, $.fee),
	feeText: PG.divRound($.fee, $.debit, { scale: 2, mode: "floor" }),
	share: PG.allocate(100n, $.debit, { orderBy: [[$.id, "asc"]] }),
	feeShare: PG.allocate($.debit, $.fee, { partitionBy: [$.id], orderBy: [[$.id, "asc"]] }),
	shareOfFee: PG.allocate($.fee, $.debit, { orderBy: [[$.id, "asc"]] }),
}))

expectTypeOf<InferQueryOutput<typeof query>>().toEqualTypeOf<{
	readonly whole: bigint
	readonly even: bigint
	readonly text: string
	readonly perFee: bigint | null
	readonly feeText: string | null
	readonly share: bigint
	readonly feeShare: bigint
	readonly shareOfFee: bigint | null
}>()

const averages = PG.from(Lines).select(($) => ({ whole: PG.avgRound($.debit), text: PG.avgRound($.debit, { scale: 2 }) }))
expectTypeOf<InferQueryOutput<typeof averages>>().toEqualTypeOf<{ readonly whole: bigint | null; readonly text: string | null }>()

// @ts-expect-error a number may be rounded already
PG.from(Lines).select(($) => ({ x: PG.divRound($.debit, 3) }))
// @ts-expect-error a number column too
PG.from(Lines).select(($) => ({ x: PG.avgRound($.id) }))
// @ts-expect-error which rows get what is left over has to be said
PG.from(Lines).select(($) => ({ x: PG.allocate(100n, $.debit, { orderBy: [] }) }))

const guarded = PG.from(Lines).select(($) => ({ x: PG.divRound($.debit, PG.nullIf($.debit, 0n)) }))
expectTypeOf<InferQueryOutput<typeof guarded>>().toEqualTypeOf<{ readonly x: bigint | null }>()
