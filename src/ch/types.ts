// ClickHouse Type Descriptors
//
// A column type is an Effect `Schema` plus the ClickHouse type name it stands
// for. The schema is the single source of truth: TypeScript infers row shapes
// from it (`InferTS`), and `compile` folds the selected columns' schemas into
// the row schema that `decodeRows` validates against.
//
// That is why the schemas describe the WIRE representation rather than the
// storage type. `UInt64` is the case that matters: ClickHouse's `FORMAT JSON`
// quotes 64-bit integers, a client setting output_format_json_quote_64bit_integers=0
// gets them bare, and a gateway that refuses
// `output_format_json_quote_64bit_integers=0` quotes them whatever the client
// asked for. Modelling that once here is what stops every consumer from
// rediscovering it as a `ParseError` in production.

import { DateTime, Result, Schema, SchemaGetter } from "effect"

export interface CHType<Tag extends string, A, I = A> {
	readonly _tag: Tag
	/** The ClickHouse type name, e.g. `UInt64`, `Map(String, String)`. */
	readonly sql: string
	/** Wire representation → domain value. Decoding rows reads this direction. */
	readonly schema: Schema.Codec<A, I>
	/**
	 * What a *literal* compared against this column may be, and how it encodes.
	 *
	 * Usually `schema` itself: a value of the column's own type encodes back to
	 * the wire form, which is the literal. It differs where comparisons accept
	 * more than the column decodes to — a `DateTime` column takes a
	 * `DateTime.Utc`, a `Date`, or the string form, and all three write the same
	 * `'YYYY-MM-DD hh:mm:ss'`.
	 */
	readonly literalSchema: Schema.Codec<unknown, unknown>
	/**
	 * The type this one wraps: an `Array`'s element, a `Map`'s value, a
	 * `Nullable`'s inner type. Absent for scalars.
	 *
	 * Kept as a `CHType` rather than recovered from `schema`'s AST because the
	 * wrapper's schema is lossy in the direction that matters: `Map(String, V)`
	 * becomes `Schema.Record(String, V.schema)`, and reading `V` back out of a
	 * record AST is a different shape per Effect version. Subscripting a Map
	 * (`$.Attrs.get(k)`) needs `V` to know how the result decodes.
	 */
	readonly element?: CHType<string, unknown, unknown>
	/**
	 * The column's name in the database, when a table declares it under another
	 * key (`PG.column(PG.text, { name: "org_id" })` read as `$.orgId`). Every
	 * place that writes the column's identifier writes this instead of the key.
	 */
	readonly sqlName?: string
	readonly _phantom?: A
}

/** The name a table's column has in the database: its `sqlName`, or its key. */
export const columnSqlName = (columns: ColumnDefs, key: string): string => columns[key]?.sqlName ?? key

const chType = <const Tag extends string, A, I>(
	_tag: Tag,
	sql: string,
	schema: Schema.Codec<A, I>,
	literalSchema: Schema.Codec<unknown, unknown> = schema,
	element?: CHType<string, unknown, unknown>,
): CHType<Tag, A, I> => ({
	_tag,
	sql,
	schema,
	literalSchema,
	...(element !== undefined ? { element } : undefined),
})

// Wire codecs

/**
 * A 64-bit integer as ClickHouse may actually send it: a JSON number, or the
 * same value quoted. Rejects `NaN`/`Infinity`.
 */
export const CHNumber: Schema.Codec<number, number | string> = Schema.Union([
	Schema.Finite,
	Schema.FiniteFromString,
])

/**
 * A Float64 result that can overflow (`sum`, `+`, `toFloat64OrZero('1e400')`).
 * JSON writes `inf`/`nan` as `null`, which here decodes as `NaN`, so a
 * non-Nullable result stays `number`.
 */
export const CHFloatResult: Schema.Codec<number, number | string | null> = Schema.Union([
	CHNumber,
	Schema.Null.pipe(
		Schema.decodeTo(Schema.Number, {
			decode: SchemaGetter.transform(() => Number.NaN),
			encode: SchemaGetter.transform(() => null),
		}),
	),
])

