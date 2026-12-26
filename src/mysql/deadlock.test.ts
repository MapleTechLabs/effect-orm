// A deadlock rolls back the whole transaction on MySQL 8.4 and MariaDB 11.4, and
// the connection then commits each statement on its own. Live when
// EFFECT_ORM_MYSQL_URL / EFFECT_ORM_MARIADB_URL are set.
import * as MysqlClient from "@effect/sql-mysql2/MysqlClient"
import { Deferred, Effect, Exit, Fiber, Redacted, Stream } from "effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import * as SqlClient from "effect/sql/SqlClient"
import type { Connection } from "effect/sql/SqlConnection"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { describe, expect, it } from "vitest"
import * as Db from "../database"
import * as MySQL from "../mysql"

const servers = [
	["mysql", process.env.EFFECT_ORM_MYSQL_URL, MySQL.mysqlDialect],
	["mariadb", process.env.EFFECT_ORM_MARIADB_URL, MySQL.mariadbDialect],
] as const

const unknown = (cause: unknown) => new SqlError({ reason: new UnknownError({ cause, message: "query failed", operation: "execute" }) })

/** The client over `connection`, as an application's own connection layer builds one: every driver error is an `UnknownError`. */
const relabelled = (acquirer: Effect.Effect<Connection, SqlError, any>) =>
	SqlClient.make({
		acquirer: Effect.map(acquirer, (connection) => {
			const relabel = <A>(effect: Effect.Effect<A, SqlError>) => Effect.mapError(effect, (error) => unknown(error.reason.cause))
			return {
				execute: (...args) => relabel(connection.execute(...args)),
				executeRaw: (...args) => relabel(connection.executeRaw(...args)),
				executeValues: (...args) => relabel(connection.executeValues(...args)),
				executeValuesUnprepared: (...args) => relabel(connection.executeValuesUnprepared(...args)),
				executeUnprepared: (...args) => relabel(connection.executeUnprepared(...args)),
				executeStream: (...args) => Stream.mapError(connection.executeStream(...args), (error) => unknown(error.reason.cause)),
			} satisfies Connection
		}),
		compiler: MysqlClient.makeCompiler(),
		spanAttributes: [],
		driver: "mysql2",
	}).pipe(Effect.provide(Reactivity.layer))

// mysql2's error for each number, and what a layer in between can wrap it in.
const driverError = (errno: number, code: string, sqlState: string) => Object.assign(new Error(code), { errno, code, sqlState, sqlMessage: code })
const deadlock = driverError(1213, "ER_LOCK_DEADLOCK", "40001")
const recordChanged = driverError(1020, "ER_CHECKREAD", "HY000")
const lockTimeout = driverError(1205, "ER_LOCK_WAIT_TIMEOUT", "HY000")

describe("a deadlock the client does not name", () => {
	/** The statements a transaction sends when its body catches `cause` and writes on, and how it ends. */
	const run = (cause: unknown, dialect: typeof MySQL.mysqlDialect = MySQL.mysqlDialect) => {
		const sent: Array<string> = []
		const execute = (sql: string) => Effect.suspend(() => (sent.push(sql), sql === "lose" ? Effect.fail(unknown(cause)) : Effect.succeed([])))
		const connection = {
			execute,
			executeRaw: execute,
			executeValues: execute,
			executeValuesUnprepared: execute,
			executeUnprepared: execute,
			executeStream: () => Stream.empty,
		} as unknown as Connection
		return Effect.gen(function* () {
			const client = yield* SqlClient.make({ acquirer: Effect.succeed(connection), compiler: MysqlClient.makeCompiler(), spanAttributes: [], driver: "mysql2" })
			const db = Db.fromSqlClient(client, { dialect })
			const exit = yield* Effect.exit(db.transaction(Effect.andThen(Effect.ignore(db.execute({ sql: "lose" })), db.execute({ sql: "after" }))))
			return { sent, error: Exit.isFailure(exit) ? yield* Effect.flip(exit) : undefined }
		}).pipe(Effect.provide(Reactivity.layer), Effect.scoped, Effect.runPromise)
	}

	it.each([
		["mysql2's error", deadlock],
		["an error around it", new Error("query failed", { cause: deadlock })],
		["an error whose reason is text", Object.assign(new Error("query failed"), { reason: "UnknownError", cause: deadlock })],
		["one without a SQLSTATE", driverError(1213, "ER_LOCK_DEADLOCK", "")],
		["MariaDB's changed record", recordChanged],
	])("ends the transaction and is contention: %s", async (_, cause) => {
		const { sent, error } = await run(cause, MySQL.mariadbDialect)
		expect(sent).not.toContain("after")
		expect(sent).not.toContain("COMMIT")
		expect(error).toMatchObject({ _tag: "@maple-dev/effect-orm/DatabaseError", errorCode: cause === recordChanged ? 1020 : 1213 })
		expect(Db.isContention(error)).toBe(true)
	})

	it("a lock wait timeout ends only its statement", async () => {
		const { sent, error } = await run(lockTimeout)
		expect(error).toBeUndefined()
		expect(sent.slice(-2)).toEqual(["after", "COMMIT"])
	})
})

