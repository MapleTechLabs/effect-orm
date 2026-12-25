// Relational reads: relations declared over tables, and `findMany` with a
// nested `with`, as Drizzle's relational queries and Prisma's `include`.
//
// Each level of `with` is one ordinary builder query, `WHERE <key> IN (...)`
// over the keys the level above returned. So every level compiles, decodes and
// derives its tenant scope the way any other query does, and `run` checks it.
// See design/relations.md for why this and not JSON aggregation.

import { Effect, Option, Semaphore } from "effect"
import { compileCH, type CompiledQueryDecodeError } from "../ch/compile"
import { QueryBuilderDefect, QueryBuilderError } from "../ch/errors"
import { and, lit, makeCond, makeExpr, not, type Condition, type Expr, type ParamsIn } from "../ch/expr"
import { builtins } from "../ch/functions/builtin"
import { from, type ColumnAccessor, type CHQuery } from "../ch/query"
import { exists, subqueryExpr } from "../ch/subquery"
import type { SelectRowOf, Table } from "../ch/table"
import { markCorrelatedTenant, tenantColumnOf } from "../ch/tenant"
import { custom, type ColumnDefs, type InferTS } from "../ch/types"
import { PgNumber } from "../pg/types"
import { fail } from "../ch/failure"
import { known, raw } from "../sql/sql-fragment"
import { Database, TransactionOpen, type DatabaseApi } from "./database"
import type { DatabaseError } from "./errors"
import { chunks, keyBatches, keyIn } from "./key-list"

type AnyTable = Table<string, any, any, any>

/** The tables a relation schema covers, by the key relations use to name them. */
export type RelationTables = Record<string, AnyTable>

type ColumnsOf<T> = T extends Table<any, infer Cols, any, any> ? Cols : never

/**
 * Columns a relation can join on: their decoded value is a string, number or
 * bigint, which the loader matches by value. A `DateTime` or bytes column is
 * not a key.
 */
export type KeyColumn<T> = {
	[K in keyof ColumnsOf<T>]: NonNullable<InferTS<ColumnsOf<T>[K]>> extends string | number | bigint ? K : never
}[keyof ColumnsOf<T>] &
	string

/**
 * A relation from one table to another: rows of `target` whose `to` column
 * equals this row's `from` column. When both tables declare a tenant column,
 * the tenants must be equal too, unless the relation is `crossTenant`. `"one"`
 * loads the first such row or `null`, `"many"` loads all of them.
 */
export interface Relation<
	Kind extends "one" | "many" = "one" | "many",
	Target extends string = string,
	From extends string = string,
	To extends string = string,
> {
	readonly _tag: "Relation"
	readonly kind: Kind
	readonly target: Target
	readonly from: From
	readonly to: To
	/**
	 * `false`: only rows in this row's own tenant match. `true`: rows in any
	 * tenant do. Left out, a `findMany` level whose parent rows carry several
	 * tenants matches on the key alone and logs a warning once it relates rows of
	 * two tenants; the next major version reads it as `false`.
	 */
	readonly crossTenant?: boolean
}

/** What the `defineRelations` callback gets: `r.one` and `r.many`, checked against the tables. */
export interface RelationBuilder<Tables extends RelationTables> {
	readonly one: <const Target extends keyof Tables & string, const From extends string, const To extends KeyColumn<Tables[Target]>>(
		target: Target,
		on: { readonly from: From; readonly to: To; readonly crossTenant?: boolean },
	) => Relation<"one", Target, From, To>
	readonly many: <const Target extends keyof Tables & string, const From extends string, const To extends KeyColumn<Tables[Target]>>(
		target: Target,
		on: { readonly from: From; readonly to: To; readonly crossTenant?: boolean },
	) => Relation<"many", Target, From, To>
}

/**
 * The relations of each table, by relation name. `from` must be a key column
 * of the source table, and a relation name must not be one of its columns: the
 * loaded rows carry both.
 */
export type RelationsConfig<Tables extends RelationTables> = {
	readonly [S in keyof Tables]?: { readonly [name: string]: Relation<"one" | "many", keyof Tables & string, KeyColumn<Tables[S]>> } & {
		readonly [C in keyof ColumnsOf<Tables[S]>]?: never
	}
}

type RelationsOf<R, K> = K extends keyof R ? NonNullable<R[K]> : {}

/** One table of a relation schema, as `findMany` takes it: `schema.users`. */
export interface RelationalTable<Tables extends RelationTables, R, K extends keyof Tables & string> {
	readonly _tag: "RelationalTable"
	readonly key: K
	readonly table: Tables[K]
	/** @internal */
	readonly tables: Tables
	/** @internal */
	readonly relations: R
}

