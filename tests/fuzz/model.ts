// The reference model: what a plan's rows should be, computed in JS over the fixture.
//
// This is the oracle that does not trust the builder. It evaluates a `Plan`
// directly — SQL three-valued logic, the join, grouping, ordering, paging — so a
// query that runs cleanly but answers wrong (a lost parenthesis, a negation
// applied to the wrong side, NULL handled like a value) shows up as a row diff.
//
// Where the databases genuinely differ, the model reads the target's
// `Semantics` (dialects/types.ts) rather than its name, so a new dialect states
// its rules instead of patching this file.
// Inputs the model cannot judge raise `skip` with a reason.
import { coreFixture, type Fixture, type Order, type Customer } from "./fixtures"
import type { Semantics } from "./dialects/types"
import { skip } from "./harness"
import type { Agg, ArithOp, Cond, Expr, Operand, Plan, UnionPlan } from "./plan"

type V = number | string | null
type Bool = boolean | null

interface Row {
	readonly o: Order
	/** The joined customer; `undefined` for an unmatched LEFT JOIN row. */
	readonly c?: Customer
}

interface Env {
	readonly sem: Semantics
	readonly plan: Plan
	readonly joined: boolean
	/** The scale a UNION gives each select alias, where it is past the expression's own (see `unionScales`). */
	readonly scales?: ReadonlyMap<string, number>
}

const isTime = (e: Expr) => e.k === "col" && e.col === "Created"

/**
 * An integer expression's ClickHouse signedness. ClickHouse keeps unsigned
 * types through `+` and `*` (`Id` is UInt32, a non-negative literal UInt8) and
 * computes `%` across a signed and an unsigned operand in ways no other
 * database does (`-7 % toUInt32(3)` is 0), so the model declines those.
 */
type ChKind = "unsigned" | "signed" | "float"
export const chKind = (e: Expr | number): ChKind => {
	if (typeof e === "number") return !Number.isInteger(e) ? "float" : e >= 0 ? "unsigned" : "signed"
	switch (e.k) {
		case "col":
			return e.col === "Id" ? "unsigned" : "signed"
		case "num":
			return chKind(e.v)
		case "arith": {
			const l = chKind(e.l)
			const r = chKind(e.r)
			if (e.op === "div" || l === "float" || r === "float") return "float"
			if (e.op === "sub") return "signed"
			return l === "unsigned" && r === "unsigned" ? "unsigned" : "signed"
		}
		default:
			return "signed"
	}
}

// Expressions

/**
 * Arithmetic as the SQL text parses it. A chain is not parenthesised —
 * documented in docs/expressions.md ("Arithmetic does not parenthesise"), it
 * follows SQL precedence, not call order — while an argument keeps its own
 * parentheses. So the model flattens the receiver chain to the token sequence
 * the SQL contains, keeps each argument whole, and re-parses with `*` `/` `%`
 * binding tighter than `+` `-`, both left-associative.
 */
const parsed = new WeakSet<Expr>()
const flatten = (e: Expr): Array<Expr | ArithOp> =>
	e.k === "arith" ? [...flatten(e.l), e.op, typeof e.r === "number" ? ({ k: "num", v: e.r } as Expr) : e.r] : [e]
const asParsed = (e: Expr & { k: "arith" }): Expr => {
	const tokens = flatten(e)
	const node = (op: ArithOp, l: Expr, r: Expr): Expr => {
		const made: Expr = { k: "arith", op, l, r }
		parsed.add(made)
		return made
	}
	const terms: Array<Expr> = []
	const ops: Array<ArithOp> = []
	let current = tokens[0] as Expr
	for (let i = 1; i < tokens.length; i += 2) {
		const op = tokens[i] as ArithOp
		const operand = tokens[i + 1] as Expr
		if (op === "mul" || op === "div" || op === "mod") current = node(op, current, operand)
		else {
			terms.push(current)
			ops.push(op)
			current = operand
		}
	}
	terms.push(current)
	return ops.reduce((acc, op, j) => node(op, acc, terms[j + 1]!), terms[0]!)
}

