import { describe, expect, it, layer } from "@effect/vitest"
import fc from "fast-check"
import { DateTime, Effect, Layer, Result, Schema, SchemaGetter } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import * as CH from "../clickhouse"
import * as Db from "../database"
import * as MySQL from "../mysql"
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
			}),
		)
	})

	const text = Schema.String
	const upper = Schema.String.pipe(
		Schema.decodeTo(Schema.String, {
			decode: SchemaGetter.transform((value: string) => value.toUpperCase()),
			encode: SchemaGetter.transform((value: string) => value.toLowerCase()),
		}),
	)
	const upperOrNull = Schema.NullOr(Schema.String).pipe(
		Schema.decodeTo(Schema.NullOr(Schema.String), {
			decode: SchemaGetter.transform((value) => (value === null ? null : value.toUpperCase())),
			encode: SchemaGetter.transform((value) => (value === null ? null : value.toLowerCase())),
		}),
	)
	const typed = (schema: Schema.Codec<any, any>) => PG.rawExpr("x", PG.custom("text", schema as Schema.Codec<unknown, unknown>))
	const decode = (expr: { readonly schema?: Schema.Codec<any, unknown> }, value: unknown) => Schema.decodeUnknownResult(expr.schema!)(value)

	it("reads a value only one argument accepts with that argument's codec", () => {
		const either = PG.coalesce(typed(PG.nullable(PG.timestamptz).schema), typed(text))
		expect(decode(either, "none")).toEqual(Result.succeed("none"))
		expect(decode(either, new Date(0))).toEqual(Result.succeed(DateTime.makeUnsafe(0)))
		expect(Result.isFailure(decode(either, null))).toBe(true)
		// NULL never reaches a codec that would read it, unless the fallback's does.
		const numbers = PG.coalesce(typed(upperOrNull), typed(Schema.Finite))
		expect(decode(numbers, "a")).toEqual(Result.succeed("A"))
		expect(Result.isFailure(decode(numbers, null))).toBe(true)
	})

	it("reads a value both accept as the fallback, whichever argument it came from", () => {
		expect(decode(PG.coalesce(typed(upper), PG.lit("none")), "none")).toEqual(Result.succeed("none"))
		expect(decode(PG.coalesce(typed(upper), PG.lit("none")), "a")).toEqual(Result.succeed("a"))
		// A fallback of the column's own type reads both as that type.
		const own = PG.custom("text", upper)
		expect(decode(PG.coalesce(PG.rawExpr("x", own), PG.typedValue(own, "NONE")), "a")).toEqual(Result.succeed("A"))
		expect(decode(PG.coalesce(PG.rawExpr("x", own), PG.param.of(own, "value")), "a")).toEqual(Result.succeed("A"))
	})

	it("knows its type without NULL when a fallback of no known type ends a nested coalesce", () => {
		const nullable = () => typed(PG.nullable(PG.timestamptz).schema)
		const ended = PG.coalesce(PG.coalesce(nullable(), nullable()), PG.untypedExpr<DateTime.Utc>("now()"))
		expect(decode(ended, "2026-01-01T00:00:00Z")).toEqual(Result.succeed(DateTime.makeUnsafe("2026-01-01T00:00:00Z")))
		expect(Result.isFailure(decode(ended, null))).toBe(true)
	})

	it("keeps a check on the first argument's nullable codec", () => {
		const checked = Schema.NullOr(Schema.String).check(Schema.makeFilter((value) => value === null || value === "ok"))
		const either = PG.coalesce(typed(checked), typed(Schema.Literal("fallback")))
		expect(["ok", "fallback", "bad", null].map((value) => Result.isSuccess(decode(either, value)))).toEqual([true, true, false, false])
		// Also when the coalesce around it takes NULL out of the fallback.
		const nested = PG.coalesce(PG.coalesce(typed(checked), typed(Schema.NullOr(Schema.Literal("fallback")))), PG.untypedExpr<string>("x"))
		expect(["ok", "fallback", "bad", null].map((value) => Result.isSuccess(decode(nested, value)))).toEqual([true, true, false, false])
	})

	it("keeps the transformation and the check of a nested coalesce's own fallback", () => {
		const around = (fallback: Schema.Codec<any, any>) => PG.coalesce(PG.coalesce(typed(Schema.NullOr(Schema.Finite)), typed(fallback)), typed(Schema.Literal("fallback")))
		expect(["a", 1, "fallback"].map((value) => decode(around(upperOrNull), value))).toEqual(["A", 1, "fallback"].map((value) => Result.succeed(value)))
		const checked = Schema.NullOr(Schema.String).check(Schema.makeFilter((value) => value !== "bad"))
		expect(["ok", "bad"].map((value) => Result.isSuccess(decode(around(checked), value)))).toEqual([true, false])
		for (const fallback of [upperOrNull, checked]) expect(Result.isFailure(decode(around(fallback), null))).toBe(true)
		const untyped = PG.coalesce(PG.coalesce(typed(Schema.NullOr(Schema.Finite)), typed(checked)), PG.untypedExpr<string | number>("x"))
		expect(["ok", 1, "bad", null].map((value) => Result.isSuccess(decode(untyped, value)))).toEqual([true, true, false, false])
	})

	it.effect("takes a first argument whose codec decodes asynchronously", () =>
		Effect.gen(function* () {
			// It takes any value, NULL included, so asking it about NULL starts it.
			const slow = Schema.Unknown.pipe(
				Schema.decodeTo(Schema.String, {
					decode: SchemaGetter.transformEffect((value: unknown) => Effect.promise(() => Promise.resolve(String(value).toUpperCase()))),
					encode: SchemaGetter.transform((value: string): unknown => value.toLowerCase()),
				}),
			)
			const read = Schema.decodeUnknownEffect(PG.coalesce(typed(slow), typed(Schema.Finite)).schema!)
			expect([yield* read("a"), yield* read(1)]).toEqual(["A", 1])
			expect(Result.isFailure(yield* Effect.result(read(null)))).toBe(true)
		}),
	)

	it("uses the one codec it has when the other argument has none", () => {
		expect(decode(PG.coalesce(PG.untypedExpr<number>("x"), PG.lit(1)), 1)).toEqual(Result.succeed(1))
		expect(decode(PG.coalesce(typed(PG.nullable(PG.int4).schema), PG.untypedExpr<unknown>("x")), 1)).toEqual(Result.succeed(1))
	})

	it("reads an element of either array with the array's element codec", () => {
		const unnest = PG.defineFn<[PG.Expr<any>], unknown>("unnest", PG.elementOf(0))
		const times = () => typed(PG.nullable(PG.array(PG.timestamptz)).schema)
		const none = () => PG.typedValue(PG.array(PG.timestamptz), [])
		for (const either of [PG.coalesce(times(), none()), PG.coalesce(times(), PG.coalesce(times(), none()))]) {
			expect(decode(unnest(either), "2026-01-01T00:00:00Z")).toEqual(Result.succeed(DateTime.makeUnsafe("2026-01-01T00:00:00Z")))
		}
		// Arrays of arrays, level by level.
		const grid = () => typed(PG.array(PG.array(PG.array(PG.timestamptz))).schema)
		expect(decode(unnest(unnest(unnest(PG.coalesce(grid(), grid())))), "2026-01-01T00:00:00Z")).toEqual(Result.succeed(DateTime.makeUnsafe("2026-01-01T00:00:00Z")))
		// An element only the first argument's array accepts is read as that array's.
		const mixed = unnest(PG.coalesce(typed(PG.array(PG.timestamptz).schema), typed(PG.array(PG.int4).schema)))
		expect(decode(mixed, 1)).toEqual(Result.succeed(1))
		expect(decode(mixed, new Date(0))).toEqual(Result.succeed(DateTime.makeUnsafe(0)))
		// A fallback that is no array has no element, as before.
		expect(unnest(PG.coalesce(times(), typed(text))).schema).toBeUndefined()
	})

	// The fallback's codec used to read every row, so what it reads must not change.
	const codec = fc
		.tuple(
			fc.constantFrom<Schema.Codec<any, any>>(
				text, upper, upperOrNull, Schema.Unknown, Schema.Struct({ a: PG.int8.schema }),
				PG.bool.schema, PG.int4.schema, PG.timestamptz.schema, PG.timestamptzMillis.schema, PG.array(PG.text).schema, PG.param.dateTime("p").schema!,
				MySQL.boolean.schema, MySQL.bigint.schema, MySQL.double.schema, MySQL.decimal(10, 2).schema, MySQL.datetime.schema, MySQL.date.schema,
				CH.dateTime64.schema, CH.uint64.schema,
			),
			fc.boolean(),
		)
		.map(([schema, nullable]): Schema.Codec<any, any> => (nullable ? Schema.NullOr(schema) : schema))
	const wire = fc.oneof(
		fc.constantFrom<unknown>(null, undefined, "", "0", "1.50", "NONE", "true", true, false, "2026-01-01", "2026-01-01 00:00:00", "2026-01-01 00:00:00.250", "2026-01-01T00:00:00Z", {}, { a: 1 }, { a: "x" }, [], ["a"]),
		fc.string({ maxLength: 4 }), fc.integer({ min: -2, max: 2 }), fc.double(), fc.bigInt({ min: -2n, max: 2n }),
		fc.date({ noInvalidDate: false }),
	)
	const same = (now: Result.Result<unknown, unknown>, then: Result.Result<unknown, unknown>) => {
		if (Result.isFailure(then)) return
		expect(now).toEqual(Result.succeed(then.success))
	}
	const dialects = [["Postgres", PG], ["MySQL", MySQL]] as ReadonlyArray<[string, typeof PG]>
	const One = CH.table("one", { external: true, columns: { id: CH.string } })
	for (const [name, dialect] of dialects) {
		it(`reads and writes every value the fallback's codec does as that codec, on ${name}`, () => {
			fc.assert(
				fc.property(codec, codec, wire, (first, fallback, value) => {
					const { schema } = dialect.coalesce(typed(first), typed(fallback))
					const then = Schema.decodeUnknownResult(fallback)(value)
					same(Schema.decodeUnknownResult(schema!)(value), then)
					if (Result.isSuccess(then)) same(Schema.encodeUnknownResult(schema!)(then.success), Schema.encodeUnknownResult(fallback)(then.success))
				}),
				{ numRuns: 5000 },
			)
		})

		it(`compares a subquery's column with every value the fallback's codec takes as that codec does, on ${name}`, () => {
			const compared = <P>(at: CH.Expr<any, P>, value: unknown) =>
				Result.try(() => {
					const query = CH.fromQuery(CH.from(One).select(() => ({ at })), "o").select("at").where(($) => [$.at.gt(value as never)])
					const { sql, parameters } = dialect.compileUnsafe(query as CH.CHQuery<any, any, any>, {} as never)
					return { sql, parameters }
				})
			const instants = fc.date({ min: new Date(0), max: new Date(4e12), noInvalidDate: true })
			fc.assert(
				fc.property(codec, codec, fc.oneof(wire, instants, instants.map((date) => DateTime.makeUnsafe(date))), (first, fallback, value) => {
					// Without a codec for the first argument, the fallback's is the only one: the old rule.
					same(compared(dialect.coalesce(typed(first), typed(fallback)), value), compared(dialect.coalesce(PG.untypedExpr<unknown>("x"), typed(fallback)), value))
				}),
				{ numRuns: 2000 },
			)
		})
	}
})
