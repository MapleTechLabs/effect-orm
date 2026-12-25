import { expect, it } from "@effect/vitest"
import { Effect, Exit, Fiber } from "effect"
import * as Migrate from "../migrate"

const sleep = (ms: number) => Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, ms)))
const statements = Array.from({ length: 8 }, (_, step) => `INSERT INTO seen SELECT ${step}`)

/**
 * Runs of one migration on a ledger whose lease rows show up `lag` ms after their
 * insert returned, as on a replicated table. `clock` is the server's.
 */
const setup = (lag: number, clock: () => number = Date.now) =>
	Effect.gen(function* () {
		const migrations = yield* Migrate.fromRecord({
			"20261003000000_x": { kind: "sql", migration: statements.join(`\n${Migrate.STATEMENT_BREAKPOINT}\n`) },
		})
		const rows: Array<{ readonly owner: string; readonly taken: number; readonly expires: number; readonly visible: number }> = []
		const ran: Array<string> = []
		const insert = /^INSERT INTO _effect_orm_migration_lease .*VALUES \('(\w+)', now64\(3\)(?: \+ toIntervalSecond\((\d+)\))?(?:, (.+))?\)$/
		/** What a `written_at` expression of the runner gives at `now`. */
		const stamp = (sql: string | undefined, now: number): number => {
			if (sql === undefined) return now
			const taken = /toInt64\((\d+)\)/.exec(sql)
			const time = (taken === null ? now : Number(taken[1])) + (sql.includes("toIntervalMillisecond(1)") ? 1 : 0)
			return sql.startsWith("greatest(now64(3), ") ? Math.max(now, time) : time
		}
		/** `late`: how long this run stalls between reading the leases and writing its own. */
		const run = (owner: string, late = 0) => {
			let stall = late
			const driver: Migrate.MigrationDriver["Service"] = {
				execute: (sql) =>
					Effect.gen(function* () {
						if (statements.includes(sql)) {
							ran.push(sql)
							yield* sleep(15)
						}
						if (!sql.startsWith("INSERT INTO _effect_orm_migration_lease")) return
						if (stall > 0) yield* sleep(stall)
						stall = 0
						const [, by, seconds = "0", writtenAt] = insert.exec(sql)!
						const now = clock()
						rows.push({ owner: by!, taken: stamp(writtenAt, now), expires: now + Number(seconds) * 1000, visible: Date.now() + lag })
					}),
				query: (sql) =>
					Effect.sync(() => {
						if (!sql.includes("_effect_orm_migration_lease")) return []
						const now = clock()
						const latest = new Map<string, (typeof rows)[number]>()
						for (const row of rows.filter((row) => row.visible <= Date.now())) {
							const other = latest.get(row.owner)
							if (other === undefined || row.taken > other.taken || (row.taken === other.taken && row.expires > other.expires)) latest.set(row.owner, row)
						}
						return [...latest.values()]
							.filter((row) => row.expires > now)
							.sort((a, b) => a.taken - b.taken || (a.owner < b.owner ? -1 : 1))
							.map((row) => ({ owner: row.owner, expires: String(row.expires), taken: String(row.taken) }))
					}),
			}
			return Migrate.run({ migrations, dialect: "clickhouse", owner }).pipe(Effect.provideService(Migrate.MigrationDriver, driver))
		}
		return { run, ran }
	})

it.effect("lets one of several runs that start together migrate, where a lease is visible only later", () =>
	Effect.gen(function* () {
		const { run, ran } = yield* setup(20)
		const exits = yield* Effect.forEach(["a", "b", "c"], (owner) => Effect.exit(run(owner)), { concurrency: "unbounded" })
		expect(exits.filter(Exit.isSuccess)).toHaveLength(1)
		expect(ran).toEqual(statements)
	}),
)

it.effect("keeps a run that took its lease a little later out, however often the first one renewed", () =>
	Effect.gen(function* () {
		const { run, ran } = yield* setup(20)
		// Neither sees the other's lease before it writes its own.
		const [first, late] = yield* Effect.all([Effect.exit(run("a")), Effect.exit(run("b", 50))], { concurrency: "unbounded" })
		expect([Exit.isSuccess(first), Exit.isSuccess(late)]).toEqual([true, false])
		expect(ran).toEqual(statements)
	}),
)

it.effect("releases the lease of a run interrupted before it starts", () =>
	Effect.gen(function* () {
		const { run, ran } = yield* setup(0)
		const fiber = yield* Effect.forkChild(run("a"), { startImmediately: true })
		yield* sleep(40)
		yield* Fiber.interrupt(fiber)
		expect(ran).toEqual([])
		yield* sleep(2)
		expect(yield* run("b")).toHaveLength(1)
	}),
)

it.effect("releases a lease whose release is stored in the same millisecond", () =>
	Effect.gen(function* () {
		const now = Date.now()
		const { run } = yield* setup(0, () => now)
		expect(yield* run("a")).toHaveLength(1)
		const fiber = yield* Effect.forkChild(run("b"), { startImmediately: true })
		yield* sleep(40)
		yield* Fiber.interrupt(fiber)
		yield* sleep(2)
		// Fails with MigrateLeaseHeld if the finished or the interrupted run still holds one.
		yield* run("c")
	}),
)
