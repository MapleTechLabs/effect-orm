import { expectTypeOf } from "expect-type"
import type { InferQueryOutput } from "../ch/query"
import * as PG from "../postgres"

const Lines = PG.table("lines", { columns: { id: PG.int8, debit: PG.int8Exact, fee: PG.nullable(PG.int8Exact) }, primaryKey: ["id"] })
const query = PG.from(Lines).select(($) => ({
	net: $.debit.sub(1n),
	fee: $.debit.add($.fee),
	times: $.debit.mul($.debit),
	total: PG.sum($.debit),
	some: PG.sumIf($.fee, $.debit.gt(0n)),
	count: $.id.add(1),
}))

expectTypeOf<InferQueryOutput<typeof query>>().toEqualTypeOf<{
	readonly net: bigint
	readonly fee: bigint | null
	readonly times: bigint
	readonly total: bigint | null
	readonly some: bigint | null
	readonly count: number
}>()

// A bigint does not mix with a number, which may be rounded already.
// @ts-expect-error a number added to a bigint column
PG.from(Lines).select(($) => ({ x: $.debit.add(1) }))
// @ts-expect-error a number column added to a bigint column
PG.from(Lines).select(($) => ({ x: $.debit.add($.id) }))
// @ts-expect-error a bigint column added to a number column
PG.from(Lines).select(($) => ({ x: $.id.add($.debit) }))
// @ts-expect-error a quotient of bigints is a fraction
PG.from(Lines).select(($) => ({ x: $.debit.div(2n) }))
