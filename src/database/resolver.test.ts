// Request batching: `findById` and `findAllBy` turn N concurrent lookups into
// one `WHERE key IN (...)` statement. Counted on PGlite through `observe`.

import { assert, expect, layer } from "@effect/vitest"
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Result } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import * as CH from "../ch/index"
import * as PG from "../postgres"
import { postgresDialect } from "../pg/dialect"
import * as Db from "../database"
import { pgliteLayer } from "../__fixtures__/pglite"

const statements: Array<string> = []

const DatabaseLive = Layer.effect(
	Db.Database,
	Effect.gen(function* () {
		const sql = yield* SqlClient.SqlClient
		return Db.fromSqlClient(sql, {
			dialect: postgresDialect,
			observe: (statement) => Effect.sync(() => void statements.push(statement.sql)),
		})
	}),
).pipe(Layer.provideMerge(pgliteLayer()))

const Users = PG.table("users", {
	columns: { id: PG.int4, org: PG.text, name: PG.text },
	primaryKey: ["id"],
	tenantColumn: "org",
})

const Live = Layer.effectDiscard(
	Effect.gen(function* () {
		yield* Db.execute(Db.sql`CREATE TABLE users (id int4 PRIMARY KEY, org text NOT NULL, name text NOT NULL)`)
		yield* Db.execute(Db.sql`INSERT INTO users VALUES (1, 'a', 'Ann'), (2, 'a', 'Bob'), (3, 'b', 'Cy')`)
	}),
).pipe(Layer.provideMerge(DatabaseLive))

/** Run `effect` and return the statements it sent. */
const counted = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.gen(function* () {
		statements.length = 0
		const value = yield* effect
		return { value, sent: [...statements] }
	})

