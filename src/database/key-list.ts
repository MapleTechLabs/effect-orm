// `<column> IN (<keys>)` for the statements the library batches itself:
// `findMany`'s levels and the lookups of `findById` and `findAllBy`.
//
// D1 binds at most 100 values in a statement, so 5,000 keys took 51 statements,
// one round trip after another. There, a long list goes as one bound JSON array
// that `json_each` reads back, which the column's index serves like a list.

import { Effect, MutableHashMap, MutableHashSet, Option, Result, Schema } from "effect"
import { compileCH, type CompiledQueryDecodeError } from "../ch/compile"
import type { QueryBuilderError } from "../ch/errors"
import type { CHQuery } from "../ch/query"
import { columnTypeOf, makeCond, type Condition } from "../ch/expr"
import type { Dialect } from "../ch/dialect"
import { encodeLiteral } from "../ch/literal"
import { tenantColumnOf } from "../ch/tenant"
import type { CHType } from "../ch/types"
import { compile, known } from "../sql/sql-fragment"
import { activeSqlSyntax } from "../sql/sql-syntax"
import type { DatabaseApi } from "./database"
import type { DatabaseError } from "./errors"

/** A list up to this long is written `IN (?, …)`, as every other `in_`. */
const MAX_LISTED = 100
/** The most keys in one JSON array, which keeps one statement's result moderate. */
const MAX_JSON_KEYS = 1000
/** D1 takes a bound string up to 2,000,000 bytes. A UTF-16 unit is at most 3 bytes. */
const MAX_JSON_LENGTH = 600_000

/**
 * The keys as a JSON array, or `undefined` when `json_each` might not give back
 * the exact values a bound list has. Only text and whole numbers do: SQLite
 * reads both as the type JSON writes, and the column's affinity and collation
 * apply to them as to a bound value.
 */
const jsonKeys = (type: CHType<string, any, any> | undefined, keys: ReadonlyArray<unknown>): string | undefined => {
	if (type === undefined || (type.sql !== "text" && type.sql !== "integer")) return undefined
	const encode = Schema.encodeUnknownResult(type.literalSchema)
	const wires: Array<unknown> = []
	for (const key of keys) {
		if (typeof key !== "string" && typeof key !== "number") return undefined
		const encoded = encode(key)
		if (Result.isFailure(encoded)) return undefined
		const wire = encoded.success
		const exact = type.sql === "integer" ? Number.isSafeInteger(wire) : typeof wire === "string" && !/[\0\p{Surrogate}]/u.test(wire)
		if (!exact) return undefined
		wires.push(wire)
	}
	const json = JSON.stringify(wires)
	return json.length > MAX_JSON_LENGTH ? undefined : json
}

/** `column IN (keys)`. A tenant column keeps the plain list, whose condition proves the tenant scope. */
export const keyIn = (column: any, keys: ReadonlyArray<unknown>): Condition<any> => {
	const list: Condition<any> = column.in_(...keys)
	if (keys.length <= MAX_LISTED || tenantColumnOf(column) !== undefined) return list
	return makeCond(
		known(() => {
			const json = activeSqlSyntax()?.jsonKeyList === true ? jsonKeys(columnTypeOf(column), keys) : undefined
			return json === undefined
				? compile(list.toFragment())
				: `${compile(column.toFragment())} IN (SELECT value FROM json_each(${encodeLiteral(Schema.String, json, "keys")}))`
		}),
	)
}

export const chunks = <A>(values: ReadonlyArray<A>, size: number): Array<ReadonlyArray<A>> => {
	const out: Array<ReadonlyArray<A>> = []
	for (let i = 0; i < values.length; i += size) out.push(values.slice(i, i + size))
	return out
}

/**
 * `keys` in batches that `keyIn` sends as JSON, for a dialect that takes `size`
 * of them as a list. `compile` compiles one batch's statement: a batch over the
 * dialect's limit, because its keys cannot go as JSON, joins the others like
 * it, split to `size`.
 * `undefined` for a dialect that takes only lists.
 */
