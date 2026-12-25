// Division of whole numbers: exact, then rounded once, the way the caller names.
//
// `/` on numeric keeps some 16 significant digits, so `round(a / b)` rounds
// twice: 9.49999999999999999 becomes 9.5000000000000000, and then 10. `div` and
// `mod` are exact at any size, so the whole part and what is left over decide
// the rounding here, and nothing is rounded before that.

import { Schema, type BigDecimal } from "effect"
import { acceptsSqlNull, schemaOf } from "../ch/define-fn"
import { QueryBuilderDefect, QueryBuilderError } from "../ch/errors"
import { isExprLike, makeExpr, toFragment, type Expr } from "../ch/expr"
import { fail } from "../ch/failure"
import { builtins, type PostgresOnly } from "../ch/functions/builtin"
import {
	currentRow,
	rowsBetween,
	unboundedFollowing,
	unboundedPreceding,
	windowSpec,
	type WindowOrderDirection,
	type WindowSpecParams,
} from "../ch/functions/window"
import { ExactInteger } from "../ch/types"
import { compile } from "../sql/sql-fragment"

/** Effect's `BigDecimal.RoundingMode`, so a value rounds the same in SQL and in code. */
export type RoundingMode = BigDecimal.RoundingMode

export interface RoundingOptions {
	/** Default `half-from-zero`, as Postgres' `round` and Effect's do: 2.5 is 3, and -2.5 is -3. */
	readonly mode?: RoundingMode
	/** Decimals to keep. With it the result is decimal text (`"0.33"`), without it a `bigint`. */
	readonly scale?: number
}

type Nulls<T> = Extract<T, null>
type WithScale = RoundingOptions & { readonly scale: number }
type WithoutScale = RoundingOptions & { readonly scale?: undefined }

const scalar = builtins("postgres", "scalar")
const aggregate = builtins("postgres", "aggregate")
const window = builtins("postgres", "window")

const decimalText = Schema.String.check(
	Schema.makeFilter((value: string) => (/^-?\d+(\.\d+)?$/.test(value) ? undefined : `\`${value}\` is not a decimal number`), { title: "postgresDecimal" }),
)

/** When the whole part of `n / d` takes one more step away from zero. `half` is twice what is left over. */
const steps: Readonly<Record<RoundingMode, (at: { readonly rest: string; readonly half: string; readonly whole: string; readonly d: string; readonly sign: string }) => string>> = {
	"to-zero": () => "false",
	"from-zero": ({ rest }) => `${rest} <> 0`,
	ceil: ({ rest, sign }) => `${rest} <> 0 AND ${sign} > 0`,
	floor: ({ rest, sign }) => `${rest} <> 0 AND ${sign} < 0`,
	"half-from-zero": ({ half, d }) => `${half} >= abs(${d})`,
	"half-to-zero": ({ half, d }) => `${half} > abs(${d})`,
	"half-ceil": ({ half, d, sign }) => `${half} > abs(${d}) OR (${half} = abs(${d}) AND ${sign} > 0)`,
	"half-floor": ({ half, d, sign }) => `${half} > abs(${d}) OR (${half} = abs(${d}) AND ${sign} < 0)`,
	"half-even": ({ half, d, whole }) => `${half} > abs(${d}) OR (${half} = abs(${d}) AND mod(${whole}, 2) <> 0)`,
	"half-odd": ({ half, d, whole }) => `${half} > abs(${d}) OR (${half} = abs(${d}) AND mod(${whole}, 2) = 0)`,
}

/** `n / d` as a whole numeric; both are numeric SQL that can stand as an argument. */
const wholeQuotient = (n: string, d: string, mode: RoundingMode): string => {
	const whole = `div(${n}, ${d})`
	if (mode === "to-zero") return whole
	const rest = `mod(${n}, ${d})`
	const sign = `sign(${n}) * sign(${d})`
	return `(${whole} + CASE WHEN ${steps[mode]({ rest, half: `2 * abs(${rest})`, whole, d, sign })} THEN ${sign} ELSE 0 END)`
}

/** As many decimals as a `numeric(p, s)` can declare. */
const MAX_SCALE = 1000

const quotient = (name: string, n: string, d: string, options: RoundingOptions): string => {
	const { mode = "half-from-zero", scale = 0 } = options
	if (!Object.hasOwn(steps, mode)) return fail(new QueryBuilderDefect({ message: `${name}: \`${String(mode)}\` is not a rounding mode` }), "NULL")
	if (!Number.isInteger(scale) || scale < 0 || scale > MAX_SCALE) {
		return fail(new QueryBuilderDefect({ message: `${name}: scale must be a whole number from 0 to ${MAX_SCALE}, got ${scale}` }), "NULL")
	}
	// Whole units of the last decimal, then that many decimals back: both steps are exact.
	return scale === 0 ? wholeQuotient(n, d, mode) : `(${wholeQuotient(`${n} * 1${"0".repeat(scale)}`, d, mode)} * 0.${"0".repeat(scale - 1)}1)`
}

