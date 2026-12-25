// Relations between tables whose ids are unique only within a tenant, on every
// database that runs here. It is in this folder because CI has MySQL for it.
import * as MysqlClient from "@effect/sql-mysql2/MysqlClient"
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient"
import { Cause, Effect, Layer, Logger, Redacted } from "effect"
import { describe, expect, it } from "vitest"
import * as Db from "../database"
import * as MySQL from "../mysql"
import * as PG from "../postgres"
import * as SQLite from "../sqlite"
import { pgliteLayer } from "../__fixtures__/pglite"

const mysqlUrl = process.env.EFFECT_ORM_MYSQL_URL
const tables = {
	sqlite: {
		Users: SQLite.table("rt_users", { org: SQLite.nullable(SQLite.text), id: SQLite.integer }, { tenantColumn: "org" }),
		Posts: SQLite.table("rt_posts", { org: SQLite.text, id: SQLite.integer, author: SQLite.integer }, { tenantColumn: "org" }),
	},
	postgres: {
		Users: PG.table("rt_users", { external: true, columns: { org: PG.nullable(PG.text), id: PG.int4 }, tenantColumn: "org" }),
		Posts: PG.table("rt_posts", { external: true, columns: { org: PG.text, id: PG.int4, author: PG.int4 }, tenantColumn: "org" }),
	},
	mysql: {
		Users: MySQL.table("rt_users", { org: MySQL.nullable(MySQL.varchar(20)), id: MySQL.int }, { tenantColumn: "org" }),
		Posts: MySQL.table("rt_posts", { org: MySQL.varchar(20), id: MySQL.int, author: MySQL.int }, { tenantColumn: "org" }),
	},
}
const targets = [
	["sqlite", SQLite.sqliteDialect, () => SqliteClient.layer({ filename: ":memory:" }), true],
	["d1", SQLite.d1Dialect, () => SqliteClient.layer({ filename: ":memory:" }), true],
	["postgres", PG.postgresDialect, () => pgliteLayer(), true],
	["mysql", MySQL.mysqlDialect, () => MysqlClient.layer({ url: Redacted.make(mysqlUrl!) }), mysqlUrl !== undefined],
] as const

