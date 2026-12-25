// Mapping the rows of a stream a chunk at a time.
//
// `Stream.mapEffect` runs an Effect per element and emits each result as a chunk
// of its own, so every stage after it runs once per row as well. A driver hands
// rows over in chunks (a network read, a cursor batch), and what is done to a row
// here (parse it, decode it) almost never suspends: a plain loop over the chunk
// does the same work without the per-row cost.

import { Array as Arr, Effect, Exit, Stream } from "effect"

/** The result of an effect that has already ended, or `undefined`. `Exit.isExit` alone widens both types to `unknown`. */
export const settled = <A, E>(effect: Effect.Effect<A, E>): Exit.Exit<A, E> | undefined =>
	Exit.isExit(effect) ? (effect as Exit.Exit<any, any>) : undefined

/**
 * `Stream.mapEffect` over rows, in order, that keeps the chunks it is given.
 * A row whose effect fails ends the stream after the rows before it, as there.
 * An effect that is already an `Exit` costs no fiber step; any other is run.
 * `undefined` drops the row.
 */
export const mapRows =
	<A, B, E2>(f: (row: A, index: number) => Effect.Effect<B | undefined, E2>) =>
	<E, R>(self: Stream.Stream<A, E, R>): Stream.Stream<B, E | E2, R> =>
		Stream.suspend(() => {
			let index = 0
			// The failure of a row with rows before it in its chunk: they go out first.
			const mapChunk = Effect.fnUntraced(function* (chunk: Arr.NonEmptyReadonlyArray<A>) {
				const rows: Array<B> = []
				for (const row of chunk) {
					const effect = f(row, index++)
					const exit = settled(effect) ?? (yield* Effect.exit(effect))
					if (Exit.isFailure(exit)) return { rows, failure: Exit.failCause(exit.cause) }
					if (exit.value !== undefined) rows.push(exit.value)
				}
				return { rows, failure: undefined }
			})
			return Stream.transformPull(self, (pull) =>
				Effect.sync(() => {
					let failure: Exit.Exit<never, E2> | undefined
					const next: Effect.Effect<Arr.NonEmptyReadonlyArray<B>, Effect.Error<typeof pull> | E2> = Effect.suspend(() =>
						failure !== undefined
							? failure
							: Effect.flatMap(Effect.flatMap(pull, mapChunk), (mapped) => {
									failure = mapped.failure
									return Arr.isReadonlyArrayNonEmpty(mapped.rows) ? Effect.succeed(mapped.rows) : next
								}),
					)
					return next
				}),
			)
		})
