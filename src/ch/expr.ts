// BOUNDARY: This module owns unparsed values on their way into SQL — whatever a
// caller wrote on the right of a comparison — and narrows them, through the
// column's codec where there is one, before they reach a fragment.
// Expression System
//
// Typed expressions that compile to SqlFragment. Every Expr<T> carries a
// phantom TSType so TypeScript can infer output row types from SELECT clauses.

import { type Brand, DateTime, Result, Schema } from "effect"
import type { SqlFragment } from "../sql/sql-fragment"
import { raw, str, ident, compile, as_ as sqlAs, known } from "../sql/sql-fragment"
import { activeSqlSyntax } from "../sql/sql-syntax"
import { activeLiteralBinder } from "../sql/literal-binder"
import { chDateTimeLiteral, CHFloatResult, CHNumber, ExactInteger, isExactInteger, string as chString, type CHType, type InferEncoded, type InferTS } from "./types"
import { encodeColumnLiteral, encodeLiteral, isSubnormal, numberText, sqlLiteral } from "./literal"
import { QueryBuilderDefect, QueryBuilderError } from "./errors"
import { fail } from "./failure"
import { markTenantColumn, markTenantPredicate, tenantColumnOf, tenantPredicatesOf } from "./tenant"
import { markNotNullFacts, notNullFactsOf, type NotNullFact } from "./facts"
import { inSubquery } from "./subquery-context"

// Core interfaces

/**
 * What a value of this type can be compared against in SQL.
 *
 * A `DateTime` column is a `DateTime.Utc` when it comes back, but writing a
 * bound as `'2026-01-01 00:00:00'` or a `Date` is how anyone actually writes
 * one — and all three serialize to the same literal.
 */
export type Comparable<TSType> = TSType extends DateTime.Utc ? DateTime.Utc | Date | string : TSType

/**
 * What a comparison widens a column's type to: a literal union to its
 * primitive (`"open" | "closed"` compares against any `string`; the server
 * checks the value), but a branded type stays branded.
 *
 * A brand is the claim that a value is one kind of id and not another, so an
 * `OrgId` column compares against an `OrgId`: a value, another `OrgId` column,
 * or a param declared with the column's type (`param.of(OrgIdColumn, "orgId")`).
 * A plain `string`, a `UserId`, or `param.string` is a type error, which is
 * what catches `$.OrgId.eq(userId)`.
 */
export type Widen<TSType> = TSType extends Brand.Brand<any>
	? TSType
	: TSType extends string
		? string
		: TSType extends number
			? number
			: TSType

/**
 * What a plain value compared with a column may be. A literal union stays
 * itself, so `$.kind.eq("nope")` is a type error when `kind` is
 * `"open" | "closed"`; anything else widens as `Widen` does. A param or
 * expression of the primitive still compares (see `Operand`), for a value only
 * known at run time.
 */
export type ComparableValue<TSType> = TSType extends string
	? [Exclude<keyof TSType, keyof string>] extends [never]
		? TSType
		: Widen<TSType>
	: Widen<TSType>

// Params in the type
//
// An expression remembers the `param.*` placeholders it contains, so a query
// can say which params it needs and `compile` / `Database.run` can require
// them. Each one is a `ParamEntry`; an expression's are a union of them, `never`
// when it has none.
//
// The entries ride on a phantom *function parameter*, which makes them
// contravariant: an `Expr<T, Entries>` is assignable to a plain `Expr<T>`, so
// every function written against `Expr<T>` still accepts one. A function that
// does not pass its arguments' entries on to its result drops them from the
// type; the param is then still checked when compiling, just not by the type.

/** One `param.*` placeholder: its name and the value it is filled with. */
export interface ParamEntry<Name extends string = string, Value = unknown> {
	readonly name: Name
	readonly value: Value
	readonly optional?: boolean
}

/**
 * A param under `when` / `whenTrue`: the branch may not render, so its value
 * may be left out. A missing value for a branch that did render still fails
 * `compile`.
 */
export interface OptionalParamEntry<Name extends string = string, Value = unknown> extends ParamEntry<Name, Value> {
	readonly optional: true
}

/**
 * The entries of a param. A name that is a union (`cond ? "startTime" :
 * "prevStartTime"`) is decided at runtime, like a `when` branch, so each name
 * is optional; `compile` still fails on the one that renders without a value.
 */
export type ParamEntries<Name extends string, Value> = IsUnion<Name> extends true
	? OptionalParams<Name extends string ? ParamEntry<Name, Value> : never>
	: ParamEntry<Name, Value>

type IsUnion<T, U = T> = [T] extends [never] ? false : T extends unknown ? ([U] extends [T] ? false : true) : never

/** `P` with every entry made optional. */
export type OptionalParams<P> = P extends ParamEntry<infer N, infer V>
	? OptionalParamEntry<N, V>
	: P extends DialectEntry | SourceEntry | ClauseEntry
		? P
		: never

/** The names some entry of `P` requires. */
type RequiredNames<P> = P extends ParamEntry ? (P extends { readonly optional: true } ? never : P["name"]) : never

/**
 * The function set an expression's SQL is written in, carried beside its
 * params: a ClickHouse-only function such as `countIf` gives its result a
 * `DialectEntry<"clickhouse">`, and every expression and query built on it
 * carries the entry on. `compile` and `DatabaseApi.run` check the entries
 * against the dialect they write for (see `DialectSatisfied`). A portable
 * function or operator adds none.
 */
export interface DialectEntry<Set extends string = string> {
	readonly functions: Set
}

/**
 * The row source a column ref reads from, carried beside its params: `$.Name`
 * in `from(Events, "e")` has a `SourceEntry<"e">`. Each query removes the
 * entries of its own FROM and JOIN sources from what it carries, so an entry
 * left on a query names a source the query does not have. That is a column
 * of another query's accessor, used outside the correlated subquery it belongs
 * to; `compile` and `run` refuse it (see `SourcesSatisfied`).
 */
export interface SourceEntry<Name extends string = string> {
	readonly source: Name
}

/** The `SourceEntry` of a ref to source `Name`: none for `never`, a ref that names no source. */
export type SourceOf<Name extends string> = [Name] extends [never] ? never : SourceEntry<Name>

/**
 * `unknown` when the entries `P` read no source the query is missing;
 * otherwise a property naming the source. An entry for `string` (a source
 * whose name the type does not know) is not checked.
 */
export type SourcesSatisfied<P> = [MissingSources<P>] extends [never]
	? unknown
	: {
			readonly sourceNotInQuery: `a column of \`${MissingSources<P>}\` is used, but no FROM or JOIN of the query is named \`${MissingSources<P>}\``
		}

type MissingSources<P> = P extends SourceEntry<infer Name> ? (string extends Name ? never : Name) : never

/** The params of an expression, condition, or a union or array of them, with its dialect and source entries. */
export type ParamsIn<X> = 0 extends 1 & X
	? never
	: X extends { readonly _params?: (entries: infer P) => void }
		? 0 extends 1 & P
			? never
			: [P] extends [ParamEntry | DialectEntry | SourceEntry | ClauseEntry]
				? P
				: never
		: never

/**
 * A clause only the dialects whose function set is in `Sets` can write, carried
 * beside a query's params: `forUpdate()` adds `ClauseEntry<"FOR UPDATE", "postgres">`,
 * as ClickHouse, SQLite and D1 have no row locks. `DialectSatisfied` refuses it
 * for another target, as the compile refuses it at run time.
 */