/** ClickHouse `Bool` arrives as `true`/`false`, but `UInt8` flags as `1`/`0`. */
const CHBoolean: Schema.Codec<boolean, boolean | number> = Schema.Union([
	// Numeric arm first: union order is encode order, and ClickHouse compares a
	// `UInt8` against `1`/`0`, not against `true`/`false`.
	Schema.Number.pipe(
		Schema.decodeTo(Schema.Boolean, {
			decode: SchemaGetter.transform((n: number) => n !== 0),
			encode: SchemaGetter.transform((b: boolean) => (b ? 1 : 0)),
		}),
	),
	Schema.Boolean,
])

const CH_DATETIME_PATTERN = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?$/

/**
 * ClickHouse writes `DateTime` as `2026-05-24 14:30:00` — UTC, but with no zone
 * marker and a space separator, which `new Date(…)` reads as LOCAL time and
 * shifts by the runtime's offset. Normalising to an explicit `Z` before parsing
 * is the whole job.
 */
export const chDateTimeToIso = (value: string): string => {
	const trimmed = value.trim()
	const match = CH_DATETIME_PATTERN.exec(trimmed)
	if (!match) return trimmed // already zoned, or not a timestamp — let the parse fail

	const [, date, time, fractional] = match
	if (fractional === undefined) return `${date}T${time}Z`
	return `${date}T${time}.${`${fractional}000`.slice(0, 3)}Z`
}

/** The number `text` spells in `length` ASCII digits from `start`, or `NaN`. */
const digits = (text: string, start: number, length: number): number => {
	let value = 0
	for (let i = start; i < start + length; i++) {
		const digit = text.charCodeAt(i) - 48
		if (!(digit >= 0 && digit <= 9)) return Number.NaN
		value = value * 10 + digit
	}
	return value
}

const isDateSeparator = (code: number) => code === 32 || code === 84 // " " or "T"

/**
 * The instant a timestamp names, in epoch milliseconds, or `NaN`: what
 * `Date.parse(chDateTimeToIso(value))` answers.
 *
 * A large result runs this for every timestamp in it, twice (the check, then the
 * decode), so the shape ClickHouse sends is read without a regex or a new
 * string. Anything else, including a date or time out of range, is left to
 * `Date.parse`.
 */
export const chDateTimeToMillis = (value: string): number => {
	const length = value.length
	if (
		(length === 19 || (length > 20 && value.charCodeAt(19) === 46)) &&
		value.charCodeAt(4) === 45 &&
		value.charCodeAt(7) === 45 &&
		isDateSeparator(value.charCodeAt(10)) &&
		value.charCodeAt(13) === 58 &&
		value.charCodeAt(16) === 58
	) {
		const year = digits(value, 0, 4)
		const month = digits(value, 5, 2)
		const day = digits(value, 8, 2)
		const hour = digits(value, 11, 2)
		const minute = digits(value, 14, 2)
		const second = digits(value, 17, 2)
		// The digits past the millisecond are checked, then dropped.
		const fraction = length === 19 ? 0 : digits(value, 20, length - 20)
		const millis = length === 19 ? 0 : digits(value, 20, Math.min(3, length - 20)) * (length === 21 ? 100 : length === 22 ? 10 : 1)
		if (
			// `Date.UTC` reads a year below 100 as 19xx, and moves day 31 of a
			// 30-day month into the next one.
			year >= 100 &&
			month >= 1 &&
			month <= 12 &&
			day >= 1 &&
			(day <= 28 || day <= new Date(Date.UTC(year, month, 0)).getUTCDate()) &&
			hour <= 23 &&
			minute <= 59 &&
			second <= 59 &&
			!Number.isNaN(fraction)
		) {
			return Date.UTC(year, month - 1, day, hour, minute, second, millis)
		}
	}
	return Date.parse(chDateTimeToIso(value))
}