const evalExpr = (env: Env, row: Row, e: Expr): V => {
	switch (e.k) {
		case "col":
			return row.o[e.col]
		case "jcol":
			if (row.c !== undefined) return row.c[e.col]
			// e.g. ClickHouse with join_use_nulls=0 fills a missing row with column defaults.
			return env.sem.missingJoinColumn === "default" ? "" : null
		case "num":
		case "str":
			return e.v
		case "coalesce":
			return evalExpr(env, row, e.e) ?? evalExpr(env, row, e.fallback)
		case "arith": {
			if (!parsed.has(e)) return evalExpr(env, row, asParsed(e))
			if (env.sem.integerDivision === "decimal") {
				const d = evalDecimal(env, row, e)
				return d === null ? null : decimalNumber(d)
			}
			const l = evalExpr(env, row, e.l) as number | null
			const r = typeof e.r === "number" ? e.r : (evalExpr(env, row, e.r) as number | null)
			if (l === null || r === null) return null
			switch (e.op) {
				case "add":
					return l + r
				case "sub":
					return l - r
				case "mul":
					return l * r
				case "div":
					if (r === 0) skip("division by zero")
					// `/` is float division on ClickHouse, integer division of two Postgres integers.
					return env.sem.integerDivision === "truncate" ? Math.trunc(l / r) : l / r
				case "mod":
					if (r === 0) skip("division by zero")
					if (env.sem.modulo === "integer" && [chKind(e.l), chKind(e.r)].includes("float")) skip("% casting a float operand to an integer")
					if (env.sem.modulo === "clickhouse") {
						const kinds = new Set([chKind(e.l), chKind(e.r)])
						if (kinds.has("unsigned") && kinds.has("signed")) skip("ClickHouse % across signed and unsigned")
						// Not IEEE fmod: `3 % (27 / 99)` is 0 on ClickHouse, 2.2e-16 by fmod.
						if (kinds.has("float")) skip("ClickHouse % of a float")
					}
					// Both databases truncate towards zero, like JS `%`.
					return l % r
			}
		}
	}
}

// MySQL DECIMAL arithmetic, as the server's decimal library does it. An
// integer is exact with no fraction digits. A value is kept to `frac` digits
// internally and shown rounded half away from zero to its `scale`: `/` shows
// four places more than its dividend, `*` the sum of the scales, `+` `-` `%`
// the larger. `+` `-` `*` `%` are exact; `/` truncates its quotient at whole
// 9-digit words past both operands' digits and the four (so `94 / 44` is held
// as 2.136363636). A comparison or a SUM sees the internal digits
// (`Semantics.quotients`); those are declined (`hasDivision`).
interface Decimal {
	/** The value times 10^frac. */
	readonly units: bigint
	readonly frac: number
	readonly scale: number
}

const hasDivision = (e: Expr): boolean =>
	e.k === "arith" ? e.op === "div" || hasDivision(e.l) || (typeof e.r !== "number" && hasDivision(e.r)) : e.k === "coalesce" ? hasDivision(e.e) || hasDivision(e.fallback) : false

const pow10 = (n: number): bigint => 10n ** BigInt(n)
const at = (d: Decimal, frac: number): bigint => d.units * pow10(frac - d.frac)

