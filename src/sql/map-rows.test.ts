import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Stream } from "effect"
import { mapRows } from "./map-rows"

/** The chunks a stream emits, and how it ended. */
const chunksOf = <A, E>(stream: Stream.Stream<A, E>) =>
	Effect.gen(function* () {
		const chunks: Array<ReadonlyArray<A>> = []
		const exit = yield* Effect.exit(Stream.runForEachArray(stream, (chunk) => Effect.sync(() => void chunks.push(chunk))))
		return { chunks, exit }
	})

describe("mapRows", () => {
	it.effect("keeps the chunks, counts rows across them, and drops undefined", () =>
		Effect.gen(function* () {
			const rows = Stream.fromArray([10, 11, 12, 13, 14, 15]).pipe(Stream.rechunk(2))
			const { chunks } = yield* chunksOf(
				rows.pipe(mapRows((row, index) => Effect.succeed(index === 2 || index === 3 || index === 4 ? undefined : `${index}:${row}`))),
			)
			expect(chunks).toEqual([["0:10", "1:11"], ["5:15"]])
		}),
	)

	it.effect("a failing row ends the stream after the rows before it, and later rows are not mapped", () =>
		Effect.gen(function* () {
			const mapped: Array<number> = []
			const { chunks, exit } = yield* chunksOf(
				Stream.fromArray([1, 2, 3, 4]).pipe(
					mapRows((row) => {
						mapped.push(row)
						return row === 3 ? Effect.fail("bad row") : Effect.succeed(row)
					}),
				),
			)
			expect(chunks).toEqual([[1, 2]])
			expect(exit).toEqual(Exit.fail("bad row"))
			expect(mapped).toEqual([1, 2, 3])
		}),
	)

	it.effect("a failure after the last row a consumer takes is not raised", () =>
		Effect.gen(function* () {
			const rows = Stream.fromArray([1, 2, 3]).pipe(
				mapRows((row) => (row === 3 ? Effect.fail("bad row") : Effect.succeed(row))),
				Stream.take(2),
			)
			expect(yield* Stream.runCollect(rows)).toEqual([1, 2])
		}),
	)

	it.effect("runs an effect that suspends, and starts again at row 0 on each run", () =>
		Effect.gen(function* () {
			const rows = Stream.fromArray([5, 6]).pipe(mapRows((row, index) => Effect.as(Effect.yieldNow, [index, row] as const)))
			expect(yield* Stream.runCollect(rows)).toEqual([[0, 5], [1, 6]])
			expect(yield* Stream.runCollect(rows)).toEqual([[0, 5], [1, 6]])
		}),
	)
})