/** `DateTime.Utc` → the tz-less second-precision literal ClickHouse expects. */
export const chDateTimeLiteral = (value: DateTime.Utc): string =>
	new Date(DateTime.toEpochMillis(value)).toISOString().replace("T", " ").slice(0, 19)

export const chDateTime64Literal = (value: DateTime.Utc): string =>
	new Date(DateTime.toEpochMillis(value))
		.toISOString()
		.replace("T", " ")
		.replace(/(?:\.000)?Z$/, "")

const isChDateTime = Schema.makeFilter(
	(value: string) =>
		Number.isNaN(chDateTimeToMillis(value))
			? `\`${value}\` is not a ClickHouse DateTime — expected \`YYYY-MM-DD hh:mm:ss\` or an ISO-8601 timestamp`
			: undefined,
	{ title: "clickHouseDateTime" },
)

/** A ClickHouse `DateTime`/`DateTime64` string decoded as UTC. */
export const CHDateTimeUtc: Schema.Codec<DateTime.Utc, string> = Schema.String.pipe(
	Schema.check(isChDateTime),
	Schema.decodeTo(Schema.DateTimeUtc, {
		// Total by construction: the check above already proved this parses.
		decode: SchemaGetter.transform((value: string) => DateTime.makeUnsafe(chDateTimeToMillis(value))),
		encode: SchemaGetter.transform(chDateTimeLiteral),
	}),
)

/**
 * The same codec under its own identity, for `param.dateTime`: a query can tell
 * a value that came from the param, which is not in whole seconds, from a
 * `DateTime` column's.
 */
export const CHDateTimeParam: Schema.Codec<DateTime.Utc, string> = CHDateTimeUtc.annotate({ identifier: "DateTimeParam" })

/** A `Date` written as a ClickHouse DateTime literal. */
const CHDateTimeFromDate: Schema.Codec<Date, string> = Schema.String.pipe(
	Schema.check(isChDateTime),
	Schema.decodeTo(Schema.Date, {
		decode: SchemaGetter.transform((value: string) => new Date(chDateTimeToIso(value))),
		encode: SchemaGetter.transform((value: Date) => chDateTimeLiteral(DateTime.makeUnsafe(value))),
	}),
)

/** A literal string already in ClickHouse's DateTime shape, passed through. */
export const CHDateTimeFromString: Schema.Codec<string, string> = Schema.String.pipe(Schema.check(isChDateTime))

/**
 * The same, floored to whole seconds.
 *
 * A `DateTime` column rejects a fractional literal outright — `TimestampTime >=
 * '2026-09-01 02:40:00.000'` is `TYPE_MISMATCH`, not a rounding — while the
 * `DateTime64` column beside it in the same table needs that fraction kept. The
 * two cannot share one rendering of one bound, which is what
 * {@link param.dateTimeSeconds} exists to resolve: same param value, floored
 * encoding, so a second-precision column gets a literal it can parse.
 *
 * The `DateTime.Utc` and `Date` arms already floor via `chDateTimeLiteral`;
 * only the string passthrough needed teaching.
 */
export const CHDateTimeSecondsLiteral: Schema.Codec<string, string> = Schema.String.pipe(
	Schema.check(isChDateTime),
	Schema.decodeTo(Schema.String, {
		decode: SchemaGetter.transform((value: string) => value),
		encode: SchemaGetter.transform((value: string) => {
			return chDateTimeLiteral(DateTime.makeUnsafe(chDateTimeToIso(value)))
		}),
	}),
)

/**
 * Everything a DateTime column can be compared against.
 *
 * Union order is the encode order: the first member whose type matches wins, so
 * each arm has to produce the same literal — they do, all three go through
 * `chDateTimeLiteral` or are already in its shape.
 */
const CHDateTimeLiteral = Schema.Union([CHDateTimeUtc, CHDateTimeFromDate, CHDateTimeFromString])

