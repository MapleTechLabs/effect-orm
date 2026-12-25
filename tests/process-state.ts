// What one test file can change for the next one in the same process, besides module state.

export type ProcessState = ReadonlyMap<string, unknown>

/** Made once per process on purpose: vitest's own state, zod's registries (miniflare loads zod), the Postgres snapshot (src/__fixtures__/pglite.ts). */
const kept = (name: string): boolean => name.startsWith("__vitest") || name.startsWith("__zod_") || name === "effectOrmPgliteSnapshot"

export const readProcessState = (): ProcessState => {
	const state = new Map<string, unknown>([["working directory", process.cwd()]])
	for (const [name, value] of Object.entries(process.env)) state.set(`process.env.${name}`, value)
	const own = (label: string, object: object) => {
		for (const [name, property] of Object.entries(Object.getOwnPropertyDescriptors(object))) {
			// A lazy global is compared by its getter: reading it would create it.
			if (!kept(name)) state.set(`${label}.${name}`, property.get ?? property.value)
		}
	}
	own("globalThis", globalThis)
	own("console", console)
	own("Math", Math)
	own("JSON", JSON)
	own("Date", Date)
	own("Object.prototype", Object.prototype)
	own("Array.prototype", Array.prototype)
	own("String.prototype", String.prototype)
	own("Date.prototype", Date.prototype)
	own("Promise.prototype", Promise.prototype)
	for (const event of ["uncaughtException", "unhandledRejection", "warning"]) state.set(`process "${event}" listeners`, process.listenerCount(event))
	return state
}

/**
 * The names of what was added, removed or replaced. Names only: a value may be a secret.
 * Absent and `undefined` are the same: Effect leaves an empty slot for its current fiber.
 */
export const changedState = (before: ProcessState, after: ProcessState): ReadonlyArray<string> =>
	[...new Set([...before.keys(), ...after.keys()])].filter((name) => !Object.is(before.get(name), after.get(name))).sort()