for (const [name, url, dialect] of servers) {
	describe.skipIf(url === undefined)(`a deadlock in a transaction on ${name}`, () => {
		const locks = `deadlock_locks_${name}_${process.pid}`
		const log = `deadlock_log_${name}_${process.pid}`

		/**
		 * Log "before", lose a deadlock, log "after". `lose` wraps the statement that loses.
		 * The other transaction has written more rows, so the server picks this one.
		 */
		const run = (lose: (statement: Effect.Effect<void, Db.DatabaseError>, db: Db.DatabaseApi) => Effect.Effect<void, any>, options?: Db.TransactionOptions, unnamed = false) =>
			Effect.runPromise(
				Effect.gen(function* () {
					const client = yield* SqlClient.SqlClient
					const db = Db.fromSqlClient(unnamed ? yield* relabelled(client.reserve) : client, { dialect })
					const drop = Effect.orDie(db.execute({ sql: `DROP TABLE IF EXISTS \`${locks}\`, \`${log}\`` }))
					yield* drop
					return yield* Effect.gen(function* () {
						yield* db.execute({ sql: `CREATE TABLE \`${locks}\` (id INT PRIMARY KEY, n INT NOT NULL)` })
						yield* db.execute({ sql: `CREATE TABLE \`${log}\` (id INT AUTO_INCREMENT PRIMARY KEY, what VARCHAR(20) NOT NULL)` })
						yield* db.execute({ sql: `INSERT INTO \`${locks}\` VALUES ${Array.from({ length: 60 }, (_, i) => `(${i + 1}, 0)`).join(", ")}` })
						const lock = (where: string) => db.execute({ sql: `UPDATE \`${locks}\` SET n = n + 1 WHERE ${where}` })
						const write = (what: string) => db.execute({ sql: `INSERT INTO \`${log}\` (what) VALUES (?)`, parameters: [what] })
						const first = yield* Deferred.make<void>()
						const second = yield* Deferred.make<void>()
						const winner = yield* Effect.forkChild(
							db.transaction(
								Effect.gen(function* () {
									yield* Deferred.await(first)
									yield* lock("id >= 2")
									yield* Deferred.succeed(second, undefined)
									yield* lock("id = 1")
								}),
							),
						)
						let attempts = 0
						const exit = yield* Effect.exit(
							db.transaction(
								Effect.gen(function* () {
									attempts++
									yield* write("before")
									yield* lock("id = 1")
									yield* Deferred.succeed(first, undefined)
									yield* Deferred.await(second)
									yield* lose(lock("id = 2"), db)
									yield* write("after")
								}),
								options,
							),
						)
						yield* Fiber.join(winner)
						const rows = yield* db.query({ sql: `SELECT what FROM \`${log}\` ORDER BY id` })
						return { attempts, error: Exit.isFailure(exit) ? yield* Effect.flip(exit) : undefined, rows: rows.map((row) => row.what) }
					}).pipe(Effect.ensuring(drop))
				}).pipe(Effect.provide(MysqlClient.layer({ url: Redacted.make(url!) }))),
			)

		/** Log "before", wait for a row another transaction holds until the server gives up, log "after". */
		const waitForLock = () =>
			Effect.runPromise(
				Effect.gen(function* () {
					const db = Db.fromSqlClient(yield* SqlClient.SqlClient, { dialect })
					const table = `lock_wait_${name}_${process.pid}`
					const drop = Effect.orDie(db.execute({ sql: `DROP TABLE IF EXISTS \`${table}\`` }))
					const write = (what: string) => db.execute({ sql: `INSERT INTO \`${table}\` VALUES (?)`, parameters: [what] })
					yield* drop
					return yield* Effect.gen(function* () {
						yield* db.execute({ sql: `CREATE TABLE \`${table}\` (what VARCHAR(20) PRIMARY KEY)` })
						yield* write("held")
						const holds = yield* Deferred.make<void>()
						const done = yield* Deferred.make<void>()
						const holder = yield* Effect.forkChild(
							db.transaction(
								Effect.gen(function* () {
									yield* db.execute({ sql: `DELETE FROM \`${table}\` WHERE what = 'held'` })
									yield* Deferred.succeed(holds, undefined)
									yield* Deferred.await(done)
								}),
							),
						)
						yield* Deferred.await(holds)
						let waited: unknown
						const exit = yield* Effect.exit(
							db.transaction(
								Effect.gen(function* () {
									yield* db.execute({ sql: "SET SESSION innodb_lock_wait_timeout = 1" })
									yield* write("before")
									waited = yield* Effect.flip(db.execute({ sql: `DELETE FROM \`${table}\` WHERE what = 'held'` }))
									yield* write("after")
								}),
							),
						)
						yield* Deferred.succeed(done, undefined)
						yield* Fiber.join(holder)
						const rows = yield* db.query({ sql: `SELECT what FROM \`${table}\` ORDER BY what DESC` })
						return { waited, error: Exit.isFailure(exit) ? yield* Effect.flip(exit) : undefined, rows: rows.map((row) => row.what) }
					}).pipe(Effect.ensuring(drop))
				}).pipe(Effect.provide(MysqlClient.layer({ url: Redacted.make(url!) }))),
			)

		const cases = [
			["a statement", (statement: Effect.Effect<void, Db.DatabaseError>) => statement],
			["a nested transaction", (statement: Effect.Effect<void, Db.DatabaseError>, db: Db.DatabaseApi) => db.transaction(statement)],
		] as const

		for (const [where, lose] of cases) {
			it(`caught around ${where}, it fails the transaction and keeps none of it`, async () => {
				const { error, rows } = await run((statement, db) => Effect.ignore(lose(statement, db)))
				expect(rows).toEqual([])
				expect(error).toMatchObject({ _tag: "@maple-dev/effect-orm/DatabaseError", reason: "DeadlockError" })
			})

			it(`in ${where}, retry: "contention" runs the whole transaction again`, async () => {
				expect(await run(lose, { retry: "contention" })).toEqual({ attempts: 2, error: undefined, rows: ["before", "after"] })
			})
		}

		it("holds for a client that does not name the deadlock", async () => {
			const { error, rows } = await run((statement) => Effect.ignore(statement), undefined, true)
			expect(rows).toEqual([])
			expect(error).toMatchObject({ _tag: "@maple-dev/effect-orm/DatabaseError", reason: "UnknownError", errorCode: 1213 })
			expect(await run((statement) => statement, { retry: "contention" }, true)).toEqual({ attempts: 2, error: undefined, rows: ["before", "after"] })
		})

		it("keeps the rest of a transaction that caught a lock wait timeout", async () => {
			const { error, rows, waited } = await waitForLock()
			expect(waited).toMatchObject({ errorCode: 1205 })
			expect(error).toBeUndefined()
			expect(rows).toEqual(["before", "after"])
		})

		it("a defect after it in a nested transaction stays a defect", async () => {
			const died = run((statement, db) => db.transaction(Effect.andThen(Effect.ignore(statement), Effect.die(new Error("boom")))))
			await expect(died).rejects.toThrow("boom")
		})
	})
}

