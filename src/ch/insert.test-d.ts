// Type-level tests: the insert row type

import { Schema, type DateTime } from "effect"
import { expectTypeOf } from "expect-type"
import * as CH from "./index"
import * as PG from "../postgres"
import * as CHD from "../clickhouse"
import type { RowOf } from "../database"

const Events = CH.table(
	"events",
	{ OrgId: CH.string, Id: CH.uint64, At: CH.dateTime, Note: CH.nullable(CH.string) },
	{ defaults: ["Id"] },
)

// Required: columns without a default that are not nullable. Optional: the
// declared defaults and the nullable columns.
expectTypeOf<keyof CH.InsertRowOf<typeof Events>>().toEqualTypeOf<"OrgId" | "Id" | "At" | "Note">()
CH.insertInto(Events).values({ OrgId: "o", At: new Date() })
CH.insertInto(Events).values({ OrgId: "o", At: "2026-01-01 00:00:00", Id: 1, Note: null })
CH.insertInto(Events).values([{ OrgId: CH.param.string("org"), At: CH.param.dateTime("at") }])

// @ts-expect-error At is required
CH.insertInto(Events).values({ OrgId: "o" })
// @ts-expect-error null only on a nullable column
CH.insertInto(Events).values({ OrgId: null, At: new Date() })
// @ts-expect-error a value of another type
CH.insertInto(Events).values({ OrgId: "o", At: new Date(), Id: "1" })
// @ts-expect-error not a column
CH.insertInto(Events).values({ OrgId: "o", At: new Date(), Nope: 1 })
// @ts-expect-error a param of another type
CH.insertInto(Events).values({ OrgId: CH.param.int("org"), At: new Date() })

// A nullable column takes a param of its non-null type.
CH.insertInto(Events).values({ OrgId: "o", At: new Date(), Note: CH.param.string("note") })

// A table without `defaults` makes every non-nullable column required.
const Plain = CH.table("plain", { A: CH.string, B: CH.uint32 })
// @ts-expect-error B is required
CH.insertInto(Plain).values({ A: "a" })

// A branded column takes its branded value or a param of its type, not a plain string.
const OrgId = Schema.String.pipe(Schema.brand("OrgId"))
const OrgIdType = CH.custom("String", OrgId)
const Branded = CH.table("branded", { OrgId: OrgIdType })
CH.insertInto(Branded).values({ OrgId: OrgId.make("o") })
CH.insertInto(Branded).values({ OrgId: CH.param.of(OrgIdType, "org") })
// @ts-expect-error a plain-string param is not an OrgId
CH.insertInto(Branded).values({ OrgId: CH.param.string("org") })
// @ts-expect-error nor is a plain string
CH.insertInto(Branded).values({ OrgId: "o" })

// defineTable: defaults are optional, computed columns are not in the row.
const Spans = CHD.table("spans", {
	columns: {
		OrgId: CH.string,
		Duration: CHD.column(CH.uint64, { default: 0 }),
		Started: CHD.column(CH.dateTime, { defaultExpr: ($) => CH.rawExpr("now()", CH.dateTime) }),
		Day: CHD.column(CH.string, { materialized: "toString(toDate(Started))" }),
		Label: CHD.column(CH.string, { comment: "shown" }),
	},
	engine: CHD.engine.mergeTree(),
	orderBy: ["OrgId"],
})
expectTypeOf<CH.InsertRowOf<typeof Spans>>().toEqualTypeOf<{
	readonly OrgId: CH.InsertValue<CH.CHString>
	readonly Label: CH.InsertValue<CH.CHString>
	readonly Duration?: CH.InsertValue<CH.CHUInt64> | undefined
	readonly Started?: CH.InsertValue<CH.CHDateTime> | undefined
}>()
// @ts-expect-error Day is MATERIALIZED
CH.insertInto(Spans).values({ OrgId: "o", Label: "l", Day: "x" })
// A table with defaults still goes everywhere a table does.
CH.from(Spans).select("OrgId", "Day")
expectTypeOf(CHD.column(CH.string)).toEqualTypeOf<CHD.ColumnSpec<CH.CHString, never>>()