const CHDateTime64Utc: Schema.Codec<DateTime.Utc, string> = Schema.String.pipe(
	Schema.check(isChDateTime),
	Schema.decodeTo(Schema.DateTimeUtc, {
		decode: SchemaGetter.transform((value: string) => DateTime.makeUnsafe(chDateTimeToMillis(value))),
		encode: SchemaGetter.transform(chDateTime64Literal),
	}),
)
const CHDateTime64FromDate: Schema.Codec<Date, string> = Schema.String.pipe(
	Schema.check(isChDateTime),
	Schema.decodeTo(Schema.Date, {
		decode: SchemaGetter.transform((value: string) => new Date(chDateTimeToIso(value))),
		encode: SchemaGetter.transform((value: Date) => chDateTime64Literal(DateTime.makeUnsafe(value))),
	}),
)
const CHDateTime64Literal = Schema.Union([CHDateTime64Utc, CHDateTime64FromDate, CHDateTimeFromString])

// Primitive types

export type CHString = CHType<"String", string>
export type CHUInt8 = CHType<"UInt8", number, number | string>
export type CHUInt16 = CHType<"UInt16", number, number | string>
export type CHUInt32 = CHType<"UInt32", number, number | string>
export type CHUInt64 = CHType<"UInt64", number, number | string>
export type CHInt32 = CHType<"Int32", number, number | string>
export type CHInt64 = CHType<"Int64", number, number | string>
export type CHFloat64 = CHType<"Float64", number, number | string>
export type CHDateTime = CHType<"DateTime", DateTime.Utc, string>
export type CHDateTime64 = CHType<"DateTime64", DateTime.Utc, string>
export type CHBool = CHType<"Bool", boolean, boolean | number>

/**
 * A `String` column whatever its decoded type — plain, branded, or narrowed.
 *
 * The constraint form of `CHString`, for "this table must carry this String
 * column" (a tenant column, a join key) where how the value decodes is the
 * table's own business. Spelling such a constraint as `CHString` would reject
 * a branded column: `CHType` is invariant in its decoded type, so
 * `custom("String", OrgId)` is not a `CHType<"String", string>`.
 */
export type CHStringLike = CHType<"String", unknown, unknown>

/**
 * The same columns left as the strings ClickHouse sends.
 *
 * `DateTime` decodes to a `DateTime.Utc` by default, which is the right value
 * to compute with — but a consumer that forwards rows onto a wire of its own
 * usually wants the timestamp it was given, byte for byte, rather than a parsed
 * value re-serialized in a different format. Declare these instead where that
 * matters; the date-time functions preserve whichever flavour they are handed.
 */
export type CHDateTimeString = CHType<"DateTime", string, string>
export type CHDateTime64String = CHType<"DateTime64", string, string>

// Compound types

export type CHMap<_K extends CHType<string, string, any>, V extends CHType<string, any, any>> = CHType<
	"Map",
	Record<string, InferTS<V>>,
	Record<string, InferEncoded<V>>
>

export type CHArray<E extends CHType<string, any, any>> = CHType<
	"Array",
	ReadonlyArray<InferTS<E>>,
	ReadonlyArray<InferEncoded<E>>
>

export type CHNullable<T extends CHType<string, any, any>> = CHType<
	"Nullable",
	InferTS<T> | null,
	InferEncoded<T> | null
>

// Type-level extraction

export type InferTS<T> = T extends CHType<string, infer A, any> ? A : never
export type InferEncoded<T> = T extends CHType<string, any, infer I> ? I : never

export type ColumnDefs = Record<string, CHType<string, any, any>>

/** Convert a query's Output record to synthetic ColumnDefs for subquery-as-table usage. */
export type OutputToColumnDefs<O extends Record<string, any>> = {
	readonly [K in keyof O & string]: CHType<"Inferred", O[K], unknown>
}

