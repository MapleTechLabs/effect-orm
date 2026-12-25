// `findMany` over a fake client that is slow to answer: which statements overlap.
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Stream } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as SqlClient from "effect/sql/SqlClient"
import * as Statement from "effect/sql/Statement"
import * as Db from "../database"
import * as PG from "../postgres"

const Users = PG.table("users", { columns: { id: PG.int4 }, primaryKey: ["id"] })
const Posts = PG.table("posts", { columns: { id: PG.int4, userId: PG.int4 }, primaryKey: ["id"] })
const Likes = PG.table("likes", { columns: { id: PG.int4, userId: PG.int4 }, primaryKey: ["id"] })
const Tags = PG.table("tags", { columns: { id: PG.int4, postId: PG.int4 }, primaryKey: ["id"] })
const schema = Db.defineRelations({ users: Users, posts: Posts, likes: Likes, tags: Tags }, (r) => ({
	users: { posts: r.many("posts", { from: "id", to: "userId" }), likes: r.many("likes", { from: "id", to: "userId" }) },
	posts: { tags: r.many("tags", { from: "id", to: "postId" }) },
}))

const answers: ReadonlyArray<readonly [string, ReadonlyArray<object>]> = [
	["count(", [{ key: 1, n: 7 }]],
	["tags", [{ id: 100, postId: 10 }]],
	["posts", [{ id: 10, userId: 1 }, { id: 11, userId: 2 }]],
	["likes", [{ id: 20, userId: 2 }]],
	["users", [{ id: 1 }, { id: 2 }]],
]

const fake = (failOn?: string) =>
	Effect.gen(function* () {
		const seen = { running: 0, most: 0, statements: 0 }
		const run = (sql: string) =>
			Effect.gen(function* () {
				if (/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return []
				seen.statements++
				seen.most = Math.max(seen.most, ++seen.running)
				yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5))).pipe(
					Effect.ensuring(Effect.sync(() => void seen.running--)),
				)
				if (failOn !== undefined && sql.includes(failOn)) return yield* Effect.die(new Error("refused"))
				return (answers.find(([part]) => sql.includes(part))?.[1] ?? []) as ReadonlyArray<any>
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
		return { db: Db.fromSqlClient(client, { dialect: PG.postgresDialect }), seen }
	}).pipe(Effect.provide(Reactivity.layer))

const read = Db.findMany(schema.users, { with: { posts: { with: { tags: true } }, likes: true }, _count: { posts: true } })
const expected = [
	{ id: 1, posts: [{ id: 10, userId: 1, tags: [{ id: 100, postId: 10 }] }], likes: [], _count: { posts: 7 } },
	{ id: 2, posts: [{ id: 11, userId: 2, tags: [] }], likes: [{ id: 20, userId: 2 }], _count: { posts: 0 } },
]

describe("findMany with several relations", () => {
	it.live("loads the relations of one level at once", () =>
		Effect.gen(function* () {
			const { db, seen } = yield* fake()
			expect(yield* read.pipe(Effect.provideService(Db.Database, db))).toEqual(expected)
			expect(seen).toEqual({ running: 0, most: 3, statements: 5 })
		}),
	)

	it.live("many at once share 4 extra statements, and give them back", () =>
		Effect.gen(function* () {
			const { db, seen } = yield* fake()
			const provided = read.pipe(Effect.provideService(Db.Database, db))
			for (let round = 0; round < 2; round++) {
				seen.most = 0
				const all = yield* Effect.all(Array.from({ length: 20 }, () => provided), { concurrency: "unbounded" })
				for (const rows of all) expect(rows).toEqual(expected)
				expect(seen.running).toBe(0)
				expect(seen.most).toBeGreaterThan(20)
				expect(seen.most).toBeLessThanOrEqual(24)
			}
			seen.most = 0
			expect(yield* provided).toEqual(expected)
			expect(seen.most).toBe(3)
		}),
	)

	it.live("sends one statement at a time in a transaction", () =>
		Effect.gen(function* () {
			const { db, seen } = yield* fake()
			expect(yield* Db.transaction(read).pipe(Effect.provideService(Db.Database, db))).toEqual(expected)
			expect(seen).toEqual({ running: 0, most: 1, statements: 5 })
		}),
	)

	it.live("fails when one relation does, and leaves none running", () =>
		Effect.gen(function* () {
			const { db, seen } = yield* fake("likes")
			expect(Exit.isFailure(yield* Effect.exit(read.pipe(Effect.provideService(Db.Database, db))))).toBe(true)
			expect(seen.running).toBe(0)
			// The extra statements it held are free again.
			const again = yield* Effect.exit(Db.findMany(schema.users, { with: { posts: true }, _count: { posts: true } }).pipe(Effect.provideService(Db.Database, db)))
			expect(Exit.isSuccess(again)).toBe(true)
			expect(seen.running).toBe(0)
		}),
	)
})