// An option that decides what an insert may leave out or write must have a value:
// `undefined` would change the insert's type while writing nothing into the DDL.
// @ts-expect-error the column would be optional with no DEFAULT
CHD.column(CH.string, { default: undefined })
// @ts-expect-error nor may it be possibly undefined
CHD.column(CH.string, { default: "a" as string | undefined })
// @ts-expect-error the column would be optional with no DEFAULT
CHD.column(CH.string, { defaultExpr: undefined })
// @ts-expect-error the column would not be writable, with nothing computing it
CHD.column(CH.string, { materialized: undefined })
// @ts-expect-error the column would not be writable, with nothing computing it
CHD.column(CH.string, { alias: undefined })
// The other options change no insert type; NULL is a default a nullable column can have.
CHD.column(CH.string, { name: undefined, codec: undefined, comment: undefined })
CHD.column(CH.nullable(CH.string), { default: null })
// @ts-expect-error the column would be optional with no DEFAULT
PG.column(PG.text, { default: undefined })
// @ts-expect-error nor may it be possibly undefined
PG.column(PG.text, { default: "a" as string | undefined })
// @ts-expect-error the column would be optional with no DEFAULT
PG.column(PG.text, { defaultExpr: undefined })
// @ts-expect-error the column would be optional with no identity
PG.column(PG.int4, { identity: undefined })
// @ts-expect-error the column would be optional with no client default
PG.column(PG.text, { defaultFn: undefined })
// @ts-expect-error the column would be optional with no client default
PG.column(PG.text, { onUpdate: undefined })
PG.column(PG.text, { name: undefined, unique: undefined })
PG.column(PG.nullable(PG.text), { default: null })

// A table typed without insert metadata reads as "no defaults, nothing computed".
declare const Loose: CH.Table<"loose", { A: CH.CHString; B: CH.CHNullable<CH.CHString> }>
expectTypeOf<CH.InsertRowOf<typeof Loose>>().toEqualTypeOf<{
	readonly A: CH.InsertValue<CH.CHString>
	readonly B?: CH.InsertValue<CH.CHNullable<CH.CHString>> | undefined
}>()

// Postgres columns.
const Keys = CH.table("api_keys", { id: PG.uuid, created_at: PG.timestamptz }, { defaults: ["created_at"] })
CH.insertInto(Keys).values({ id: "k" })
CH.insertInto(Keys).values({ id: "k", created_at: new Date() as unknown as DateTime.Utc })

// A bare returning() returns every column.
const returningAll = CH.insertInto(Keys).values({ id: "k" }).returning()
expectTypeOf<RowOf<typeof returningAll>>().toEqualTypeOf<{ readonly id: string; readonly created_at: DateTime.Utc }>()

// An insert with no rows yet cannot be compiled or run.
// @ts-expect-error values() or select() first
CH.compileUnsafe(CH.insertInto(Keys))
// @ts-expect-error values() or select() first
CH.insertInto(Keys).returning("id")

// table() can mark generated columns: not insertable, still readable.
const Docs = CH.table("docs", { id: PG.int4, search: PG.text }, { computed: ["search"] })
expectTypeOf<keyof CH.InsertRowOf<typeof Docs>>().toEqualTypeOf<"id">()
// @ts-expect-error search is generated
CH.insertInto(Docs).values({ id: 1, search: "x" })
CH.from(Docs).select("search")

// INSERT ... SELECT follows the comparison rule: a branded column takes its brand, not a plain string.
const BrandedTarget = CH.table("branded_target", { OrgId: CH.custom("String", OrgId) })
CH.insertInto(BrandedTarget).select(CH.from(Branded).select(($) => ({ OrgId: $.OrgId })))
// @ts-expect-error a plain-string column is not an OrgId
CH.insertInto(BrandedTarget).select(CH.from(Plain).select(($) => ({ OrgId: $.A })))

// RETURNING: column names or a callback, as in select.
const returningNames = CH.insertInto(Keys).values({ id: "k" }).returning("id", "created_at")
expectTypeOf<RowOf<typeof returningNames>>().toEqualTypeOf<{ readonly id: string; readonly created_at: DateTime.Utc }>()
const returningExprs = CH.insertInto(Keys)
	.values({ id: "k" })
	.returning(($) => ({ key: $.id, n: CH.rawExpr("1", PG.int4) }))
expectTypeOf<RowOf<typeof returningExprs>>().toEqualTypeOf<{ readonly key: string; readonly n: number }>()
expectTypeOf(PG.compileUnsafe(returningExprs)).toEqualTypeOf<
	CH.CompiledQuery<{ readonly key: string; readonly n: number }, undefined>
>()
// @ts-expect-error not a column
CH.insertInto(Keys).values({ id: "k" }).returning("nope")

// ON CONFLICT: targets are column names, SET takes values or expressions.
const Counters = CH.table("counters", { key: PG.text, count: PG.int8 })
CH.insertInto(Counters).values({ key: "k", count: 1 }).onConflictDoNothing({ target: ["key"] })
CH.insertInto(Counters)
	.values({ key: "k", count: 1 })
	.onConflictDoUpdate({ target: ["key"], set: ($, excluded) => ({ count: $.count.add(excluded.count) }) })