const resultSchema = (options: RoundingOptions, nullable: boolean): Schema.Codec<any, unknown> => {
	const result: Schema.Codec<any, any> = options.scale === undefined ? ExactInteger : decimalText
	return nullable ? Schema.NullOr(result) : result
}

const wholeSql = (name: string, value: unknown): string =>
	typeof value === "bigint" || value === null || isExprLike(value)
		? compile(toFragment(value))
		: fail(new QueryBuilderError({ code: "InvalidLiteral", message: `${name} takes a bigint or a bigint expression, not ${typeof value}` }), "NULL")

const canBeNull = (value: unknown): boolean => {
	if (!isExprLike(value)) return value === null
	const schema = schemaOf(value)
	return schema === undefined || acceptsSqlNull(schema)
}

/**
 * `dividend / divisor`, exact and then rounded once: a `bigint`, or decimal
 * text with a `scale`. A share, a VAT amount, a price per unit. A divisor of 0
 * fails the statement, as `/` does.
 */
export function divRound<A extends bigint | null, B extends bigint | null, Q1 = never, Q2 = never>(
	dividend: A | Expr<A, Q1>,
	divisor: B | Expr<B, Q2>,
	options?: WithoutScale,
): Expr<bigint | Nulls<A | B>, Q1 | Q2 | PostgresOnly>
export function divRound<A extends bigint | null, B extends bigint | null, Q1 = never, Q2 = never>(
	dividend: A | Expr<A, Q1>,
	divisor: B | Expr<B, Q2>,
	options: WithScale,
): Expr<string | Nulls<A | B>, Q1 | Q2 | PostgresOnly>
export function divRound(dividend: unknown, divisor: unknown, options: RoundingOptions = {}): Expr<any, any> {
	return makeExpr(
		scalar.lazy(
			() => quotient("divRound", `CAST(${wholeSql("divRound", dividend)} AS numeric)`, `CAST(${wholeSql("divRound", divisor)} AS numeric)`, options),
			"divRound",
		),
		resultSchema(options, canBeNull(dividend) || canBeNull(divisor)),
	)
}

/**
 * The average of a `bigint` expression, exact and then rounded once: a
 * `bigint`, or decimal text with a `scale`. Skips NULL, and is NULL over no
 * rows, as `avg` is.
 */
export function avgRound<Q = never>(expr: Expr<bigint | null, Q>, options?: WithoutScale): Expr<bigint | null, Q | PostgresOnly>
export function avgRound<Q = never>(expr: Expr<bigint | null, Q>, options: WithScale): Expr<string | null, Q | PostgresOnly>
export function avgRound(expr: Expr<bigint | null, any>, options: RoundingOptions = {}): Expr<any, any> {
	return makeExpr(
		aggregate.lazy(() => {
			const value = wholeSql("avgRound", expr)
			return quotient("avgRound", `CAST(sum(${value}) AS numeric)`, `CAST(count(${value}) AS numeric)`, options)
		}, "avgRound"),
		resultSchema(options, true),
	)
}

export interface AllocateSpec {
	/** The rows that share one total. Default: every row of the result. */
	readonly partitionBy?: ReadonlyArray<Expr<any, any>>
	/** Which rows get the units that rounding leaves over. Order by a key, so the answer is the same every time. */
	readonly orderBy: readonly [readonly [Expr<any, any>, WindowOrderDirection], ...ReadonlyArray<readonly [Expr<any, any>, WindowOrderDirection]>]
}

/**
 * This row's part of `total`, by `weight`, in whole units: the parts of a
 * partition add up to `total` exactly, and each is less than one unit from its
 * exact share. `total` must be the same on every row of the partition. A NULL
 * weight is 0. Weights that add up to 0 fail the statement, since nothing can
 * be shared by them.
 *
 * Each part is the rounded running share up to this row, less the one before
 * it, so what one row's rounding leaves over is in the next row's part.
 */
export const allocate = <A extends bigint | null, const S extends AllocateSpec, Q1 = never, Q2 = never>(
	total: A | Expr<A, Q1>,
	weight: Expr<bigint | null, Q2>,
	spec: S,
): Expr<bigint | Nulls<A>, Q1 | Q2 | WindowSpecParams<S> | PostgresOnly> =>
	makeExpr(
		scalar.lazy(() => {
			const amount = `CAST(${wholeSql("allocate", total)} AS numeric)`
			// A NULL would make the running sum NULL up to the first weight.
			const part = canBeNull(weight) ? `coalesce(${wholeSql("allocate", weight)}, 0)` : wholeSql("allocate", weight)
			// The same order in both, so Postgres sorts once.
			const over = (end: typeof currentRow) =>
				compile(window.lazy(() => `CAST(sum(${part}) OVER (${windowSpec({ ...spec, frame: rowsBetween(unboundedPreceding, end) }).sql}) AS numeric)`))
			const soFar = over(currentRow)
			const all = over(unboundedFollowing)
			const upTo = (weights: string) => wholeQuotient(`${amount} * ${weights}`, all, "half-from-zero")
			return `(${upTo(soFar)} - ${upTo(`(${soFar} - ${part})`)})`
		}, "allocate"),
		resultSchema({}, canBeNull(total)),
	)
