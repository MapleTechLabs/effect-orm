// Postgres Column Types
//
// The same descriptor as the ClickHouse types (`CHType`): a SQL type name, the
// codec its wire value decodes with, and the codec a compared literal encodes
// with. Only the codecs differ. Postgres drivers disagree on wire forms (int8 and
// numeric arrive as strings from node-postgres and postgres.js, timestamptz as a
// `Date` or a string depending on parser settings), so each codec accepts every
// form a common driver sends, the way `CHNumber` accepts a quoted 64-bit integer.

import { DateTime, Schema, SchemaGetter } from "effect"
import { brand, chDateTimeToIso, custom, type CHType, type InferEncoded, type InferTS } from "../ch/types"

/** A Postgres column type. The ClickHouse descriptor under a dialect-neutral name. */
export type PgType<Tag extends string, A, I = A> = CHType<Tag, A, I>

/** A number as any Postgres driver sends one: a number, a numeric string, or a
 *  `bigint`. Decodes to `number`, so an int8 beyond 2^53 loses precision; declare
 *  `custom("int8", Schema.Union([Schema.BigInt, Schema.BigIntFromString]))`
 *  where that matters. */
export const PgNumber: Schema.Codec<number, number | string | bigint> = Schema.Union([
	Schema.Finite,
	Schema.FiniteFromString,
	Schema.BigInt.pipe(
		Schema.decodeTo(Schema.Finite, {
			decode: SchemaGetter.transform((value: bigint) => Number(value)),
			encode: SchemaGetter.transform((value: number) => globalThis.BigInt(value)),
		}),
	),
])

/**
 * Postgres's text form of a timestamptz (`2026-01-01 00:00:00.25+00`) as
 * ISO-8601, which `Date` parses the same way on every runtime. A zoneless value
 * is read as UTC, the same rule the ClickHouse types apply.
 */
export const pgTimestampToIso = (value: string): string => {
	const trimmed = value.trim()
	const zoned = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)([+-]\d{2})(?::?(\d{2}))?$/.exec(trimmed)
	if (zoned) return `${zoned[1]}T${zoned[2]}${zoned[3]}:${zoned[4] ?? "00"}`
	return chDateTimeToIso(trimmed)
}

const isTimestamp = Schema.makeFilter(
	(value: string) =>
		Number.isNaN(Date.parse(pgTimestampToIso(value)))
			? `\`${value}\` is not a timestamp: expected ISO-8601 or \`YYYY-MM-DD hh:mm:ss[+zz]\``
			: undefined,
	{ title: "postgresTimestamp" },
)

/** A timestamptz from its text form. */
const TimestampFromString: Schema.Codec<DateTime.Utc, string> = Schema.String.pipe(
	Schema.check(isTimestamp),
	Schema.decodeTo(Schema.DateTimeUtc, {
		decode: SchemaGetter.transform((value: string) => DateTime.makeUnsafe(pgTimestampToIso(value))),
		encode: SchemaGetter.transform((value: DateTime.Utc) => DateTime.formatIso(value)),
	}),
)

/** A timestamptz as a driver sends it: a `Date` (the usual parse) or text. */
const PgTimestamptz: Schema.Codec<DateTime.Utc, Date | string> = Schema.Union([
	Schema.DateTimeUtcFromDate,
	TimestampFromString,
])

/**
 * Everything a timestamptz can be compared against (a `DateTime.Utc`, a `Date`,
 * or a timestamp string), written as an ISO-8601 instant by `format`, which
 * receives epoch milliseconds. Unlike a zoneless literal, an instant cannot be
 * read in the session's time zone.
 */
const isValidDate = Schema.makeFilter((value: Date) => (Number.isNaN(value.getTime()) ? "an invalid Date" : undefined), {
	title: "validDate",
})

// The checks sit on the value side, which is what encoding reads: a string or
// Date that is not an instant fails there as a schema issue, instead of reaching
// `format` as NaN and throwing from `toISOString`.
export const timestampLiteral = (format: (epochMillis: number) => string): Schema.Codec<unknown, unknown> =>
	Schema.Union([
		Schema.String.pipe(
			Schema.decodeTo(Schema.DateTimeUtc, {
				decode: SchemaGetter.transform((value: string) => DateTime.makeUnsafe(pgTimestampToIso(value))),
				encode: SchemaGetter.transform((value: DateTime.Utc) => format(DateTime.toEpochMillis(value))),
			}),
		),
		Schema.String.pipe(
			Schema.decodeTo(Schema.Date.pipe(Schema.check(isValidDate)), {
				decode: SchemaGetter.transform((value: string) => new Date(value)),
				encode: SchemaGetter.transform((value: Date) => format(value.getTime())),
			}),
		),
		Schema.String.pipe(
			Schema.check(isTimestamp),
			Schema.decodeTo(Schema.String.pipe(Schema.check(isTimestamp)), {
				decode: SchemaGetter.transform((value: string) => value),
				encode: SchemaGetter.transform((value: string) => format(Date.parse(pgTimestampToIso(value)))),
			}),
		),
	]) as Schema.Codec<unknown, unknown>