CH.insertInto(Counters).values({ key: "k", count: 1 }).onConflictDoUpdate({ target: { constraint: "c" }, set: { count: 0 } })
// @ts-expect-error not a column
CH.insertInto(Counters).values({ key: "k", count: 1 }).onConflictDoNothing({ target: ["nope"] })
// @ts-expect-error a value of another type
CH.insertInto(Counters).values({ key: "k", count: 1 }).onConflictDoUpdate({ target: ["key"], set: { count: "1" } })
// @ts-expect-error DO UPDATE needs a target
CH.insertInto(Counters).values({ key: "k", count: 1 }).onConflictDoUpdate({ set: { count: 0 } })
// @ts-expect-error a computed column cannot be set
CH.insertInto(Spans).values({ OrgId: "o", Label: "l" }).onConflictDoUpdate({ target: ["OrgId"], set: { Day: "x" } })

// excluded / excludedAll: SET from the proposed row, names checked against the table.
const fromExcluded = CH.insertInto(Counters)
	.values({ key: "k", count: 1 })
	.onConflictDoUpdate({ target: ["key"], set: CH.excluded(["count"]) })
// No params, so it compiles without any.
expectTypeOf(PG.compileUnsafe(fromExcluded)).toEqualTypeOf<CH.CompiledQuery<never, undefined>>()
CH.insertInto(Counters).values({ key: "k", count: 1 }).onConflictDoUpdate({ target: ["key"], set: CH.excludedAll() })
CH.insertInto(Counters).values({ key: "k", count: 1 }).onConflictDoUpdate({ target: ["key"], set: CH.excludedAll(["count"]) })
// @ts-expect-error not a column
CH.insertInto(Counters).values({ key: "k", count: 1 }).onConflictDoUpdate({ target: ["key"], set: CH.excluded(["nope"]) })
// @ts-expect-error not a column
CH.insertInto(Counters).values({ key: "k", count: 1 }).onConflictDoUpdate({ target: ["key"], set: CH.excludedAll(["nope"]) })
// @ts-expect-error a computed column cannot be set
CH.insertInto(Spans).values({ OrgId: "o", Label: "l" }).onConflictDoUpdate({ target: ["OrgId"], set: CH.excluded(["Day"]) })
// @ts-expect-error at least one column
CH.excluded([])

// ON DUPLICATE KEY UPDATE: no target, SET as for ON CONFLICT DO UPDATE.
CH.insertInto(Counters).values({ key: "k", count: 1 }).onDuplicateKeyUpdate({ set: { count: 0 } })
CH.insertInto(Counters)
	.values({ key: "k", count: 1 })
	.onDuplicateKeyUpdate({ set: ($, excluded) => ({ count: $.count.add(excluded.count) }) })
CH.insertInto(Counters).values({ key: "k", count: 1 }).onDuplicateKeyUpdate({ set: CH.excluded(["count"]) })
CH.insertInto(Counters).values({ key: "k", count: 1 }).onDuplicateKeyUpdate({ set: CH.excludedAll(["key"]) })
// A param in SET is a param of the insert.
const upsertParam = CH.insertInto(Counters).values({ key: "k", count: 1 }).onDuplicateKeyUpdate({ set: { count: CH.param.int("n") } })
// @ts-expect-error n is required
PG.compileUnsafe(upsertParam)
PG.compileUnsafe(upsertParam, { n: 1 })
// @ts-expect-error a value of another type
CH.insertInto(Counters).values({ key: "k", count: 1 }).onDuplicateKeyUpdate({ set: { count: "1" } })
// @ts-expect-error not a column
CH.insertInto(Counters).values({ key: "k", count: 1 }).onDuplicateKeyUpdate({ set: { nope: 1 } })
// @ts-expect-error not a column
CH.insertInto(Counters).values({ key: "k", count: 1 }).onDuplicateKeyUpdate({ set: CH.excluded(["nope"]) })
// @ts-expect-error a computed column cannot be set
CH.insertInto(Spans).values({ OrgId: "o", Label: "l" }).onDuplicateKeyUpdate({ set: { Day: "x" } })
// @ts-expect-error there is no target
CH.insertInto(Counters).values({ key: "k", count: 1 }).onDuplicateKeyUpdate({ target: ["key"], set: { count: 0 } })
// onDuplicateKeyDoNothing takes nothing and keeps the insert's params.
const skipParam = CH.insertInto(Counters).values({ key: CH.param.string("k"), count: 1 }).onDuplicateKeyDoNothing()
// @ts-expect-error k is required
PG.compileUnsafe(skipParam)
PG.compileUnsafe(skipParam, { k: "k" })
// @ts-expect-error no options
CH.insertInto(Counters).values({ key: "k", count: 1 }).onDuplicateKeyDoNothing({ target: ["key"] })