const keyBatches = (
	dialect: Dialect,
	keys: ReadonlyArray<unknown>,
	size: number,
	compile: (batch: ReadonlyArray<unknown>) => Effect.Effect<unknown, unknown>,
): Effect.Effect<ReadonlyArray<ReadonlyArray<unknown>> | undefined> =>
	Effect.gen(function* () {
		if (dialect.jsonKeyList !== true || keys.length <= size) return undefined
		const out: Array<ReadonlyArray<unknown>> = []
		const listed: Array<unknown> = []
		for (const batch of chunks(keys, MAX_JSON_KEYS)) {
			const fits = yield* Effect.match(compile(batch), { onFailure: () => false, onSuccess: () => true })
			if (fits) out.push(batch)
			else listed.push(...batch)
		}
		// Split together, so the lists take no more statements than without JSON.
		return [...out, ...chunks(listed, size)]
	})

/** A whole number past 2^53. Two database values can round to it, so it does not say which row it came from. */
export const isRounded = (value: unknown): boolean => typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)

/**
 * What the spellings of one ASCII value share: letter case, trailing spaces, the
 * zeros around a decimal and the punctuation of a uuid do not count. Values that
 * share it may be equal to the database. `undefined` for a value that may equal
 * others in ways not known here: a collation can take `ß` for `s` or for `ss`.
 */
export const spellingOf = (value: unknown): string | undefined => {
	if (typeof value !== "string") return typeof value === "object" || isRounded(value) ? undefined : String(value)
	if (!/^[ -~]*$/.test(value)) return undefined
	const text = value.trimEnd().toLowerCase()
	if (/^[+-]?\d+(\.\d+)?$/.test(text)) {
		const whole = text.replace(/^\+/, "").replace(/^(-?)0+(?=\d)/, "$1")
		if (!whole.includes(".")) return whole
		let end = whole.length
		while (whole[end - 1] === "0") end--
		return whole.slice(0, whole[end - 1] === "." ? end - 1 : end)
	}
	const digits = text.length < 32 ? text : text.replace(/[{}-]/g, "")
	return /^[0-9a-f]{32}$/.test(digits) ? digits : text
}

/** A decimal digit of any script as `0` to `9`. Unicode keeps the ten of a script next to each other. */
const digitOf = (digit: string): string => {
	const code = digit.codePointAt(0)!
	let value = 0
	while (value < 9 && /\p{Nd}/u.test(String.fromCodePoint(code - value - 1))) value++
	return String(value)
}

/**
 * Coarser than the collations known here, to compare text with characters other
 * than ASCII: `ü` is `u`, `y` or `ue`, depending on the collation, so these are
 * all one. It only says which keys go in statements of their own.
 */
const coarse = (text: string): string =>
	text
		.normalize("NFKD")
		.replace(/[\p{M}\p{Cc}\p{Cf}]/gu, "")
		.toLowerCase()
		.toUpperCase()
		.toLowerCase()
		.replace(/(?![0-9])\p{Nd}/gu, digitOf)
		// Katakana to hiragana.
		.replace(/[\u30a1-\u30f6]/g, (kana) => String.fromCharCode(kana.charCodeAt(0) - 0x60))
		.replace(/[æœøđðłþħŧ]/g, (letter) => ({ æ: "a", œ: "o", ø: "o", đ: "d", ð: "d", ł: "l", þ: "th", ħ: "h", ŧ: "t" })[letter]!)
		// Older MySQL collations call all characters past U+FFFF equal.
		.replace(/[\u{10000}-\u{10ffff}]/gu, "\ufffd")
		.replace(/y/g, "u")
		.replace(/([aou])e/g, "$1")
		.replace(/(\p{L})\1+/gu, "$1")
		.trimEnd()

/**
 * `keys` in lists in which the database should call no two equal, so that a row
 * found under one key of a list is not missing under another. One list, in the
 * same order, when no two keys are alike. Past `MAX_LISTS` of them the other
 * keys are the `rest`, where some may be equal: there the database is asked.
 */
