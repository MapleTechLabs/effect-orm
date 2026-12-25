import { describe, expect, it, layer } from "@effect/vitest"
import { DateTime, Effect, Layer, Result, Schema, SchemaGetter } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import * as Db from "../database"
import * as PG from "../postgres"
import { pgliteLayer } from "../__fixtures__/pglite"

const Jobs = PG.table("jobs", {
	columns: {
		id: PG.text,
		at: PG.nullable(PG.timestamptz),
		payload: PG.nullable(PG.jsonb()),
	},
	primaryKey: ["id"],
})

const Live = Layer.effect(
	Db.Database,
	Effect.gen(function* () {
		return Db.fromSqlClient(yield* SqlClient.SqlClient, { dialect: PG.postgresDialect })
	}),
).pipe(Layer.provideMerge(pgliteLayer()))

const at = DateTime.makeUnsafe("2026-01-01T00:00:00.250Z")
const since = "2026-02-01 00:00:00"

describe("coalesce", () => {
	layer(Live)((it) => {
		it.effect("decodes a row that holds the first argument and one that holds the fallback", () =>
			Effect.gen(function* () {
				yield* Db.execute(Db.sql`CREATE TABLE jobs (id text PRIMARY KEY, at timestamptz, payload jsonb)`)
				yield* Db.run(PG.insertInto(Jobs).values([{ id: "a", at, payload: { n: 1 } }, { id: "b" }]))

				const query = PG.from(Jobs).select(($) => ({ id: $.id, at: PG.coalesce($.at, PG.param.dateTime("since")) }))
				const rows = yield* Db.run(query.orderBy(["id", "asc"]), { since })
				expect(rows.map((row) => [row.id, DateTime.formatIso(row.at)])).toEqual([
					["a", "2026-01-01T00:00:00.250Z"],
					["b", "2026-02-01T00:00:00.000Z"],
				])

				// A subquery's column still compares with a DateTime, a Date and text.
				const cutoff = "2026-01-01 00:00:01"
				for (const value of [DateTime.makeUnsafe(`${cutoff}Z`), new Date(`${cutoff}Z`), cutoff]) {
					const later = PG.fromQuery(query, "j").select("id").where(($) => [$.at.gt(value)])
					expect(yield* Db.run(later, { since })).toEqual([{ id: "b" }])
				}

				// A document of any shape accepts null, but has no null to take out.
				const payloads = PG.from(Jobs).select(($) => ({ payload: PG.coalesce($.payload, PG.typedValue(PG.jsonb(Schema.String), "none")) }))
				expect(yield* Db.run(payloads.orderBy(($) => [[$.id, "asc"]]))).toEqual([{ payload: { n: 1 } }, { payload: "none" }])
			}),
		)
	})

	const accepts = (expr: { readonly schema?: Schema.Codec<any, unknown> }, value: unknown) => Result.isSuccess(Schema.decodeUnknownResult(expr.schema!)(value))
	const maybe = PG.typedValue(PG.nullable(PG.int4), null)
	const never = PG.typedValue(PG.int4, 1)

	it("is null only when both arguments can be", () => {
		expect(accepts(PG.coalesce(maybe, maybe), null)).toBe(true)
		expect(accepts(PG.coalesce(maybe, never), null)).toBe(false)
		expect(accepts(PG.coalesce(never, maybe), null)).toBe(false)
	})

	it("keeps a decoder that reads NULL itself", () => {
		const upper = Schema.NullOr(Schema.String).pipe(
			Schema.decodeTo(Schema.NullOr(Schema.String), {
				decode: SchemaGetter.transform((value) => (value === null ? null : value.toUpperCase())),
				encode: SchemaGetter.transform((value) => (value === null ? null : value.toLowerCase())),
			}),
		)
		const expr = PG.coalesce(PG.rawExpr("x", PG.custom("text", upper)), PG.lit("none"))
		expect(Schema.decodeUnknownSync(expr.schema!)("a")).toBe("A")
		expect(accepts(expr, null)).toBe(false)
	})

	it("uses the one decoder it has when the other argument has none", () => {
		expect(accepts(PG.coalesce(PG.untypedExpr<number>("x"), never), 1)).toBe(true)
		expect(accepts(PG.coalesce(maybe, PG.untypedExpr<number>("x")), 1)).toBe(true)
	})
})