// INSERT ... SELECT: the selected row must fit the table.
const Daily = CH.table("daily", { OrgId: CH.string, Total: CH.uint64, Note: CH.nullable(CH.string) })
const Source = CH.table("source", { OrgId: CH.string, Ms: CH.uint64, Label: CH.string })
CH.insertInto(Daily).select(CH.from(Source).select(($) => ({ OrgId: $.OrgId, Total: $.Ms })))
CH.insertInto(Daily).select(CH.from(Source).select(($) => ({ OrgId: $.OrgId, Total: $.Ms, Note: $.Label })))
CH.insertInto(Daily).select(
	CH.unionAll(CH.from(Source).select(($) => ({ OrgId: $.OrgId, Total: $.Ms })), CH.from(Source).select(($) => ({ OrgId: $.OrgId, Total: $.Ms }))),
)
// @ts-expect-error Total is required and not selected
CH.insertInto(Daily).select(CH.from(Source).select("OrgId"))
// @ts-expect-error Label is not a column of daily
CH.insertInto(Daily).select(CH.from(Source).select(($) => ({ OrgId: $.OrgId, Total: $.Ms, Label: $.Label })))
// @ts-expect-error Total is a number, not a string
CH.insertInto(Daily).select(CH.from(Source).select(($) => ({ OrgId: $.OrgId, Total: $.Label })))
// @ts-expect-error a computed column cannot be selected into
CH.insertInto(Spans).select(CH.from(Spans).select("OrgId", "Label", "Day"))

// settings take plain values.
CH.insertInto(Daily).values({ OrgId: "o", Total: 1 }).settings({ async_insert: 1, wait_for_async_insert: true })
// @ts-expect-error not a setting value
CH.insertInto(Daily).values({ OrgId: "o", Total: 1 }).settings({ async_insert: [1] })

// An insert without RETURNING runs to no rows; compile gives a CompiledQuery.
const insert = CH.insertInto(Plain).values({ A: "a", B: 1 })
expectTypeOf<RowOf<typeof insert>>().toEqualTypeOf<never>()
expectTypeOf(CH.compileUnsafe(insert)).toEqualTypeOf<CH.CompiledQuery<never, undefined>>()
expectTypeOf(PG.compileUnsafe(insert, {})).toEqualTypeOf<CH.CompiledQuery<never, undefined>>()
// Queries still resolve to the query overload.
expectTypeOf(CH.compileUnsafe(CH.from(Plain).select("A"), {})).toEqualTypeOf<
	CH.CompiledQuery<{ readonly A: string }, undefined>
>()

// UPDATE / DELETE
const Ctr = CH.table("ctr", { key: PG.text, count: PG.int8, gen: PG.text }, { computed: ["gen"] })
CH.update(Ctr).set({ count: 1 }).where(($) => [$.key.eq("k")])
CH.update(Ctr).set(($) => ({ count: $.count.add(1) })).allRows()
// @ts-expect-error a value of another type
CH.update(Ctr).set({ count: "1" })
// @ts-expect-error gen is generated
CH.update(Ctr).set({ gen: "x" })
// @ts-expect-error set() first
CH.update(Ctr).where(($) => [$.key.eq("k")])
const updated = CH.update(Ctr).set({ count: 1 }).allRows().returning("count")
expectTypeOf<RowOf<typeof updated>>().toEqualTypeOf<{ readonly count: number }>()
const deleted = CH.deleteFrom(Ctr).where(($) => [$.key.eq("k")]).returning()
expectTypeOf<RowOf<typeof deleted>>().toEqualTypeOf<{ readonly key: string; readonly count: number; readonly gen: string }>()
expectTypeOf<RowOf<ReturnType<typeof CH.deleteFrom<"ctr", typeof Ctr.columns>>>>().toEqualTypeOf<never>()
expectTypeOf(PG.compileUnsafe(updated)).toEqualTypeOf<CH.CompiledQuery<{ readonly count: number }, undefined>>()
expectTypeOf<CH.UpdateSetOf<typeof Ctr>>().toEqualTypeOf<CH.UpdateSet<typeof Ctr.columns, "gen">>()