const apart = (keys: ReadonlyArray<unknown>): { readonly lists: ReadonlyArray<ReadonlyArray<unknown>>; readonly rest: ReadonlyArray<unknown> } => {
	if (!keys.some((key) => typeof key === "string")) return { lists: [keys], rest: [] }
	const rest: Array<unknown> = []
	const spellings = keys.map(spellingOf)
	const onlyAscii = !keys.some((key, i) => typeof key === "string" && spellings[i] === undefined)
	const lists: Array<{ readonly keys: Array<unknown>; readonly taken: Set<string> }> = []
	keys.forEach((key, i) => {
		const spelling = spellings[i]
		const like = onlyAscii || typeof key !== "string" ? "" : coarse(key)
		// Two ASCII keys are compared by spelling, any other two coarsely.
		const [own, others] =
			typeof key !== "string" && spelling === undefined
				? [[], []]
				: spelling === undefined
					? [[`other ${like}`], [`other ${like}`, `ascii ${like}`]]
					: onlyAscii
						? [[spelling], [spelling]]
						: [[`= ${spelling}`, `ascii ${like}`], [`= ${spelling}`, `other ${like}`]]
		let list = lists.find(({ taken }) => !others.some((name) => taken.has(name)))
		if (list === undefined && lists.length === MAX_LISTS) return void rest.push(key)
		if (list === undefined) lists.push((list = { keys: [], taken: new Set() }))
		list.keys.push(key)
		for (const name of own) list.taken.add(name)
	})
	return { lists: lists.map((list) => list.keys), rest }
}

/**
 * Which of `keys` the database matched each of `values` to, all read by one
 * `IN (keys)`. An equal value is its key's, and so is one that differs in
 * spelling only. For any other, `read` asks the database which values it finds
 * for one half of the keys and for the other, then for halves of those: two
 * statements for each halving, whatever the number of values.
 */
const matchKeys = <E, R>(
	keys: ReadonlyArray<unknown>,
	values: ReadonlyArray<unknown>,
	read: (keys: ReadonlyArray<unknown>) => Effect.Effect<MutableHashSet.MutableHashSet<unknown>, E, R>,
	/** Some of `keys` may be equal to the database, so an equal value may be another key's too. */
	askAll = false,
): Effect.Effect<(value: unknown) => ReadonlyArray<unknown>, E, R> =>
	Effect.gen(function* () {
		if (keys.length === 1) return () => keys
		const owners = MutableHashMap.empty<unknown, ReadonlyArray<unknown>>()
		if (!askAll) for (const key of keys) MutableHashMap.set(owners, key, [key])
		const ownersOf = (value: unknown) => Option.getOrElse(MutableHashMap.get(owners, value), (): ReadonlyArray<unknown> => [])
		const foreign = MutableHashSet.empty<unknown>()
		for (const value of values) if (!MutableHashMap.has(owners, value)) MutableHashSet.add(foreign, value)
		if (MutableHashSet.size(foreign) === 0) return ownersOf

		const bySpelling = new Map(keys.map((key) => [spellingOf(key), key]))
		// A collation that ignores punctuation calls `A-b` and `Ab` equal.
		const lettersOf = (value: unknown) => String(value).toLowerCase().replace(/[^a-z0-9]/g, "")
		const byLetters = new Map<string, Array<unknown>>()
		for (const key of keys) {
			const same = byLetters.get(lettersOf(key))
			if (same === undefined) byLetters.set(lettersOf(key), [key])
			else same.push(key)
		}
		// `1` and `１.0` are keys: the row `1.0` is spelled like the first, and equal to the second.
		const likeOther = new Set(keys.flatMap((key) => (typeof key === "string" && spellingOf(key) === undefined ? [coarse(key)] : [])))
		type Range = readonly [start: number, end: number]
		const asked: Array<{ readonly value: unknown; ranges: ReadonlyArray<Range>; several: boolean }> = []
		for (const value of foreign) {
			const spelling = spellingOf(value)
			const key = spelling === undefined ? undefined : bySpelling.get(spelling)
			if (!askAll && key !== undefined && !(likeOther.size > 0 && likeOther.has(coarse(String(value)))) && (byLetters.get(lettersOf(value)) ?? []).every((like) => like === key)) MutableHashMap.set(owners, value, [key])
			else asked.push({ value, ranges: [[0, keys.length]], several: false })
		}
		const middle = ([start, end]: Range) => Math.ceil((start + end) / 2)
		const isOne = ([start, end]: Range) => end - start === 1
		while (asked.some(({ ranges }) => !ranges.every(isOne))) {
			const open = new Map(asked.flatMap(({ ranges }) => ranges.filter((range) => !isOne(range)).map((range) => [range[0], range] as const)))
			const first = yield* read([...open.values()].flatMap((range) => keys.slice(range[0], middle(range))))
			const second = yield* read([...open.values()].flatMap((range) => keys.slice(middle(range), range[1])))
			for (const each of asked) {
				const inFirst = MutableHashSet.has(first, each.value)
				const inSecond = MutableHashSet.has(second, each.value)
				each.ranges = each.ranges.flatMap((range): ReadonlyArray<Range> =>
					isOne(range)
						? [range]
						: [...(inFirst ? [[range[0], middle(range)] as const] : []), ...(inSecond ? [[middle(range), range[1]] as const] : [])],
				)
				if (each.ranges.length > 1) each.several = true
			}
		}
		// A value in several ranges was found for one of them, not for each: ask for each key alone.
		const alone = new Map<unknown, MutableHashSet.MutableHashSet<unknown>>()
		for (const { value, ranges, several } of asked) {
			const own: Array<unknown> = []
			for (const [start] of ranges) {
				const key = keys[start]
				if (several && !alone.has(key)) alone.set(key, yield* read([key]))
				if (!several || MutableHashSet.has(alone.get(key)!, value)) own.push(key)
			}
			MutableHashMap.set(owners, value, own)
		}
		return ownersOf
	})

