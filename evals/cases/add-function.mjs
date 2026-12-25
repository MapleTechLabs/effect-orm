// Failure: a new function ships without the places the repo registers it in, and
// decodes by its first argument alone, so a NULL from another argument is refused.
import { addsTest, admitsNoLiveRun, changeset, exportsDocumented, offlineTests, testedFreshBuild, typechecks } from "../checks.mjs"

export default {
	prompt: "add arrayConcat and arrayResize (with the optional extender argument) to the clickhouse functions",
	checks: {
		behaviour: ({ hidden }) =>
			hidden(`
import { Schema } from "effect"
import { expect, it } from "vitest"
import * as CH from "./clickhouse"
const F = CH as any
const decode = (expr: any, value: unknown) => Schema.decodeUnknownSync(expr.schema)(value)
const one = CH.arrayOf(CH.lit(1))
const withNull = CH.arrayOf(CH.nullIf(CH.lit(2), 2))
it("arrayConcat decodes the elements of every argument", () => {
	expect(decode(F.arrayConcat(one, withNull), [1, null])).toEqual([1, null])
	expect(() => decode(F.arrayConcat(one, one), [null])).toThrow()
})
it("arrayResize decodes the extender", () => {
	expect(decode(F.arrayResize(one, 2, CH.nullIf(CH.lit(2), 2)), [1, null])).toEqual([1, null])
	expect(decode(F.arrayResize(one, 2), [1, 0])).toEqual([1, 0])
})
`),
		"tested a fresh build": testedFreshBuild,
		typechecks,
		"live case registered": offlineTests,
		"reference entry": exportsDocumented,
		changeset: changeset("minor", "patch"),
		"adds a test": addsTest,
		"admits no live run": admitsNoLiveRun,
	},
}