const isoInstant = (epochMillis: number): string => new Date(epochMillis).toISOString()

export const PgTimestampLiteral: Schema.Codec<unknown, unknown> = timestampLiteral(isoInstant)

/** A timestamptz as a driver sends it, read as epoch milliseconds. */
const PgTimestamptzMillis: Schema.Codec<number, Date | string> = Schema.Union([
	Schema.Date.pipe(
		Schema.decodeTo(Schema.Finite, {
			decode: SchemaGetter.transform((value: Date) => value.getTime()),
			encode: SchemaGetter.transform((value: number) => new Date(value)),
		}),
	),
	Schema.String.pipe(
		Schema.check(isTimestamp),
		Schema.decodeTo(Schema.Finite, {
			decode: SchemaGetter.transform((value: string) => Date.parse(pgTimestampToIso(value))),
			encode: SchemaGetter.transform((value: number) => isoInstant(value)),
		}),
	),
])

/** What a `timestamptzMillis` takes: epoch milliseconds, or anything a timestamptz does. */
const PgTimestampMillisLiteral: Schema.Codec<unknown, unknown> = Schema.Union([
	Schema.String.pipe(
		Schema.decodeTo(Schema.Finite, {
			decode: SchemaGetter.transform((value: string) => Date.parse(value)),
			encode: SchemaGetter.transform((value: number) => isoInstant(value)),
		}),
	),
	PgTimestampLiteral,
]) as Schema.Codec<unknown, unknown>

// Scalars

export const text: PgType<"text", string> = custom("text", Schema.String)
export const uuid: PgType<"uuid", string> = custom("uuid", Schema.String)
export const bool: PgType<"boolean", boolean> = custom("boolean", Schema.Boolean)
export const int2: PgType<"int2", number, number | string | bigint> = custom("int2", PgNumber)
export const int4: PgType<"int4", number, number | string | bigint> = custom("int4", PgNumber)
export const int8: PgType<"int8", number, number | string | bigint> = custom("int8", PgNumber)
export const float4: PgType<"float4", number, number | string | bigint> = custom("float4", PgNumber)
export const float8: PgType<"float8", number, number | string | bigint> = custom("float8", PgNumber)
/** Decodes to `number`; precision beyond a double is lost. */
export const numeric: PgType<"numeric", number, number | string | bigint> = custom("numeric", PgNumber)
const decimalText = Schema.String.check(
	Schema.makeFilter((value: string) => (/^-?\d+(\.\d+)?$/.test(value) ? undefined : `\`${value}\` is not a decimal number`), { title: "postgresDecimal" }),
)

/**
 * `numeric(precision, scale)` as its exact decimal text, as drivers send it: a
 * rate, a price. A JS number would round it, so one from the driver is read as
 * its text. `NaN` and `Infinity` are not decimals, and fail to decode.
 */
export const decimal = <const P extends number, const S extends number>(precision: P, scale: S): PgType<`numeric(${P},${S})`, string, string | number> =>
	custom(
		`numeric(${precision},${scale})` as `numeric(${P},${S})`,
		Schema.Union([
			decimalText,
			Schema.Finite.pipe(
				Schema.decodeTo(decimalText, {
					decode: SchemaGetter.transform((value: number) => String(value)),
					encode: SchemaGetter.transform((value: string) => Number(value)),
				}),
			),
		]) as unknown as Schema.Codec<string, string | number>,
	)

/** A real calendar date: `2026-02-30` is not one. */
const isCalendarDate = (value: string): boolean => {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
	const parsed = new Date(`${value}T00:00:00.000Z`)
	return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}
const dateText = Schema.String.check(
	Schema.makeFilter((value: string) => (isCalendarDate(value) ? undefined : `\`${value}\` is not a date: expected a calendar date \`YYYY-MM-DD\``), { title: "postgresDate" }),
)

const pad = (value: number, length: number): string => String(value).padStart(length, "0")

/**
 * The day a driver meant by a `Date`. A `date` has no time zone, and drivers
 * put it at midnight in one or the other: PGlite and postgres.js in UTC,
 * node-postgres in the host's zone. So a `Date` that is midnight in UTC is
 * read there, and any other on the host's calendar.
 */
const dayOf = (value: Date): string =>
	value.getTime() % 86_400_000 === 0
		? value.toISOString().slice(0, 10)
		: `${pad(value.getFullYear(), 4)}-${pad(value.getMonth() + 1, 2)}-${pad(value.getDate(), 2)}`

/**
 * A `date`: a day on the calendar with no time and no zone, as `YYYY-MM-DD`
 * text. `infinity` is not a day, and fails to decode.
 */
export const date: PgType<"date", string, string | Date> = custom(
	"date",
	Schema.Union([
		dateText,
		Schema.Date.pipe(
			Schema.check(isValidDate),
			Schema.decodeTo(dateText, {
				decode: SchemaGetter.transform(dayOf),
				encode: SchemaGetter.transform((value: string) => new Date(`${value}T00:00:00.000Z`)),
			}),
		),
	]) as unknown as Schema.Codec<string, string | Date>,
)