/** What `defineRelations` returns: one `RelationalTable` per table key. */
export type RelationalSchema<Tables extends RelationTables, R> = {
	readonly [K in keyof Tables & string]: RelationalTable<Tables, R, K>
}

/**
 * Relations over a set of tables, Drizzle's `defineRelations`. Relations name
 * their target by its key in `tables`, so two tables can point at each other
 * and a table at itself.
 *
 * ```ts
 * const schema = Db.defineRelations({ users: Users, posts: Posts }, (r) => ({
 *   users: { posts: r.many("posts", { from: "id", to: "authorId" }) },
 *   posts: { author: r.one("users", { from: "authorId", to: "id" }) },
 * }))
 * ```
 */
export const defineRelations = <const Tables extends RelationTables, const R extends RelationsConfig<Tables>>(
	tables: Tables,
	build: (r: RelationBuilder<Tables>) => R,
): RelationalSchema<Tables, R> => {
	const relation =
		(kind: "one" | "many") =>
		(target: string, on: { readonly from: string; readonly to: string; readonly crossTenant?: boolean }): Relation => ({
			_tag: "Relation",
			kind,
			target,
			from: on.from,
			to: on.to,
			...(on.crossTenant === undefined ? {} : { crossTenant: on.crossTenant }),
		})
	const relations = build({ one: relation("one"), many: relation("many") } as unknown as RelationBuilder<Tables>)
	return Object.fromEntries(
		Object.keys(tables).map((key) => [key, { _tag: "RelationalTable", key, table: tables[key], tables, relations }]),
	) as unknown as RelationalSchema<Tables, R>
}

// Relation filters and counts
//
// `some`, `none` and `every` are correlated `EXISTS` / `NOT EXISTS` conditions,
// and `count` is a correlated `count(*)` subquery. The subquery reads the target
// table under its own alias, matches `<to> = <outer from>`, and, when both
// tables declare a tenant column, `<tenant> = <outer tenant>`. That last
// equality is what keeps the subquery inside the outer query's tenant: the
// compiler gives the subquery the outer column's binding (see `tenant.ts`).

type TargetOf<R, K, N> = N extends keyof RelationsOf<R, K>
	? RelationsOf<R, K>[N] extends Relation<any, infer T extends string>
		? T
		: never
	: never

/** The conditions a relation filter adds to its subquery. */
export type RelationWhere<Tables extends RelationTables, R, K extends keyof Tables & string> = (
	$: ColumnAccessor<ColumnsOf<Tables[K]>>,
	r: Related<Tables, R, K>,
) => ReadonlyArray<Condition | undefined>

type Conditions = ReadonlyArray<Condition | undefined>

/** The filters and the count of one relation, built on the outer query's `$`. */
export interface RelationFilter<Tables extends RelationTables, R, K extends keyof Tables & string> {
	/** At least one related row matches: `EXISTS (…)`. With no `where`, any related row. */
	readonly some: <const C extends Conditions = []>(
		where?: ($: ColumnAccessor<ColumnsOf<Tables[K]>>, r: Related<Tables, R, K>) => C,
	) => Condition<ParamsIn<C[number]>>
	/** No related row matches: `NOT EXISTS (…)`. With no `where`, no related row at all. */
	readonly none: <const C extends Conditions = []>(
		where?: ($: ColumnAccessor<ColumnsOf<Tables[K]>>, r: Related<Tables, R, K>) => C,
	) => Condition<ParamsIn<C[number]>>
	/** Every related row matches: `NOT EXISTS (… AND NOT (where))`. True when there is none. */
	readonly every: <const C extends Conditions>(
		where: ($: ColumnAccessor<ColumnsOf<Tables[K]>>, r: Related<Tables, R, K>) => C,
	) => Condition<ParamsIn<C[number]>>
	/** The number of related rows that match, as a correlated `count(*)` subquery. */
	readonly count: <const C extends Conditions = []>(
		where?: ($: ColumnAccessor<ColumnsOf<Tables[K]>>, r: Related<Tables, R, K>) => C,
	) => Expr<number, ParamsIn<C[number]>>
}

/** What `related` returns: one `RelationFilter` per relation of the table. */
export type Related<Tables extends RelationTables, R, K extends keyof Tables & string> = {
	readonly [N in keyof RelationsOf<R, K> & string]: RelationFilter<Tables, R, TargetOf<R, K, N> & keyof Tables & string>
}

/** Whether a row's related rows must be in its own tenant. */
const sharesTenant = (parent: AnyTable, target: AnyTable, relation: Relation): boolean =>
	relation.crossTenant !== true && parent.tenantColumn !== undefined && target.tenantColumn !== undefined