layer(Live, { excludeTestServices: true })("Request batching on PGlite", (it) => {
	it.effect("findById sends one statement for N concurrent lookups and decodes each row", () =>
		Effect.gen(function* () {
			const userById = Db.findById(CH.from(Users).select("id", "name").crossTenant(), { key: "id" })
			const { value, sent } = yield* counted(Effect.forEach([1, 2, 3], userById, { concurrency: "unbounded" }))
			expect(value).toEqual([
				{ id: 1, name: "Ann" },
				{ id: 2, name: "Bob" },
				{ id: 3, name: "Cy" },
			])
			assert.strictEqual(sent.length, 1)
			expect(sent[0]).toContain(" IN (")
		}),
	)

	it.effect("findById fails a missing key with NoSuchElementError and sends a repeated key once", () =>
		Effect.gen(function* () {
			const userById = Db.findById(CH.from(Users).select("id", "name").crossTenant(), { key: "id" })
			const { value, sent } = yield* counted(
				Effect.forEach([1, 1, 9], (id) => Effect.result(userById(id)), { concurrency: "unbounded" }),
			)
			assert(Result.isSuccess(value[0]) && Result.isSuccess(value[1]))
			expect(value[1].success).toEqual({ id: 1, name: "Ann" })
			assert(Result.isFailure(value[2]))
			expect(value[2].failure).toBeInstanceOf(Cause.NoSuchElementError)
			assert.strictEqual(sent.length, 1)
			expect(sent[0]).toMatch(/IN \(\$1, \$2\)/)
		}),
	)

	it.effect("one batch never mixes tenants: each params value gets its own single-tenant statement", () =>
		Effect.gen(function* () {
			const strict = Db.fromSqlClient(yield* SqlClient.SqlClient, {
				dialect: postgresDialect,
				requireTenantScope: true,
				observe: (statement) => Effect.sync(() => void statements.push(statement.sql)),
			})
			const inOrg = CH.from(Users)
				.select("id", "name")
				.where(($) => [$.org.eq(CH.param.string("org"))])
			const userById = Db.findById(inOrg, { key: "id" })
			const lookups = [
				userById.with({ org: "a" })(1),
				userById.with({ org: "b" })(3),
				userById.with({ org: "a" })(2),
				// Another tenant's row is not found, even with its id.
				Effect.flip(userById.with({ org: "b" })(1)),
			] as const
			const { value, sent } = yield* counted(
				Effect.all(lookups, { concurrency: "unbounded" }).pipe(Effect.provideService(Db.Database, strict)),
			)
			expect(value.slice(0, 3)).toEqual([
				{ id: 1, name: "Ann" },
				{ id: 3, name: "Cy" },
				{ id: 2, name: "Bob" },
			])
			expect(value[3]).toBeInstanceOf(Cause.NoSuchElementError)
			assert.strictEqual(sent.length, 2)

			// Without a tenant filter, requireTenantScope refuses the batch statement.
			const unscoped = Db.findById(CH.from(Users).select("id", "name"), { key: "id" })
			const exit = yield* Effect.exit(unscoped(1).pipe(Effect.provideService(Db.Database, strict)))
			assert(Exit.isFailure(exit))
			expect(Cause.squash(exit.cause)).toBeInstanceOf(Db.TenantScopeViolation)
		}),
	)

	it.effect("a lookup inside a transaction never shares a batch with one outside it", () =>
		Effect.gen(function* () {
			const userById = Db.findById(CH.from(Users).select("id", "name").crossTenant(), { key: "id" })
			const { value, sent } = yield* counted(
				Effect.all([Db.transaction(userById(1)), userById(2)], { concurrency: "unbounded" }),
			)
			expect(value).toEqual([
				{ id: 1, name: "Ann" },
				{ id: 2, name: "Bob" },
			])
			assert.strictEqual(sent.length, 2)
		}),
	)

	// `sql.withTransaction` opens a transaction the `Database` is not told of, and a
	// service that keeps its client to itself leaves none in the context to ask.
	const userById = Db.findById(CH.from(Users).select("id", "name").crossTenant(), { key: "id" })
	const both = [{ id: 1, name: "Ann" }, { id: 2, name: "Bob" }]
	const withoutClient = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
		Effect.updateContext(effect, (context: Context.Context<R>) => Context.omit(SqlClient.SqlClient)(context as Context.Context<SqlClient.SqlClient>) as Context.Context<R>)
	// One type for both, so a test can pick either.
	type Open = <A, E, R>(body: Effect.Effect<A, E, R>) => Effect.Effect<A, unknown, R>
	const transactions = (sql: SqlClient.SqlClient, db: Db.DatabaseApi): Record<"sql.withTransaction" | "db.transaction", Open> => ({
		"sql.withTransaction": (body) => sql.withTransaction(body),
		"db.transaction": (body) => db.transaction(body) as never,
	})
	for (const name of ["sql.withTransaction", "db.transaction"] as const) {
		for (const client of ["no client", "the client"] as const) {
			const scenario = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => (client === "no client" ? withoutClient(effect) : effect)

			it.effect(`${name}, ${client} in context: a lookup inside shares no batch with one outside`, () =>
				Effect.gen(function* () {
					const open = transactions(yield* SqlClient.SqlClient, yield* Db.Database)[name]
					const opened = yield* Deferred.make<void>()
					const inside = open(Effect.andThen(Deferred.succeed(opened, undefined), userById(1)))
					const outside = Effect.andThen(Deferred.await(opened), userById(2))
					const { value, sent } = yield* counted(scenario(Effect.all([inside, outside], { concurrency: "unbounded" })))
					expect(value).toEqual(both)
					assert.strictEqual(sent.length, 2)
				}),
			)

			it.effect(`${name}, ${client} in context: a lookup in a savepoint shares no batch with one in the transaction around it`, () =>
				Effect.gen(function* () {
					const open = transactions(yield* SqlClient.SqlClient, yield* Db.Database)[name]
					const opened = yield* Deferred.make<void>()
					const nested = open(Effect.andThen(Deferred.succeed(opened, undefined), userById(1)))
					const around = Effect.andThen(Deferred.await(opened), userById(2))
					const { value, sent } = yield* counted(scenario(open(Effect.all([nested, around], { concurrency: "unbounded" }))))
					expect(value).toEqual(both)
					assert.strictEqual(sent.length, 2)
				}),
			)

			it.effect(`${name}, ${client} in context: lookups in one transaction still share a batch`, () =>
				Effect.gen(function* () {
					const open = transactions(yield* SqlClient.SqlClient, yield* Db.Database)[name]
					const { value, sent } = yield* counted(scenario(open(Effect.forEach([1, 2], userById, { concurrency: "unbounded" }))))
					expect(value).toEqual(both)
					assert.strictEqual(sent.length, 1)
				}),
			)
		}
	}

	it.effect("lookups in two transactions open side by side never share a batch", () =>
		Effect.gen(function* () {
			const sql = yield* SqlClient.SqlClient
			// PGlite has one connection, so both stand on it: what tells them apart is the client's transaction value.
			const connection = yield* sql.reserve
			const inOwnTransaction = (id: number) => Effect.provideService(userById(id), sql.transactionService, [connection, 0])
			const { value, sent } = yield* counted(withoutClient(Effect.forEach([1, 2], inOwnTransaction, { concurrency: "unbounded" })))
			expect(value).toEqual(both)
			assert.strictEqual(sent.length, 2)
		}).pipe(Effect.scoped),
	)

	it.effect("batches on a copied Database, and never on one that does not know its client", () =>
		Effect.gen(function* () {
			const db = yield* Db.Database
			const { dialect, run, runWrite, batch, stream, query, execute, transaction, retryContention } = db
			const lookups = Effect.forEach([1, 2], userById, { concurrency: "unbounded" })
			const copy = yield* counted(Effect.provideService(lookups, Db.Database, { ...db }))
			expect([copy.value, copy.sent.length]).toEqual([both, 1])
			const unknown = { dialect, run, runWrite, batch, stream, query, execute, transaction, retryContention }
			const alone = yield* counted(Effect.provideService(lookups, Db.Database, unknown))
			expect([alone.value, alone.sent.length]).toEqual([both, 2])

			// A copy with a `run` of its own may use another client, and a mock knows none.
			const rerouted = yield* counted(Effect.provideService(lookups, Db.Database, { ...db, run: ((...args: Parameters<typeof run>) => run(...args)) as typeof run }))
			expect([rerouted.value, rerouted.sent.length]).toEqual([both, 2])
			const mock = Layer.mock(Db.Database)({ dialect, run: (() => Effect.succeed([both[0]])) as never })
			expect(yield* Effect.provide(userById(1), mock)).toEqual(both[0])

			// A lookup cancelled before it is sent is not sent, on either.
			for (const service of [db, unknown]) {
				const cancelled = Effect.gen(function* () {
					yield* Fiber.interrupt(yield* Effect.forkChild(userById(1), { startImmediately: true }))
					return yield* userById(2)
				})
				const { value, sent } = yield* counted(Effect.provideService(cancelled, Db.Database, service))
				expect([value, sent.length]).toEqual([both[1], 1])
			}
		}),
	)

	it.effect("findAllBy groups every row under its key, and a key with no rows gets an empty array", () =>
		Effect.gen(function* () {
			const usersInOrg = Db.findAllBy(CH.from(Users).select("id", "org").orderBy(["id", "asc"]).crossTenant(), { key: "org" })
			const { value, sent } = yield* counted(Effect.forEach(["a", "b", "z"], usersInOrg, { concurrency: "unbounded" }))
			expect(value).toEqual([
				[
					{ id: 1, org: "a" },
					{ id: 2, org: "a" },
				],
				[{ id: 3, org: "b" }],
				[],
			])
			assert.strictEqual(sent.length, 1)
		}),
	)

	it.effect("refuses a query with limit or offset, which would apply to the whole batch", () =>
		Effect.gen(function* () {
			const firstUser = Db.findById(CH.from(Users).select("id", "name").limit(1).crossTenant(), { key: "id" })
			const { value, sent } = yield* counted(Effect.flip(firstUser(1)))
			expect(value).toBeInstanceOf(CH.QueryBuilderError)
			assert.strictEqual(sent.length, 0)
		}),
	)
})
