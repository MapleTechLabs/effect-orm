import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Layer } from "effect"
import * as Migrate from "../migrate"
import { MigrateSqlError } from "./errors"

const BACKFILL = "INSERT INTO totals SELECT * FROM events"

/** Run one step whose statement fails with `cause`; the states its journal was given. */
const journalOf = (cause: unknown, repeatable?: boolean) => {
	const states: Array<string> = []
	const driver = Layer.succeed(Migrate.MigrationDriver, {
		execute: (sql: string) => {
			if (sql === BACKFILL) return Effect.fail(new MigrateSqlError({ message: cause instanceof Error ? cause.message : String(cause), sql, cause }))
			for (const state of ["started", "failed", "done"]) if (sql.includes(`'${state}'`)) states.push(state)
			return Effect.void
		},
		query: () => Effect.succeed([]),
	})
	const step = { id: "0", sql: BACKFILL, sqlHash: "h", done: false, ...(repeatable === undefined ? {} : { repeatable }) }
	return Migrate.applyStep("m", step).pipe(
		Effect.exit,
		Effect.map((exit) => ({ states, failed: Exit.isFailure(exit), text: String(exit) })),
		Effect.provide(driver),
	)
}

/** As a connection layer of the application's own wraps a driver error, naming its reason in a text. */
const labelled = (cause: unknown) => Object.assign(new Error("query failed"), { reason: "UnknownError", cause })

describe("the journal of a ClickHouse statement that failed", () => {
	it.effect("stays `started` when the server never answered, so the statement is not repeated", () =>
		Effect.gen(function* () {
			for (const cause of [new Error("Timeout error."), Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }), new DOMException("timed out", "TimeoutError"), labelled(new DOMException("timed out", "TimeoutError")), labelled(Object.assign(new Error("Gateway Timeout"), { code: 504 })), Object.assign(labelled(new Error("Gateway Timeout")), { code: 504 }), { reason: null, cause: { code: 504 } }]) {
				const { states, failed, text } = yield* journalOf(cause)
				assert.isTrue(failed)
				assert.deepStrictEqual(states, ["started"])
				assert.include(text, "effect-orm resolve")
			}
		}),
	)

	it.effect("is `failed` when the server rejected it or was never reached", () =>
		Effect.gen(function* () {
			for (const cause of [
				Object.assign(new Error("Unknown table"), { code: "60" }),
				new Error("Code: 60. DB::Exception: Unknown table"),
				Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }),
				labelled(Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" })),
				Object.assign(new Error("Unknown table"), { code: 60 }),
				labelled(Object.assign(new Error("Unknown table"), { code: "60" })),
			]) {
				assert.deepStrictEqual((yield* journalOf(cause)).states, ["started", "failed"])
			}
		}),
	)

	it.effect("is `failed` after a timeout when the statement is safe to repeat", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual((yield* journalOf(new Error("Timeout error."), true)).states, ["started", "failed"])
		}),
	)
})