/** Wrap each column type with `| null` for LEFT JOIN results. */
export type NullableColumnDefs<Cols extends ColumnDefs> = {
	readonly [K in keyof Cols & string]: CHType<
		"Nullable",
		InferTS<Cols[K]> | null,
		InferEncoded<Cols[K]> | null
	>
}

// Constructors

export const string: CHString = chType("String", "String", Schema.String)
export const uint8: CHUInt8 = chType("UInt8", "UInt8", CHNumber)
export const uint16: CHUInt16 = chType("UInt16", "UInt16", CHNumber)
export const uint32: CHUInt32 = chType("UInt32", "UInt32", CHNumber)
export const uint64: CHUInt64 = chType("UInt64", "UInt64", CHNumber)
export const int32: CHInt32 = chType("Int32", "Int32", CHNumber)
export const int64: CHInt64 = chType("Int64", "Int64", CHNumber)
export const float64: CHFloat64 = chType("Float64", "Float64", CHNumber)
export const dateTime: CHDateTime = chType("DateTime", "DateTime", CHDateTimeUtc, CHDateTimeLiteral)
export const dateTime64: CHDateTime64 = chType(
	"DateTime64",
	"DateTime64",
	CHDateTime64Utc,
	CHDateTime64Literal,
)
export const bool: CHBool = chType("Bool", "Bool", CHBoolean)
export const dateTimeString: CHDateTimeString = chType(
	"DateTime",
	"DateTime",
	Schema.String,
	CHDateTimeLiteral,
)
export const dateTime64String: CHDateTime64String = chType(
	"DateTime64",
	"DateTime64",
	Schema.String,
	CHDateTime64Literal,
)

export const map = <K extends CHType<string, string, any>, V extends CHType<string, any, any>>(
	k: K,
	v: V,
): CHMap<K, V> =>
	chType("Map", `Map(${k.sql}, ${v.sql})`, Schema.Record(Schema.String, v.schema), undefined, v) as CHMap<
		K,
		V
	>

export const array = <E extends CHType<string, any, any>>(e: E): CHArray<E> =>
	chType("Array", `Array(${e.sql})`, Schema.Array(e.schema), undefined, e) as CHArray<E>

/** Whether a codec reads NULL as a value of its own, as `OptionFromNullOr` reads `None`. */
const readsNullAsValue = (schema: Schema.Codec<any, any>): boolean =>
	// A codec that cannot be asked here (it decodes asynchronously) counts as one, and keeps its reads.
	Result.match(Result.try(() => Schema.decodeUnknownResult(schema)(null)), {
		onFailure: () => true,
		onSuccess: (read) => Result.isSuccess(read) && read.success !== null,
	})

/**
 * A column's codec, or NULL. `null` comes first: a schema that takes `null`
 * itself (`jsonb()` over any value) would otherwise encode it as the JSON text
 * `null`, which is not NULL to `IS NULL`. A codec with its own reading of NULL
 * comes before it, or that reading would be lost.
 */
export const orNull = <A, I>(schema: Schema.Codec<A, I>): Schema.Codec<A | null, I | null> =>
	readsNullAsValue(schema) ? Schema.NullOr(schema) : Schema.Union([Schema.Null, schema])

const LOW_CARDINALITY = /^LowCardinality\((.+)\)$/s

export const nullable = <T extends CHType<string, any, any>>(t: T): CHNullable<T> =>
	chType(
		"Nullable",
		// ClickHouse rejects `Nullable(LowCardinality(T))`; the wrapper goes outside.
		LOW_CARDINALITY.test(t.sql) ? t.sql.replace(LOW_CARDINALITY, "LowCardinality(Nullable($1))") : `Nullable(${t.sql})`,
		orNull(t.schema),
		orNull(t.literalSchema),
		t,
	) as CHNullable<T>

/**
 * `LowCardinality(T)`: dictionary-encoded storage. Queries see `T` unchanged,
 * so only the DDL differs.
 */