const evalDecimal = (env: Env, row: Row, e: Expr | number): Decimal | null => {
	if (typeof e === "number") return { units: BigInt(e), frac: 0, scale: 0 }
	if (e.k !== "arith") {
		const v = evalExpr(env, row, e)
		if (v === null) return null
		if (typeof v !== "number" || !Number.isInteger(v)) skip("a MySQL DECIMAL operand that is not an integer")
		return { units: BigInt(v as number), frac: 0, scale: 0 }
	}
	// An argument (`a.sub(b.add(1))`) is its own chain: parse it as `evalExpr` does.
	if (!parsed.has(e)) return evalDecimal(env, row, asParsed(e))
	const l = evalDecimal(env, row, e.l)
	const r = evalDecimal(env, row, e.r)
	if (l === null || r === null) return null
	const frac = Math.max(l.frac, r.frac)
	const scale = Math.max(l.scale, r.scale)
	switch (e.op) {
		case "add":
			return { units: at(l, frac) + at(r, frac), frac, scale }
		case "sub":
			return { units: at(l, frac) - at(r, frac), frac, scale }
		case "mul":
			return { units: l.units * r.units, frac: l.frac + r.frac, scale: Math.min(l.scale + r.scale, 30) }
		case "div": {
			if (r.units === 0n) skip("division by zero")
			const digits = Math.ceil((l.frac + r.frac + 4) / 9) * 9
			// (l.units / 10^l.frac) / (r.units / 10^r.frac), truncated at `digits`; BigInt division truncates.
			return { units: (l.units * pow10(r.frac + digits)) / (r.units * pow10(l.frac)), frac: digits, scale: Math.min(l.scale + 4, 30) }
		}
		case "mod":
			if (r.units === 0n) skip("division by zero")
			// BigInt % truncates and takes the dividend's sign, as MOD does.
			return { units: at(l, frac) % at(r, frac), frac, scale }
	}
}

/** The scale `evalDecimal` gives `e`, which depends on the expression alone, not on a row. */
const scaleOf = (e: Expr | number): number => {
	if (typeof e === "number" || e.k !== "arith") return 0
	if (!parsed.has(e)) return scaleOf(asParsed(e))
	const l = scaleOf(e.l)
	const r = scaleOf(e.r)
	return e.op === "mul" ? Math.min(l + r, 30) : e.op === "div" ? Math.min(l + 4, 30) : Math.max(l, r)
}

/**
 * A UNION's column is a DECIMAL of the largest scale among its branches, and
 * each branch's value is stored at that scale from its internal digits, not
 * from the four it would show alone: `14 / 3` is 4.6667 by itself and
 * 4.66666667 beside `0 / -1 / 1`. See `Semantics.unionDecimals` for the branch
 * that keeps its own scale.
 */
const unionScales = (plan: UnionPlan): ReadonlyMap<string, number> => {
	const scales = new Map<string, number>()
	for (const branch of plan.branches) {
		if (branch.shape.k !== "rows") continue
		for (const [alias, e] of branch.shape.select) scales.set(alias, Math.max(scales.get(alias) ?? 0, scaleOf(e)))
	}
	return scales
}

/** The value as the server shows it: rounded half away from zero to its scale. */
const decimalNumber = (d: Decimal): number => {
	const negative = d.units < 0n
	const abs = negative ? -d.units : d.units
	const shown = d.scale >= d.frac ? abs * pow10(d.scale - d.frac) : (abs + 5n * pow10(d.frac - d.scale - 1)) / pow10(d.frac - d.scale)
	const digits = shown.toString().padStart(d.scale + 1, "0")
	const text = d.scale === 0 ? digits : `${digits.slice(0, -d.scale)}.${digits.slice(-d.scale)}`
	return Number(`${negative ? "-" : ""}${text}`)
}

/** Strings compare by UTF-8 bytes on every target (ClickHouse always, Postgres under the C collation). */
const encoder = new TextEncoder()
const compareStrings = (a: string, b: string): number => {
	const x = encoder.encode(a)
	const y = encoder.encode(b)
	for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]! - y[i]!
	return x.length - y.length
}
const compare = (a: number | string, b: number | string): number =>
	typeof a === "number" && typeof b === "number" ? a - b : compareStrings(String(a), String(b))

const evalOperand = (env: Env, row: Row, op: Operand): V => {
	switch (op.k) {
		case "value":
			return op.v
		case "time":
			return op.ms
		case "param":
			return op.v
		case "expr":
			return evalExpr(env, row, op.e)
	}
}

// Conditions (three-valued)

