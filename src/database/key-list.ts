// `<column> IN (<keys>)` for the statements the library batches itself:
// `findMany`'s levels and the lookups of `findById` and `findAllBy`.
//
// D1 binds at most 100 values in a statement, so 5,000 keys took 51 statements,
// one round trip after another. There, a long list goes as one bound JSON array
// that `json_each` reads back, which the column's index serves like a list.

import { Effect, Result, Schema } from "effect"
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
