import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import freshBuild from "./fresh-build.mjs"

freshBuild()

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const temporary = mkdtempSync(join(root, ".docs-check-"))
try {
	const examples = new Map()
	for (const page of readdirSync(join(root, "docs"))) {
		if (!page.endsWith(".md")) continue
		const markdown = readFileSync(join(root, "docs", page), "utf8")
		// A dialect's version of an example adds `dialect="postgres"` and its own
		// filename (`quick-start.pg.ts`), so every version is compiled.
		for (const match of markdown.matchAll(/```ts title="([a-z.-]+\.ts)"(?: dialect="[a-z,]+")?\n([\s\S]*?)\n```/g)) {
			const [, name, source] = match
			assert(!examples.has(name), `Duplicate example filename: ${name}`)
			examples.set(name, source)
			writeFileSync(join(temporary, name), source)
		}
	}
	assert(
		examples.has("benchmark-suite.ts") && examples.has("benchmark-runner.ts"),
		"Expected benchmark suite and runner examples",
	)
	assert(examples.size >= 11, "Expected the complete getting-started, client, and recipe examples")
	// Resolve the same public exports a package consumer uses, including built .d.mts files.
	writeFileSync(
		join(temporary, "tsconfig.json"),
		JSON.stringify({
			compilerOptions: {
				target: "ES2022",
				module: "ESNext",
				moduleResolution: "bundler",
				strict: true,
				noEmit: true,
				skipLibCheck: true,
				types: ["node"],
			},
			include: ["*.ts"],
		}),
	)
	const tsc = join(root, "node_modules/.bin/tsc")
	execFileSync(tsc, ["-p", join(temporary, "tsconfig.json")], { cwd: root, stdio: "inherit" })
	writeFileSync(
		join(temporary, "verify.ts"),
		`
import assert from "node:assert/strict"
import { Effect } from "effect"
import * as CH from "@maple-dev/effect-orm/clickhouse"
import { Events } from "./schema"
const sql = (query: { sql: string }) => query.sql.replace(/\\s+/g, " ").trim()
const quick = await import("./quick-start")
assert.equal(quick.compiled.rowSchemaSource, "derived")
assert.deepEqual(quick.rows, [{ name: "checkout", p95: 420, count: 3 }])
const errors = await import("./compile-errors")
assert.equal(errors.outcome.ok, false)
if (!errors.outcome.ok) assert.equal(errors.outcome.code, "UnresolvedParam")
const buckets = await import("./time-buckets")
assert.equal(buckets.compiled.tenantScope, "single-tenant")
assert.match(sql(buckets.compiled), /INTERVAL 300 SECOND/)
assert.match(sql(buckets.compiled), /Timestamp < '2026-01-01 01:00:00'/)
assert.deepEqual(await Effect.runPromise(buckets.compiled.decodeRows([])), [])
const filters = await import("./optional-filters")
assert.match(sql(filters.compiled), /Name IN \\('checkout'\\)/)
assert.match(sql(filters.compiled), /DurationMs >= 0/)
const empty = CH.compileUnsafe(filters.buildQuery([]), {
  orgId: "org_123", startTime: "2026-01-01 00:00:00", endTime: "2026-01-02 00:00:00",
})
assert.equal(empty.tenantScope, "single-tenant")
assert.doesNotMatch(empty.sql, /Name IN/)
const aggregate = await import("./aggregate-filter")
assert.match(sql(aggregate.compiled), /GROUP BY name HAVING count >= 10 ORDER BY/)
assert.equal(aggregate.compiled.rowSchemaSource, "derived")
const page = await import("./pagination")
assert.match(sql(page.compiled), /ORDER BY count DESC, name ASC LIMIT 25 OFFSET 25/)
const ids = await import("./large-ids")
assert.match(sql(ids.compiled), /toString\\(records.Id\\) AS id/)
assert.equal(ids.rows[0]?.id, "18446744073709551615")
const anded = CH.compileUnsafe(CH.from(Events).select("Name")
  .where(($) => [$.OrgId.eq("org_123")])
  .where(($) => [$.Name.eq("checkout")]), {})
assert.equal(anded.tenantScope, "single-tenant")
assert.match(anded.sql, /OrgId = 'org_123'/)
assert.match(anded.sql, /Name = 'checkout'/)
const benchmark = await import("./benchmark-suite")
const suite = await Effect.runPromise(benchmark.default)
assert.equal(suite.source, "events")
assert.equal(suite.dataset, "events-snapshot-v1")
assert.equal(suite.samples.length, 1)
assert.equal(suite.samples[0]?.id, "events/by-name")
assert.equal(suite.samples[0]?.results, "unordered")
assert.deepEqual(JSON.parse(suite.samples[0]!.inputs!), { name: "checkout" })
assert.match(suite.samples[0]!.sampleSql, /name = 'checkout'/)
const typedFunction = await import("./typed-function")
assert.equal(typedFunction.compiled.rowSchemaSource, "derived")
assert.deepEqual(await Effect.runPromise(typedFunction.compiled.decodeRows([{ name: "checkout", durationMs: "42" }])), [{ name: "checkout", durationMs: 42 }])
await assert.rejects(() => Effect.runPromise(typedFunction.compiled.decodeRows([{ name: 42, durationMs: "oops" }])))
const nullFilter = await import("./null-filter")
assert.match(sql(nullFilter.compiled), /WHERE notes.Note IS NULL/)
assert.deepEqual(await Effect.runPromise(nullFilter.compiled.decodeRows([{ Note: null }])), [{ Note: null }])
const escapedSql = await import("./escaped-sql")
const fragments = await import("@maple-dev/effect-orm/sql")
assert.equal(escapedSql.predicate, "Name = " + fragments.compile(fragments.str("O'Reilly")))
assert.doesNotMatch(escapedSql.predicate, /\\[object Object\\]/)
const postgres = await import("./postgres-quickstart")
assert.deepEqual(postgres.compiled.parameters, [500, "org_1", "2026-01-01T00:00:00.000Z"])
assert.ok(sql(postgres.compiled).includes('"requests"."OrgId" = $2 AND "requests"."At" >= $3'))
assert.deepEqual(postgres.rows, [
  { route: "/checkout", count: 2, slow: 1, p50: 510 },
  { route: "/search", count: 1, slow: 0, p50: 40 },
])
const enums = await import("./postgres-enums")
const enumDdl = await Effect.runPromise(enums.ddl)
assert.match(enumDdl[0], /CREATE TYPE "channel_type" AS ENUM \\('public', 'private', 'direct'\\)/)
assert.equal(enumDdl.at(-1), 'ALTER TABLE "channels" ADD CONSTRAINT "channels_slug_unique" UNIQUE ("slug")')
assert.deepEqual(enums.shared.parameters, ["public", "private"])
assert.deepEqual(await Effect.runPromise(enums.shared.decodeRows([{ id: "c", type: "public" }])), [{ id: "c", type: "public" }])
await assert.rejects(() => Effect.runPromise(enums.shared.decodeRows([{ id: "c", type: "secret" }])))
assert.match(sql(enums.upsert), /ON CONFLICT \\("slug"\\) DO UPDATE SET/)
const json = await import("./postgres-json-paths")
assert.ok(sql(json.read).includes("(\\"users\\".\\"settings\\" -> 'notifications' -> 'sms') AS \\"sms\\""))
assert.ok(sql(json.read).includes("(\\"users\\".\\"settings\\" @> $2::jsonb)"))
assert.deepEqual(json.read.parameters, ["true", '{"tags":["beta"]}'])
assert.equal(sql(json.write), "UPDATE \\"users\\" SET \\"settings\\" = jsonb_set(\\"settings\\", ARRAY['notifications', 'sms'], $1::jsonb) WHERE \\"id\\" = $2")
assert.deepEqual(json.rows, [{ id: 1, sms: false }])
const database = await import("./database-transaction")
assert.deepEqual(database.balances, { from: 70, to: 30, refused: "InsufficientFunds" })
const testLayer = await import("./database-test-layer")
assert.deepEqual(testLayer.result, { rows: [{ id: 1, balance: 70 }], parameters: ["org_1"] })
const prisma = await import("./coming-from-prisma")
assert.deepEqual(prisma.result, {
  found: "ada@example.com",
  insensitive: ["ada@example.com", "bob@example.com"],
  counts: [{ email: "ada@example.com", posts: 2 }, { email: "bob@example.com", posts: 0 }],
  withPublished: ["ada@example.com"],
  cities: [{ email: "ada@example.com", city: "London" }, { email: "bob@example.com", city: "Paris" }],
  page: ["bob@example.com"],
  unpublished: [1, 2],
  duplicate: "taken",
  usersLeft: 1,
})
const cafe = await import("./cafe-worker-local")
assert.deepEqual(cafe.org1, [{ id: 1, unit: "4B" }, { id: 3, unit: "2C" }])
assert.equal(cafe.anonymous, 401)
console.log("Markdown example behavior checks passed")
`,
	)
	execFileSync("bun", [join(temporary, "verify.ts")], { cwd: root, stdio: "inherit" })
	const live = process.env.CLICKHOUSE_DOCS_LIVE === "1"
	if (live) execFileSync("bun", [join(temporary, "run-query.ts")], { cwd: root, stdio: "inherit" })
	console.log(
		`doc examples ok (${examples.size} files typechecked; network example ${live ? "executed" : "not executed"})`,
	)
} finally {
	rmSync(temporary, { recursive: true, force: true })
}