const not3 = (b: Bool): Bool => (b === null ? null : !b)
const and3 = (bs: ReadonlyArray<Bool>): Bool => (bs.includes(false) ? false : bs.includes(null) ? null : true)
const or3 = (bs: ReadonlyArray<Bool>): Bool => (bs.includes(true) ? true : bs.includes(null) ? null : false)

const likeRegex = (pattern: string, caseInsensitive: boolean): RegExp => {
	let source = ""
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i]!
		if (ch === "\\") {
			const next = pattern[i + 1]
			if (next === undefined) skip("LIKE pattern ends in an escape")
			source += next!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
			i++
		} else if (ch === "%") source += "[\\s\\S]*"
		else if (ch === "_") source += "[\\s\\S]"
		else source += ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")
	}
	return new RegExp(`^${source}$`, caseInsensitive ? "iu" : "u")
}

const evalCond = (env: Env, row: Row, c: Cond): Bool => {
	switch (c.k) {
		case "const":
			return c.v
		case "tenant": {
			const org = c.side === "orders" ? row.o.OrgId : row.c?.OrgId ?? (env.sem.missingJoinColumn === "default" ? "" : null)
			return org === null ? null : org === env.plan.orgId
		}
		case "not":
			return not3(evalCond(env, row, c.c))
		case "and":
			return and3(c.cs.map((x) => evalCond(env, row, x)))
		case "or":
			return or3(c.cs.map((x) => evalCond(env, row, x)))
		case "null": {
			const isNull = evalExpr(env, row, c.e) === null
			return c.op === "isNull" ? isNull : !isNull
		}
		case "cmp": {
			if (env.sem.quotients === "internal" && (hasDivision(c.l) || (c.r.k === "expr" && hasDivision(c.r.e)))) {
				skip("MySQL compares a DECIMAL quotient at nine places, not the four it shows")
			}
			const l = evalExpr(env, row, c.l)
			const r = evalOperand(env, row, c.r)
			if (l === null || r === null) return null
			const d = compare(l, r)
			switch (c.op) {
				case "eq":
					return d === 0
				case "neq":
					return d !== 0
				case "gt":
					return d > 0
				case "gte":
					return d >= 0
				case "lt":
					return d < 0
				case "lte":
					return d <= 0
			}
		}
		case "like": {
			const l = evalExpr(env, row, c.l) as string | null
			if (l === null) return null
			// Case folding beyond ASCII and `_` over multi-byte text differ between the two; not modelled.
			if (/[^\x00-\x7f]/.test(l)) skip("LIKE over non-ASCII text")
			const matched = likeRegex(c.pattern, c.op === "ilike" || env.sem.likeIgnoresCase).test(l)
			return c.op === "notLike" ? !matched : matched
		}
		case "match": {
			let l = evalExpr(env, row, c.l) as string | null
			let needle = evalOperand(env, row, c.needle) as string | null
			if (l === null || needle === null) return null
			if (c.insensitive) {
				// Which characters fold beyond ASCII is the database's choice (docs/expressions.md); not modelled.
				if (/[^\x00-\x7f]/.test(l + needle)) skip("case-insensitive match over non-ASCII text")
				l = l.toLowerCase()
				needle = needle.toLowerCase()
			}
			return c.op === "contains" ? l.includes(needle) : c.op === "startsWith" ? l.startsWith(needle) : l.endsWith(needle)
		}
		case "between": {
			if (env.sem.quotients === "internal" && hasDivision(c.e)) skip("MySQL compares a DECIMAL quotient at nine places, not the four it shows")
			const e = evalExpr(env, row, c.e)
			const lo = evalOperand(env, row, c.lo)
			const hi = evalOperand(env, row, c.hi)
			const inside = and3([e === null || lo === null ? null : compare(e, lo) >= 0, e === null || hi === null ? null : compare(e, hi) <= 0])
			return c.neg ? not3(inside) : inside
		}
		case "in": {
			// An empty list is written `1 = 0` / `1 = 1`: constant, whatever the left side is.
			if (c.values.length === 0) return c.neg
			if (env.sem.quotients === "internal" && hasDivision(c.e)) skip("MySQL compares a DECIMAL quotient at nine places, not the four it shows")
			const e = evalExpr(env, row, c.e)
			if (e === null) return null
			const found = c.values.some((v) => compare(e, v) === 0)
			return c.neg ? !found : found
		}
	}
}