const aggregate = builtins("portable", "aggregate")
/** `count(*)` is the same in every dialect; a driver sends it as a number, a string or a bigint. */
const countType = custom("Int64", PgNumber)
const countAll = (): Expr<number> => makeExpr(aggregate.lazy(() => "count(*)", "count"), countType.schema)
const always = (): Condition => makeCond(raw("1 = 1"))

/**
 * The filters of a relation on an accessor whose columns are not qualified, as
 * an update's or a delete's. The correlation would name an inner column, so
 * each filter fails the compile instead.
 */
const unqualified = (key: string, name: string): RelationFilter<any, any, any> => {
	const failure = (placeholder: string) =>
		known(() =>
			fail(
				new QueryBuilderDefect({
					message: `related(${key}).${name}: $ must be the accessor of a select over ${key}; an update or delete has no alias to correlate on`,
				}),
				placeholder,
			),
		)
	const condition = () => makeCond(failure("FALSE"))
	return { some: condition, none: condition, every: condition, count: () => makeExpr(failure("0"), countType.schema) as any }
}

const relatedOf = (
	tables: RelationTables,
	relations: Record<string, Record<string, Relation> | undefined>,
	key: string,
	$: any,
): Record<string, RelationFilter<any, any, any>> =>
	Object.fromEntries(
		Object.entries(relations[key] ?? {}).map(([name, relation]) => {
			const parent = tables[key]!
			const target = tables[relation.target]!
			const outerFrom = $[relation.from]
			// `$` is qualified (`alias.column`): the subquery's alias extends it, so
			// it never hides the outer source, even for a table related to itself.
			const outerName: string = outerFrom.columnName
			if (!outerName.endsWith(`.${relation.from}`)) return [name, unqualified(key, name)]
			const alias = `${outerName.slice(0, outerName.length - relation.from.length - 1)}__${name}`
			const outerTenant = sharesTenant(parent, target, relation) ? $[parent.tenantColumn!] : undefined
			const outerTenantColumn = outerTenant === undefined ? undefined : tenantColumnOf(outerTenant)
			const inner = (
				where: (($: any, r: any) => ReadonlyArray<Condition | undefined>) | undefined,
				select: () => Record<string, Expr<any>>,
				negate = false,
			): CHQuery<any, any, any, any> => {
				const query = from(target as Table<string, ColumnDefs>, alias)
					.select(select as any)
					.where((c: any) => {
						const conditions = where?.(c, relatedOf(tables, relations, relation.target, c)) ?? []
						const own = negate ? [not(and(...conditions) ?? always())] : conditions
						return [
							c[relation.to].eq(outerFrom),
							outerTenant === undefined ? undefined : c[target.tenantColumn!].eq(outerTenant),
							...own,
						]
					})
				return outerTenantColumn === undefined ? query : markCorrelatedTenant(query, outerTenantColumn)
			}
			const one = () => ({ one: lit(1) })
			const filter: RelationFilter<any, any, any> = {
				some: (where?: any) => exists(inner(where, one) as any),
				none: (where?: any) => not(exists(inner(where, one) as any)),
				every: (where: any) => not(exists(inner(where, one, true) as any)),
				count: (where?: any) =>
					subqueryExpr(inner(where, () => ({ n: countAll() })) as any, countType, (sql) => `coalesce((${sql}), 0)`) as any,
			}
			return [name, filter]
		}),
	)

/**
 * The relation filters and counts of a table, on the `$` of a builder query
 * over that table:
 *
 * ```ts
 * PG.from(Users)
 *   .select(($) => ({ id: $.id, posts: Db.related(schema.users, $).posts.count() }))
 *   .where(($) => [Db.related(schema.users, $).posts.some(($) => [$.published.eq(true)])])
 * ```
 *
 * `findMany`'s `where` gets the same object as its second argument.
 */
export const related = <Tables extends RelationTables, R, K extends keyof Tables & string>(
	table: RelationalTable<Tables, R, K>,
	$: ColumnAccessor<ColumnsOf<Tables[K]>>,
): Related<Tables, R, K> => relatedOf(table.tables, table.relations as any, table.key, $) as unknown as Related<Tables, R, K>

/** Options for one nested level of `with`. */
export interface RelationOptions<Tables extends RelationTables, R, K extends keyof Tables & string> {
	/**
	 * More conditions on this level, ANDed with the relation's key match. The
	 * second argument holds the relation filters of this level's table.
	 */
	readonly where?: RelationWhere<Tables, R, K>
	/** The order of this level's rows, within each parent. */
	readonly orderBy?: ($: ColumnAccessor<ColumnsOf<Tables[K]>>) => ReadonlyArray<readonly [Expr<any>, "asc" | "desc"]>
	/** Relations to load under each row of this level. */
	readonly with?: WithOf<Tables, R, K>
	/** Relations to count under each row of this level, Prisma's `_count`. */
	readonly _count?: CountOf<Tables, R, K>
}