export interface ClauseEntry<Clause extends string = string, Sets extends string = string> {
	readonly clause: Clause
	readonly sets: Sets
}

/** The function sets the entries `P` need: `never` when they need none. */
export type DialectsIn<P> = P extends DialectEntry<infer Set> ? Set : never

/** The clauses of `P` a dialect of set `Target` cannot write. */
type UnsupportedClauses<P, Target extends string> = P extends ClauseEntry<infer Clause, infer Sets>
	? Target extends Sets
		? never
		: Clause
	: never

type FunctionSetLabel<Set extends string> = Set extends "clickhouse"
	? "ClickHouse"
	: Set extends "postgres"
		? "Postgres"
		: Set extends "sqlite"
			? "SQLite"
			: Set extends "mysql"
				? "MySQL"
				: Set

/**
 * `unknown` when the entries `P` can compile for a dialect whose function set
 * is `Target`; otherwise a property saying why. A `Target` of `string` is a
 * dialect that does not name its set, and is not checked. Functions of two sets
 * in one query are refused for every target: no dialect renders both. A clause
 * the target cannot write (a row lock outside Postgres) is refused as well.
 */
export type DialectSatisfied<P, Target extends string> =
	IsUnion<DialectsIn<P>> extends true
		? {
				readonly mixedDialects: `this query uses ${JoinLabels<DialectsIn<P>>} functions; no dialect can compile it`
			}
		: string extends Target
			? unknown
			: [DialectsIn<P>] extends [Target]
				? [UnsupportedClauses<P, Target>] extends [never]
					? unknown
					: {
							readonly unsupportedClause: `${UnsupportedClauses<P, Target>} has no meaning for the ${Target} dialect`
						}
				: {
						readonly wrongDialect: `this query uses ${FunctionSetLabel<DialectsIn<P>>} functions; it cannot compile for the ${Target} dialect`
					}

/**
 * `"both ClickHouse and Postgres"`, `"ClickHouse, Postgres and SQLite"`: the
 * built-in sets of a union, in a fixed order. A custom set is named as it is.
 */
type JoinLabels<Sets extends string> = [Exclude<Sets, "clickhouse" | "postgres" | "sqlite" | "mysql">] extends [never]
	? JoinWithAnd<
			[
				...("clickhouse" extends Sets ? ["ClickHouse"] : []),
				...("postgres" extends Sets ? ["Postgres"] : []),
				...("sqlite" extends Sets ? ["SQLite"] : []),
				...("mysql" extends Sets ? ["MySQL"] : []),
			]
		>
	: `both ${FunctionSetLabel<Sets>}`

type JoinWithAnd<Labels extends ReadonlyArray<string>> = Labels extends readonly [infer A extends string, infer B extends string]
	? `both ${A} and ${B}`
	: Labels extends readonly [infer A extends string, infer B extends string, infer C extends string]
		? `${A}, ${B} and ${C}`
		: Labels extends readonly [infer A extends string, infer B extends string, infer C extends string, infer D extends string]
			? `${A}, ${B}, ${C} and ${D}`
			: Labels[number]

/** The value a param needs: every entry's type for that name, intersected
 *  per entry (a `boolean` entry stays `boolean`, not `true & false`). */
type ValueOf<P, N> =
	UnionToIntersection<P extends { readonly name: N; readonly value: infer V } ? { readonly v: V } : never> extends {
		readonly v: infer V
	}
		? V
		: never

type UnionToIntersection<U> = (U extends unknown ? (u: U) => void : never) extends (i: infer I) => void ? I : never

/**
 * The params object a set of entries asks for: one key per name. A name used
 * with two value types needs a value of both.
 */
export type ParamsRecord<P> = ParamsRecordOf<Extract<P, ParamEntry>>

type ParamsRecordOf<P> = [P] extends [never]
	? {}
	: [P] extends [ParamEntry]
		? Simplify<
				{ readonly [N in RequiredNames<P>]: ValueOf<P, N> } & {
					readonly [N in Exclude<P["name"], RequiredNames<P>>]?: ValueOf<P, N>
				}
			>
		: {}

type Simplify<T> = { [K in keyof T]: T[K] } & {}

/**
 * `unknown` when `Given` fills every param in `P` with a value of its type;
 * otherwise a property spelling out the params object that is needed. Extra
 * keys are allowed, so one params object can serve several queries.
 */
export type ParamsSatisfied<P, Given> = [Extract<P, ParamEntry>] extends [never]
	? unknown
	: Given extends ParamsRecord<P>
		? unknown
		: { readonly paramsRequired: ParamsRecord<P> }

export interface Expr<TSType, P = never> {
	readonly _brand: "Expr"
	readonly _phantom?: TSType
	/** phantom: the `param.*` placeholders inside this expression. */
	readonly _params?: (entries: P) => void
	/**
	 * How this expression's wire value decodes, when the builder knows it.
	 *
	 * Column refs take it from their table; function wrappers declare their own
	 * result type. `compile` folds the selected expressions' schemas into the
	 * row schema, so a query built entirely from typed pieces validates its rows
	 * without anyone writing a schema. Absent for `rawExpr`/`dynamicColumn`,
	 * where there is nothing to read it from.
	 */
	readonly schema?: Schema.Codec<TSType, unknown>
	toFragment(): SqlFragment

	// Comparison — returns Condition. `Expr<TSType>` is listed alongside the
	// widened form because `Expr` is invariant: a literal-union column must
	// accept both its own refs and plain-primitive exprs (params, other columns).
	// The widened arms sit in contravariant positions, which TypeScript's
	// `extends Expr<infer T>` inference would prefer — the reason `InferOutput`
	// reads the `_phantom` property instead of structurally inferring T.
	//
	// A plain value is never `null`: `x = NULL` is never true in SQL, so it is
	// refused here and at compile time. Use `isNull()` / `isNotNull()`.
	eq<Q = never>(other: Operand<TSType, Q>): Condition<P | Q>
	neq<Q = never>(other: Operand<TSType, Q>): Condition<P | Q>
	gt<Q = never>(other: Operand<TSType, Q>): Condition<P | Q>
	gte<Q = never>(other: Operand<TSType, Q>): Condition<P | Q>
	lt<Q = never>(other: Operand<TSType, Q>): Condition<P | Q>
	lte<Q = never>(other: Operand<TSType, Q>): Condition<P | Q>

	// String operations. A `Nullable(String)` matches like a `String`. The pattern is a
	// string, bound on a dialect that binds params, or a param or expression of one.
	like<Q = never>(this: Expr<string | null>, pattern: string | Expr<string, Q>): Condition<P | Q>
	notLike<Q = never>(this: Expr<string | null>, pattern: string | Expr<string, Q>): Condition<P | Q>
	ilike<Q = never>(this: Expr<string | null>, pattern: string | Expr<string, Q>): Condition<P | Q>
	/**
	 * Text search. The value is text, not a pattern: `%`, `_` and `\` in it
	 * match themselves. `{ insensitive: true }` ignores case (`ILIKE`). A value
	 * is a string or a param or expression of one.
	 */
	contains<Q = never>(this: Expr<string | null>, value: string | Expr<string, Q>, options?: TextMatchOptions): Condition<P | Q>
	startsWith<Q = never>(this: Expr<string | null>, value: string | Expr<string, Q>, options?: TextMatchOptions): Condition<P | Q>
	endsWith<Q = never>(this: Expr<string | null>, value: string | Expr<string, Q>, options?: TextMatchOptions): Condition<P | Q>