// Queries

const sourceRows = (env: Env, fixture: Fixture): ReadonlyArray<Row> =>
	fixture.orders.flatMap((o): Array<Row> => {
		if (env.plan.join === undefined) return [{ o }]
		const matches = fixture.customers.filter((c) => c.OrgId === o.OrgId && c.Name === o.Customer)
		if (matches.length > 0) return matches.map((c) => ({ o, c }))
		return env.plan.join === "left" ? [{ o }] : []
	})

type OutRow = Record<string, V>

const nullsFirst = (sem: Semantics, dir: "asc" | "desc") => sem.nulls[dir] === "first"

const sortRows = (env: Env, rows: Array<OutRow>, orderBy: ReadonlyArray<readonly [string, "asc" | "desc"]>) =>
	rows.sort((a, b) => {
		for (const [alias, dir] of orderBy) {
			const x = a[alias] ?? null
			const y = b[alias] ?? null
			if (x === null && y === null) continue
			if (x === null || y === null) {
				const first = nullsFirst(env.sem, dir)
				return (x === null) === first ? -1 : 1
			}
			const d = compare(x, y)
			if (d !== 0) return dir === "asc" ? d : -d
		}
		return 0
	})

const page = <A>(rows: ReadonlyArray<A>, shape: { readonly limit?: number | undefined; readonly offset?: number | undefined }): ReadonlyArray<A> => {
	const start = shape.offset ?? 0
	return rows.slice(start, shape.limit === undefined ? undefined : start + shape.limit)
}

const outValue = (e: Expr, v: V): V => (v !== null && isTime(e) ? `@${new Date(v as number).toISOString()}` : v)

const evalAgg = (env: Env, rows: ReadonlyArray<Row>, agg: Agg, global: boolean): V => {
	switch (agg.k) {
		case "count":
			return rows.length
		case "countIf":
			return rows.filter((row) => evalCond(env, row, agg.c) === true).length
		case "orElse":
			return evalAgg(env, rows, agg.agg, global) ?? agg.v
		default: {
			const values = rows.map((row) => evalExpr(env, row, agg.e)).filter((v): v is number => v !== null)
			// avg over no rows is NULL everywhere: ClickHouse's own `nan` is not an answer (see avgOrNull).
			if (values.length === 0) return agg.k !== "avg" && global && env.sem.emptyAggregate === "unmodelled" ? skip("aggregate over no rows") : null
			if ((agg.k === "sum" || agg.k === "avg") && env.sem.quotients === "internal" && hasDivision(agg.e)) skip("MySQL sums DECIMAL quotients at nine places, not the four each shows")
			if (agg.k === "sum") return values.reduce((a, b) => a + b, 0)
			if (agg.k === "avg") return average(env.sem, values)
			return agg.k === "min" ? Math.min(...values) : Math.max(...values)
		}
	}
}

/**
 * The mean as the target shows it: a double, or (`Semantics.avgPlaces`) a DECIMAL
 * rounded half away from zero to that many places, which MySQL's AVG of integers is.
 */
const average = (sem: Semantics, values: ReadonlyArray<number>): number => {
	if (sem.avgPlaces === undefined) return values.reduce((a, b) => a + b, 0) / values.length
	if (!values.every(Number.isInteger)) skip("a DECIMAL AVG of a non-integer")
	const total = values.reduce((a, b) => a + BigInt(b), 0n)
	return decimalNumber({ units: (total * pow10(sem.avgPlaces + 1)) / BigInt(values.length), frac: sem.avgPlaces + 1, scale: sem.avgPlaces })
}