/** `with`: each relation to load, as `true` or with its own options. */
export type WithOf<Tables extends RelationTables, R, K extends keyof Tables & string> = {
	readonly [N in keyof RelationsOf<R, K>]?:
		| true
		| (RelationsOf<R, K>[N] extends Relation<any, infer T extends keyof Tables & string> ? RelationOptions<Tables, R, T> : never)
}

/** `_count`: each `many` relation to count, as `true` or with a `where`. A `one` relation is refused. */
export type CountOf<Tables extends RelationTables, R, K extends keyof Tables & string> = {
	readonly [N in keyof RelationsOf<R, K>]?: RelationsOf<R, K>[N] extends Relation<"many", infer T extends keyof Tables & string>
		? true | { readonly where?: RelationWhere<Tables, R, T> }
		: never
}

/** Options for `findMany`: the top level also takes `limit`, `offset` and `crossTenant`. */
export interface FindManyOptions<Tables extends RelationTables, R, K extends keyof Tables & string>
	extends RelationOptions<Tables, R, K> {
	readonly limit?: number
	readonly offset?: number
	/** Declare every level `.crossTenant()`; see docs/tenant-scoping.md. */
	readonly crossTenant?: boolean
}

type WithIn<O> = O extends { readonly with?: infer W } ? (W extends object ? W : {}) : {}
type CountIn<O> = O extends { readonly _count?: infer C } ? (C extends object ? C : {}) : {}

type Simplify<A> = { readonly [K in keyof A]: A[K] } & {}

/**
 * A row `findMany` returns: every column of the table, plus each relation
 * `with` asked for, plus `_count` when the level counts relations.
 */
export type FindManyRow<Tables extends RelationTables, R, K extends keyof Tables & string, W, C = {}> = Simplify<
	SelectRowOf<Tables[K]> & {
		readonly [N in keyof W & keyof RelationsOf<R, K> as W[N] extends undefined ? never : N]: RelationsOf<R, K>[N] extends Relation<
			infer Kind,
			infer T extends keyof Tables & string
		>
			? Kind extends "many"
				? ReadonlyArray<FindManyRow<Tables, R, T, WithIn<W[N]>, CountIn<W[N]>>>
				: FindManyRow<Tables, R, T, WithIn<W[N]>, CountIn<W[N]>> | null
			: never
	} & ([keyof C] extends [never]
			? {}
			: { readonly _count: { readonly [N in keyof C as C[N] extends undefined ? never : N]: number } })
>

type FindError = DatabaseError | QueryBuilderError | CompiledQueryDecodeError
type Row = Record<string, unknown>
type LevelWhere = ($: any, r: any) => ReadonlyArray<Condition | undefined>
interface Level {
	readonly where?: LevelWhere
	readonly orderBy?: ($: any) => ReadonlyArray<readonly [Expr<any>, "asc" | "desc"]>
	readonly with?: Record<string, true | Level | undefined>
	readonly _count?: Record<string, true | { readonly where?: LevelWhere } | undefined>
	readonly limit?: number
	readonly offset?: number
}
type Relations = Record<string, Record<string, Relation> | undefined>

const distinct = (values: ReadonlyArray<unknown>): Array<unknown> => [
	...new Set(values.filter((value) => value !== null && value !== undefined)),
]

const levelQuery = (
	tables: RelationTables,
	relations: Relations,
	key: string,
	level: Level,
	match: ($: any) => ReadonlyArray<Condition | undefined>,
	crossTenant: boolean,
): CHQuery<any, any, any, any> => {
	let query: CHQuery<any, any, any, any> = from(tables[key] as Table<string, ColumnDefs>)
		.select()
		.where(($: any) => [...match($), ...(level.where?.($, relatedOf(tables, relations, key, $)) ?? [])])
	if (level.orderBy !== undefined) query = query.orderBy(level.orderBy as any)
	if (level.limit !== undefined) query = query.limit(level.limit)
	if (level.offset !== undefined) query = query.offset(level.offset)
	return crossTenant ? query.crossTenant() : query
}

/** The keys of some parent rows, and the tenants of those rows where the relation compares them. */
interface Match {
	readonly keys: ReadonlyArray<unknown>
	readonly tenants: ReadonlyArray<unknown> | undefined
}

