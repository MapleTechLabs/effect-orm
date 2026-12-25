// `findMany` over results too large to spread into a call. The rows come from a
// fake connection: only the library's own handling of them is under test.
import { describe, expect, it } from "@effect/vitest"
import { Effect, Stream } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as SqlClient from "effect/sql/SqlClient"
import * as Statement from "effect/sql/Statement"
import * as Db from "../database"
import { clickhouseDialect } from "../ch/dialect"
import * as PG from "../postgres"

const Users = PG.table("users", { columns: { id: PG.int4 }, primaryKey: ["id"] })
const Posts = PG.table("posts", { columns: { id: PG.int4, authorId: PG.int4 }, primaryKey: ["id"] })
const schema = Db.defineRelations({ users: Users, posts: Posts }, (r) => ({
	users: { posts: r.many("posts", { from: "id", to: "authorId" }) },
}))

/** A database over `users` and `posts` rows, and the statements it was sent. */
const fake = (answer: (sql: string) => ReadonlyArray<object>, dialect: typeof PG.postgresDialect | typeof clickhouseDialect) =>
	Effect.gen(function* () {
		const statements: Array<string> = []
		const run = (sql: string) =>
			Effect.sync(() => {
				statements.push(sql)
				return answer(sql) as ReadonlyArray<any>
			})
		const client = yield* SqlClient.make({
			acquirer: Effect.succeed({
				execute: run,
				executeRaw: run,
				executeValues: run,
				executeValuesUnprepared: run,
				executeUnprepared: run,
				executeStream: () => Stream.empty,
			}),
			compiler: Statement.makeCompilerSqlite(),
			driver: "effect-orm-test",
			spanAttributes: [],
		})
		return { db: Db.fromSqlClient(client, { dialect: dialect as typeof PG.postgresDialect }), statements }
	}).pipe(Effect.provide(Reactivity.layer))

const range = (n: number) => Array.from({ length: n }, (_, i) => i)

describe("findMany over large results", () => {
	it.effect("loads more children than one call takes arguments", () =>
		Effect.gen(function* () {
			const { db } = yield* fake(
				(sql) => (sql.includes("posts") ? range(150_000).map((id) => ({ id, authorId: id % 2 })) : [{ id: 0 }, { id: 1 }]),
				PG.postgresDialect,
			)
			const users = yield* Db.findMany(schema.users, { with: { posts: true } }).pipe(Effect.provideService(Db.Database, db))
			expect(users.map((user) => user.posts.length)).toEqual([75_000, 75_000])
		}),
	)

	it.effect("splits the keys of a dialect without a bound-value limit", () =>
		Effect.gen(function* () {
			const { db, statements } = yield* fake((sql) => (sql.includes("posts") ? [] : range(130_000).map((id) => ({ id }))), clickhouseDialect)
			const users = yield* Db.findMany(schema.users, { with: { posts: true } }).pipe(Effect.provideService(Db.Database, db))
			expect(users).toHaveLength(130_000)
			expect(statements.filter((sql) => sql.includes("posts"))).toHaveLength(3)
		}),
	)
})