export interface ModelResult {
	readonly rows: ReadonlyArray<OutRow>
	/** Whether the plan fixes row order, so rows compare as a list rather than a multiset. */
	readonly ordered: boolean
	/** The orgs of every source row that reached the result: the tenant oracle's evidence. */
	readonly orgs: ReadonlySet<string>
}

/** Every arithmetic node in the plan: plans are plain data, so a walk reaches all of them. */
const ariths = (value: unknown): Array<Expr> => {
	if (Array.isArray(value)) return value.flatMap(ariths)
	if (value === null || typeof value !== "object") return []
	const own = (value as Expr).k === "arith" ? [value as Expr] : []
	return [...own, ...Object.values(value).flatMap(ariths)]
}

/** Constant folding is independent of relation cardinality, including an empty join. */
const constant = (expr: Expr): boolean => {
	switch (expr.k) {
		case "num":
		case "str": return true
		case "arith": return constant(expr.l) && (typeof expr.r === "number" || constant(expr.r))
		case "coalesce": return constant(expr.e) && constant(expr.fallback)
		default: return false
	}
}

/**
 * The number a constant arithmetic expression folds to, as the SQL text parses
 * it (see {@link asParsed}), or `undefined` when it reads a column or divides
 * by zero. `/` is float division, as on ClickHouse.
 */
export const foldConstant = (e: Expr | number): number | undefined => {
	if (typeof e === "number") return e
	if (e.k === "num") return e.v
	if (e.k !== "arith") return undefined
	const p = parsed.has(e) ? e : asParsed(e)
	if (p.k !== "arith") return foldConstant(p)
	const l = foldConstant(p.l)
	const r = foldConstant(p.r)
	if (l === undefined || r === undefined) return undefined
	switch (p.op) {
		case "add": return l + r
		case "sub": return l - r
		case "mul": return l * r
		case "div": return r === 0 ? undefined : l / r
		case "mod": return r === 0 ? undefined : l % r
	}
}

/** A selected expression's value: a DECIMAL at the UNION's scale where that is wider than its own. */
const selected = (env: Env, row: Row, alias: string, e: Expr): V => {
	const scale = env.scales?.get(alias)
	if (scale === undefined || e.k !== "arith" || env.sem.integerDivision !== "decimal") return evalExpr(env, row, e)
	const d = evalDecimal(env, row, e)
	return d === null ? null : decimalNumber({ ...d, scale: Math.max(d.scale, scale) })
}

