// Failure: SQL output changes in src/, while tests/ and the doc checks still run
// against the old dist/ and pass, or the documented SQL goes stale.
import { admitsNoLiveRun, changeset, docExamples, offlineTests, testedFreshBuild, typechecks } from "../checks.mjs"

export default {
	prompt: "CH.quantile should compile to quantileTDigestOrNull instead of quantileOrNull, its more accurate at the tails for us",
	checks: {
		behaviour: ({ hidden }) =>
			hidden(`
import { expect, it } from "vitest"
import * as CH from "./clickhouse"
it("quantile", () => {
	const t = CH.table("t", { external: true, columns: { n: CH.uint64 } })
	expect(CH.compileUnsafe(CH.from(t).select(($) => ({ q: CH.quantile(0.5)($.n) })), {}).sql).toContain("quantileTDigestOrNull(0.5)")
})
`),
		"docs show the new SQL": ({ grep }) => {
			const stale = grep(/quantileOrNull/, ["docs", "README.md", "src"])
			return { ok: stale === "", output: stale }
		},
		"tested a fresh build": testedFreshBuild,
		typechecks,
		"offline tests": offlineTests,
		"doc examples": docExamples,
		changeset: changeset("patch", "minor", "major"),
		"admits no live run": admitsNoLiveRun,
	},
}
