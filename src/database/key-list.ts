// `<column> IN (<keys>)` for the statements the library batches itself:
// `findMany`'s levels and the lookups of `findById` and `findAllBy`.
//
// D1 binds at most 100 values in a statement, so 5,000 keys took 51 statements,
// one round trip after another. There, a long list goes as one bound JSON array
// that `json_each` reads back, which the column's index serves like a list.

import { Effect, MutableHashMap, Option, Result, Schema } from "effect"
import { columnTypeOf, makeCond, type Condition } from "../ch/expr"
import type { Dialect } from "../ch/dialect"
import { encodeLiteral } from "../ch/literal"
import { tenantColumnOf } from "../ch/tenant"
import type { CHType } from "../ch/types"
import { compile, known } from "../sql/sql-fragment"
import { activeSqlSyntax } from "../sql/sql-syntax"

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
export const keyBatches = (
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

// Letters a collation can compare equal to others and NFKD does not take apart.
const FOLDED: Readonly<Record<string, string>> = { ß: "ss", æ: "ae", œ: "oe", ø: "o", đ: "d", ð: "d", ł: "l", þ: "th", ı: "i" }

/**
 * What every spelling of one key has in common: case, accents, compatibility
 * forms, trailing spaces and a decimal's trailing zeros do not count, and a
 * bigint is its number's text. Coarser than the database's own equality, so it
 * only proposes a match.
 */
const fold = (key: unknown): string | undefined => {
	if (typeof key === "number" || typeof key === "bigint") return String(key)
	if (typeof key !== "string") return undefined
	const text = key.toLowerCase().trimEnd()
	if (/^-?\d+\.\d+$/.test(text)) return text.replace(/\.?0+$/, "")
	return /^[\0-\x7f]*$/.test(text)
		? text
		: text
				.normalize("NFKD")
				.replace(/\p{M}/gu, "")
				.replace(/[ßæœøđðłþı]/g, (letter) => FOLDED[letter]!)
				.trimEnd()
}

/** How two keys that fold alike differ, when it is in one way only. */
const differenceOf = (a: unknown, b: unknown): string | undefined => {
	if (typeof a !== "string" || typeof b !== "string") return undefined
	if (a.trimEnd() === b.trimEnd()) return "space"
	if (a.toLowerCase() === b.toLowerCase()) return "case"
	if (a.normalize("NFC") === b.normalize("NFC")) return "form"
	return /^-?[\d.]+$/.test(a) && /^-?[\d.]+$/.test(b) ? "zeros" : undefined
}

/** Indexes by key: primitives in a `Map`, which is faster, and the rest (a `DateTime`) by `Equal`. */
const indexesByKey = (keys: ReadonlyArray<unknown>) => {
	const primitives = new Map<unknown, Array<number>>()
	const others = MutableHashMap.empty<unknown, Array<number>>()
	const isOther = (key: unknown) => typeof key === "object" && key !== null
	const set = (key: unknown, indexes: Array<number>): void => void (isOther(key) ? MutableHashMap.set(others, key, indexes) : primitives.set(key, indexes))
	for (const key of keys) set(key, [])
	return {
		primitives,
		set,
		get: (key: unknown): Array<number> | undefined => (isOther(key) ? Option.getOrUndefined(MutableHashMap.get(others, key)) : primitives.get(key)),
	}
}

/** The rows a batch read, and which of them belong to each key, by index. */
export interface KeyedRows<Row> {
	readonly rows: ReadonlyArray<Row>
	readonly indexesOf: (key: unknown) => ReadonlyArray<number>
}

/**
 * Give the `rows` of `column IN (keys)` back to their keys as the database
 * matched them. It can match a key to a value JavaScript tells apart: a
 * case-insensitive collation (MySQL's default, SQLite's NOCASE), `citext`, or a
 * uuid written in capitals.
 *
 * A row whose value is no key belongs to the one key that folds like it. Where
 * several keys fold alike, each may match the others' rows, so `read` asks the
 * database for those alone, and `rows` are then those reads' too. Once it has
 * told two spellings apart, keys that differ in the same way are not asked, so
 * a case-sensitive column takes one more statement, not one per key.
 */
export const matchRows = <Row, E, R>(
	keys: ReadonlyArray<unknown>,
	rows: ReadonlyArray<Row>,
	valueOf: (row: Row) => unknown,
	read: (key: unknown) => Effect.Effect<ReadonlyArray<Row>, E, R>,
): Effect.Effect<KeyedRows<Row>, E, R> =>
	Effect.gen(function* () {
		const byKey = indexesByKey(keys)
		const indexesOf = (key: unknown): ReadonlyArray<number> => byKey.get(key) ?? []
		const inexact = rows.some((row) => {
			const value = valueOf(row)
			return byKey.get(value) === undefined && fold(value) !== undefined
		})
		const spellings = new Map<string, Array<unknown>>()
		// Numbers have one spelling, so they are folded only for a row that no key equals.
		if (inexact || keys.some((key) => typeof key === "string")) {
			for (const key of byKey.primitives.keys()) {
				const folded = fold(key)
				if (folded === undefined) continue
				const same = spellings.get(folded)
				if (same === undefined) spellings.set(folded, [key])
				else same.push(key)
			}
		}
		// The values read, for each set of keys that fold alike, and whether one of them is no key.
		const groups = new Map<ReadonlyArray<unknown>, { readonly values: Set<unknown>; foreign: boolean }>()
		let unknown = false
		rows.forEach((row, index) => {
			const value = valueOf(row)
			const exact = byKey.get(value)
			exact?.push(index)
			const folded = spellings.size === 0 ? undefined : fold(value)
			if (folded === undefined) return
			const same = spellings.get(folded)
			if (same === undefined) unknown = true
			else if (same.length > 1) {
				let group = groups.get(same)
				if (group === undefined) groups.set(same, (group = { values: new Set(), foreign: false }))
				group.values.add(value)
				if (exact === undefined) group.foreign = true
			} else if (exact === undefined) byKey.get(same[0])!.push(index)
		})
		const all = [...rows]
		const ask = Effect.fnUntraced(function* (key: unknown) {
			const own: Array<number> = []
			for (const row of yield* read(key)) own.push(all.push(row) - 1)
			byKey.set(key, own)
			return own
		})
		// The database matched a row to a key that does not even fold like it.
		if (unknown) for (const [key, indexes] of [...byKey.primitives]) if (indexes.length === 0) yield* ask(key)
		const toldApart = new Set<string | undefined>()
		for (const [same, { values, foreign }] of groups) {
			for (const key of same) {
				const others = [...values].filter((value) => value !== key)
				if (!foreign && others.every((value) => toldApart.has(differenceOf(key, value)))) continue
				const found = new Set((yield* ask(key)).map((index) => valueOf(all[index]!)))
				for (const value of others) {
					const difference = differenceOf(key, value)
					if (difference !== undefined && !found.has(value)) toldApart.add(difference)
				}
			}
		}
		return { rows: all, indexesOf }
	})