// Off by default on the MariaDB 11.4 of CI, on since 11.6.2.
describe.skipIf(process.env.EFFECT_ORM_MARIADB_URL === undefined)("a row that changed after the snapshot on mariadb", () => {
	const url = Redacted.make(process.env.EFFECT_ORM_MARIADB_URL ?? "")
	const table = `record_changed_${process.pid}`

	/** Log "before", write to a row another connection changed after the snapshot, catch that, log "after". */
	const run = (transaction: (db: Db.DatabaseApi, sql: SqlClient.SqlClient, body: Effect.Effect<void, Db.DatabaseError>) => Effect.Effect<void, any>, caught: boolean) =>
		Effect.gen(function* () {
			const other = Db.fromSqlClient(yield* MysqlClient.make({ url }), { dialect: MySQL.mariadbDialect })
			// One connection, so that the session setting holds for the transaction.
			const sql = yield* MysqlClient.make({ url, maxConnections: 1 })
			const db = Db.fromSqlClient(sql, { dialect: MySQL.mariadbDialect })
			const drop = Effect.orDie(other.execute({ sql: `DROP TABLE IF EXISTS \`${table}\`` }))
			yield* drop
			return yield* Effect.gen(function* () {
				yield* other.execute({ sql: `CREATE TABLE \`${table}\` (id INT PRIMARY KEY, what VARCHAR(20) NOT NULL)` })
				yield* other.execute({ sql: `INSERT INTO \`${table}\` VALUES (1, 'row')` })
				yield* db.execute({ sql: "SET SESSION innodb_snapshot_isolation = ON" })
				let attempts = 0
				let error: unknown
				const body = Effect.gen(function* () {
					attempts++
					yield* db.query({ sql: `SELECT * FROM \`${table}\`` })
					yield* db.execute({ sql: `INSERT INTO \`${table}\` VALUES (2, 'before')` })
					if (attempts === 1) yield* other.execute({ sql: `UPDATE \`${table}\` SET what = 'changed' WHERE id = 1` })
					const write = db.execute({ sql: `UPDATE \`${table}\` SET what = 'mine' WHERE id = 1` })
					yield* caught ? Effect.catch(write, (failure) => Effect.sync(() => void (error = failure))) : write
					yield* db.execute({ sql: `INSERT INTO \`${table}\` VALUES (3, 'after')` })
				})
				const exit = yield* Effect.exit(transaction(db, sql, body))
				const rows = yield* other.query({ sql: `SELECT what FROM \`${table}\` ORDER BY id` })
				return { attempts, error, failure: Exit.isFailure(exit) ? yield* Effect.flip(exit) : undefined, rows: rows.map((row) => row.what) }
			}).pipe(Effect.ensuring(drop))
		}).pipe(Effect.scoped, Effect.provide(Reactivity.layer), Effect.runPromise)

	it("the server itself drops what the transaction wrote before, and keeps what follows", async () => {
		const { error, failure, rows } = await run((_, sql, body) => sql.withTransaction(body), true)
		expect(error).toMatchObject({ errorCode: 1020 })
		expect(failure).toBeUndefined()
		expect(rows).toEqual(["changed", "after"])
	})

	it("caught, it fails the transaction and keeps none of it", async () => {
		const { failure, rows } = await run((db, _, body) => db.transaction(body), true)
		expect(failure).toMatchObject({ _tag: "@maple-dev/effect-orm/DatabaseError", errorCode: 1020 })
		expect(rows).toEqual(["changed"])
	})

	it('retry: "contention" runs the whole transaction again', async () => {
		const { attempts, failure, rows } = await run((db, _, body) => db.transaction(body, { retry: "contention" }), false)
		expect(failure).toBeUndefined()
		expect(attempts).toBe(2)
		expect(rows).toEqual(["mine", "before", "after"])
	})
})