	// NULL and ranges
	/** `expr IS NULL`. */
	isNull(): Condition<P>
	/** `expr IS NOT NULL`. */
	isNotNull(): Condition<P>
	/** `expr BETWEEN low AND high`, both ends included. */
	between<Q1 = never, Q2 = never>(low: Operand<TSType, Q1>, high: Operand<TSType, Q2>): Condition<P | Q1 | Q2>
	/** `expr NOT BETWEEN low AND high`. */
	notBetween<Q1 = never, Q2 = never>(low: Operand<TSType, Q1>, high: Operand<TSType, Q2>): Condition<P | Q1 | Q2>

	// IN / NOT IN. An empty list is false (`IN`) or true (`NOT IN`), written
	// `1 = 0` / `1 = 1`, rather than the `IN ()` no database accepts.
	in_(...values: Array<Comparable<ComparableValue<NonNullable<TSType>>>>): Condition<P>
	notIn(...values: Array<Comparable<ComparableValue<NonNullable<TSType>>>>): Condition<P>

	// JSON represents non-finite division results as null. Other arithmetic
	// propagates SQL NULL from either operand.
	div<R extends number | null, Q = never>(this: Expr<number | null>, n: R | Expr<R, Q>): Expr<Quotient<TSType, R>, P | Q>
	mul<R extends number | null, Q = never>(
		this: Expr<number | null>,
		n: R | Expr<R, Q>,
	): Expr<number | Extract<TSType | R, null>, P | Q>
	// Exact in, exact out: a `bigint` column is never read back as a rounded
	// number, so it does not mix with one. `/` and `%` are left out: `/` of two
	// sums is a fraction, which no `bigint` holds.
	mul<R extends bigint | null, Q = never>(
		this: Expr<bigint | null>,
		n: R | Expr<R, Q>,
	): Expr<bigint | Extract<TSType | R, null>, P | Q>
	add<R extends number | null, Q = never>(
		this: Expr<number | null>,
		n: R | Expr<R, Q>,
	): Expr<number | Extract<TSType | R, null>, P | Q>
	add<R extends bigint | null, Q = never>(
		this: Expr<bigint | null>,
		n: R | Expr<R, Q>,
	): Expr<bigint | Extract<TSType | R, null>, P | Q>
	sub<R extends number | null, Q = never>(
		this: Expr<number | null>,
		n: R | Expr<R, Q>,
	): Expr<number | Extract<TSType | R, null>, P | Q>
	sub<R extends bigint | null, Q = never>(
		this: Expr<bigint | null>,
		n: R | Expr<R, Q>,
	): Expr<bigint | Extract<TSType | R, null>, P | Q>
	mod<R extends number | null, Q = never>(this: Expr<number | null>, n: R | Expr<R, Q>): Expr<Quotient<TSType, R>, P | Q>
}

/** Options of `contains`, `startsWith` and `endsWith`. */
export interface TextMatchOptions {
	/** Ignore case: `ILIKE` instead of `LIKE`. Which characters fold is the database's choice; see docs/expressions.md. */
	readonly insensitive?: boolean | undefined
}

/**
 * What a comparison takes on its right: a value of the column's type (never
 * `null`), or an expression of it.
 */
export type Operand<TSType, Q = never> =
	| Comparable<ComparableValue<NonNullable<TSType>>>
	| Expr<TSType, Q>
	| Expr<Widen<TSType>, Q>
	// Another expression may be NULL (an aggregate, a LEFT JOIN's column): the comparison is then not true, as in SQL.
	| Expr<TSType | null, Q>
	| Expr<Widen<TSType> | null, Q>

/**
 * What `/` and `%` decode to. A numeric literal divisor of magnitude >= 1
 * cannot manufacture `inf`/`nan` from a finite dividend, so `x.div(1_000_000)`
 * stays as nullable as `x`. Anything else — a zero, a literal below 1 (which
 * can overflow: `1 / 5e-324` is `inf`), a plain `number`, another expression —
 * can, and ClickHouse sends both as JSON `null`. A literal below 1 is spotted
 * by how it prints: `0.5`, `-0.5`, or `1e-7`.
 */
export type Quotient<L, R> = [R] extends [number]
	? 0 extends R
		? number | null
		: `${R}` extends `0.${string}` | `-0.${string}` | `${string}e-${string}`
			? number | null
			: number | Extract<L, null>
	: number | null

/**
 * A column of a query's source. `Source` is the source's name in the query
 * (see `SourceEntry`). On a joined source, `FactSource` is its alias, and
 * `isNotNull()` and `eq(…)` prove the column not NULL: the condition carries a
 * `NotNullFact`, and a WHERE list that holds it narrows the column for a later
 * `select`. The FROM source's columns have no `FactSource` and carry no fact.
 */
export interface ColumnRef<
	Name extends string,
	ColType extends CHType<string, any>,
	Source extends string = never,
	FactSource extends string = never,
> extends Expr<
	InferTS<ColType>,
	SourceOf<Source>
> {
	readonly columnName: Name
	/**
	 * phantom: the column's type. Keeps a `ColumnRef` of one column type from
	 * passing for another when the compiler compares refs member by member, as
	 * it does for a `Source` it cannot measure (`get` needs a Map column).
	 */
	readonly _columnType?: ColType
	/** `column = other`. True only for a non-NULL column, so it proves one. */
	eq<Q = never>(other: Operand<InferTS<ColType>, Q>): Condition<Q | SourceOf<Source>, NotNullFacts<FactSource, Name>>
	/** `column IS NOT NULL`. */
	isNotNull(): Condition<SourceOf<Source>, NotNullFacts<FactSource, Name>>
	/**
	 * Access a key in a Map column: `$.Attrs.get("http.method")`.
	 *
	 * The result decodes as the map's *value* type, read off the column's
	 * `element`. A `Map(String, String)` subscript is an `Expr<string>` that
	 * knows it is one, so selecting it no longer costs the query its row schema.
	 */
	get(this: ColumnRef<Name, CHType<"Map", any, any>>, key: string): Expr<MapValueOf<ColType>>
}

/**
 * A Map column's value type, defaulting to `string`.
 *
 * Wrapped in tuples so an `any` column type — `ColumnRef<"Attrs", any>`, which
 * is how a helper shared across two tables usually types its accessor — takes
 * the `infer` branch and yields `any`, rather than distributing into `unknown`
 * and failing to assign anywhere.
 */
export type MapValueOf<ColType> = [ColType] extends [CHType<"Map", Record<string, infer V>, any>] ? V : string

export interface Condition<P = never, F extends {} = {}> {
	readonly _brand: "Condition"
	/** phantom: the `param.*` placeholders inside this condition. */
	readonly _params?: (entries: P) => void
	/**
	 * phantom: the joined columns this condition proves not NULL, as
	 * `{ alias: { column: true } }` (see `NotNullFacts`). An object, so a
	 * condition can drop a fact on assignment but never gain one.
	 */
	readonly _facts?: F
	toFragment(): SqlFragment
	/** Both conditions hold, so the facts of both do. */
	and<Q = never, G extends {} = {}>(other: Condition<Q, G>): Condition<P | Q, F & G>
	/** Either condition may hold: no fact survives. */
	or<Q = never>(other: Condition<Q>): Condition<P | Q>
}

