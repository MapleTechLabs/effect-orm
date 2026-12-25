import { defineConfig } from "vitest/config"

export default defineConfig({
	test: {
		globalSetup: "./tests/pglite-snapshot.setup.ts",
		// A PGlite or workerd start takes seconds on a busy machine; the default of 5 fails tests that are only waiting.
		testTimeout: 30_000,
		hookTimeout: 30_000,
	},
})
