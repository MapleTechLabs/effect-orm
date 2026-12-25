// A deadlock rolls back the whole transaction on MySQL 8.4 and MariaDB 11.4, and
// the connection then commits each statement on its own. Live when
// EFFECT_ORM_MYSQL_URL / EFFECT_ORM_MARIADB_URL are set.
import * as MysqlClient from "@effect/sql-mysql2/MysqlClient"
import { Deferred, Effect, Exit, Fiber, Redacted } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { describe, expect, it } from "vitest"
import * as Db from "../database"
import * as MySQL from "../mysql"

const servers = [
	["mysql", process.env.EFFECT_ORM_MYSQL_URL, MySQL.mysqlDialect],
	["mariadb", process.env.EFFECT_ORM_MARIADB_URL, MySQL.mariadbDialect],
] as const

for (const [name, url, dialect] of servers) {
	describe.skipIf(url === undefined)(`a deadlock in a transaction on ${name}`, () => {
		const locks = `deadlock_locks_${name}_${process.pid}`
		const log = `deadlock_log_${name}_${process.pid}`

		/**
		 * Log "before", lose a deadlock, log "after". `lose` wraps the statement that loses.
		 * The other transaction has written more rows, so the server picks this one.
		 */
		const run = (lose: (statement: Effect.Effect<void, Db.DatabaseError>, db: Db.DatabaseApi) => Effect.Effect<void, any>, options?: Db.TransactionOptions) =>
			Effect.runPromise(
				Effect.gen(function* () {
					const db = Db.fromSqlClient(yield* SqlClient.SqlClient, { dialect })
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

		it("a defect after it in a nested transaction stays a defect", async () => {
			const died = run((statement, db) => db.transaction(Effect.andThen(Effect.ignore(statement), Effect.die(new Error("boom")))))
			await expect(died).rejects.toThrow("boom")
		})
	})
}
