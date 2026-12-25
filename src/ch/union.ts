// UNION ALL Query Builder, and the other set operations
//
// Combines multiple CHQuery instances with UNION ALL, UNION, EXCEPT or INTERSECT. All sub-queries must
// share the same Output type. Supports optional outer ORDER BY / LIMIT /
// OFFSET wrapping.

import type { ColumnDefs } from "./types"
import type { CHQuery, CompatibleTypes, OutputOf, RowCount } from "./query"

// Union state (runtime)

/** What joins the branches: `UNION ALL` keeps every row, the others give each row once. */
export type SetOperation = "UNION ALL" | "UNION" | "EXCEPT" | "INTERSECT"

interface CHUnionState {
	/** `UNION ALL` when absent. */
	readonly operation?: SetOperation
	readonly queries: ReadonlyArray<CHQuery<any, any, any>>
	readonly outerOrderBySpecs: Array<[string, "asc" | "desc"]>
	readonly outerLimitValue?: number
	readonly outerOffsetValue?: number
	readonly formatValue?: string
	/** Set by `crossTenant()`. */
	readonly crossTenant?: boolean
}

// CHUnionQuery interface

export interface CHUnionQuery<Output extends Record<string, any> = {}, Params = never> {
	readonly _tag: "CHUnionQuery"
	/** @internal — runtime union state */
	readonly _state: CHUnionState
	/** phantom */
	readonly _phantom?: { output: Output; params: (entries: Params) => void }

	orderBy(...specs: Array<[keyof Output & string, "asc" | "desc"]>): CHUnionQuery<Output, Params>

	limit<N extends number>(n: RowCount<N>): CHUnionQuery<Output, Params>

	offset<N extends number>(n: RowCount<N>): CHUnionQuery<Output, Params>

	format(fmt: "JSON" | "JSONEachRow"): CHUnionQuery<Output, Params>

	/**
	 * Declare that this union deliberately spans tenants, forcing
	 * `tenantScope: "cross-tenant"` and setting `crossTenantDeclared`. A
	 * database with `requireTenantScope` runs it; see docs/tenant-scoping.md.
	 */
	crossTenant(): CHUnionQuery<Output, Params>
}

/** Extract the Output type from a CHUnionQuery. */
export type InferUnionOutput<Q> = Q extends CHUnionQuery<infer O> ? O : never

// Implementation

function makeUnionQuery<Output extends Record<string, any>>(state: CHUnionState): CHUnionQuery<Output, any> {
	return {
		_tag: "CHUnionQuery" as const,
		_state: state,

		orderBy(...specs) {
			return makeUnionQuery({
				...state,
				outerOrderBySpecs: specs as Array<[string, "asc" | "desc"]>,
			})
		},

		limit(n) {
			return makeUnionQuery({ ...state, outerLimitValue: n })
		},

		offset(n) {
			return makeUnionQuery({ ...state, outerOffsetValue: n })
		},

		format(fmt) {
			return makeUnionQuery({ ...state, formatValue: fmt })
		},

		crossTenant() {
			return makeUnionQuery({ ...state, crossTenant: true })
		},
	}
}

// Entry point

type AnyQuery = CHQuery<ColumnDefs, any, any, any>

/** The aliases branch `O` disagrees with the first branch `O0` on: missing,
 *  extra, or of a type the first branch's column cannot hold. */
type BranchMisfits<O0, O> = {
	[K in keyof O0 | keyof O]: K extends keyof O0
		? K extends keyof O
			? CompatibleTypes<O0[K], O[K]> extends true
				? never
				: K
			: K
		: K
}[keyof O0 | keyof O]

/**
 * `unknown` when every branch selects the first branch's aliases, of types
 * that can share a column; otherwise a property naming the aliases that differ.
 * Branches are matched by alias, not position, so their order may differ.
 */
export type UnionBranchesFit<Q extends ReadonlyArray<AnyQuery>> = [keyof OutputOf<Q[0]>] extends [never]
	? { readonly selectRequired: "every branch needs a select()" }
	: [{ [I in keyof Q]: BranchMisfits<OutputOf<Q[0]>, OutputOf<Q[I]>> }[number]] extends [never]
		? unknown
		: { readonly unionColumnsDiffer: { [I in keyof Q]: BranchMisfits<OutputOf<Q[0]>, OutputOf<Q[I]>> }[number] }

/** The `ParamEntry`s of a query, union or write; `never` when it has none. */
export type QueryParams<Q> = Q extends { readonly _phantom?: { readonly params: (entries: infer P) => void } }
	? 0 extends 1 & P
		? never
		: P
	: never

/** The union's row: the first branch's aliases, each typed as any branch's. */
export type UnionOutput<Q extends ReadonlyArray<AnyQuery>> = {
	readonly [K in keyof OutputOf<Q[0]>]: OutputOf<Q[number]>[K]
}

export function unionAll<const Q extends readonly [AnyQuery, ...Array<AnyQuery>]>(
	...queries: Q & UnionBranchesFit<Q>
): CHUnionQuery<UnionOutput<Q>, QueryParams<Q[number]>> {
	return makeUnionQuery({
		queries: queries as ReadonlyArray<AnyQuery>,
		outerOrderBySpecs: [],
	})
}

const setOperation =
	(operation: SetOperation) =>
	(queries: ReadonlyArray<AnyQuery>): CHUnionQuery<any, any> =>
		makeUnionQuery({ operation, queries, outerOrderBySpecs: [] })

const unionOf = setOperation("UNION")
const exceptOf = setOperation("EXCEPT")
const intersectOf = setOperation("INTERSECT")

/** `UNION`: the rows of any branch, each once. {@link unionAll} keeps duplicates, and does not have to look for them. */
export function union<const Q extends readonly [AnyQuery, AnyQuery, ...Array<AnyQuery>]>(
	...queries: Q & UnionBranchesFit<Q>
): CHUnionQuery<UnionOutput<Q>, QueryParams<Q[number]>> {
	return unionOf(queries as ReadonlyArray<AnyQuery>)
}

/** `EXCEPT`: the rows of the first branch that no other branch has, each once. */
export function except<const Q extends readonly [AnyQuery, AnyQuery, ...Array<AnyQuery>]>(
	...queries: Q & UnionBranchesFit<Q>
): CHUnionQuery<UnionOutput<Q>, QueryParams<Q[number]>> {
	return exceptOf(queries as ReadonlyArray<AnyQuery>)
}

/** `INTERSECT`: the rows that every branch has, each once. */
export function intersect<const Q extends readonly [AnyQuery, AnyQuery, ...Array<AnyQuery>]>(
	...queries: Q & UnionBranchesFit<Q>
): CHUnionQuery<UnionOutput<Q>, QueryParams<Q[number]>> {
	return intersectOf(queries as ReadonlyArray<AnyQuery>)
}