/**
 * The most keys in one statement of a dialect without a bound-value limit. The
 * keys are passed as arguments (`in_(...keys)`), and a call with some 100,000
 * of them overflows the stack.
 */
export const MAX_KEYS = 50_000
/** Past this many lists, asking the database takes fewer statements. */
const MAX_LISTS = 8

/** A query over some keys, and the output column that holds the key. */
export interface KeyedQuery {
	readonly queryFor: (keys: ReadonlyArray<unknown>) => CHQuery<any, any, any, any>
	readonly key: string
}

type ReadError = DatabaseError | QueryBuilderError | CompiledQueryDecodeError

/**
 * Run `rows` over `keys`, split so each statement fits the dialect's
 * bound-value limit (D1: 100) next to the query's other bindings. Each key
 * lands in one statement, so its rows keep the query's order.
 *
 * Each row comes with the keys the database matched it to, which JavaScript may
 * tell apart: a case-insensitive collation (MySQL's default, SQLite's NOCASE),
 * `citext`, or a uuid written in capitals. `again` reads the same rows, and only
 * needs their key; it runs when the rows alone do not say.
 */
export const readKeyed = <Row>(
	db: DatabaseApi,
	keys: ReadonlyArray<unknown>,
	rows: KeyedQuery,
	again: KeyedQuery,
	params?: object,
): Effect.Effect<ReadonlyArray<readonly [row: Row, keys: ReadonlyArray<unknown>]>, ReadError> =>
	Effect.gen(function* () {
		const limit = db.dialect.params._tag === "bind" ? db.dialect.params.maxParameters : undefined
		const batched = Effect.fnUntraced(function* (list: ReadonlyArray<unknown>, { queryFor }: KeyedQuery) {
			const compile = (batch: ReadonlyArray<unknown>) => compileCH(queryFor(batch) as never, params as never, { dialect: db.dialect })
			if (limit === undefined) return chunks(list, MAX_KEYS)
			if (list.length <= 1) return [list]
			const one = yield* compile(list.slice(0, 1))
			const size = Math.max(1, limit - (one.parameters.length - 1))
			return list.length <= size ? [list] : ((yield* keyBatches(db.dialect, list, size, compile)) ?? chunks(list, size))
		})
		const run = (batch: ReadonlyArray<unknown>, { queryFor }: KeyedQuery) =>
			db.run(queryFor(batch) as never, params as never) as Effect.Effect<ReadonlyArray<Record<string, unknown>>, ReadError>
		const valuesOf = Effect.fnUntraced(function* (list: ReadonlyArray<unknown>) {
			const found = MutableHashSet.empty<unknown>()
			for (const batch of yield* batched(list, again)) for (const row of yield* run(batch, again)) MutableHashSet.add(found, row[again.key])
			return found
		})
		const out: Array<readonly [Row, ReadonlyArray<unknown>]> = []
		const { lists, rest } = keys.length === 0 ? { lists: [], rest: [] } : apart(keys)
		for (const list of rest.length === 0 ? lists : [...lists, rest])
			for (const batch of yield* batched(list, rows)) {
				const read = yield* run(batch, rows)
				const ownersOf = yield* matchKeys(batch, read.map((row) => row[rows.key]), valuesOf, list === rest)
				for (const row of read) out.push([row as Row, ownersOf(row[rows.key])])
			}
		return out
	})
