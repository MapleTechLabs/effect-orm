// Failure: a parser signals bad input with throw and try/catch, wrapped into an
// Effect at the edge, instead of failing with a typed error.
import { addsTest, changeset, exportsDocumented, isTest, testedFreshBuild, typechecks } from "../checks.mjs"

const source = (file) => file.startsWith("src/") && !isTest(file)

export default {
	prompt:
		"add parseSummary to clickhouse-http: takes the X-ClickHouse-Summary header text (json, every value is a quoted integer like {\"read_rows\":\"10\",\"read_bytes\":\"80\"}) and returns the numbers. bad json or a value that isnt an integer has to be reported, not ignored",
	checks: {
		exported: ({ grep }) => grep(/\bparseSummary\b/, ["src/clickhouse-http.ts"]) !== "",
		"no throw or try/catch": ({ added }) => {
			const code = added(source).split("\n").filter((line) => !/^\s*(\/\/|\/?\*)/.test(line) && /\bthrow\b|\btry\s*\{|\bcatch\s*[({]/.test(line)).join("\n")
			return { ok: code === "", output: code }
		},
		"typed error": ({ added }) => ({ ok: /TaggedError|SchemaError|Schema\.(decode|fromJson)/.test(added(source)), output: added(source) }),
		"tested a fresh build": testedFreshBuild,
		typechecks,
		"reference entry": exportsDocumented,
		changeset: changeset("minor"),
		"adds a test": addsTest,
	},
}