/**
 * The columns proven not NULL: `{ alias: { column: true } }`. `{}` when the
 * source is `never`. A source the type does not know (`string`) gives an index
 * signature, which `KnownFacts` drops where the facts are read. No conditional
 * on `Source`: the FROM source's name is a `CHQuery` type parameter, and a
 * conditional on it would make every query type compare structurally.
 */
export type NotNullFacts<Source extends string, Column extends string> = {
	readonly [S in Source]: { readonly [C in Column]: true }
}

/** The facts `F` holds for named sources: an index signature (from a source named `string`) proves nothing. */
export type KnownFacts<F> = { readonly [K in keyof F as string extends K ? never : K]: F[K] }

/** The facts a condition proves, `{}` for none. */
export type FactsIn<X> = 0 extends 1 & X
	? {}
	: X extends { readonly _facts?: infer F }
		? 0 extends 1 & F
			? {}
			: Exclude<F, undefined>
		: {}

/**
 * The facts every condition of a list proves, when all of them are present.
 * A list of unknown length may be empty, and a member typed `| undefined` may
 * be skipped, so neither proves anything.
 */
export type AllFacts<C extends ReadonlyArray<unknown>> = number extends C["length"]
	? {}
	: FactsIntersection<{ readonly [K in keyof C]: undefined extends C[K] ? {} : FactsIn<C[K]> }[number]>

type FactsIntersection<U> = (U extends unknown ? (u: U) => void : never) extends (i: infer I) => void ? I & {} : {}

// Core helpers (exported for define-fn.ts and consumer extensibility)

/** An already-built expression or condition, rather than a value to encode. */
export const isExprLike = (value: unknown): value is Expr<unknown> =>
	value != null &&
	typeof value === "object" &&
	"_brand" in value &&
	((value as { readonly _brand?: unknown })._brand === "Expr" ||
		(value as { readonly _brand?: unknown })._brand === "Condition") &&
	"toFragment" in value &&
	typeof (value as { readonly toFragment?: unknown }).toFragment === "function"

export function toFragment(value: unknown): SqlFragment {
	if (isExprLike(value)) return value.toFragment()
	if (typeof value === "string") return str(value)
	if (typeof value === "number") return numberFragment(value)
	if (typeof value === "boolean") return known(() => untypedLiteral(value))
	// A DateTime column compares against a DateTime value, so the literal has to
	// be the dialect's own form (ClickHouse's is tz-less) rather than whatever
	// `String(value)` produces.
	if (DateTime.isDateTime(value)) return known(() => dateTimeLiteral(DateTime.toUtc(value)))
	if (value instanceof Date) {
		return known(() =>
			Number.isNaN(value.getTime())
				? fail(new QueryBuilderError({ code: "InvalidLiteral", message: "cannot write an invalid Date as a SQL literal" }), "NULL")
				: dateTimeLiteral(DateTime.makeUnsafe(value)),
		)
	}
	if (value === null) return raw("NULL")
	if (typeof value === "bigint") return raw(String(value))
	// Anything else has no literal here. `String(value)` used to be written as
	// SQL, so an array or object from a request became part of the query.
	return known(() =>
		fail(
			new QueryBuilderError({
				code: "InvalidLiteral",
				message: `cannot write ${describeUntyped(value)} as a SQL literal; compare against a typed column or pass a string, number, boolean or date`,
			}),
			"NULL",
		),
	)
}

const describeUntyped = (value: unknown): string =>
	Array.isArray(value) ? "an array" : value === undefined ? "undefined" : `a ${typeof value}`

/** A value with no column type to encode it, in the active dialect's syntax.
 *  ClickHouse writes booleans as `1`/`0`, which is also the rendering outside
 *  a compile. */
/**
 * A value compared against a column. On ClickHouse an array or map literal is
 * cast to the column's type: otherwise its element type is inferred from the
 * values (`[0, 4294967296]` is Array(UInt64)), which may not compare with the
 * column at all.
 */
const comparisonLiteral = (columnType: CHType<string, any, any>, value: unknown, column: string): string => {
	const literal = comparesAsFraction(columnType, value)
		? encodeLiteral(Schema.Finite, value, `column ${column}`)
		: encodeColumnLiteral(columnType, value, column)
	// Outside a compile, ClickHouse is the default dialect.
	const dialect = activeSqlSyntax()?.dialect ?? "clickhouse"
	const bound = activeLiteralBinder() !== undefined
	if (!bound && dialect === "clickhouse" && (columnType._tag === "Array" || columnType._tag === "Map")) {
		return `CAST(${literal} AS ${columnType.sql})`
	}
	// Postgres types a bound value from the column, and an integer column turns
	// `9.75` into `invalid input syntax for type bigint`. Only a fraction is
	// cast: a whole number left untyped keeps the comparison on the index.
	if (bound && dialect === "postgres" && POSTGRES_INTEGERS.has(columnType.sql) && typeof value === "number" && !Number.isInteger(value)) {
		return `${literal}::numeric`
	}
	return literal
}

/**
 * A fraction compared with an integer column of a dialect whose integers
 * compare with one numerically (SQLite, MySQL): `Amount > 9.75` is a
 * meaningful comparison, but the column's codec only encodes whole numbers,
 * so the value is written as the number it is. Inserting a fraction is still
 * refused by the codec.
 */
const comparesAsFraction = (columnType: CHType<string, any, any>, value: unknown): boolean =>
	typeof value === "number" &&
	Number.isFinite(value) &&
	!Number.isInteger(value) &&
	activeSqlSyntax()?.fractionComparableIntegers?.includes(columnType.sql) === true

/** The CAST a value compared with a column of `columnType` gets, where the dialect asks for one. */
const comparedAs = (columnType: CHType<string, any, any>) => (sql: string): string => {
	const cast = activeSqlSyntax()?.comparisonCast?.(columnType.sql)
	return cast === undefined ? sql : `CAST(${sql} AS ${cast})`
}

const POSTGRES_INTEGERS = new Set(["int2", "int4", "int8", "smallint", "integer", "bigint"])

/** A number as SQL that reads back exactly. A subnormal goes through the dialect: ClickHouse cannot parse one as written. */
const numberFragment = (value: number): SqlFragment => {
	if (Number.isInteger(value)) return raw(numberText(value))
	return known(() => {
		// SQLite reads some decimals back as a neighbouring double (`1.23456789e-95`), so a
		// fraction is bound there, which the driver sends as the exact double.
		const bind = activeSqlSyntax()?.inexactNumberText === true ? activeLiteralBinder() : undefined
		if (bind !== undefined) return bind(value)
		return isSubnormal(value) ? (activeSqlSyntax()?.literal ?? sqlLiteral)(value, "a number literal") : numberText(value)
	})
}

const untypedLiteral = (value: boolean): string =>
	activeSqlSyntax()?.literal(value, "an untyped boolean") ?? (value ? "1" : "0")

/** A string value, bound when the compile binds values, else a quoted literal. */
const boundString = (value: string): SqlFragment =>
	known(() => {
		const bind = activeLiteralBinder()
		return bind !== undefined ? bind(value) : compile(str(value))
	})

/** A LIKE pattern: an expression as it renders, a string as `boundString`. A
 *  pattern often comes from a request, so anything else is a failure. */
const likePattern = (pattern: string | Expr<string, any>): string => {
	if (typeof pattern === "string") return compile(boundString(pattern))
	if (isExprLike(pattern)) return compile(pattern.toFragment())
	return fail(
		new QueryBuilderError({
			code: "InvalidLiteral",
			message: `a LIKE pattern must be a string or a string expression, not ${describeUntyped(pattern)}`,
		}),
		"NULL",
	)
}

