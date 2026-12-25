import { configDefaults, defineConfig } from "vitest/config"

// Read V8 coverage of their whole process, and leave its profiler on until the process exits:
// what else that process has loaded changes what they read, and slows whatever runs there after them.
const readsCoverage = ["effect-prop/test/Coverage.test.ts", "tests/fuzz/terminal-clauses.fuzz.test.ts"]
// A soak (tests/fuzz/README.md) is guided by the same coverage in every fuzz test.
const soak = Number(process.env.FUZZ_SCALE ?? "1") > 1

export default defineConfig({
	test: {
		globalSetup: ["./scripts/fresh-build.mjs", "./tests/pglite-snapshot.setup.ts"],
		// A PGlite or workerd start takes seconds on a busy machine; the default of 5 fails tests that are only waiting.
		testTimeout: 30_000,
		hookTimeout: 30_000,
		projects: [
			{
				extends: true,
				test: {
					name: "shared",
					// Test files share worker processes, so `effect` and the library load once per worker, not once per file.
					// Module state therefore outlives a file: close what you open, and let it open again.
					isolate: soak,
					// Fails a file that leaves the process changed.
					setupFiles: ["./tests/process-state.setup.ts"],
					exclude: [...configDefaults.exclude, ...readsCoverage],
				},
			},
			{ extends: true, test: { name: "own process", isolate: true, include: readsCoverage } },
		],
	},
})
