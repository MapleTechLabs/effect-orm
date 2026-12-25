import * as PG from "../postgres"
const T = PG.table("t", { columns: { id: PG.int4, name: PG.text, note: PG.nullable(PG.text), n: PG.nullable(PG.int4), i: PG.int4, x: PG.float8, at: PG.timestamptz, done: PG.nullable(PG.timestamptz) }, primaryKey: ["id"] })
PG.from(T).select(($) => {
	const a: 1 = PG.caseWhen([[$.i.gt(0), $.note]], $.name)
	const b: 2 = PG.caseWhen([[$.i.gt(0), $.name]], $.note)
	const c: 3 = PG.caseWhen([[$.i.gt(0), PG.typedValue(PG.text, "x")], [$.i.gt(1), $.note]], PG.typedValue(PG.text, "y"))
	const d: 4 = PG.greatest($.done, $.at)
	const e: 5 = PG.greatest($.at, $.done)
	const f: 6 = PG.caseWhen([[$.i.gt(0), PG.lit("a")]], PG.lit("b"))
	const g: 7 = PG.caseWhen([[$.i.gt(0), $.at]], PG.now())
	const h: 8 = PG.caseWhen([[$.i.gt(0), $.x]], PG.lit(0))
	const i: 9 = PG.coalesce($.note, $.name)
	const j: 10 = PG.caseWhen([[$.i.gt(0), $.n]], PG.lit(null))
	return { a, b, c, d, e, f, g, h, i, j } as any
})