for (const [name, dialect, client, on] of targets) {
	describe.skipIf(!on)(`relations of several tenants on ${name}`, () => {
		const { Users, Posts } = tables[name === "d1" ? "sqlite" : name] as (typeof tables)["sqlite"]
		const schemaOf = (crossTenant: boolean) =>
			Db.defineRelations({ users: Users, posts: Posts }, (r) => ({
				users: { posts: r.many("posts", { from: "id", to: "author", crossTenant }) },
				posts: { user: r.one("users", { from: "author", to: "id", crossTenant }) },
			}))
		const run = <A, E>(requireTenantScope: boolean, body: Effect.Effect<A, E, Db.Database>) =>
			Effect.gen(function* () {
				const text = name === "mysql" ? "VARCHAR(20)" : "TEXT"
				for (const sql of [
					"DROP TABLE IF EXISTS rt_users",
					"DROP TABLE IF EXISTS rt_posts",
					`CREATE TABLE rt_users (org ${text}, id INTEGER NOT NULL)`,
					`CREATE TABLE rt_posts (org ${text} NOT NULL, id INTEGER NOT NULL, author INTEGER NOT NULL)`,
					"INSERT INTO rt_users VALUES ('a', 1), ('b', 1), ('b', 2), (NULL, 1)",
					"INSERT INTO rt_posts VALUES ('a', 10, 1), ('b', 20, 1), ('b', 21, 1), ('a', 11, 2)",
				]) yield* Db.execute({ sql })
				return yield* body
			}).pipe(
				Effect.provide(Db.layerSqlClient({ dialect, requireTenantScope }).pipe(Layer.provideMerge(client() as never))),
				(effect) => Effect.runPromise(effect as Effect.Effect<A>),
			)
		const users = (schema: ReturnType<typeof schemaOf>, crossTenant: boolean) =>
			Effect.map(Db.findMany(schema.users, { crossTenant, with: { posts: true }, _count: { posts: true } }), (rows) =>
				rows.map((row) => [row.org, row.id, row.posts.map((post) => post.id).sort(), row._count.posts]).sort((a, b) => (`${a}` < `${b}` ? -1 : 1)),
			)
		const own = [
			[null, 1, [], 0],
			["a", 1, [10], 1],
			["b", 1, [20, 21], 2],
			["b", 2, [], 0],
		]

		it("gives each row the related rows of its own tenant", async () => {
			expect(await run(true, users(schemaOf(false), true))).toEqual(own)
			expect(await run(false, users(schemaOf(false), false))).toEqual(own)
			const posts = await run(true, Db.findMany(schemaOf(false).posts, { crossTenant: true, with: { user: true } }))
			expect(Object.fromEntries(posts.map((post) => [post.id, post.user?.org ?? null]))).toEqual({ 10: "a", 11: null, 20: "b", 21: "b" })
		})

		it("reads 120 tenants in one statement per level, in three on D1, each row with its own tenant's", async () => {
			const tenants = Array.from({ length: 120 }, (_, i) => `t${i}`)
			const body = Effect.gen(function* () {
				yield* Db.execute({ sql: `INSERT INTO rt_users VALUES ${tenants.map((t) => `('${t}', 7)`).join(", ")}` })
				yield* Db.execute({ sql: `INSERT INTO rt_posts VALUES ${tenants.map((t, i) => `('${t}', ${i + 100}, 7)`).join(", ")}` })
				const sent: Array<string> = []
				const db = yield* Db.Database
				const spied = { ...db, run: ((query: never, ...rest: ReadonlyArray<never>) => (sent.push("run"), (db.run as any)(query, ...rest))) as typeof db.run }
				const rows = yield* Db.findMany(schemaOf(false).users, { crossTenant: true, where: ($) => [$.id.eq(7)], with: { posts: true } }).pipe(
					Effect.provideService(Db.Database, spied as never),
				)
				return { rows, sent }
			})
			const { rows, sent } = await run(true, body)
			expect(rows.length).toBe(120)
			expect(rows.every((row) => row.posts.length === 1 && row.posts[0]!.org === row.org && row.posts[0]!.id === Number(row.org!.slice(1)) + 100)).toBe(true)
			expect(sent.length).toBe(name === "d1" ? 4 : 2)
		})

		it("leaves room for the values of a level's own where", async () => {
			const tenants = Array.from({ length: 60 }, (_, i) => `t${i}`)
			const body = Effect.gen(function* () {
				yield* Db.execute({ sql: `INSERT INTO rt_users VALUES ${tenants.map((t) => `('${t}', 7)`).join(", ")}` })
				yield* Db.execute({ sql: `INSERT INTO rt_posts VALUES ${tenants.map((t, i) => `('${t}', ${i + 100}, 7)`).join(", ")}` })
				const ids = tenants.map((_, i) => i + 100)
				return yield* Db.findMany(schemaOf(false).users, {
					crossTenant: true,
					where: ($) => [$.id.eq(7)],
					with: { posts: { where: ($) => [$.id.in_(...ids)] } },
				})
			})
			expect((await run(true, body)).map((row) => row.posts.length)).toEqual(tenants.map(() => 1))
		})

		it("lets the database say which tenants are equal", async () => {
			const text = name === "mysql" ? "VARCHAR(20)" : name === "postgres" ? "TEXT" : "TEXT COLLATE NOCASE"
			const body = Effect.gen(function* () {
				yield* Db.execute({ sql: "DROP TABLE rt_posts" })
				yield* Db.execute({ sql: `CREATE TABLE rt_posts (org ${text} NOT NULL, id INTEGER NOT NULL, author INTEGER NOT NULL)` })
				yield* Db.execute({ sql: "DELETE FROM rt_users" })
				yield* Db.execute({ sql: "INSERT INTO rt_users VALUES ('acme', 1), ('ACME', 1), ('b', 1), ('c', 1), ('é', 1), ('e', 1)" })
				yield* Db.execute({ sql: "INSERT INTO rt_posts VALUES ('acme', 1, 1), ('Acme', 2, 1), ('B', 3, 1), ('c', 4, 1), ('e', 5, 1)" })
				const rows = yield* Db.findMany(schemaOf(false).users, { crossTenant: true, with: { posts: true }, _count: { posts: true } })
				const joined = yield* Db.run(
					SQLite.from(Users).select(($) => ({ org: $.org, n: Db.related(schemaOf(false).users, $).posts.count() })).crossTenant(),
				)
				return { rows, joined }
			})
			const { rows, joined } = await run(true, body)
			const byOrg = Object.fromEntries(rows.map((row) => [row.org, row.posts.map((post) => post.id).sort()]))
			expect(byOrg).toEqual(
				name === "postgres"
					? { acme: [1], ACME: [], b: [], c: [4], é: [], e: [5] }
					: { acme: [1, 2], ACME: [1, 2], b: [3], c: [4], é: name === "mysql" ? [5] : [], e: [5] },
			)
			for (const { org, n } of joined) if (name === "mysql" || name === "postgres") expect([org, n]).toEqual([org, byOrg[org!]!.length])
			expect(rows.map((row) => row._count.posts)).toEqual(rows.map((row) => row.posts.length))
		})

		it("a crossTenant relation declares its own level only", async () => {
			const find = (crossTenant: boolean) =>
				Db.findMany(schemaOf(crossTenant).users, { where: ($) => [$.org.eq("a")], with: { posts: true }, _count: { posts: true } })
			expect((await run(true, find(true))).map((row) => [row.posts.length, row._count.posts])).toEqual([[3, 3]])
			expect((await run(true, find(false))).map((row) => [row.posts.length, row._count.posts])).toEqual([[1, 1]])
			const open = Db.findMany(schemaOf(true).users, { with: { posts: true } })
			// The top level of an opted-out relation is still checked.
			const refused = await run(true, Effect.sandbox(open).pipe(Effect.flip))
			expect(Cause.squash(refused)).toBeInstanceOf(Db.TenantScopeViolation)
		})

		it("keeps every nested level to its own tenant", async () => {
			const find = Db.findMany(schemaOf(false).users, { crossTenant: true, with: { posts: { with: { user: { with: { posts: true } } } } } })
			for (const user of await run(true, find))
				for (const post of user.posts) {
					expect([post.org, post.user?.org]).toEqual([user.org, user.org])
					expect(post.user?.posts.map((inner) => inner.id).sort()).toEqual(user.posts.map((inner) => inner.id).sort())
				}
		})

		it("a relation that does not say matches on the key alone, and warns once", async () => {
			const schema = Db.defineRelations({ users: Users, posts: Posts }, (r) => ({ users: { posts: r.many("posts", { from: "id", to: "author" }) }, posts: {} }))
			const logs: Array<unknown> = []
			const logger = Logger.layer([Logger.make(({ message }) => void logs.push(message))])
			const read = Effect.gen(function* () {
				const all = Db.findMany(schema.users, { crossTenant: true, with: { posts: true }, _count: { posts: true } })
				yield* all
				return yield* all
			}).pipe(Effect.provide(logger))
			const rows = await run(true, read)
			expect(rows.map((row) => [row.id, row.posts.length, row._count.posts]).sort()).toEqual([[1, 3, 3], [1, 3, 3], [1, 3, 3], [2, 1, 1]])
			expect(logs).toHaveLength(1)
			expect(String(logs[0])).toMatch(/related rows of two tenants/)
		})

		it("a relation that does not say still matches parents of no tenant on the key", async () => {
			const schema = Db.defineRelations({ users: Users, posts: Posts }, (r) => ({ users: { posts: r.many("posts", { from: "id", to: "author" }) }, posts: {} }))
			const rows = await run(false, Db.findMany(schema.users, { where: ($) => [$.org.isNull()], with: { posts: true }, _count: { posts: true } }))
			expect(rows.map((row) => [row.id, row.posts.map((post) => post.id).sort(), row._count.posts])).toEqual([[1, [10, 20, 21], 3]])
		})

		it("agrees with the relation filters, and matches any tenant for a crossTenant relation", async () => {
			const schema = schemaOf(true)
			expect((await run(true, users(schema, true))).map((row) => [row[1], row[3]])).toEqual([[1, 3], [1, 3], [1, 3], [2, 1]])
			for (const [crossTenant, total] of [[false, 3], [true, 10]] as const) {
				const counted = Db.run(SQLite.from(Users).select(($) => ({ n: Db.related(schemaOf(crossTenant).users, $).posts.count() })).crossTenant())
				expect((await run(true, counted)).reduce((sum, row) => sum + row.n, 0)).toBe(total)
			}
		})
	})
}