/**
 * The left side of a LIKE whose pattern is an expression. ClickHouse 26.2
 * refuses a constant there (`'abc' LIKE concat('%', col, '%')`: "doesn't
 * support search with non-constant needles in constant haystack"), and folds
 * the constant `'' LIKE '%%'` to false. `materialize` makes the literal a
 * column, which every version matches row by row. A string pattern needs none
 * of it, and neither does a column on the left. Only a literal is recognised:
 * a constant built by a function (`lower(lit('A'))`) is written as it is, and
 * still fails on 26.2.
 */
const likeSubject = (fragment: SqlFragment, pattern: string | Expr<string, any>): string => {
	const sql = compile(fragment)
	return isClickHouse() && fragment._tag === "Str" && typeof pattern !== "string" ? `materialize(${sql})` : sql
}

/** Outside a compile, ClickHouse is the default dialect. */
const isClickHouse = (): boolean => (activeSqlSyntax()?.dialect ?? "clickhouse") === "clickhouse"

/** `ESCAPE '\'` where LIKE has no default escape, so `\%` means a literal `%` on every dialect. */
const likeEscape = (): string => (activeSqlSyntax()?.likeEscape === true ? " ESCAPE '\\'" : "")

/** The LIKE escape character of every text match. */
const LIKE_ESCAPE = "\\"

/**
 * `value` with `%`, `_` and `\` escaped by a backslash, so a LIKE pattern
 * built from it matches the text itself. Every dialect reads `\` as the LIKE
 * escape: ClickHouse and Postgres by default, SQLite through the `ESCAPE '\'`
 * that `like` writes there.
 */
export const escapeLike = (value: string): string => value.replace(/[\\%_]/g, (char) => `${LIKE_ESCAPE}${char}`)

