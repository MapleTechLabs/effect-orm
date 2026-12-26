// Postgres Column Types
//
// The same descriptor as the ClickHouse types (`CHType`): a SQL type name, the
// codec its wire value decodes with, and the codec a compared literal encodes
// with. Only the codecs differ. Postgres drivers disagree on wire forms (int8 and
// numeric arrive as strings from node-postgres and postgres.js, timestamptz as a
// `Date` or a string depending on parser settings), so each codec accepts every
// form a common driver sends, the way `CHNumber` accepts a quoted 64-bit integer.

import { DateTime, Schema, SchemaGetter } from "effect"
import { brand, chDateTimeToIso, custom, orNull, type CHType, type InferEncoded, type InferTS } from "../ch/types"

/** A Postgres column type. The ClickHouse descriptor under a dialect-neutral name. */
export type PgType<Tag extends string, A, I = A> = CHType<Tag, A, I>

/** A number as any Postgres driver sends one: a number, a numeric string, or a
 *  `bigint`. Decodes to `number`, so digits past a double's precision are lost. */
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

/** An int8 within JavaScript's safe integers. Past 2^53 two ids can become one number, so a wider value is refused. */
const SafeInt8: Schema.Codec<number, number | string | bigint> = PgNumber.pipe(
	Schema.decodeTo(
		Schema.Finite.check(
			Schema.makeFilter(
				(value: number) =>
					!Number.isInteger(value) || Number.isSafeInteger(value)
						? undefined
						: `${value} is not a safe integer; an int8 past 2^53 loses digits as a JS number. Declare the column as a bigint, see docs/postgres.md`,
				{ title: "safeInteger", expected: "a whole number within 2^53 (declare the column as a bigint for more)" },
			),
		),
	),
)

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
export const int8: PgType<"int8", number, number | string | bigint> = custom("int8", SafeInt8)
export const float4: PgType<"float4", number, number | string | bigint> = custom("float4", PgNumber)
export const float8: PgType<"float8", number, number | string | bigint> = custom("float8", PgNumber)
/** Decodes to `number`; precision beyond a double is lost. */
export const numeric: PgType<"numeric", number, number | string | bigint> = custom("numeric", PgNumber)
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
	schema: orNull(t.schema),
	literalSchema: orNull(t.literalSchema) as Schema.Codec<unknown, unknown>,
	element: t,
}) as PgNullable<T>

export { brand, custom }
