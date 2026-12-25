import { describe, expect, it } from "vitest"
import * as MySQL from "../mysql"
import * as PG from "../postgres"

const columns = {
	id: MySQL.bigint,
	key: MySQL.varchar(36),
	note: MySQL.text,
	at: MySQL.column(MySQL.datetime, { name: "created_at" }),
	seen: MySQL.nullable(MySQL.datetime),
}
const Posts = MySQL.table("posts", { columns, primaryKey: ["id"] })
const Comments = MySQL.table("comments", { columns, primaryKey: ["id"] })
const rows = (table: typeof Posts | typeof Comments) => MySQL.from(table as typeof Posts).select("id", "key", "note", "at", "seen")

const flat = (sql: string) => sql.replaceAll("`", "").replace(/\s+/g, " ")
const compile = (union: unknown, dialect: typeof MySQL.mysqlDialect = MySQL.mysqlDialect) => flat(MySQL.compileUnionUnsafe(union as MySQL.CHUnionQuery<any, {}>, {}, { dialect }).sql)
/** How many LIMITs the statement has: 1 is the union's own. */
const limits = (sql: string) => sql.match(/LIMIT/g)?.length ?? 0

describe("a union's ORDER BY and LIMIT on MySQL", () => {
	it("are written into each branch too, with room for the offset", () => {
		const sql = compile(MySQL.unionAll(rows(Posts), rows(Comments)).orderBy(["at", "desc"], ["id", "asc"]).limit(50).offset(10))
		expect(sql).toContain("FROM posts ORDER BY posts.created_at DESC, posts.id ASC LIMIT 60 )")
		expect(sql).toContain("FROM comments ORDER BY comments.created_at DESC, comments.id ASC LIMIT 60 )")
		expect(sql).toMatch(/AS __union ORDER BY at DESC, id ASC LIMIT 50 OFFSET 10$/)
	})

	it("are written inside MariaDB's branch tables", () => {
		const sql = compile(MySQL.unionAll(rows(Posts), rows(Comments)).orderBy(["seen", "asc"]).limit(5), MySQL.mariadbDialect)
		expect(sql).toContain("FROM comments ORDER BY comments.seen ASC LIMIT 5 ) AS __union_branch")
	})

	it("order a branch by the column an alias selects, not by a column of the alias's name", () => {
		const swapped = (table: typeof Posts) => MySQL.from(table).select(($) => ({ at: $.seen, seen: $.at }))
		expect(compile(MySQL.unionAll(swapped(Posts), swapped(Posts)).orderBy(["at", "desc"]).limit(5))).toContain("ORDER BY posts.seen DESC LIMIT 5 )")
	})

	it("replace a branch's own order, and leave a branch that limits, groups or is distinct", () => {
		const union = (branch: ReturnType<typeof rows>) => compile(MySQL.unionAll(rows(Posts).orderBy(["id", "asc"]), branch).orderBy(["at", "desc"]).limit(5))
		expect(union(rows(Comments))).not.toContain("ORDER BY id")
		expect(limits(union(rows(Comments)))).toBe(3)
		expect(union(rows(Comments).limit(3))).toMatch(/FROM comments LIMIT 3 \)/)
		expect(limits(union(rows(Comments).distinct()))).toBe(2)
		expect(limits(union(rows(Comments).groupBy("id", "key", "note", "at", "seen")))).toBe(2)
	})

	it("leave a branch that filters or joins exactly as it was", () => {
		const whole = { ...MySQL.mysqlDialect, clauses: { ...MySQL.mysqlDialect.clauses, limitUnionBranches: false } }
		const feed = (...branches: [ReturnType<typeof rows>, ReturnType<typeof rows>]) => MySQL.unionAll(...branches).orderBy(["at", "desc"], ["id", "asc"]).limit(5)
		const filtered = (table: typeof Posts | typeof Comments) => rows(table).where(($) => [$.key.eq("a")])
		const both = feed(filtered(Posts), filtered(Comments))
		expect(compile(both)).toBe(compile(both, whole))
		expect(limits(compile(both))).toBe(1)

		const joined = MySQL.from(Posts).innerJoin(Comments, "c", (p, c) => p.id.eq(c.id)).select(($) => ({ id: $.id, at: $.at }))
		const joins = MySQL.unionAll(joined, joined).orderBy(["at", "desc"]).limit(5)
		expect(compile(joins)).toBe(compile(joins, whole))

		const derived = MySQL.fromQuery(filtered(Posts), "p").select("id", "at")
		const sources = MySQL.unionAll(derived, derived).orderBy(["at", "desc"]).limit(5)
		expect(compile(sources)).toBe(compile(sources, whole))

		const one = compile(feed(rows(Posts), filtered(Comments)))
		expect(one).toContain("FROM posts ORDER BY posts.created_at DESC, posts.id ASC LIMIT 5 )")
		expect(limits(one)).toBe(2)
	})

	it("stay on the union alone for a page more than 10,000 rows deep", () => {
		const page = (offset: number) => limits(compile(MySQL.unionAll(rows(Posts), rows(Comments)).orderBy(["at", "desc"]).limit(50).offset(offset)))
		expect(page(9_950)).toBe(3)
		expect(page(9_951)).toBe(1)
	})

	it("take a short varchar only from one table, and never other text or an expression", () => {
		const by = (alias: "key" | "note", a: typeof Posts, b: typeof Posts | typeof Comments) => limits(compile(MySQL.unionAll(rows(a), rows(b)).orderBy([alias, "asc"]).limit(5)))
		expect(by("key", Posts, Posts)).toBe(3)
		expect(by("key", Posts, Comments)).toBe(1)
		expect(by("note", Posts, Posts)).toBe(1)
		const computed = MySQL.from(Posts).select(($) => ({ n: $.id.add(1) }))
		expect(limits(compile(MySQL.unionAll(computed, computed).orderBy(["n", "asc"]).limit(5)))).toBe(1)
		const other = MySQL.table("other", { columns: { id: MySQL.int }, primaryKey: ["id"] })
		expect(limits(compile(MySQL.unionAll(MySQL.from(Posts).select("id"), MySQL.from(other).select("id")).orderBy(["id", "asc"]).limit(5)))).toBe(1)
	})

	it("stay on the union alone without both, and on Postgres", () => {
		const union = MySQL.unionAll(rows(Posts), rows(Comments))
		expect(limits(compile(union.limit(5)))).toBe(1)
		expect(compile(union.orderBy(["at", "desc"])).match(/ORDER BY/g)).toHaveLength(1)
		const Rows = PG.table("rows", { columns: { id: PG.int8 }, primaryKey: ["id"] })
		expect(limits(PG.compileUnionUnsafe(PG.unionAll(PG.from(Rows).select("id"), PG.from(Rows).select("id")).orderBy(["id", "asc"]).limit(5)).sql)).toBe(1)
	})
})