/**
 * The conditions of a nested level, `<to> IN (<keys>)`. The child level keeps
 * the tenant its parents were read for: when the parent rows all carry one
 * tenant, the child query pins its own tenant column to it, so its scope is
 * proved like any other query's.
 */
const matchIn =
	(target: AnyTable, relation: Relation, { keys, tenants }: Match) =>
	($: any): ReadonlyArray<Condition | undefined> => [
		keyIn($[relation.to], keys),
		tenants === undefined
			? undefined
			: tenants.length === 1
				? $[target.tenantColumn!].eq(tenants[0])
				: $[target.tenantColumn!].in_(...tenants),
	]

/** Rows read for a level, and `group`, which hands `values`, one for each of them, to the parent row it belongs to. */
interface Matched<A> {
	readonly found: ReadonlyArray<A>
	readonly group: <B>(values: ReadonlyArray<B>) => (row: Row) => ReadonlyArray<B>
}

/** A whole number past 2^53. Two database values can round to it, so it does not say which row it came from. */
const isRounded = (value: unknown): boolean => typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value)

// The whole type name, in ClickHouse's wrappers or not: a domain `realm_id` is no float.
const FLOAT_TYPE = /^(?:(?:LowCardinality|Nullable)\(|SimpleAggregateFunction\(\w+, *)*(?:B?Float(?:16|32|64)|float[48]?|real|double(?: precision)?)(?:\(\d+(?:, *\d+)?\))?(?: unsigned)?\)*$/i

/** A float column holds just what JavaScript does, so 1e20 in it is not rounded. */
const isFloat = (table: AnyTable, column: string): boolean => FLOAT_TYPE.test((table.columns as ColumnDefs)[column]?.sql ?? "")

/** The relations already warned about, so a busy query logs once. */
const warned = new WeakSet<Relation>()

/** A tenant as it is compared here: a whole number is one value, whether its column reads it as a number or a bigint. */
const tenantKey = (tenant: unknown): unknown => {
	const number = typeof tenant === "bigint" ? Number(tenant) : undefined
	return Number.isSafeInteger(number) ? number : tenant
}

/**
 * Tenants with the same spelling may be equal to the database, as in a
 * case-insensitive collation. `undefined` for one that may equal others in ways
 * not known here: a collation can take `ß` for `s` or for `ss`.
 */
const spellingOf = (tenant: unknown): unknown => {
	if (typeof tenant === "string") return /^[ -~]*$/.test(tenant) ? tenant.trimEnd().toLowerCase() : undefined
	return typeof tenant === "object" ? undefined : tenant
}

/**
 * Read the rows related to `rows`. Two tenants may use the same key, so when
 * the parents carry several, each row read is matched on tenant and key. Where
 * the database could call two tenants equal that JavaScript tells apart, a
 * statement for one tenant says which rows are its own.
 */
const readRelated = <A extends Row>(
	db: DatabaseApi,
	parent: AnyTable,
	target: AnyTable,
	relation: Relation,
	rows: ReadonlyArray<Row>,
	columns: { readonly key: string; readonly tenant: string },
	queryFor: (match: Match) => CHQuery<any, any, any, any>,
): Effect.Effect<Matched<A>, FindError> =>
	Effect.gen(function* () {
		const compared = sharesTenant(parent, target, relation)
		const tenantsOfParents = new Set(compared ? rows.map((row) => tenantKey(row[parent.tenantColumn!] ?? null)) : [])
		// A parent of no tenant has always been matched on its key.
		const onKeyAlone = relation.crossTenant === undefined && (tenantsOfParents.size > 1 || tenantsOfParents.has(null))
		const shares = compared && !onKeyAlone
		// As before `crossTenant`: parents of one tenant and of none are read for that one tenant.
		const oneTenant = onKeyAlone ? distinct(rows.map((row) => row[parent.tenantColumn!])) : []
		for (const column of compared ? [relation.from, parent.tenantColumn!] : [relation.from]) {
			if (!isFloat(parent, column) && rows.some((row) => isRounded(row[column]))) {
				return yield* new QueryBuilderError({
					code: "InvalidArguments",
					message: `findMany: "${column}" of ${parent.name} holds a whole number past 2^53, which a JavaScript number rounds, so related rows could be another row's. Declare the column with a type that decodes to a bigint`,
				})
			}
		}
		const tenantOf = (row: Row) => (shares ? tenantKey(row[parent.tenantColumn!] ?? null) : undefined)
		const found: Array<A> = []
		const owners: Array<unknown> = []
		const add = (row: A, tenant: unknown) => void (found.push(row), owners.push(tenant))
		// NULL equals no tenant, so a parent without one has no related rows.
		const byTenant = new Map<unknown, Array<Row>>()
		for (const row of rows) {
			const tenant = tenantOf(row)
			if (tenant === null || row[relation.from] == null) continue
			const own = byTenant.get(tenant)
			if (own === undefined) byTenant.set(tenant, [row])
			else own.push(row)
		}
		const read = (tenants: ReadonlyArray<unknown>) =>
			runBatched<A>(db, distinct(tenants.flatMap((tenant) => byTenant.get(tenant)!.map((row) => row[relation.from]))), (keys) =>
				queryFor({ keys, tenants: shares ? tenants.map((tenant) => byTenant.get(tenant)![0]![parent.tenantColumn!]) : oneTenant.length === 1 ? oneTenant : undefined }),
			)
		const readAlone = Effect.fnUntraced(function* (tenant: unknown) {
			for (const row of yield* read([tenant])) add(row, tenant)
		})
		const bySpelling = new Map<unknown, Array<unknown>>()
		const alone: Array<unknown> = []
		for (const tenant of byTenant.keys()) {
			const spelling = shares ? spellingOf(tenant) : "all"
			const same = bySpelling.get(spelling)
			if (shares && spelling === undefined) alone.push(tenant)
			else if (same === undefined) bySpelling.set(spelling, [tenant])
			else same.push(tenant)
		}
		const together: Array<unknown> = []
		for (const same of bySpelling.values()) (same.length === 1 ? together : alone).push(...same)
		if (together.length === 1) alone.push(together.pop())
		if (together.length > 0) {
			// Half of the values a statement can bind are for tenants, the rest for keys.
			const limit = db.dialect.params._tag === "bind" ? db.dialect.params.maxParameters : undefined
			let size = MAX_KEYS
			if (limit !== undefined) {
				const first = byTenant.get(together[0])![0]!
				const one = queryFor({ keys: [first[relation.from]], tenants: [first[parent.tenantColumn!]] })
				const { parameters } = yield* compileCH(one as any, undefined, { dialect: db.dialect })
				size = Math.max(1, Math.floor((limit - (parameters.length - 2)) / 2))
			}
			for (const part of chunks(together, size)) {
				const children = yield* read(part)
				const own = new Set(part)
				const unclear = new Set<unknown>()
				for (const row of part.length === 1 ? [] : children) {
					const tenant = tenantKey(row[columns.tenant])
					if (own.has(tenant)) continue
					const like = bySpelling.get(spellingOf(tenant))?.[0]
					for (const each of own.has(like) ? [like] : part) unclear.add(each)
				}
				for (const row of children) {
					const tenant = part.length === 1 ? part[0] : tenantKey(row[columns.tenant])
					if (own.has(tenant) && !unclear.has(tenant)) add(row, tenant)
				}
				for (const tenant of unclear) yield* readAlone(tenant)
			}
		}
		for (const tenant of alone) yield* readAlone(tenant)
		if (onKeyAlone && !warned.has(relation)) {
			const tenantsOf = new Map<unknown, Set<unknown>>()
			for (const row of rows) {
				const tenants = tenantsOf.get(row[relation.from])
				const tenant = tenantKey(row[parent.tenantColumn!] ?? null)
				if (tenants === undefined) tenantsOf.set(row[relation.from], new Set([tenant]))
				else tenants.add(tenant)
			}
			const mixes = found.some((row) => {
				const tenants = tenantsOf.get(row[columns.key])
				if (tenants === undefined) return false
				// A count carries no tenant: it mixes when two tenants share its key.
				return tenants.size > 1 || (columns.tenant in row && !tenants.has(tenantKey(row[columns.tenant])))
			})
			if (mixes) {
				warned.add(relation)
				yield* Effect.logWarning(
					`findMany: a relation from ${parent.name}.${relation.from} to ${target.name}.${relation.to} related rows of two tenants. Set crossTenant: false on the relation to keep each row to its own tenant, or crossTenant: true if this is meant`,
				)
			}
		}
		const group = <B>(values: ReadonlyArray<B>) => {
			const groups = new Map<unknown, Map<unknown, Array<B>>>()
			found.forEach((row, index) => {
				let byKey = groups.get(owners[index])
				if (byKey === undefined) groups.set(owners[index], (byKey = new Map()))
				const own = byKey.get(row[columns.key])
				if (own === undefined) byKey.set(row[columns.key], [values[index]!])
				else own.push(values[index]!)
			})
			return (row: Row): ReadonlyArray<B> => groups.get(tenantOf(row))?.get(row[relation.from]) ?? []
		}
		return { found, group }
	})

/**
 * The most keys in one statement of a dialect without a bound-value limit. The
 * keys are passed as arguments (`in_(...keys)`), and a call with some 100,000
 * of them overflows the stack.
 */
const MAX_KEYS = 50_000

/**
 * Run `queryFor` over `keys`, split so each statement fits the dialect's
 * bound-value limit (D1: 100) next to the level's other bindings. Each key
 * lands in one batch, so the rows of one parent and their order are kept.
 */
const runBatched = <A>(
	db: DatabaseApi,
	keys: ReadonlyArray<unknown>,
	queryFor: (batch: ReadonlyArray<unknown>) => CHQuery<any, any, any, any>,
): Effect.Effect<ReadonlyArray<A>, FindError> =>
	Effect.gen(function* () {
		const limit = db.dialect.params._tag === "bind" ? db.dialect.params.maxParameters : undefined
		let batches: ReadonlyArray<ReadonlyArray<unknown>> = limit === undefined ? chunks(keys, MAX_KEYS) : [keys]
		if (limit !== undefined && keys.length > 1) {
			const one = yield* compileCH(queryFor(keys.slice(0, 1)) as any, undefined, { dialect: db.dialect })
			const size = Math.max(1, limit - (one.parameters.length - 1))
			const compile = (batch: ReadonlyArray<unknown>) => compileCH(queryFor(batch) as any, undefined, { dialect: db.dialect })
			if (keys.length > size) batches = (yield* keyBatches(db.dialect, keys, size, compile)) ?? chunks(keys, size)
		}
		const out: Array<A> = []
		for (const batch of batches) {
			// One at a time: `push(...rows)` overflows the stack on a large result.
			for (const row of (yield* db.run(queryFor(batch) as never)) as ReadonlyArray<A>) out.push(row)
		}
		return out
	})

const relationOf = (relations: Relations, key: string, name: string): Effect.Effect<Relation> => {
	const relation = relations[key]?.[name]
	return relation === undefined ? Effect.die(new Error(`findMany: ${key} has no relation named ${name}`)) : Effect.succeed(relation)
}

/**
 * How many statements all the `findMany` calls on one database may have running
 * beyond one each. They are what loads relations at the same time.
 */
const EXTRA_STATEMENTS = 4

const extraStatements = new WeakMap<DatabaseApi, Semaphore.Semaphore>()

/**
 * Run `loads` one after another, and at the same time as far as `db` has extra
 * statements free. It never waits for one: with none free the loads run in turn,
 * so many `findMany` calls at once do not fill the pool's queue and hold up every
 * other query.
 */
const runLoads = <E, R>(db: DatabaseApi, inTransaction: boolean, loads: ReadonlyArray<Effect.Effect<void, E, R>>): Effect.Effect<void, E, R> => {
	const left = loads[Symbol.iterator]()
	// The workers share one iterator, so each load runs once.
	const worker = Effect.gen(function* () {
		for (let next = left.next(); !next.done; next = left.next()) yield* next.value
	})
	// A transaction has one connection, which takes one statement at a time.
	if (inTransaction || loads.length < 2) return worker
	let extra = extraStatements.get(db)
	if (extra === undefined) extraStatements.set(db, (extra = Semaphore.makeUnsafe(EXTRA_STATEMENTS)))
	const helpers = Array.from({ length: Math.min(loads.length - 1, EXTRA_STATEMENTS) }, () => extra.withPermitsIfAvailable(1)(worker))
	return Effect.all([worker, ...helpers], { concurrency: "unbounded", discard: true })
}

/**
 * Load the relations `level.with` asks for under `rows` of `table`: one query
 * per relation, then the next level under its rows. Count the relations
 * `level._count` asks for: one grouped query per relation. None of them reads
 * another's rows, so `runLoads` may run them at the same time.
 */
const attach = (
	tables: RelationTables,
	relations: Relations,
	key: string,
	rows: ReadonlyArray<Row>,
	level: Level,
	crossTenant: boolean,
): Effect.Effect<ReadonlyArray<Row>, FindError, Database> =>
	Effect.gen(function* () {
		const names = Object.entries(level.with ?? {}).filter(([, spec]) => spec !== undefined)
		const counted = Object.entries(level._count ?? {}).filter(([, spec]) => spec !== undefined)
		if (names.length === 0 && counted.length === 0) return rows
		const db = yield* Database
		const parent = tables[key]!
		const open = yield* Effect.serviceOption(TransactionOpen)
		const loaded: Record<string, (row: Row) => ReadonlyArray<Row>> = {}
		const load = Effect.fnUntraced(function* (name: string, spec: true | Level | undefined) {
			const relation = yield* relationOf(relations, key, name)
			const target = tables[relation.target]!
			const nested: Level = spec === true ? {} : (spec as Level)
			const { found, group } = yield* readRelated<Row>(db, parent, target, relation, rows, { key: relation.to, tenant: target.tenantColumn! }, (match) =>
				levelQuery(tables, relations, relation.target, nested, matchIn(target, relation, match), crossTenant || relation.crossTenant === true),
			)
			loaded[name] = group(found.length === 0 ? [] : yield* attach(tables, relations, relation.target, found, nested, crossTenant))
		})
		const counts: Record<string, (row: Row) => ReadonlyArray<number>> = {}
		const count = Effect.fnUntraced(function* (name: string, spec: true | { readonly where?: LevelWhere } | undefined) {
			const relation = yield* relationOf(relations, key, name)
			const target = tables[relation.target]!
			const where = spec === true ? undefined : spec!.where
			// `SELECT <to>, count(*) … WHERE <to> IN (<keys>) GROUP BY <to>`: the same
			// key match and tenant pin as a loaded level, and per tenant when it has several.
			const { found, group } = yield* readRelated<{ key: unknown; tenant?: unknown; n: number }>(db, parent, target, relation, rows, { key: "key", tenant: "tenant" }, (match) => {
				const perTenant = match.tenants !== undefined && match.tenants.length > 1
				const query: CHQuery<any, any, any, any> = from(target as Table<string, ColumnDefs>)
					.select(($: any) => ({ key: $[relation.to], ...(perTenant ? { tenant: $[target.tenantColumn!] } : {}), n: countAll() }))
					.where(($: any) => [...matchIn(target, relation, match)($), ...(where?.($, relatedOf(tables, relations, relation.target, $)) ?? [])])
					.groupBy(...((perTenant ? ["key", "tenant"] : ["key"]) as Array<never>))
				return crossTenant || relation.crossTenant === true ? query.crossTenant() : query
			})
			counts[name] = group(found.map((row) => row.n))
		})
		yield* runLoads(db, Option.isSome(open), [
			...names.map(([name, spec]) => load(name, spec as true | Level)),
			...counted.map(([name, spec]) => count(name, spec)),
		])
		return rows.map((row) => {
			const out: Row = { ...row }
			for (const [name] of names) {
				const relation = relations[key]![name]!
				const group = loaded[name]!(row)
				out[name] = relation.kind === "many" ? group : (group[0] ?? null)
			}
			if (counted.length > 0) {
				out._count = Object.fromEntries(
					counted.map(([name]) => [name, counts[name]!(row)[0] ?? 0]),
				)
			}
			return out
		})
	})

/**
 * Read rows of one table with the relations `with` names, nested to any depth.
 * Each level is one statement, `WHERE <key> IN (...)` over the keys of the
 * level above, decoded through its own row codec. A level whose parents carry
 * one tenant is pinned to it. The relations of one level load at the same time,
 * up to 5, except in a transaction. Levels are separate statements: run
 * `findMany` inside `transaction` for one snapshot across them.
 *
 * `where` gets the level's relation filters as its second argument, and
 * `_count` counts a `many` relation with one grouped statement per level.
 *
 * ```ts
 * Db.findMany(schema.users, {
 *   where: ($, r) => [$.orgId.eq(orgId), r.posts.some()],
 *   with: { posts: { with: { author: true } } },
 *   _count: { posts: true },
 * })
 * ```
 */
export const findMany: {
	<Tables extends RelationTables, R, K extends keyof Tables & string>(
		table: RelationalTable<Tables, R, K>,
	): Effect.Effect<ReadonlyArray<FindManyRow<Tables, R, K, {}>>, FindError, Database>
	<Tables extends RelationTables, R, K extends keyof Tables & string, const O extends FindManyOptions<Tables, R, K>>(
		table: RelationalTable<Tables, R, K>,
		options: O,
	): Effect.Effect<ReadonlyArray<FindManyRow<Tables, R, K, WithIn<O>, CountIn<O>>>, FindError, Database>
} = (table: RelationalTable<RelationTables, unknown, string>, options?: FindManyOptions<RelationTables, unknown, string>) =>
	Effect.gen(function* () {
		const level = (options ?? {}) as Level & { readonly crossTenant?: boolean }
		const crossTenant = level.crossTenant === true
		const relations = table.relations as Relations
		const db = yield* Database
		const rows = (yield* db.run(levelQuery(table.tables, relations, table.key, level, () => [], crossTenant) as never)) as ReadonlyArray<Row>
		return yield* attach(table.tables, relations, table.key, rows, level, crossTenant)
	}) as any