/** `value` with GLOB's `[`, `*` and `?` each in brackets, so a GLOB pattern built from it matches the text itself. */
const escapeGlob = (value: string): string => value.replace(/[[*?]/g, (char) => `[${char}]`)

type TextMatch = "contains" | "startsWith" | "endsWith"

/** `value` escaped and wrapped in the wildcards of `match`, as SQL: LIKE's `%`, or GLOB's `*`. */
const textPattern = (value: string | Expr<string, any>, match: TextMatch, glob: boolean): string => {
	const any = glob ? "*" : "%"
	const before = match === "contains" || match === "endsWith" ? any : ""
	const after = match === "contains" || match === "startsWith" ? any : ""
	if (typeof value === "string") {
		// One wildcard for an empty `contains`: `%%` means the same, and ClickHouse 26.2 turns a
		// LEFT JOIN filtered by `LIKE '%%'` on the joined table into an inner one, losing rows.
		const text = (glob ? escapeGlob : escapeLike)(value)
		return compile(boundString(text === "" && match === "contains" ? any : `${before}${text}${after}`))
	}
	if (isExprLike(value)) {
		// The value is only known at run time: escape it in SQL, the same
		// characters, the escaping one (`\`, or GLOB's `[`) first.
		const q = (text: string) => compile(str(text))
		const replacements = glob
			? ["[", "*", "?"].map((char) => [char, `[${char}]`] as const)
			: [LIKE_ESCAPE, "%", "_"].map((char) => [char, LIKE_ESCAPE + char] as const)
		let escaped = compile(value.toFragment())
		for (const [char, replacement] of replacements) escaped = `replace(${escaped}, ${q(char)}, ${q(replacement)})`
		const parts = [before && q(before), escaped, after && q(after)].filter(Boolean)
		const concat = activeSqlSyntax()?.concat
		return concat === undefined ? `(${parts.join(" || ")})` : concat(parts)
	}
	return fail(
		new QueryBuilderError({
			code: "InvalidLiteral",
			message: `a ${match} value must be a string or a string expression, not ${describeUntyped(value)}`,
		}),
		"NULL",
	)
}

/**
 * A text match that means the same on every dialect: `LIKE`, or `ILIKE` when
 * insensitive. Where LIKE ignores case and there is no ILIKE (SQLite, whose
 * LIKE folds ASCII unless `PRAGMA case_sensitive_like` is on), a sensitive
 * match is a `GLOB` and an insensitive one a LIKE of `lower()` on both sides.
 * Where LIKE follows the collation (MySQL), a sensitive match compares bytes.
 */
const textMatch = (fragment: SqlFragment, value: string | Expr<string, any>, match: TextMatch, options?: TextMatchOptions): Condition<any> =>
	makeCond(
		known(() => {
			// The empty string contains, starts with and ends with only itself. Written as
			// that on ClickHouse, where 26.2 does not match an empty subject against the
			// `'%%'` an empty value makes, row by row.
			if (isClickHouse() && fragment._tag === "Str" && fragment.value === "" && isExprLike(value)) return `${compile(value.toFragment())} = ''`
			const insensitive = options?.insensitive === true
			const likeCase = activeSqlSyntax()?.likeCase ?? "sensitive"
			if (likeCase === "sensitive") {
				return `${likeSubject(fragment, value)} ${insensitive ? "ILIKE" : "LIKE"} ${textPattern(value, match, false)}${likeEscape()}`
			}
			if (insensitive) return `lower(${compile(fragment)}) LIKE lower(${textPattern(value, match, false)})${likeEscape()}`
			return likeCase === "collation"
				? // Only `%` is a wildcard here and every other character is escaped, so a byte-wise LIKE matches characters.
					`CAST(${compile(fragment)} AS BINARY) LIKE CAST(${textPattern(value, match, false)} AS BINARY)${likeEscape()}`
				: `${compile(fragment)} GLOB ${textPattern(value, match, true)}`
		}),
	)

const dateTimeLiteral = (value: DateTime.Utc): string =>
	activeSqlSyntax()?.dateTimeLiteral(value) ?? compile(str(chDateTimeLiteral(value)))

// Expr implementation

/**
 * A plain `null` (or `undefined`) on the right of a comparison. `x = NULL` is
 * never true, so this is refused rather than written. A failure, not a defect:
 * the value usually comes from data the types said could not be null.
 */
const refusedNull = (value: null | undefined): SqlFragment =>
	known(() =>
		fail(
			new QueryBuilderError({
				code: "InvalidArguments",
				message: `compared against ${String(value)}, which SQL never matches; use isNull() / isNotNull()`,
			}),
			"NULL",
		),
	)

/**
 * `expr IN (…)` / `expr NOT IN (…)`. An empty list has no SQL spelling, so it
 * is written as the constant it means: nothing is in it, everything is not.
 */
const inCond = (
	fragment: SqlFragment,
	op: "IN" | "NOT IN",
	values: ReadonlyArray<() => SqlFragment>,
): Condition<any> =>
	makeCond(
		known(() =>
			values.length === 0
				? op === "IN"
					? "1 = 0"
					: "1 = 1"
				: `${compile(fragment)} ${op} (${values.map((v) => compile(v())).join(", ")})`,
		),
	)

/** Whether a codec accepts `null` — asked, not inferred from its AST, so it
 *  stays right across Effect versions and across `T.custom` schemas. */
const acceptsNull = (schema: Schema.Codec<any, any> | undefined): boolean =>
	schema !== undefined && Result.isSuccess(Schema.decodeUnknownResult(schema)(null))

/** Expressions `arith` built: an infix operator a caller may pass as an argument. */
const infix = new WeakSet<object>()

/** Numeric promotion and SQL NULL propagation share one runtime codec. The
 *  result type is the caller's claim — see {@link Quotient} for `/` and `%`.
 *
 *  The receiver is not parenthesised: a chain follows SQL precedence, as
 *  docs/expressions.md says. An argument is, when it is itself arithmetic —
 *  `$.a.sub($.b.add(1))` means `a - (b + 1)`, and no call order could say so
 *  if the argument's boundary were dropped. */
const arith = <Result>(
	lhs: SqlFragment,
	op: string,
	rhs: number | bigint | null | Expr<number | bigint | null>,
	lhsSchema?: Schema.Codec<any, any>,
): Expr<Result, any> => {
	const operand = typeof rhs === "number" || typeof rhs === "bigint" || rhs === null || isExprLike(rhs)
	const rhsSchema = isExprLike(rhs) ? rhs.schema : undefined
	// `x / 1000000` is finite whenever `x` is. A literal below 1 in magnitude
	// can overflow a large dividend (`1 / 5e-324` is `inf`), so only |d| >= 1
	// keeps the strict codec — the same rule `Quotient` applies to the type.
	const safeDivisor = typeof rhs === "number" && Number.isFinite(rhs) && Math.abs(rhs) >= 1
	const nullable =
		((op === "/" || op === "%") && !safeDivisor) ||
		rhs === null ||
		acceptsNull(lhsSchema) ||
		acceptsNull(rhsSchema)
	// `+`, `-`, `*` can overflow a Float64 to `inf`, sent as JSON null: NaN.
	const overflows = op === "+" || op === "-" || op === "*"
	const grouped = typeof rhs === "object" && rhs !== null && infix.has(rhs)
	const exact = typeof rhs === "bigint" || isExactInteger(lhsSchema) || isExactInteger(rhsSchema)
	const result = exact ? ExactInteger : CHNumber
	const expr = makeExpr(
		known(() => {
			// The operand is often a number from a request; anything else is a failure, not `'x'` or `NULL` in SQL.
			if (!operand) {
				return fail(
					new QueryBuilderError({ code: "InvalidLiteral", message: `arithmetic operand must be a number or a numeric expression, not ${describeUntyped(rhs)}` }),
					"NULL",
				)
			}
			const right = compile(toFragment(rhs))
			return `${compile(lhs)} ${op} ${grouped ? `(${right})` : right}`
		}),
		(nullable ? Schema.NullOr(result) : overflows && !exact ? CHFloatResult : result) as Schema.Codec<Result, any>,
	) as Expr<Result, any>
	infix.add(expr)
	return expr
}

/**
 * An expression from a fragment and the codec its wire value decodes with.
 *
 * The schema is a required argument that accepts `undefined`, rather than an
 * optional one. Omitting it entirely was the last silent way to cost a query
 * its whole row schema — derivation is all-or-nothing, so one unschema'd field
 * makes the query decode nothing — and `undefined` is what a wrapper *forwards*
 * when its own argument was untyped (`schemaOf(arg)`), not what it means to
 * write. For an expression that genuinely has no type, use
 * {@link makeUntypedExpr}, which says so.
 */
export function makeExpr<T>(
	fragment: SqlFragment,
	schema: Schema.Codec<T, any> | undefined,
	/**
	 * How a plain value compared against this expression becomes a literal.
	 *
	 * Set for column refs, which know their own type: `$.Attrs.eq({ a: "b" })`
	 * then emits `map('a', 'b')` instead of `[object Object]`. Expressions with
	 * no type to read fall back to guessing from the JS value.
	 */
	literal?: (value: unknown) => SqlFragment,
	/** Wraps every operand compared with this expression: a column's `comparisonCast`. */
	operandCast?: (sql: string) => string,
): Expr<T, any> {
	/** An operand: another expression as-is, a plain value through the codec. */
	function operand(value: unknown): SqlFragment {
		if (value === null || value === undefined) return refusedNull(value)
		const sql = literal !== undefined && !isExprLike(value) ? literal(value) : toFragment(value)
		return operandCast === undefined ? sql : known(() => operandCast(compile(sql)))
	}

	// Keep operand rendering lazy so nested subqueries reach the owning compiler.
	// `any` params: the phantom is a type-level fact, and every method's result
	// carries what its signature says.
	const self: Expr<T, any> = {
		_brand: "Expr" as const,
		...(schema !== undefined ? { schema } : undefined),
		toFragment: () => fragment,

		eq: (other) => makeCond(known(() => `${compile(fragment)} = ${compile(operand(other))}`)),
		neq: (other) => makeCond(known(() => `${compile(fragment)} != ${compile(operand(other))}`)),
		gt: (other) => makeCond(known(() => `${compile(fragment)} > ${compile(operand(other))}`)),
		gte: (other) => makeCond(known(() => `${compile(fragment)} >= ${compile(operand(other))}`)),
		lt: (other) => makeCond(known(() => `${compile(fragment)} < ${compile(operand(other))}`)),
		lte: (other) => makeCond(known(() => `${compile(fragment)} <= ${compile(operand(other))}`)),

		isNull: () => makeCond(known(() => `${compile(fragment)} IS NULL`)),
		isNotNull: () => makeCond(known(() => `${compile(fragment)} IS NOT NULL`)),
		between: (low, high) =>
			makeCond(known(() => `${compile(fragment)} BETWEEN ${compile(operand(low))} AND ${compile(operand(high))}`)),
		notBetween: (low, high) =>
			makeCond(known(() => `${compile(fragment)} NOT BETWEEN ${compile(operand(low))} AND ${compile(operand(high))}`)),

		like: (pattern) => makeCond(known(() => `${likeSubject(fragment, pattern)} LIKE ${likePattern(pattern)}${likeEscape()}`)),
		notLike: (pattern) => makeCond(known(() => `${likeSubject(fragment, pattern)} NOT LIKE ${likePattern(pattern)}${likeEscape()}`)),
		ilike: (pattern) => makeCond(known(() => activeSqlSyntax()?.ilike === false
			? fail(new QueryBuilderDefect({ message: `ILIKE is not supported by the ${activeSqlSyntax()?.dialect} dialect; use LIKE, which follows that dialect's own case rules, or contains(…, { insensitive: true })` }), "FALSE")
			: `${likeSubject(fragment, pattern)} ILIKE ${likePattern(pattern)}`)),
		contains: (value, options) => textMatch(fragment, value, "contains", options),
		startsWith: (value, options) => textMatch(fragment, value, "startsWith", options),
		endsWith: (value, options) => textMatch(fragment, value, "endsWith", options),

		in_: (...values) => inCond(fragment, "IN", values.map((v) => () => operand(v))),
		notIn: (...values) => inCond(fragment, "NOT IN", values.map((v) => () => operand(v))),

		// NOTE: these do NOT parenthesize their result, so chaining follows SQL
		// operator precedence rather than call order — `a.sub(b).div(c)` compiles
		// to `a - b / c`, i.e. `a - (b / c)`. Order the calls so precedence works
		// in your favour, or bind an intermediate alias in a sub-query.
		//
		// The result is always `CHNumber` rather than the operand's own type:
		// ClickHouse promotes across the arithmetic operators (`UInt64 / UInt64`
		// is a Float64), and `CHNumber` is the one codec that reads every numeric
		// wire form either backend can send.
		div: <R extends number | null>(n: R | Expr<R>) => arith<Quotient<T, R>>(fragment, "/", n, schema),
		// A `bigint` operand is the exception: the result is a `bigint` too.
		mul: (n: Parameters<typeof arith>[2]) => arith<any>(fragment, "*", n, schema),
		add: (n: Parameters<typeof arith>[2]) => arith<any>(fragment, "+", n, schema),
		sub: (n: Parameters<typeof arith>[2]) => arith<any>(fragment, "-", n, schema),
		mod: <R extends number | null>(n: R | Expr<R>) => arith<Quotient<T, R>>(fragment, "%", n, schema),
	}
	operands.set(self, operand)
	return self
}

// How each expression writes a plain value on the right of a comparison, for
// SQL that compares outside the comparison methods: a row value `(a, b) > (x, y)`.
const operands = new WeakMap<Expr<any, any>, (value: unknown) => SqlFragment>()

/** A plain value as `expr`'s comparisons write it: through the column's codec when `expr` is a column. */
export const operandOf = (expr: Expr<any, any>, value: unknown): SqlFragment =>
	operands.get(expr)?.(value) ?? toFragment(value)

/**
 * An expression with no declared result type — {@link untypedExpr}'s
 * counterpart for a caller assembling its own fragment.
 *
 * Selecting one costs the whole query its derived row schema, which
 * `CompiledQuery.rowSchemaSource` reports as `"none"`. The legitimate use is a
 * value that never becomes a row.
 */
export function makeUntypedExpr<T = unknown>(
	fragment: SqlFragment,
	literal?: (value: unknown) => SqlFragment,
	/** Wraps every operand compared with this expression: a column's `comparisonCast`. */
	operandCast?: (sql: string) => string,
): Expr<T, any> {
	return makeExpr<T>(fragment, undefined, literal)
}

// Retain column descriptors through direct projections into derived sources.
const columnTypes = new WeakMap<Expr<any>, CHType<string, any, any>>()
export const columnTypeOf = (expr: Expr<any>): CHType<string, any, any> | undefined => columnTypes.get(expr)

/**
 * A column read as the driver sends it, without its type's decoding: a jsonb
 * document as `unknown`, a branded id as its string. For a reader that decodes
 * stored values itself, say to tolerate an older document shape. Writes and
 * every other read keep the column's type.
 */
export function undecoded<C extends CHType<string, any, any>>(column: ColumnRef<string, C>): Expr<InferEncoded<C>> {
	// The value passes through as the driver sent it, which is what the column's wire type describes.
	return makeExpr<InferEncoded<C>>(column.toFragment(), Schema.Unknown as Schema.Codec<InferEncoded<C>, unknown>)
}

// ColumnRef implementation

export function makeColumnRef<Name extends string, ColType extends CHType<string, any>>(
	name: Name,
	/**
	 * Unqualified column name. Differs from `name` for joined accessors, where
	 * `name` is `alias.Column` — so `$.p.TenantId.eq(…)` still marks the query as
	 * scoped.  Defaults to `name` for the unqualified case.
	 */
	columnName?: string,
	/**
	 * The owning table's tenant column, if it declared one. An equality or
	 * membership test on that column is what marks a query as tenant-scoped
	 * (`CompiledQuery.tenantScope`). Row-per-tenant is the usual ClickHouse
	 * multi-tenancy shape, but whether a schema has one — and what it is called —
	 * is a schema decision, so it travels with the table rather than being a
	 * constant here.
	 */
	tenantColumn?: string,
	/** The column's declared type, whose schema decodes its wire value. */
	columnType?: ColType,
	/**
	 * The join alias the column belongs to. Set for a joined source's columns:
	 * their `isNotNull()` and `eq(…)` record a `NotNullFact` (see `./facts`).
	 */
	factSource?: string,
	/**
	 * The table a bare column is qualified with inside a subquery. Set for the
	 * target of an UPDATE or DELETE, whose columns are written bare in the
	 * statement but would name the subquery's own columns inside one.
	 */
	subqueryQualifier?: string,
): ColumnRef<Name, ColType> {
	// `alias.Column` when qualified: the qualifier is quoted segment by segment,
	// the column as one identifier (a ClickHouse `Nested` column has a dot).
	const qualified = columnName !== undefined && name.endsWith(`.${columnName}`)
	const sqlName = columnType?.sqlName
	const bare = ident(sqlName ?? name)
	const fragment = qualified
		? ident(sqlName ?? columnName, name.slice(0, -columnName.length - 1))
		: subqueryQualifier === undefined
			? bare
			: known(() => compile(inSubquery() ? ident(sqlName ?? name, subqueryQualifier) : bare))
	const base = makeExpr<InferTS<ColType>>(
		fragment,
		columnType?.schema as Schema.Codec<InferTS<ColType>, any> | undefined,
		columnType === undefined
			? undefined
			: (value) => known(() => comparisonLiteral(columnType, value, columnName ?? name)),
		columnType === undefined ? undefined : comparedAs(columnType),
	)
	// Without `sqlName`: a query reading this column as a subquery's output sees it under its alias.
	if (columnType !== undefined) {
		const { sqlName: _, ...outputType } = columnType
		columnTypes.set(base, sqlName === undefined ? columnType : outputType)
	}
	const isTenantColumn = tenantColumn !== undefined && (columnName ?? name) === tenantColumn
	const baseEq = base.eq
	const baseIn = base.in_
	if (isTenantColumn) markTenantColumn(base, name)
	const bound = (value: unknown): SqlFragment | undefined => {
		if (isExprLike(value)) {
			// Only placeholders are known constants. Column equality, raw SQL,
			// and arbitrary computed expressions do not pin a tenant.
			return "_paramName" in value ? value.toFragment() : undefined
		}
		if (value === null || value === undefined) return undefined
		return columnType === undefined
			? toFragment(value)
			: known(() => encodeColumnLiteral(columnType, value, columnName ?? name))
	}
	const ref = Object.assign(
		base,
		isTenantColumn
			? {
					eq: (other: any) => {
						const condition = baseEq(other)
						const right = isExprLike(other) ? tenantColumnOf(other) : undefined
						const value = bound(other)
						return markTenantPredicate(
							condition,
							right !== undefined
								? [{ left: name, right }]
								: value === undefined
									? []
									: [{ column: name, value }],
						)
					},
					in_: (...values: ReadonlyArray<any>) => {
						const condition = (baseIn as any)(...values)
						const value = values.length === 1 ? bound(values[0]) : undefined
						return markTenantPredicate(
							condition,
							value === undefined ? [] : [{ column: name, value }],
						)
					},
				}
			: {},
		{
			columnName: name as Name,
			get(key: string): Expr<any> {
				return makeExpr<any>(known(() => `${compile(fragment)}[${compile(str(key))}]`), columnType?.element?.schema)
			},
		},
	) as ColumnRef<Name, ColType>
	if (factSource === undefined) return ref
	// `x = y` and `x IS NOT NULL` are never true for a NULL `x`.
	const fact: ReadonlyArray<NotNullFact> = [{ source: factSource, column: columnName ?? name }]
	const { eq, isNotNull } = ref
	return Object.assign(ref, {
		eq: (other: any) => markNotNullFacts(eq(other), fact),
		isNotNull: () => markNotNullFacts(isNotNull(), fact),
	})
}

// Condition implementation

export function makeCond(fragment: SqlFragment): Condition<any, any> {
	return {
		_brand: "Condition" as const,
		toFragment: () => fragment,
		and(other) {
			return markNotNullFacts(
				markTenantPredicate(
					makeCond(known(() => `(${compile(fragment)} AND ${compile(other.toFragment())})`)),
					[...tenantPredicatesOf(this), ...tenantPredicatesOf(other)],
				),
				[...notNullFactsOf(this), ...notNullFactsOf(other)],
			)
		},
		or: (other) => makeCond(known(() => `(${compile(fragment)} OR ${compile(other.toFragment())})`)),
	}
}

// Literals

export function lit(value: string): Expr<string>
export function lit(value: number): Expr<number>
export function lit(value: bigint): Expr<bigint>
export function lit(value: string | number | bigint): Expr<string> | Expr<number> | Expr<bigint> {
	// A literal knows its own type, so it carries the matching codec. Without one
	// a single `CH.lit("all")` in a SELECT costs the whole query its row schema,
	// since derivation is all-or-nothing.
	if (typeof value === "string") return makeExpr<string>(str(value), chString.schema)
	if (typeof value === "number") return makeExpr<number>(numberFragment(value), CHNumber as Schema.Codec<number, any>)
	if (typeof value === "bigint") return makeExpr<bigint>(raw(String(value)), ExactInteger)
	// `String(value)` used to be written as SQL, so `lit(obj)` emitted `[object Object]`.
	return makeExpr<number>(
		known(() =>
			fail(
				new QueryBuilderError({ code: "InvalidLiteral", message: `lit: cannot write ${describeUntyped(value)} as a SQL literal; pass a string or a number` }),
				"NULL",
			),
		),
		CHNumber as Schema.Codec<number, any>,
	)
}

// Subquery expressions
//
// `exists` / `inSubquery` / `notInSubquery` live in `./subquery`, not here —
// they accept a `CHQuery` and so need `compileCH`, which this module cannot
// import without closing a cycle. Reach them from the package root.

/**
 * Reference an outer query's column in a correlated subquery.
 * Usage: `outerRef("t.Id")` or `outerRef("Id")`
 */
export function outerRef<T = string>(name: string): Expr<T> {
	return makeUntypedExpr<T>(raw(name))
}

export function inList<T extends string>(expr: Expr<T>, values: readonly string[]): Condition {
	return inCond(expr.toFragment(), "IN", values.map((v) => () => boundString(v)))
}

export function inExprList<T>(expr: Expr<T>, values: readonly Expr<T>[]): Condition {
	return inCond(expr.toFragment(), "IN", values.map((v) => () => v.toFragment()))
}

export function notInList(expr: Expr<string>, values: readonly string[]): Condition {
	return inCond(expr.toFragment(), "NOT IN", values.map((v) => () => boundString(v)))
}

/**
 * Conditions AND-joined, an `undefined` one skipped: `and(a, when(x, f), b)`.
 * With none left it is `undefined`, which a `where` list skips in turn. Tenant
 * evidence and not-NULL facts carry through, as with `.and`.
 */
export function and<const C extends ReadonlyArray<Condition>>(...conditions: C): Condition<ParamsIn<C[number]>, AllFacts<C>>
export function and<const C extends ReadonlyArray<Condition | undefined>>(
	...conditions: C
): Condition<ParamsIn<C[number]>> | undefined
export function and(...conditions: ReadonlyArray<Condition | undefined>): Condition | undefined {
	const present = conditions.filter((c): c is Condition => c !== undefined)
	if (present.length <= 1) return present[0]
	return markNotNullFacts(
		markTenantPredicate(
			makeCond(known(() => `(${present.map((c) => compile(c.toFragment())).join(" AND ")})`)),
			present.flatMap((c) => tenantPredicatesOf(c)),
		),
		present.flatMap((c) => notNullFactsOf(c)),
	)
}

/**
 * Conditions OR-joined, an `undefined` one skipped. With none left it is
 * `undefined`. An OR proves no tenant, so it carries no tenant evidence.
 */
export function or<const C extends ReadonlyArray<Condition>>(...conditions: C): Condition<ParamsIn<C[number]>>
export function or<const C extends ReadonlyArray<Condition | undefined>>(
	...conditions: C
): Condition<ParamsIn<C[number]>> | undefined
export function or(...conditions: ReadonlyArray<Condition | undefined>): Condition | undefined {
	const present = conditions.filter((c): c is Condition => c !== undefined)
	if (present.length <= 1) return present[0]
	return makeCond(known(() => `(${present.map((c) => compile(c.toFragment())).join(" OR ")})`))
}

/** Wrap a condition in NOT (...). */
export function not<P = never>(condition: Condition<P>): Condition<P> {
	return makeCond(known(() => `NOT (${compile(condition.toFragment())})`))
}

// Raw expression (escape hatch)

/**
 * SQL the builder cannot express, as an expression of a declared type.
 *
 * The type is required. Optional is how a raw expression ends up carrying a
 * TypeScript type nothing checks: `rawExpr<number>("sum(x)")` tells the compiler
 * the column is a number and tells the runtime nothing, so a `UInt64` arriving
 * quoted reaches a `Schema.Number` several layers downstream. Declaring
 * `T.float64` costs one argument and makes both directions agree.
 *
 * For SQL whose result genuinely has no type to declare — a sort tuple that is
 * only ever an argument, never a selected value — use {@link untypedExpr}, which
 * says so.
 */
export function rawExpr<T>(sql: string, type: CHType<string, T, any>): Expr<T> {
	return makeExpr<T>(raw(sql), type.schema)
}

/**
 * SQL with no declared result type.
 *
 * Deliberately separate from {@link rawExpr} and deliberately awkward to reach
 * for: selecting one costs the whole query its derived row schema, so the query
 * decodes nothing. `CompiledQuery.rowSchemaSource` reports that as `"none"` and
 * `untypedColumns` names the aliases responsible, so a codebase that cares can
 * assert on it.
 *
 * The legitimate use is a value that never becomes a row: an `ORDER BY` key, an
 * `argMin` tiebreaker, a tuple compared against another tuple.
 */
export function untypedExpr<T = unknown>(sql: string): Expr<T> {
	return makeUntypedExpr<T>(raw(sql))
}

export function rawCond(sql: string): Condition {
	return makeCond(raw(sql))
}

/**
 * An expression from a runtime column name — a `GROUP BY` alias referenced in
 * `HAVING`, or a column of a source the builder cannot see.
 *
 * Pass the column type where you know it: without one the expression has no
 * schema, and one unschema'd field stops the whole query deriving a row schema.
 */
export function dynamicColumn<T = string>(name: string, type?: CHType<string, T, any>): Expr<T> {
	return makeExpr<T>(raw(name), type?.schema)
}

// Aliased expression — used by query compilation

export function aliased<T>(expr: Expr<T>, alias: string): SqlFragment {
	return sqlAs(expr.toFragment(), alias)
}

// Conditional helpers (for optional WHERE clauses)

// The condition's params are optional: whether the branch renders is only
// known at runtime.
export function when<T, P = never>(
	value: T | undefined | false | null,
	fn: (v: T) => Condition<P>,
): Condition<OptionalParams<P>> | undefined {
	if (value === undefined || value === null || value === false) return undefined
	return optionalParams(fn(value))
}

export function whenTrue<P = never>(
	value: boolean | undefined,
	fn: () => Condition<P>,
): Condition<OptionalParams<P>> | undefined {
	if (!value) return undefined
	return optionalParams(fn())
}

// Only the phantom params change; the condition is the same value.
const optionalParams = <P>(cond: Condition<P>): Condition<OptionalParams<P>> => cond as Condition<any>
