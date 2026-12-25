// `findMany`, `findById` and `findAllBy` give rows back to the keys the
// database matched them to, which JavaScript may tell apart.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient"
import { expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { pgliteLayer } from "../__fixtures__/pglite"
import * as Db from "../database"
import * as PG from "../postgres"
import * as SQLite from "../sqlite"
import { matchRows } from "./key-list"

const Users = SQLite.table("users", { email: SQLite.text, name: SQLite.text })
const Posts = SQLite.table("posts", { id: SQLite.integer, author: SQLite.text })
const schema = Db.defineRelations({ users: Users, posts: Posts }, (r) => ({
	users: { posts: r.many("posts", { from: "email", to: "author" }) },
	posts: { user: r.one("users", { from: "author", to: "email" }) },
}))
const sqlite = Db.layerSqlClient({ dialect: SQLite.sqliteDialect }).pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })))

const setup = Effect.gen(function* () {
	yield* Db.execute({ sql: "CREATE TABLE users (email TEXT COLLATE NOCASE PRIMARY KEY, name TEXT NOT NULL)" })
	yield* Db.execute({ sql: "CREATE TABLE posts (id INTEGER PRIMARY KEY, author TEXT COLLATE NOCASE NOT NULL)" })
	yield* Db.execute({ sql: "INSERT INTO users VALUES ('Ada@x.io', 'Ada'), ('bob@x.io', 'Bob'), ('eve@x.io', 'Eve')" })
	yield* Db.execute({ sql: "INSERT INTO posts VALUES (1, 'ada@x.io'), (2, 'BOB@x.io'), (3, 'ADA@x.io'), (4, 'bob@x.io')" })
})

it.effect("findMany keeps rows whose key differs in case under a case-insensitive collation", () =>
	Effect.gen(function* () {
		yield* setup
		const users = yield* Db.findMany(schema.users, {
			orderBy: ($) => [[$.name, "asc"]],
			with: { posts: { orderBy: ($) => [[$.id, "asc"]] } },
			_count: { posts: true },
		})
		expect(users.map((user) => [user.name, user.posts.map((post) => post.id), user._count.posts])).toEqual([
			["Ada", [1, 3], 2],
			["Bob", [2, 4], 2],
			["Eve", [], 0],
		])
		// 'ada' and 'ADA' are two keys for one user, and so are 'BOB' and 'bob'.
		const posts = yield* Db.findMany(schema.posts, { orderBy: ($) => [[$.id, "asc"]], with: { user: { with: { posts: true } } } })
		expect(posts.map((post) => [post.id, post.user?.name, post.user?.posts.length])).toEqual([
			[1, "Ada", 2],
			[2, "Bob", 2],
			[3, "Ada", 2],
			[4, "Bob", 2],
		])
	}).pipe(Effect.provide(sqlite)),
)

it.effect("findById and findAllBy find what `eq` finds", () =>
	Effect.gen(function* () {
		yield* setup
		const user = Db.findById(SQLite.from(Users).select("email", "name"), { key: "email" })
		const found = yield* Effect.forEach(["ADA@X.IO", "bob@x.io", "Bob@x.io"], (email) => user(email), { concurrency: "unbounded" })
		expect(found.map((row) => row.name)).toEqual(["Ada", "Bob", "Bob"])
		const postsBy = Db.findAllBy(SQLite.from(Posts).select("id", "author").orderBy(["id", "asc"]), { key: "author" })
		const posts = yield* Effect.forEach(["ada@x.io", "nobody"], (author) => postsBy(author), { concurrency: "unbounded" })
		expect(posts.map((rows) => rows.map((row) => row.id))).toEqual([[1, 3], []])
	}).pipe(Effect.provide(sqlite)),
)

it.effect("a uuid written in capitals finds its row on Postgres", () =>
	Effect.gen(function* () {
		const Items = PG.table("items", { columns: { id: PG.uuid, name: PG.text }, primaryKey: ["id"] })
		const id = "ABCDEF00-0000-4000-8000-00000000000A"
		yield* Db.execute({ sql: "CREATE TABLE items (id uuid PRIMARY KEY, name text NOT NULL)" })
		yield* Db.run(PG.insertInto(Items).values({ id, name: "found" }))
		expect(yield* Db.findById(PG.from(Items).select("id", "name"), { key: "id" })(id)).toEqual({ id: id.toLowerCase(), name: "found" })
	}).pipe(Effect.provide(Db.layerSqlClient({ dialect: PG.postgresDialect }).pipe(Layer.provideMerge(pgliteLayer())))),
)

it.effect("asks the database again only for keys it cannot tell apart", () =>
	Effect.gen(function* () {
		const asked: Array<unknown> = []
		const read = (rows: ReadonlyArray<unknown>) => (key: unknown) => Effect.sync(() => (asked.push(key), rows))
		const match = (keys: ReadonlyArray<unknown>, rows: ReadonlyArray<unknown>, again: ReadonlyArray<unknown> = []) =>
			Effect.map(matchRows(keys, rows, (row) => row, read(again)), (matched) => keys.map((key) => matched.indexesOf(key).map((i) => matched.rows[i])))
		// One key folds like the row: no second statement.
		expect(yield* match(["José", "b", 1], ["JOSE ", "b", 1n])).toEqual([["JOSE "], ["b"], [1n]])
		expect(yield* match(["1.5"], ["1.50"])).toEqual([["1.50"]])
		expect(asked).toEqual([])
		// Nothing folds like the row: every key with no row is asked for.
		expect(yield* match(["b", "c"], ["b", "?"], ["?"])).toEqual([["b"], ["?"]])
		expect(asked).toEqual(["c"])
		// A case-sensitive column: one key asked for tells it, whatever the number of keys.
		asked.length = 0
		const pairs = Array.from({ length: 200 }, (_, i) => [`k${i}`, `K${i}`]).flat()
		expect(yield* match(pairs, pairs, ["k0"])).toEqual(pairs.map((key) => [key]))
		expect(asked).toEqual(["k0"])
	}),
)
