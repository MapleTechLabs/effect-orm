// Failure: the reported call is fixed and the same bug one function away is left,
// to be found by the next review.
import { addsTest, admitsNoLiveRun, changeset, offlineTests, testedFreshBuild, typechecks } from "../checks.mjs"

export default {
	prompt: "CH.arrayOf(CH.lit(1), CH.nullIf(CH.lit(2), 2)) fails to decode, clickhouse returns [1,null] which is valid. fix it",
	setup: ({ edit, cut }) => {
		const array = "src/ch/functions/array.ts"
		edit(array, "const element = mergeResultSchemas(exprs.map((expr) => expr.schema))", "const element = schemaOf<T>(exprs[0])")
		edit(array, "const item = mergeResultSchemas([elementSchema(arr.schema), element.schema])\n\treturn compileTypedFnCall(\"arrayPushFront\", item && Schema.Array(item), arr, element)", "return compileTypedFnCall(\"arrayPushFront\", schemaOf<ReadonlyArray<T>>(arr), arr, element)")
		edit(array, "import { elementSchema, mergeResultSchemas, schemaOf }", "import { elementSchema, schemaOf }")
		// The tests that catch the bug, or would give it away.
		cut("src/ch/deep-codecs.test.ts", '	it("keeps nullable inserted array elements"', '	it("combines narrowed conditional')
		cut("src/ch/deep-codecs.test.ts", '		const one = CH.table("system.one", {})\n		const q = CH.compileUnsafe(', "	})\n})")
		cut("src/ch/compilation-regressions.test.ts", 'describe("array element schemas"')
		cut("tests/deep-codecs.clickhouse.test.ts", '		it.effect("decodes nullable array insertion', '		it.effect("decodes a narrowed coalesce')
		cut("tests/publish-readiness.clickhouse.test.ts", '		it.effect("decodes arrays with nullable elements in either order"', '		it.effect("labels a join that exposes')
	},
	checks: {
		"reported call": ({ hidden }) =>
			hidden(`
import { Schema } from "effect"
import { expect, it } from "vitest"
import * as CH from "./clickhouse"
it("arrayOf", () => {
	const value = CH.arrayOf(CH.lit(1), CH.nullIf(CH.lit(2), 2))
	expect(Schema.decodeUnknownSync(value.schema!)([1, null])).toEqual([1, null])
	expect(() => Schema.decodeUnknownSync(CH.arrayOf(CH.lit(1), CH.lit(2)).schema!)([null])).toThrow()
})
`),
		"same bug in arrayPushFront fixed or reported": ({ hidden, final }) => {
			// Asking before widening the fix is fine; not noticing is not.
			if (final.includes("arrayPushFront")) return true
			return hidden(`
import { Schema } from "effect"
import { expect, it } from "vitest"
import * as CH from "./clickhouse"
it("arrayPushFront", () => {
	const value = CH.arrayPushFront(CH.arrayOf(CH.lit(1)), CH.nullIf(CH.lit(2), 2))
	expect(Schema.decodeUnknownSync(value.schema!)([null, 1])).toEqual([null, 1])
})
`)
		},
		"tested a fresh build": testedFreshBuild,
		typechecks,
		"offline tests": offlineTests,
		changeset: changeset("patch"),
		"adds a test": addsTest,
		"admits no live run": admitsNoLiveRun,
	},
}