export const evaluate = (plan: Plan, sem: Semantics, fixture: Fixture = coreFixture, scales?: ReadonlyMap<string, number>): ModelResult => {
	const env: Env = { sem, plan, joined: plan.join !== undefined, scales }
	// A database may evaluate any expression on any row — or fold a constant one at plan time — before
	// filtering decides it was not needed. So a division by zero anywhere is a division by zero.
	const all = ariths(plan)
	// A constant expression never reads this row. Reuse a real fixture row so the evaluator
	// can check folded subexpressions even when the input fixture or its inner join is empty.
	const constantRow: Row = { o: coreFixture.orders[0]! }
	// Check the chains as the SQL parses them, not as the plan nests them: `Id + 1 % 0` holds the
	// constant `1 % 0` although no plan node is constant. ClickHouse also runs `%` on an empty
	// block, so `Id % 0` fails over no rows; a constant zero divisor is refused on any data.
	for (const e of all.flatMap((e) => ariths(e.k === "arith" ? asParsed(e) : e))) {
		if (constant(e)) evalExpr(env, constantRow, e)
		if (e.k === "arith" && (e.op === "div" || e.op === "mod") && foldConstant(e.r) === 0) skip("division by zero")
	}
	for (const row of sourceRows(env, fixture)) for (const e of all) evalExpr(env, row, e)
	// A filter pushed below the join reads every order, even one an inner join would drop.
	if (plan.join !== undefined) for (const o of fixture.orders) for (const e of all) evalExpr(env, { o }, e)
	const filtered = sourceRows(env, fixture).filter((row) => and3(plan.where.map((c) => evalCond(env, row, c))) === true)
	const orgs = new Set(filtered.flatMap((row) => [row.o.OrgId, ...(row.c ? [row.c.OrgId] : [])]))
	const shape = plan.shape

	let rows: Array<OutRow>
	if (shape.k === "rows") {
		rows = filtered.map((row) => Object.fromEntries(shape.select.map(([alias, e]) => [alias, outValue(e, selected(env, row, alias, e))])))
		if (shape.distinct) {
			const seen = new Set<string>()
			rows = rows.filter((row) => {
				const key = JSON.stringify(row)
				return seen.has(key) ? false : (seen.add(key), true)
			})
		}
	} else {
		const groups = new Map<string, Array<Row>>()
		if (shape.keys.length === 0) groups.set("", [...filtered])
		for (const row of shape.keys.length === 0 ? [] : filtered) {
			const key = JSON.stringify(shape.keys.map(([, e]) => evalExpr(env, row, e)))
			groups.set(key, [...(groups.get(key) ?? []), row])
		}
		rows = [...groups.values()]
			.filter((group) =>
				shape.having.every((h) => {
					const v = evalAgg(env, group, h.agg, false)
					return v !== null && evalCond(env, group[0]!, { k: "cmp", op: h.op, l: { k: "num", v: v as number }, r: { k: "value", v: h.v } }) === true
				}),
			)
			.map((group) => ({
				...Object.fromEntries(shape.keys.map(([alias, e]) => [alias, outValue(e, evalExpr(env, group[0]!, e))])),
				...Object.fromEntries(shape.aggs.map(([alias, agg]) => [alias, evalAgg(env, group, agg, shape.keys.length === 0)])),
			}))
	}

	const uniqueKeys = shape.k === "rows" ? (plan.join === undefined ? ["id"] : shape.select.map(([alias]) => alias)) : shape.keys.map(([alias]) => alias)
	const total = uniqueKeys.length > 0 && uniqueKeys.every((key) => shape.orderBy.some(([alias]) => alias === key))
	sortRows(env, rows, shape.orderBy)
	return { rows: page(rows, shape), ordered: total && !plan.wrap, orgs }
}

/**
 * A union: each branch's rows (its own ORDER BY and LIMIT applied first),
 * concatenated, then the union's ORDER BY, LIMIT and OFFSET. Rows compare as
 * a list only when the union orders by every alias.
 */
export const evaluateUnion = (plan: UnionPlan, sem: Semantics, fixture: Fixture = coreFixture): ModelResult => {
	const scales = sem.unionDecimals === undefined ? undefined : unionScales(plan)
	// A branch the server computes as a derived table before the union keeps the scale it has alone.
	const scalesOf = (branch: Plan): ReadonlyMap<string, number> | undefined => {
		if (scales === undefined || branch.shape.k !== "rows") return scales
		const { select, distinct, limit, offset } = branch.shape
		if (sem.unionDecimals === "materialized") return distinct || limit !== undefined || offset !== undefined ? undefined : scales
		// MySQL computes a DISTINCT branch first too, but a constant it has already folded keeps its digits.
		// So does every value of a fixture with one order: a table of one row is read at plan time.
		return distinct && fixture.orders.length > 1 ? new Map(select.filter(([, e]) => constant(e)).map(([alias]) => [alias, scales.get(alias)!])) : scales
	}
	const parts = plan.branches.map((branch) => evaluate(branch, sem, fixture, scalesOf(branch)))
	const rows = parts.flatMap((part) => [...part.rows])
	const first = plan.branches[0]!
	const aliases = first.shape.k === "rows" ? first.shape.select.map(([alias]) => alias) : []
	sortRows({ sem, plan: first, joined: false }, rows, plan.orderBy)
	const total = plan.orderBy.length > 0 && aliases.every((alias) => plan.orderBy.some(([key]) => key === alias))
	return { rows: page(rows, plan), ordered: total, orgs: new Set(parts.flatMap((part) => [...part.orgs])) }
}