export const lowCardinality = <T extends CHType<string, any, any>>(t: T): T =>
	LOW_CARDINALITY.test(t.sql) ? t : { ...t, sql: `LowCardinality(${t.sql})` }

/**
 * `SimpleAggregateFunction(fn, T)`: stores the aggregated value itself, so it
 * reads back as `T`. Only the DDL differs.
 */
export const simpleAggregateFunction = <T extends CHType<string, any, any>>(fn: string, t: T): T => ({
	...t,
	sql: `SimpleAggregateFunction(${fn}, ${t.sql})`,
})

/** A `DateTime64` with its sub-second digits: `precision(dateTime64, 9)` is `DateTime64(9)`. */
export const precision = <T extends CHType<"DateTime64", any, any>>(
	t: T,
	digits: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9,
): T => ({ ...t, sql: `DateTime64(${digits})` })

/**
 * A column type of your own: a ClickHouse type name and the schema its wire
 * value decodes with.
 *
 * This is the extension point behind everything above — `T.uint64` is
 * `custom("UInt64", CHNumber)`. Declare one for a type this package does not
 * model (an `Enum8`, a `Decimal`, an id you want branded) and it works
 * everywhere a built-in does: rows decode through it, literals and
 * `param.of(type, name)` encode through it.
 */
export const custom = <const Sql extends string, A, I>(
	sql: Sql,
	schema: Schema.Codec<A, I>,
	/** Only when comparisons accept more than the column decodes to. */
	literalSchema?: Schema.Codec<unknown, unknown>,
): CHType<Sql, A, I> => chType(sql, sql, schema, literalSchema)

/**
 * A column type narrowed by a schema: a branded id, a literal union, a refined
 * number. `brand(PG.text, OrgId)` keeps the base's SQL type and wire codec and
 * decodes on through `schema`, so rows hold an `OrgId`, inserts and comparisons
 * take one, and `param.of(type, name)` is a param of it.
 *
 * `schema` encodes to the base's value (`OrgId` encodes to `string`). Its
 * checks run both ways: a row that fails them is a decode error, and a literal
 * or param value that fails them is a `QueryBuilderError` at compile.
 *
 * Wrap a nullable or array column from the inside: `nullable(brand(text, OrgId))`,
 * `array(brand(text, OrgId))`.
 */
export const brand = <const Tag extends string, A, I, B>(
	base: CHType<Tag, A, I>,
	schema: Schema.Codec<B, A>,
): CHType<Tag, B, I> =>
	chType(
		base._tag,
		base.sql,
		base.schema.pipe(Schema.decodeTo(schema)) as Schema.Codec<B, I>,
		base.literalSchema.pipe(Schema.decodeTo(schema as Schema.Codec<B, unknown>)) as Schema.Codec<unknown, unknown>,
		base.element,
	)

/**
 * An `AggregateFunction(fn, args…)` state column.
 *
 * The value is ClickHouse's opaque binary state, only ever consumed by a
 * matching `-Merge` in an outer query — it is never a row the client decodes.
 * `Schema.Unknown` says exactly that, and saying it is the point: an aggregate
 * state selected in an inner subquery used to be a `rawExpr` with no type,
 * which stopped that subquery's *other* columns from deriving a row schema too.
 */
export const aggregateState = (
	fn: string,
	...args: ReadonlyArray<string>
): CHType<"AggregateFunction", unknown, unknown> =>
	chType("AggregateFunction", `AggregateFunction(${[fn, ...args].join(", ")})`, Schema.Unknown)

/**
 * A column whose wire value is passed through unvalidated.
 *
 * The escape hatch for a type this package does not model yet, named for the
 * same reason `untypedExpr` and `defineUntypedFn` are: prefer a real type,
 * because an untyped column makes the whole query's derived row schema weaker.
 */
export const untyped = <const Tag extends string>(sql: Tag): CHType<Tag, unknown, unknown> =>
	chType(sql, sql, Schema.Unknown)