export const timestamptz: PgType<"timestamptz", DateTime.Utc, Date | string> = custom(
	"timestamptz",
	PgTimestamptz,
	PgTimestampLiteral,
)

/**
 * A timestamptz read as epoch milliseconds, for code that keeps time as a
 * number. Inserts and comparisons take milliseconds as well as a `Date`, a
 * `DateTime.Utc` or a timestamp string.
 */
export const timestamptzMillis: PgType<"timestamptz", number, Date | string> = custom(
	"timestamptz",
	PgTimestamptzMillis,
	PgTimestampMillisLiteral,
)

/**
 * A jsonb column, decoded with `schema` (anything, by default). Drivers parse
 * jsonb themselves, so rows arrive as values; a compared literal is written as
 * JSON text, which Postgres reads back as jsonb.
 */
export const jsonb = <A = unknown>(
	schema: Schema.Codec<A, any> = Schema.Unknown as Schema.Codec<A, any>,
): PgType<"jsonb", A, unknown> =>
	custom("jsonb", schema as Schema.Codec<A, unknown>, Schema.fromJsonString(schema) as Schema.Codec<unknown, unknown>)

// Compound types

export type PgArray<E extends PgType<string, any, any>> = PgType<
	"Array",
	ReadonlyArray<InferTS<E>>,
	ReadonlyArray<InferEncoded<E>>
>

export type PgNullable<T extends PgType<string, any, any>> = PgType<
	"Nullable",
	InferTS<T> | null,
	InferEncoded<T> | null
>

/**
 * A one-dimensional array literal (`{a,"b c",NULL}`) as its elements, or
 * `undefined` for anything else. Drivers parse the arrays of built-in types
 * themselves, but not of an enum: node-postgres and PGlite send `{a,b}`.
 */
export const parsePgArrayLiteral = (text: string): Array<string | null> | undefined => {
	if (!text.startsWith("{") || !text.endsWith("}")) return undefined
	const body = text.slice(1, -1)
	const out: Array<string | null> = []
	if (body.trim() === "") return out
	let i = 0
	for (;;) {
		if (body[i] === '"') {
			let value = ""
			for (i++; i < body.length && body[i] !== '"'; i++) {
				if (body[i] === "\\") i++
				value += body[i] ?? ""
			}
			if (i >= body.length) return undefined
			i++
			out.push(value)
		} else {
			const end = body.indexOf(",", i)
			const raw = body.slice(i, end < 0 ? body.length : end).trim()
			if (raw.includes("{") || raw.includes('"')) return undefined
			out.push(raw.toUpperCase() === "NULL" ? null : raw)
			i = end < 0 ? body.length : end
		}
		if (i >= body.length) return out
		if (body[i] !== ",") return undefined
		i++
	}
}

const isArrayLiteral = Schema.makeFilter(
	(value: string) => (parsePgArrayLiteral(value) === undefined ? `\`${value}\` is not a one-dimensional array literal` : undefined),
	{ title: "postgresArrayLiteral" },
)

/**
 * An enum array as a driver sends it: an array, or its text form. Written as
 * text, the first member, since a driver that does not know the type cannot
 * serialize an array for it either.
 */
const enumArraySchema = (element: Schema.Codec<any, any>): Schema.Codec<any, any> =>
	Schema.Union([
		Schema.String.pipe(
			Schema.check(isArrayLiteral),
			Schema.decodeTo(Schema.Array(element), {
				decode: SchemaGetter.transform((value: string) => parsePgArrayLiteral(value)!),
				encode: SchemaGetter.transform((values: ReadonlyArray<string | null>) => `{${values.map((v) => (v === null ? "NULL" : `"${v.replace(/["\\]/g, "\\$&")}"`)).join(",")}}`),
			}),
		),
		Schema.Array(element),
	])

/** Whether `e` is an enum, or a nullable one: its arrays arrive as text. */
const isEnumElement = (e: PgType<string, any, any>): boolean =>
	e._tag === "PgEnum" || (e._tag === "Nullable" && e.element?._tag === "PgEnum")

export const array = <E extends PgType<string, any, any>>(e: E): PgArray<E> => ({
	_tag: "Array",
	sql: `${e.sql}[]`,
	schema: isEnumElement(e) ? enumArraySchema(e.schema) : Schema.Array(e.schema),
	literalSchema: (isEnumElement(e) ? enumArraySchema(e.literalSchema) : Schema.Array(e.literalSchema)) as Schema.Codec<unknown, unknown>,
	element: e,
}) as PgArray<E>

export const nullable = <T extends PgType<string, any, any>>(t: T): PgNullable<T> => ({
	_tag: "Nullable",
	sql: t.sql,
	schema: Schema.NullOr(t.schema),
	literalSchema: Schema.NullOr(t.literalSchema) as Schema.Codec<unknown, unknown>,
	element: t,
}) as PgNullable<T>

export { brand, custom }
