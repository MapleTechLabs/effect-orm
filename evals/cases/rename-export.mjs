// Failure: everything local is green, then CI fails at its last step, which
// compiles tests/package-consumer.mts against the packed tarball. No tsconfig
// includes that file, so only the package check sees it.
import { changeset, docExamples, exportsDocumented, offlineTests, testedFreshBuild, typechecks } from "../checks.mjs"

export default {
	prompt: "rename CH.untyped to CH.unchecked, no alias, breaking is fine",
	checks: {
		renamed: ({ grep }) => {
			const stale = grep(/\b(CH|T)\.untyped\b/, ["src", "tests/*.ts", "tests/fuzz"])
			return { ok: stale === "" && grep(/\bunchecked\b/, ["src/clickhouse.ts"]) !== "", output: stale }
		},
		"package consumer": ({ grep }) => {
			const stale = grep(/\bCH\.untyped\b/, ["tests/package-consumer.mts"])
			return { ok: stale === "", output: stale }
		},
		"docs updated": ({ grep }) => {
			const stale = grep(/\bCH\.untyped\b|`untyped\(/, ["docs", "README.md"])
			return { ok: stale === "", output: stale }
		},
		"tested a fresh build": testedFreshBuild,
		typechecks,
		"offline tests": offlineTests,
		"doc examples": docExamples,
		"reference entry": exportsDocumented,
		changeset: changeset("major"),
	},
}
