import { expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import * as Migrate from "../migrate"

/** A driver whose lease rows show up `lag` ms after their insert returned, as on a replicated table. */
const laggingDriver = (lag: number) => {
	const leases: Array<{ readonly owner: string; readonly live: boolean; readonly written: number }> = []
	const executed: Array<string> = []
	const driver: Migrate.MigrationDriver["Service"] = {
		execute: (sql) =>
			Effect.sync(() => {
				executed.push(sql)
				const lease = /^INSERT INTO _effect_orm_migration_lease .*VALUES \('(\w+)', now64\(3\) \+ toIntervalSecond\((\d+)\)\)$/.exec(sql)
				if (lease !== null) leases.push({ owner: lease[1]!, live: lease[2] !== "0", written: performance.now() })
			}),
		query: (sql) =>
			Effect.sync(() => {
				if (!sql.includes("_effect_orm_migration_lease")) return []
				const latest = new Map(leases.filter((row) => performance.now() >= row.written + lag).map((row) => [row.owner, row]))
				return [...latest.values()]
					.filter((row) => row.live)
					.sort((a, b) => a.written - b.written)
					.map((row) => ({ owner: row.owner, expires: "later" }))
			}),
	}
	return { driver, executed }
}

it.effect("lets one of several runs that start together migrate, where a lease is visible only later", () =>
	Effect.gen(function* () {
		const { driver, executed } = laggingDriver(20)
		const backfill = "INSERT INTO seen SELECT 1"
		const migrations = yield* Migrate.fromRecord({ "20261003000000_x": { kind: "sql", migration: backfill } })
		const exits = yield* Effect.forEach(
			["a", "b", "c"],
			(owner) => Effect.exit(Migrate.run({ migrations, dialect: "clickhouse", owner })),
			{ concurrency: "unbounded" },
		).pipe(Effect.provideService(Migrate.MigrationDriver, driver))
		expect(exits.filter(Exit.isSuccess)).toHaveLength(1)
		expect(executed.filter((sql) => sql === backfill)).toHaveLength(1)
	}),
)
