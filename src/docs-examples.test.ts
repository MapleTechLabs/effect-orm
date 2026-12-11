// Executable documentation examples.
//
// Every non-trivial snippet in `docs/` lives here as a real test that compiles
// the query and asserts the emitted SQL. Test names match the docs page and
// heading they back, and each fenced block in the docs points here.
//
// This exists because the README once documented a `castRows` API that had been
// deleted and an `.orderBy("count", "desc")` call that silently compiled to
// `ORDER BY c O, d E`. Both survived review because nothing ever executed the
// docs. A snippet that stops compiling now fails the suite instead of shipping.
//
// When changing an example here, change the matching docs block in the same
// commit — the pairing is the whole point.

import type { DateTime } from "effect"
import { describe, expect, it } from "@effect/vitest"
import { expectTypeOf } from "expect-type"
import { Effect, Exit, Option, Schema } from "effect"
import * as CH from "./ch/index"
import * as T from "./ch/types"
import * as CHE from "./clickhouse"
import * as MySQL from "./mysql"
import * as PG from "./postgres"
import * as Seed from "./seed"
import * as SQLite from "./sqlite"
import { parseStatement, renderStatement, withSettings } from "./sql/statement"
import { compileCHUnsafe, compileUnionUnsafe } from "./ch/compile"
import { raw as rawFragment, compile as compileFragment } from "./sql/sql-fragment"

/** The compiler emits multi-line SQL with leading indentation; docs quote it
 *  collapsed to one line for readability, so assertions compare it collapsed. */
const oneLine = (sql: string) => sql.replace(/\s+/g, " ").trim()

// Shared fixtures — the tables every docs page builds on.

const Events = CH.table(
	"events",
	{
		OrgId: T.string,
		Name: T.string,
		Timestamp: T.dateTime,
		DurationMs: T.uint64,
		Attributes: T.map(T.string, T.string),
	},
	{ tenantColumn: "OrgId" },
)

const Services = CH.table(
	"services",
	{ OrgId: T.string, Name: T.string, Team: T.string },
	{ tenantColumn: "OrgId" },
)

// README.md
//
// The README once documented a deleted API (see the header comment); its
// snippets are executable here for the same reason the docs pages are.

describe("README.md", () => {
	it("Quick start", () => {
		const query = CH.from(Events)
			.select(($) => ({
				name: $.Name,
				p95: CH.quantile(0.95)($.DurationMs),
				count: CH.count(),
			}))
			.where(($) => [
				$.OrgId.eq(CH.param.string("orgId")),
				$.Timestamp.gte(CH.param.dateTime("startTime")),
				CH.when(true, () => $.Name.like("checkout%")),
			])
			.groupBy("name")
			.orderBy(["count", "desc"])
			.limit(50)

		const compiled = compileCHUnsafe(query, { orgId: "org_123", startTime: "2026-01-01 00:00:00" })

		expect(oneLine(compiled.sql)).toBe(
			"SELECT events.Name AS name, quantileOrNull(0.95)(events.DurationMs) AS p95, count() AS count " +
				"FROM events WHERE events.OrgId = 'org_123' AND events.Timestamp >= '2026-01-01 00:00:00' " +
				"AND events.Name LIKE 'checkout%' GROUP BY name ORDER BY count DESC LIMIT 50",
		)
		expect(compiled.tenantScope).toBe("single-tenant")
	})

	it.effect("Decoding results", () =>
		Effect.gen(function* () {
			const query = CH.from(Events)
				.select(($) => ({ name: $.Name, count: CH.count() }))
				.where(($) => [$.OrgId.eq(CH.param.string("orgId"))])
				.groupBy("name")

			const compiled = compileCHUnsafe(
				query,
				{ orgId: "org_123" },
				{ rowSchema: Schema.Struct({ name: Schema.String, count: Schema.Number }) },
			)

			expect(compiled.rowSchemaSource).toBe("declared")
			expect(yield* compiled.decodeRows([{ name: "checkout", count: 3 }])).toEqual([
				{ name: "checkout", count: 3 },
			])
		}),
	)

	it("Extending with custom functions", () => {
		const toStartOfFiveMinute = CH.defineFn<[CH.Expr<DateTime.Utc>], DateTime.Utc>(
			"toStartOfFiveMinute",
			T.dateTime,
		)

		const query = CH.from(Events)
			.select(($) => ({ bucket: toStartOfFiveMinute($.Timestamp) }))
			.where(($) => [$.OrgId.eq("org_123")])

		expect(oneLine(compileCHUnsafe(query, {}).sql)).toContain("toStartOfFiveMinute(events.Timestamp) AS bucket")
	})
})

// getting-started.md

describe("docs/getting-started.md", () => {
	it("Your first query", () => {
		const query = CH.from(Events)
			.select(($) => ({
				name: $.Name,
				p95: CH.quantile(0.95)($.DurationMs),
				count: CH.count(),
			}))
			.where(($) => [
				$.OrgId.eq(CH.param.string("orgId")),
				$.Timestamp.gte(CH.param.dateTime("startTime")),
			])
			.groupBy("name")
			.orderBy(["count", "desc"])
			.limit(50)

		const compiled = CH.compileUnsafe(query, {
			orgId: "org_123",
			startTime: "2026-01-01 00:00:00",
		})

		expect(oneLine(compiled.sql)).toBe(
			"SELECT events.Name AS name, quantileOrNull(0.95)(events.DurationMs) AS p95, count() AS count " +
				"FROM events WHERE events.OrgId = 'org_123' AND events.Timestamp >= '2026-01-01 00:00:00' " +
				"GROUP BY name ORDER BY count DESC LIMIT 50",
		)
		expect(compiled.tenantScope).toBe("single-tenant")
	})

	it.effect("Decoding the results", () =>
		Effect.gen(function* () {
			const compiled = CH.compileUnsafe(
				CH.from(Events)
					.select(($) => ({ name: $.Name, count: CH.count() }))
					.where(($) => [$.OrgId.eq("org_123")])
					.groupBy("name"),
				{},
			)

			const rows = yield* compiled.decodeRows([{ name: "checkout", count: "3" }])

			expect(rows).toEqual([{ name: "checkout", count: 3 }])
			expect(compiled.rowSchemaSource).toBe("derived")
		}),
	)
})

// tables-and-types.md

describe("docs/tables-and-types.md", () => {
	it("Reading a Map column", () => {
		const query = CH.from(Events)
			.select(($) => ({ method: $.Attributes.get("http.method") }))
			.where(($) => [$.OrgId.eq("org_123")])

		expect(oneLine(compileCHUnsafe(query, {}).sql)).toBe(
			"SELECT events.Attributes['http.method'] AS method FROM events WHERE events.OrgId = 'org_123'",
		)
	})

	it("Column types come from the dialect entry", () => {
		// One import per database: types, the table and the builder all come
		// from `/clickhouse`, the way the docs show them.
		const Counters = CHE.table("counters", {
			columns: { OrgId: CHE.string, Hits: CHE.uint16, Live: CHE.bool },
			engine: CHE.engine.mergeTree(),
			orderBy: ["OrgId"],
			tenantColumn: "OrgId",
		})

		const query = CH.from(Counters)
			.select(($) => ({ hits: $.Hits }))
			.where(($) => [$.OrgId.eq("org_123"), $.Live.eq(true)])

		expect(oneLine(compileCHUnsafe(query, {}).sql)).toBe(
			"SELECT counters.Hits AS hits FROM counters WHERE counters.OrgId = 'org_123' AND counters.Live = 1",
		)
	})

	it("Row Schemas", () => {
		const Requests = CHE.table("requests", {
			columns: {
				OrgId: CHE.string,
				Timestamp: CHE.column(CHE.dateTime, { defaultExpr: "now()" }),
				Route: CHE.string,
				Status: CHE.column(CHE.uint16, { default: 200 }),
				Hour: CHE.column(CHE.dateTime, { materialized: "toStartOfHour(Timestamp)" }),
			},
			engine: CHE.engine.mergeTree(),
			orderBy: ["OrgId", "Route", "Timestamp"],
		})
		const { select, jsonCreate } = CH.tableSchemas(Requests)

		const body = Schema.decodeUnknownSync(jsonCreate)({ OrgId: "org_1", Route: "/" })
		expect(body).toEqual({ OrgId: "org_1", Route: "/" })
		expect(oneLine(compileCHUnsafe(CH.insertInto(Requests).values(body)).sql)).toBe(
			"INSERT INTO requests (OrgId, Route) VALUES ('org_1', '/')",
		)
		expect(Object.keys(select.fields)).toEqual(["OrgId", "Timestamp", "Route", "Status", "Hour"])
	})

	it("Column names", () => {
		const Members = PG.table("members", {
			casing: "snake_case",
			columns: {
				orgId: PG.text,
				displayName: PG.column(PG.text, { name: "label" }),
				createdAt: PG.column(PG.timestamptz, { defaultExpr: "now()" }),
			},
			primaryKey: ["orgId", "displayName"],
			tenantColumn: "orgId",
		})
		expect(Members.ddl.columns.map((column) => column.name)).toEqual(["org_id", "label", "created_at"])
		const compiled = PG.compileUnsafe(
			PG.from(Members).select("displayName").where(($) => [$.orgId.eq(PG.param.string("orgId"))]),
			{ orgId: "o1" },
		)
		expect(oneLine(compiled.sql)).toBe(`SELECT "members"."label" AS "displayName" FROM "members" WHERE "members"."org_id" = $1`)
		expect(compiled.tenantScope).toBe("single-tenant")
	})
})

// queries.md

describe("docs/queries.md", () => {
	it("select by column name", () => {
		const query = CH.from(Events).select("Name", "DurationMs")

		// Each column is aliased to itself, so output keys match column names.
		expect(oneLine(compileCHUnsafe(query, {}).sql)).toBe(
			"SELECT events.Name AS Name, events.DurationMs AS DurationMs FROM events",
		)
	})

	it("Queries are immutable", () => {
		const base = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.eq("org_123")])

		const limited = base.limit(10)

		// `base` is untouched — `limit` returned a new query.
		expect(oneLine(compileCHUnsafe(base, {}).sql)).not.toContain("LIMIT")
		expect(oneLine(compileCHUnsafe(limited, {}).sql)).toContain("LIMIT 10")
	})

	it("orderBy takes tuples", () => {
		const query = CH.from(Events)
			.select(($) => ({ name: $.Name, count: CH.count() }))
			.where(($) => [$.OrgId.eq("org_123")])
			.groupBy("name")
			.orderBy(["count", "desc"], ["name", "asc"])

		expect(oneLine(compileCHUnsafe(query, {}).sql)).toContain("ORDER BY count DESC, name ASC")
	})

	it("Pipeable, data-last queries", () => {
		const piped = CH.Query.from(Events).pipe(
			CH.Query.select(($) => ({ name: $.Name, ms: $.DurationMs })),
			CH.Query.where(($) => [$.OrgId.eq("org_123")]),
			CH.Query.orderBy(["ms", "desc"]),
			CH.Query.limit(10),
		)
		const fluent = CH.from(Events)
			.select(($) => ({ name: $.Name, ms: $.DurationMs }))
			.where(($) => [$.OrgId.eq("org_123")])
			.orderBy(["ms", "desc"])
			.limit(10)
		expect(compileCHUnsafe(piped, {}).sql).toBe(compileCHUnsafe(fluent, {}).sql)
		expect(compileCHUnsafe(CH.Query.where(CH.from(Events).select("Name"), ($) => [$.OrgId.eq("org_123")]), {}).sql).toBe(
			compileCHUnsafe(
				CH.from(Events)
					.select("Name")
					.where(($) => [$.OrgId.eq("org_123")]),
				{},
			).sql,
		)

		const byOrg = (orgId: string) => CH.Query.where(($: CH.ColumnAccessor<typeof Events.columns>) => [$.OrgId.eq(orgId)])
		const reused = CH.Query.from(Events).pipe(byOrg("org_123"), CH.Query.select("Name"))
		expect(oneLine(compileCHUnsafe(reused, {}).sql)).toBe(
			"SELECT events.Name AS Name FROM events WHERE events.OrgId = 'org_123'",
		)
	})

	it("orderBy rejects a bare string", () => {
		const query = CH.from(Events).select(($) => ({ name: $.Name }))

		// TypeScript rejects this; the runtime guard catches callers who bypass it.
		expect(() => compileCHUnsafe((query as any).orderBy("name", "desc"), {})).toThrow(
			/orderBy\(\) takes \[column, direction\] tuples/,
		)
	})
})

// expressions.md

describe("docs/expressions.md", () => {
	// ClickHouse renders `1/0` and `0/0` as JSON null, and `CHNumber` is
	// Schema.Finite-based — so a division has to decode the null it can produce.
	it.effect("division decodes nullably and ifNotFinite guards it", () =>
		Effect.gen(function* () {
			const unguarded = compileCHUnsafe(
				CH.from(Events)
					.select(($) => ({ perMs: CH.count().div(CH.sum($.DurationMs)) }))
					.where(($) => [$.OrgId.eq("org_123")]),
				{},
			)
			expect(yield* unguarded.decodeRows([{ perMs: null }])).toEqual([{ perMs: null }])

			const guarded = compileCHUnsafe(
				CH.from(Events)
					.select(($) => ({
						perMs: CH.ifNull(CH.ifNotFinite(CH.count().div(CH.sum($.DurationMs)), 0), CH.lit(0)),
					}))
					.where(($) => [$.OrgId.eq("org_123")]),
				{},
			)
			expect(oneLine(guarded.sql)).toContain(
				"ifNull(ifNotFinite(count() / sum(events.DurationMs), 0), 0) AS perMs",
			)
			// The guard is in the SQL, so the column is a number again.
			expect(Exit.isFailure(yield* Effect.exit(guarded.decodeRows([{ perMs: null }])))).toBe(true)

			// Arithmetic can overflow finite inputs; ClickHouse's JSON null decodes as NaN.
			const added = compileCHUnsafe(
				CH.from(Events)
					.select(($) => ({ total: CH.count().add(CH.sum($.DurationMs)) }))
					.where(($) => [$.OrgId.eq("org_123")]),
				{},
			)
			expect(Exit.isSuccess(yield* Effect.exit(added.decodeRows([{ total: null }])))).toBe(true)
		}),
	)

	it("Text search escapes LIKE wildcards", () => {
		const search = (text: string) =>
			CH.from(Events)
				.select(($) => ({ name: $.Name }))
				.where(($) => [$.OrgId.eq("org_123"), $.Name.contains(text, { insensitive: true })])
		expect(oneLine(compileCHUnsafe(search("50%_off"), {}).sql)).toBe(
			String.raw`SELECT events.Name AS name FROM events WHERE events.OrgId = 'org_123' AND events.Name ILIKE '%50\\%\\_off%'`,
		)

		const Users = PG.table("users", { columns: { id: PG.text, name: PG.text }, primaryKey: ["id"] })
		const compiled = PG.compileUnsafe(PG.from(Users).select("id").where(($) => [$.name.startsWith("50%")]))
		expect(oneLine(compiled.sql)).toBe(`SELECT "users"."id" AS "id" FROM "users" WHERE "users"."name" LIKE $1`)
		expect(compiled.parameters).toEqual([String.raw`50\%%`])

		// SQLite's LIKE ignores ASCII case: a case-sensitive match is a GLOB, an insensitive one lowers both sides.
		const Items = SQLite.table("users", { id: SQLite.text, name: SQLite.text })
		const sqlite = SQLite.compileUnsafe(SQLite.from(Items).select("id").where(($) => [$.name.contains("50%"), $.name.startsWith("A_", { insensitive: true })]))
		expect(oneLine(sqlite.sql)).toBe(
			String.raw`SELECT "users"."id" AS "id" FROM "users" WHERE "users"."name" GLOB ? AND lower("users"."name") LIKE lower(?) ESCAPE '\'`,
		)
		expect(sqlite.parameters).toEqual(["*50%*", String.raw`A\_%`])

		// `.like()` takes a pattern; escapeLike makes text safe inside one.
		expect(CHE.escapeLike("50%_off")).toBe(String.raw`50\%\_off`)
	})

	it("Optional predicates with when", () => {
		const build = (nameFilter?: string) =>
			CH.from(Events)
				.select(($) => ({ name: $.Name }))
				.where(($) => [$.OrgId.eq("org_123"), CH.when(nameFilter, (n) => $.Name.eq(n))])

		expect(oneLine(compileCHUnsafe(build("checkout"), {}).sql)).toBe(
			"SELECT events.Name AS name FROM events WHERE events.OrgId = 'org_123' AND events.Name = 'checkout'",
		)
		// `undefined` drops the predicate entirely rather than emitting `AND true`.
		expect(oneLine(compileCHUnsafe(build(), {}).sql)).toBe(
			"SELECT events.Name AS name FROM events WHERE events.OrgId = 'org_123'",
		)
	})

	it("Arithmetic does not parenthesise", () => {
		const query = CH.from(Events)
			.select(($) => ({ ratio: $.DurationMs.sub(1).div(2) }))
			.where(($) => [$.OrgId.eq("org_123")])

		// `a.sub(1).div(2)` is `a - 1 / 2`, i.e. `a - (1 / 2)` — NOT `(a - 1) / 2`.
		expect(oneLine(compileCHUnsafe(query, {}).sql)).toContain("DurationMs - 1 / 2 AS ratio")
	})

	it("An arithmetic argument keeps its parentheses", () => {
		const query = CH.from(Events).select(($) => ({
			left: $.DurationMs.sub($.DurationMs.add(1)),
			half: CH.lit(0.5).mul($.DurationMs.sub(1)),
		}))

		const sql = oneLine(compileCHUnsafe(query, {}).sql)
		expect(sql).toContain("events.DurationMs - (events.DurationMs + 1) AS left")
		expect(sql).toContain("0.5 * (events.DurationMs - 1) AS half")
	})

	it("Combining conditions with and/or", () => {
		const query = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.eq("org_123"), $.Name.eq("checkout").or($.Name.eq("cart"))])

		expect(oneLine(compileCHUnsafe(query, {}).sql)).toContain("AND (events.Name = 'checkout' OR events.Name = 'cart')")
	})

	it("Conditional aggregation", () => {
		const query = CH.from(Events)
			.select(($) => ({
				total: CH.count(),
				slow: CH.countIf($.DurationMs.gt(1000)),
			}))
			.where(($) => [$.OrgId.eq("org_123")])

		expect(oneLine(compileCHUnsafe(query, {}).sql)).toContain(
			"count() AS total, countIf(events.DurationMs > 1000) AS slow",
		)
	})
})

// joins-and-subqueries.md

describe("docs/joins-and-subqueries.md", () => {
	// The claim the guide makes for these three over `compileUnsafe(inner).sql`:
	// the inner query is compiled by the OUTER compile, so its params resolve
	// from the outer set and its failures land in the outer error channel.
	it.effect("subqueryExpr splices an inner query, compiled by the outer compile", () =>
		Effect.gen(function* () {
			const cheapScan = CH.from(Events)
				.select(($) => ({ ts: $.Timestamp }))
				.where(($) => [$.OrgId.eq(CH.param.string("orgId"))])
				.orderBy(["ts", "desc"])
				.limit(100)

			const cutoff = CH.subqueryExpr(cheapScan, T.dateTime, (sql) => `(SELECT min(ts) FROM (${sql}))`)
			const compiled = yield* CH.compile(
				CH.from(Events)
					.select(($) => ({ name: $.Name }))
					.where(($) => [$.OrgId.eq(CH.param.string("orgId")), $.Timestamp.gte(cutoff)]),
				{ orgId: "org_123" },
			)

			expect(oneLine(compiled.sql)).toContain("Timestamp >= (SELECT min(ts) FROM (")
			// One param, passed once, resolved in both halves by the outer pass.
			expect(compiled.sql).not.toContain("__PARAM_")
			expect(compiled.sql.match(/OrgId = 'org_123'/g)).toHaveLength(2)

			// And the failure lands in the outer compile rather than throwing out
			// of the function that built the expression.
			const bad = CH.subqueryExpr(
				CH.from(Events)
					.select(($) => ({ ts: $.Timestamp }))
					.where(($) => [$.DurationMs.eq("lots" as never)]),
				T.dateTime,
			)
			const error = yield* Effect.flip(
				CH.compile(
					CH.from(Events)
						.select(($) => ({ name: $.Name }))
						.where(($) => [$.OrgId.eq("org_123"), $.Timestamp.gte(bad)]),
					{},
				),
			)
			expect(error.code).toBe("InvalidLiteral")
		}),
	)

	it("Joining a table", () => {
		const query = CH.from(Events, "e")
			.innerJoin(Services, "s", (main, joined) =>
				main.Name.eq(joined.Name).and(main.OrgId.eq(joined.OrgId)),
			)
			.select(($) => ({ name: $.Name, team: $.s.Team }))
			.where(($) => [$.OrgId.eq("org_123")])

		expect(oneLine(compileCHUnsafe(query, {}).sql)).toBe(
			"SELECT e.Name AS name, s.Team AS team FROM events AS e " +
				"INNER JOIN services AS s ON (e.Name = s.Name AND e.OrgId = s.OrgId) WHERE e.OrgId = 'org_123'",
		)
		expect(compileCHUnsafe(query, {}).tenantScope).toBe("single-tenant")
	})

	it("A where before select narrows a joined column", () => {
		const query = CH.from(Events, "e")
			.leftJoin(Services, "s", (main, joined) => main.Name.eq(joined.Name).and(main.OrgId.eq(joined.OrgId)))
			.where(($) => [$.OrgId.eq("org_123"), $.s.Team.isNotNull()])
			.select(($) => ({ name: $.Name, team: $.s.Team }))
		const compiled = compileCHUnsafe(query, {})

		expectTypeOf(compiled.decodeRows).returns.toEqualTypeOf<
			Effect.Effect<ReadonlyArray<{ readonly name: string; readonly team: string }>, CH.CompiledQueryDecodeError>
		>()
		expect(oneLine(compiled.sql)).toBe(
			"SELECT e.Name AS name, s.Team AS team FROM events AS e " +
				"LEFT JOIN services AS s ON (e.Name = s.Name AND e.OrgId = s.OrgId) " +
				"WHERE e.OrgId = 'org_123' AND s.Team IS NOT NULL",
		)
		expect(Exit.isFailure(Effect.runSyncExit(compiled.decodeRows([{ name: "api", team: null }])))).toBe(true)
	})

	it("A where before select narrows a FROM column", () => {
		const Subs = SQLite.table("subs", { external: true, columns: { id: SQLite.text, planName: SQLite.nullable(SQLite.text) } })
		const query = SQLite.from(Subs)
			.where(($) => [$.planName.isNotNull()])
			.select(($) => ({ planName: $.planName }))
			.distinct()
		const compiled = SQLite.compileUnsafe(query)
		expectTypeOf(compiled.decodeRows).returns.toEqualTypeOf<
			Effect.Effect<ReadonlyArray<{ readonly planName: string }>, CH.CompiledQueryDecodeError>
		>()
		expect(oneLine(compiled.sql)).toBe(`SELECT DISTINCT "subs"."planName" AS "planName" FROM "subs" WHERE "subs"."planName" IS NOT NULL`)
		expect(Exit.isFailure(Effect.runSyncExit(compiled.decodeRows([{ planName: null }])))).toBe(true)
	})

	it("Subquery in FROM uses flat accessors", () => {
		const inner = CH.from(Events)
			.select(($) => ({ name: $.Name, ms: $.DurationMs }))
			.where(($) => [$.OrgId.eq("org_123")])

		// NOTE: columns of the subquery are accessed FLAT (`$.name`), not under
		// the alias (`$.sub.name`) — the alias only names the derived table.
		const outer = CH.fromQuery(inner, "sub")
			.select(($) => ({ name: $.name, worst: CH.max($.ms) }))
			.groupBy("name")

		expect(oneLine(compileCHUnsafe(outer, {}).sql)).toBe(
			"SELECT sub.name AS name, max(sub.ms) AS worst FROM (SELECT events.Name AS name, events.DurationMs AS ms " +
				"FROM events WHERE events.OrgId = 'org_123') AS sub GROUP BY name",
		)
	})

	it("Joining a subquery", () => {
		const perTeam = CH.from(Services)
			.select(($) => ({ name: $.Name, team: $.Team }))
			.where(($) => [$.OrgId.eq("org_123")])

		const query = CH.from(Events, "e")
			.innerJoinQuery(perTeam, "s", (main, joined) => main.Name.eq(joined.name))
			.select(($) => ({ team: $.s.team }))
			.where(($) => [$.OrgId.eq("org_123")])

		expect(oneLine(compileCHUnsafe(query, {}).sql)).toContain(
			"INNER JOIN (SELECT services.Name AS name, services.Team AS team FROM services " +
				"WHERE services.OrgId = 'org_123') AS s ON e.Name = s.name",
		)
		expect(compileCHUnsafe(query, {}).tenantScope).toBe("single-tenant")
	})

	it("Correlated subquery with outerRef", () => {
		const inner = CH.from(Events)
			.select(($) => ({ n: $.Name }))
			.where(($) => [$.OrgId.eq("org_123"), $.Name.eq(CH.outerRef("s.Name"))])

		const query = CH.from(Services, "s")
			.select(($) => ({ team: $.Team }))
			.where(($) => [$.OrgId.eq("org_123"), CH.exists(inner)])

		const sql = oneLine(compileCHUnsafe(query, {}).sql)
		expect(sql).toContain("EXISTS (")
		expect(sql).toContain("Name = s.Name")
	})

	it("notInSubquery splices a query and resolves its params from the outer set", () => {
		const excluded = CH.from(Events)
			.select(($) => ({ n: $.Name }))
			.where(($) => [$.OrgId.eq(CH.param.string("orgId"))])

		const query = CH.from(Services, "s")
			.select(($) => ({ team: $.Team }))
			.where(($) => [$.OrgId.eq(CH.param.string("orgId")), CH.notInSubquery($.Team, excluded)])

		const sql = oneLine(compileCHUnsafe(query, { orgId: "org_123" }).sql)
		expect(sql).toContain("s.Team NOT IN (SELECT events.Name AS n FROM events WHERE events.OrgId = 'org_123')")
		expect(sql).not.toContain("__PARAM_")
	})

	it("A subquery does not scope its outer query", () => {
		const scopedInner = CH.from(Events)
			.select(($) => ({ n: $.Name }))
			.where(($) => [$.OrgId.eq("org_123")])

		const query = CH.from(Services, "s")
			.select(($) => ({ team: $.Team }))
			.where(($) => [CH.inSubquery($.Team, scopedInner)])

		// The inner filter confines the subquery, not the outer scan.
		expect(compileCHUnsafe(query, {}).tenantScope).toBe("cross-tenant")
	})

	it("A scoped subquery keeps the outer query scoped", () => {
		const inner = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.eq("org_123")])

		const outer = CH.fromQuery(inner, "sub").select(($) => ({ name: $.name }))

		expect(compileCHUnsafe(outer, {}).tenantScope).toBe("single-tenant")
	})
})

// unions-and-ctes.md

describe("docs/unions-and-ctes.md", () => {
	it("unionAll with an outer ORDER BY", () => {
		const recent = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.eq("org_123"), $.Timestamp.gte("2026-01-01 00:00:00")])

		const archived = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.eq("org_123"), $.Timestamp.lt("2026-01-01 00:00:00")])

		const combined = CH.unionAll(recent, archived).orderBy(["name", "asc"]).limit(100)

		const sql = oneLine(compileUnionUnsafe(combined, {}).sql)
		expect(sql).toContain("UNION ALL")
		expect(sql).toContain("ORDER BY name ASC LIMIT 100")
	})

	it("fromUnion aggregates across branches", () => {
		const branch = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.eq("org_123")])

		const combined = CH.unionAll(branch, branch)

		const outer = CH.fromUnion(combined, "branches")
			.select(($) => ({ name: $.name, total: CH.count() }))
			.groupBy("name")

		const compiled = compileCHUnsafe(outer, {})
		expect(oneLine(compiled.sql)).toContain(") AS branches GROUP BY name")
		// A union of scoped branches keeps the outer query scoped.
		expect(compiled.tenantScope).toBe("single-tenant")
	})

	it("Selecting from a CTE", () => {
		// To read a CTE, declare a table whose name matches it and start there.
		const Recent = CH.table("recent", { Name: T.string })

		const cte = CH.from(Events)
			.select(($) => ({ Name: $.Name }))
			.where(($) => [$.OrgId.eq("org_123")])

		const query = CH.from(Recent)
			.withCTE("recent", cte)
			.select(($) => ({ name: $.Name }))

		const compiled = compileCHUnsafe(query, {})
		expect(oneLine(compiled.sql)).toBe(
			"WITH recent AS ( SELECT events.Name AS Name FROM events WHERE events.OrgId = 'org_123' ) " +
				"SELECT recent.Name AS name FROM recent",
		)
		// Derived off the CTE — the outer query has no OrgId predicate of its own.
		expect(compiled.tenantScope).toBe("single-tenant")
	})

	it("A CTE needs its tenantScope declared", () => {
		const Recent = CH.table("recent", { Name: T.string })
		const cteSql = "SELECT Name FROM events WHERE OrgId = 'org_123'"

		const declared = CH.from(Recent)
			.withCTE("recent", cteSql, { tenantScope: "single-tenant" })
			.select(($) => ({ name: $.Name }))

		const undeclared = CH.from(Recent)
			.withCTE("recent", cteSql)
			.select(($) => ({ name: $.Name }))

		// The CTE body is an opaque string, so the declaration is the only thing
		// that can carry its scope. Omit it and the query reads as cross-tenant even
		// though the SQL filters OrgId.
		expect(compileCHUnsafe(declared, {}).tenantScope).toBe("single-tenant")
		expect(compileCHUnsafe(undeclared, {}).tenantScope).toBe("cross-tenant")
	})
})

// params-and-compilation.md

describe("docs/params-and-compilation.md", () => {
	it("Params are resolved at compile time", () => {
		const query = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.eq(CH.param.string("orgId"))])

		// The value lands in the SQL text — this is not server-side binding.
		expect(oneLine(compileCHUnsafe(query, { orgId: "org_123" }).sql)).toContain("OrgId = 'org_123'")
	})

	it("String params are escaped", () => {
		const query = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.eq(CH.param.string("orgId"))])

		expect(oneLine(compileCHUnsafe(query, { orgId: "a'b\\c" }).sql)).toContain("OrgId = 'a\\'b\\\\c'")
	})

	it("One query, many parameter sets", () => {
		const query = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.eq(CH.param.string("orgId"))])

		expect(oneLine(compileCHUnsafe(query, { orgId: "org_a" }).sql)).toContain("'org_a'")
		expect(oneLine(compileCHUnsafe(query, { orgId: "org_b" }).sql)).toContain("'org_b'")
	})

	it.effect("The dialect can come from Effect context", () =>
		Effect.gen(function* () {
			const numbered: CH.Dialect = {
				...CH.clickhouseDialect,
				name: "numbered",
				params: { _tag: "bind", placeholder: (index) => `$${index}`, reuse: true },
			}
			const query = CH.from(Events)
				.select(($) => ({ name: $.Name }))
				.where(($) => [$.OrgId.eq(CH.param.string("orgId"))])

			const compiled = yield* CH.compile(query, { orgId: "org_1" }).pipe(
				Effect.provideService(CH.CurrentDialect, numbered),
			)
			expect(oneLine(compiled.sql)).toContain("OrgId = $1")
			expect(compiled.parameters).toEqual(["org_1"])
		}),
	)

	it("A correlated subquery reads the outer accessor", () => {
		const query = CH.from(Services, "s")
			.select(($) => ({ team: $.Team }))
			.where(($) => [
				$.OrgId.eq("org_123"),
				CH.exists(
					CH.from(Events)
						.select((e) => ({ n: e.Name }))
						.where((e) => [e.OrgId.eq("org_123"), e.Name.eq($.Name)]),
				),
			])

		const sql = oneLine(compileCHUnsafe(query).sql)
		expect(sql).toContain("FROM services AS s")
		expect(sql).toContain("EXISTS (SELECT events.Name AS n FROM events WHERE events.OrgId = 'org_123' AND events.Name = s.Name)")
	})
})

// decoding-results.md

describe("docs/decoding-results.md", () => {
	const rowSchema = Schema.Struct({
		name: Schema.String,
		count: Schema.Union([Schema.Finite, Schema.FiniteFromString]),
	})

	const compiled = () =>
		CH.compileUnsafe(
			CH.from(Events)
				.select(($) => ({ name: $.Name, count: CH.count() }))
				.where(($) => [$.OrgId.eq("org_123")])
				.groupBy("name"),
			{},
			{ rowSchema },
		)

	it.effect("decodeRows validates every row", () =>
		Effect.gen(function* () {
			// `count` arrives quoted from some backends; the schema accepts both.
			const rows = yield* compiled().decodeRows([{ name: "checkout", count: "42" }])

			expect(rows).toEqual([{ name: "checkout", count: 42 }])
		}),
	)

	it.effect("decodeFirstRow returns an Option", () =>
		Effect.gen(function* () {
			const first = yield* compiled().decodeFirstRow([{ name: "checkout", count: 42 }])
			const empty = yield* compiled().decodeFirstRow([])

			expect(Option.getOrNull(first)).toEqual({ name: "checkout", count: 42 })
			expect(Option.isNone(empty)).toBe(true)
		}),
	)

	it.effect("A bad row fails with CompiledQueryDecodeError", () =>
		Effect.gen(function* () {
			const result = yield* Effect.flip(compiled().decodeRows([{ name: 42, count: 1 }]))

			expect(result._tag).toBe("@maple-dev/effect-orm/CompiledQueryDecodeError")
			expect(result.rowIndex).toBe(0)
			expect(result.message).toBe(
				'Compiled query row 0 did not match its declared output schema: at ["name"] expected string',
			)
			expect(result.dialect).toBe("clickhouse")
			expect(result.collection).toBe("events")
			expect(result.column).toBe("name")
			expect(result.issues).toEqual([{ path: ["name"], kind: "InvalidType", expected: "string" }])
			expect(result.schemaError?._tag).toBe("SchemaError")
		}),
	)

	it.effect("formatDecodeError leaves row values out", () =>
		Effect.gen(function* () {
			const result = yield* Effect.flip(compiled().decodeRows([{ name: 42, count: 1 }]))

			expect(CHE.formatDecodeError(result)).toBe(
				'CompiledQueryDecodeError (clickhouse, events): row 0: at ["name"] expected string',
			)
			expect(CHE.formatDecodeError(result, { verbose: true })).toContain("Expected string")
		}),
	)

	it.effect("The row schema is derived from the SELECT", () =>
		Effect.gen(function* () {
			const derived = CH.compileUnsafe(
				CH.from(Events)
					.select(($) => ({ name: $.Name, calls: CH.count() }))
					.where(($) => [$.OrgId.eq("org_123")])
					.groupBy("name"),
				{},
			)

			expect(derived.rowSchemaSource).toBe("derived")
			// `count()` is a UInt64: quoted by ClickHouse, bare when the client sets
			// output_format_json_quote_64bit_integers=0, and
			// the column type knows it either way.
			expect(yield* derived.decodeRows([{ name: "checkout", calls: "42" }])).toEqual([
				{ name: "checkout", calls: 42 },
			])
		}),
	)

	it.effect("An untyped expression leaves the query undecoded", () =>
		Effect.gen(function* () {
			const noSchema = CH.compileUnsafe(
				CH.from(Events)
					.select(($) => ({ name: $.Name, odd: CH.untypedExpr("anyLast(Whatever)") }))
					.where(($) => [$.OrgId.eq("org_123")]),
				{},
			)

			expect(noSchema.rowSchemaSource).toBe("none")
			// And it names the alias responsible, so the fix is one column away.
			expect(noSchema.untypedColumns).toEqual(["odd"])
			// Nothing is validated — the wrong-typed value passes straight through.
			expect(yield* noSchema.decodeRows([{ name: 42, odd: 1 }])).toEqual([{ name: 42, odd: 1 }])
		}),
	)

	// docs/decoding-results.md > "Going back to the wire"
	it.effect("Rows go back to the wire through the same schema", () =>
		Effect.gen(function* () {
			const compiled = CH.compileUnsafe(
				CH.from(Events)
					.select(($) => ({ at: $.Timestamp, name: $.Name }))
					.where(($) => [$.OrgId.eq("org_123")]),
				{},
			)

			const wire = [{ at: "2026-05-24 14:30:00", name: "checkout" }]
			const rows = yield* compiled.decodeRows(wire)
			expect(yield* compiled.encodeRows(rows)).toEqual(wire)
		}),
	)
})

// tenant-scoping.md

describe("docs/tenant-scoping.md", () => {
	it("An OrgId equality scopes the query", () => {
		const query = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.eq("org_123")])

		expect(compileCHUnsafe(query, {}).tenantScope).toBe("single-tenant")
	})

	it("in_ also scopes; neq does not", () => {
		const scoped = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.in_("org_a")])

		const unscoped = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.neq("org_123")])

		expect(compileCHUnsafe(scoped, {}).tenantScope).toBe("single-tenant")
		// `OrgId != 'x'` narrows nothing, so it must not read as scoped.
		expect(compileCHUnsafe(unscoped, {}).tenantScope).toBe("cross-tenant")
	})

	it("The marker does not survive or()", () => {
		const query = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.eq("org_123").or($.Name.eq("checkout"))])

		// `OrgId = x OR anything` can match other tenants' rows.
		expect(compileCHUnsafe(query, {}).tenantScope).toBe("cross-tenant")
	})

	it("A table without a declared tenant column is untenanted", () => {
		const Untenanted = CH.table("untenanted", { tenant_id: T.string, Name: T.string })

		const query = CH.from(Untenanted)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.tenant_id.eq("org_123")])

		// Nothing declared row-level tenancy, so there is nothing to pin — and
		// nothing to leak either, which is why this is not `"cross-tenant"`.
		expect(compileCHUnsafe(query, {}).tenantScope).toBe("untenanted")
	})

	it("Declare the tenant column", () => {
		const Tenanted = CH.table(
			"tenanted",
			{ tenant_id: T.string, Name: T.string },
			{ tenantColumn: "tenant_id" },
		)

		const query = CH.from(Tenanted)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.tenant_id.eq("org_123")])

		expect(compileCHUnsafe(query, {}).tenantScope).toBe("single-tenant")
	})

	it("crossTenant() is the explicit opt-out", () => {
		const query = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.eq("org_123")])
			.crossTenant()

		// Explicit intent wins over the inferred scope.
		expect(compileCHUnsafe(query, {}).tenantScope).toBe("cross-tenant")
	})

	it("crossTenant() is recorded, and only an explicit opt-out counts", () => {
		const declared = compileCHUnsafe(CH.from(Events).select(($) => ({ name: $.Name })).crossTenant(), {})
		const forgotten = compileCHUnsafe(CH.from(Events).select(($) => ({ name: $.Name })), {})
		expect(declared.crossTenantDeclared).toBe(true)
		expect(forgotten.tenantScope).toBe("cross-tenant")
		expect(forgotten.crossTenantDeclared).toBeUndefined()

		const scoped = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.eq("org_123")])
		const union = compileUnionUnsafe(CH.unionAll(scoped, scoped).crossTenant(), {})
		expect(union.tenantScope).toBe("cross-tenant")
		expect(union.crossTenantDeclared).toBe(true)

		const Logs = CH.table("logs", { OrgId: T.string, Name: T.string }, { tenantColumn: "OrgId" })
		const batch = CH.insertInto(Logs).values([
			{ OrgId: "org_a", Name: "a" },
			{ OrgId: "org_b", Name: "b" },
		])
		expect(compileCHUnsafe(batch, {}).crossTenantDeclared).toBeUndefined()
		expect(compileCHUnsafe(batch.crossTenant(), {}).crossTenantDeclared).toBe(true)
		expect(compileCHUnsafe(CH.deleteFrom(Logs).allRows().crossTenant(), {}).crossTenantDeclared).toBe(true)
	})

	it("rawCompiledQuery defaults to an undeclared cross-tenant scope", () => {
		const unannotated = CH.rawCompiledQuery({ sql: "SELECT 1", reason: "test-fixture", justification: "a test" })
		expect(unannotated.tenantScope).toBe("cross-tenant")
		expect(unannotated.crossTenantDeclared).toBeUndefined()
		const declared = CH.rawCompiledQuery({
			sql: "SELECT 1",
			tenantScope: "cross-tenant",
			reason: "test-fixture",
			justification: "a test",
		})
		expect(declared.crossTenantDeclared).toBe(true)
	})

	it("route is carried onto the compiled query", () => {
		const query = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.eq("org_123")])
			.route("archive")

		expect(compileCHUnsafe(query, {}).route).toBe("archive")
	})
})

// reference.md

describe("docs/reference.md", () => {
	it("Window functions", () => {
		const query = CH.from(Events)
			.select(($) => ({
				name: $.Name,
				previous: CH.over(
					CH.lagInFrame($.DurationMs, 1, 0),
					CH.windowSpec({
						partitionBy: [$.Name],
						orderBy: [[$.Timestamp, "asc"]],
						frame: CH.rowsBetween(CH.unboundedPreceding, CH.currentRow),
					}),
				),
			}))
			.where(($) => [$.OrgId.eq("org_123")])

		expect(oneLine(compileCHUnsafe(query, {}).sql)).toContain(
			"lagInFrame(events.DurationMs, 1, 0) OVER (PARTITION BY events.Name ORDER BY events.Timestamp ASC " +
				"ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS previous",
		)
	})
})

// extending.md

describe("docs/extending.md", () => {
	it("defineFn declares a missing function", () => {
		const toStartOfFiveMinute = CH.defineFn<[CH.Expr<DateTime.Utc>], DateTime.Utc>(
			"toStartOfFiveMinute",
			T.dateTime,
		)

		const query = CH.from(Events)
			.select(($) => ({ bucket: toStartOfFiveMinute($.Timestamp) }))
			.where(($) => [$.OrgId.eq("org_123")])

		expect(oneLine(compileCHUnsafe(query, {}).sql)).toContain("toStartOfFiveMinute(events.Timestamp) AS bucket")
	})

	// docs/extending.md > "Results that depend on the arguments"
	it("a result rule reads the type off an argument", () => {
		const anyLast = CH.defineFn<[CH.Expr<string>], string>("anyLast", CH.sameAs(0))

		const compiled = compileCHUnsafe(
			CH.from(Events)
				.select(($) => ({ last: anyLast($.Name) }))
				.where(($) => [$.OrgId.eq("org_123")]),
			{},
		)

		// `anyLast` declared no type of its own, and the query still decodes:
		// the rule says the result is whatever `Name` is.
		expect(compiled.rowSchemaSource).toBe("derived")
		expect(oneLine(compiled.sql)).toContain("anyLast(events.Name) AS last")
	})

	it("defineCondFn declares a predicate", () => {
		const matchesRegex = CH.defineCondFn<[CH.Expr<string>, string]>("match")

		const query = CH.from(Events)
			.select(($) => ({ name: $.Name }))
			.where(($) => [$.OrgId.eq("org_123"), matchesRegex($.Name, "^checkout")])

		expect(oneLine(compileCHUnsafe(query, {}).sql)).toContain("match(events.Name, '^checkout')")
	})

	it("rawExpr and rawCond are the last resort", () => {
		const query = CH.from(Events)
			.select(($) => ({ odd: CH.rawExpr("DurationMs % 2", T.float64) }))
			.where(($) => [$.OrgId.eq("org_123"), CH.rawCond("Name GLOBAL IN (SELECT 1)")])

		const sql = oneLine(compileCHUnsafe(query, {}).sql)
		expect(sql).toContain("DurationMs % 2 AS odd")
		expect(sql).toContain("Name GLOBAL IN (SELECT 1)")
	})

	it("compileFnCall handles variadic shapes", () => {
		const greatestOf = <T>(...exprs: CH.Expr<T>[]) => CH.compileFnCall<T>("greatest", ...exprs)

		const query = CH.from(Events)
			.select(($) => ({ worst: greatestOf($.DurationMs, CH.lit(100)) }))
			.where(($) => [$.OrgId.eq("org_123")])

		expect(oneLine(compileCHUnsafe(query, {}).sql)).toContain("greatest(events.DurationMs, 100) AS worst")
	})

	it("makeExpr builds custom call syntax", () => {
		const quantileExact = (q: number) => (expr: CH.Expr<number>) =>
			CH.makeExpr(
				rawFragment(`quantileExact(${q})(${compileFragment(expr.toFragment())})`),
				T.float64.schema,
			)

		const query = CH.from(Events)
			.select(($) => ({ p99: quantileExact(0.99)($.DurationMs) }))
			.where(($) => [$.OrgId.eq("org_123")])

		expect(oneLine(compileCHUnsafe(query, {}).sql)).toContain("quantileExact(0.99)(events.DurationMs) AS p99")
	})

	it.effect("rawCompiledQuery wraps handwritten SQL", () =>
		Effect.gen(function* () {
			const compiled = CH.rawCompiledQuery<{ readonly name: string }>({
				sql: "SELECT Name AS name FROM events WHERE OrgId = 'org_123'",
				reason: "user-authored-sql",
				justification: "The SQL came from a user; there is no AST to build.",
				// Cannot be inferred from a raw string — the caller must assert it.
				tenantScope: "single-tenant",
				rowSchema: Schema.Struct({ name: Schema.String }),
			})

			expect(yield* compiled.decodeRows([{ name: "checkout" }])).toEqual([{ name: "checkout" }])
			expect(compiled.tenantScope).toBe("single-tenant")
		}),
	)
})

describe("docs/running-queries.md", () => {
	const Events = CH.table("events", { OrgId: T.string, Name: T.string }, { tenantColumn: "OrgId" })

	// The reason the guide tells you not to append `SETTINGS …` by hand: a query
	// that already carries a FORMAT clause ends up with the two in the order
	// ClickHouse rejects.
	it("SETTINGS precede FORMAT whatever order you add them in", () => {
		const compiled = compileCHUnsafe(
			CH.from(Events)
				.select(($) => ({ name: $.Name }))
				.where(($) => [$.OrgId.eq("org_123")])
				.format("JSON"),
			{},
		)

		const statement = withSettings(parseStatement(compiled.sql), "SETTINGS max_execution_time = 30")

		expect(statement.text.endsWith("SETTINGS max_execution_time = 30\nFORMAT JSON")).toBe(true)
		// Total: a statement with no terminal clauses round-trips unchanged.
		expect(renderStatement(parseStatement("SELECT 1")).trim()).toBe("SELECT 1")
	})
})

describe("docs/seeding.md", () => {
	const Orgs = PG.table("orgs", { columns: { id: PG.text, name: PG.text }, primaryKey: ["id"] })
	const Members = PG.table("members", {
		columns: {
			id: PG.int4,
			org_id: PG.text,
			email: PG.column(PG.text, { unique: true }),
			age: PG.int2,
			joined: PG.column(PG.timestamptz, { defaultExpr: "now()" }),
		},
		primaryKey: ["id"],
		tenantColumn: "org_id",
	})

	it.effect("Seed rows from the column Schemas", () =>
		Effect.gen(function* () {
			const seedMembers = Seed.rows(Members, {
				count: 3,
				seed: 42,
				tenant: "org_1",
				columns: { email: (i) => `member${i}@example.com`, age: Seed.pick([30, 40]) },
			})
			const rows = yield* seedMembers
			// The same seed gives the same rows.
			expect(yield* seedMembers).toEqual(rows)
			expect(rows.map((row) => row.email)).toEqual(["member0@example.com", "member1@example.com", "member2@example.com"])
			for (const row of rows) {
				expect(row.org_id).toBe("org_1")
				expect([30, 40]).toContain(row.age)
				expect(row).not.toHaveProperty("joined")
			}
			expect(new Set(rows.map((row) => row.id)).size).toBe(3)
			const orgs = yield* Seed.rows(Orgs, { count: 2 })
			expect(orgs).toHaveLength(2)
		}),
	)
})

describe("docs/sqlite.md", () => {
	const Activity = SQLite.table("activity", { external: true, columns: { contactId: SQLite.text, accountId: SQLite.text, day: SQLite.text } })

	it("Window functions and a capped gap", () => {
		const days = SQLite.from(Activity).select(($) => ({
			day: $.day,
			next: SQLite.over(SQLite.lead($.day), SQLite.windowSpec({ partitionBy: [$.contactId], orderBy: [[$.day, "asc"]] })),
		}))
		const gaps = SQLite.fromQuery(days, "g")
			.select(($) => ({
				gap: SQLite.least(SQLite.coalesce(SQLite.cast(SQLite.julianday($.next).sub(SQLite.julianday($.day)), SQLite.integer), 30), 30),
				n: SQLite.count(),
			}))
			.groupBy("gap")
		const compiled = SQLite.compileUnsafe(gaps)
		expectTypeOf(compiled.decodeRows).returns.toEqualTypeOf<
			Effect.Effect<ReadonlyArray<{ readonly gap: number; readonly n: number }>, CH.CompiledQueryDecodeError>
		>()
		expect(oneLine(compiled.sql)).toBe(
			`SELECT min(coalesce(CAST(julianday("g"."next") - julianday("g"."day") AS integer), 30), 30) AS "gap", count(*) AS "n" ` +
				`FROM (SELECT "activity"."day" AS "day", lead("activity"."day") OVER (PARTITION BY "activity"."contactId" ORDER BY "activity"."day" ASC) AS "next" FROM "activity") AS "g" ` +
				`GROUP BY 1`,
		)
	})

	it("json_each passes a list as one parameter", () => {
		const ids = Array.from({ length: 150 }, (_, i) => `acct_${i}`)
		const query = SQLite.from(Activity)
			.select("contactId")
			.where(($) => [SQLite.inSubquery($.accountId, SQLite.from(SQLite.jsonEach(ids, { value: SQLite.text })).select(($) => ({ value: $.value })))])
		const compiled = SQLite.compileUnsafe(query, {}, { dialect: SQLite.d1Dialect })
		expect(oneLine(compiled.sql)).toBe(
			`SELECT "activity"."contactId" AS "contactId" FROM "activity" WHERE "activity"."accountId" IN (SELECT "json_each"."value" AS "value" FROM json_each(?) AS "json_each")`,
		)
		expect(compiled.parameters).toEqual([JSON.stringify(ids)])
	})

	it("FTS5 search joined to its content table", () => {
		const SearchFts = SQLite.fts5Table("message_search_fts", { content: SQLite.text })
		const Search = SQLite.table("message_search", { external: true, columns: { id: SQLite.integer, messageId: SQLite.text, createdAt: SQLite.text } })
		const search = SQLite.from(SearchFts)
			.innerJoin(Search, "s", (fts, s) => s.id.eq(fts.rowid))
			.select(($) => ({ messageId: $.s.messageId, snippet: SQLite.fts5.snippet($, "content", "[", "]", "…", 24) }))
			.where(($) => [SQLite.fts5.match($, SQLite.param.string("q"))])
			.limit(20)
		const compiled = SQLite.compileUnsafe(search, { q: "hello" })
		expect(oneLine(compiled.sql)).toBe(
			`SELECT "s"."messageId" AS "messageId", snippet("message_search_fts"."message_search_fts", 0, '[', ']', '…', 24) AS "snippet" ` +
				`FROM "message_search_fts" INNER JOIN "message_search" AS "s" ON "s"."id" = "message_search_fts"."rowid" ` +
				`WHERE "message_search_fts"."message_search_fts" MATCH ? LIMIT 20`,
		)
		expect(compiled.parameters).toEqual(["hello"])
	})
})

describe("docs/updates-and-deletes.md", () => {
	const Bots = SQLite.table("bots", { external: true, columns: { id: SQLite.text, userId: SQLite.text, installCount: SQLite.integer } })
	const Members = SQLite.table("membership_index", { external: true, columns: { userId: SQLite.text, deletedAt: SQLite.nullable(SQLite.text) } })

	it("A SET from a correlated scalar subquery", () => {
		const update = SQLite.update(Bots)
			.set(($) => ({
				installCount: SQLite.coalesce(
					SQLite.scalar(SQLite.from(Members, "mi").select(() => ({ n: SQLite.count() })).where((mi) => [mi.userId.eq($.userId), mi.deletedAt.isNull()])),
					0,
				),
			}))
			.where(($) => [$.id.eq(SQLite.param.string("id"))])
		expect(oneLine(SQLite.compileUnsafe(update, { id: "b1" }).sql)).toBe(
			`UPDATE "bots" SET "installCount" = coalesce((SELECT count(*) AS "n" FROM "membership_index" AS "mi" ` +
				`WHERE "mi"."userId" = "bots"."userId" AND "mi"."deletedAt" IS NULL), 0) WHERE "id" = ?`,
		)
	})

	it("UPDATE ... FROM reads the source in SET and WHERE", () => {
		const Daily = SQLite.table("daily", { external: true, columns: { day: SQLite.text, dau: SQLite.integer } })
		const update = SQLite.update(Daily)
			.from(SQLite.jsonEach([{ day: "2026-01-01", dau: 9 }]), "j")
			.set(($) => ({ dau: SQLite.jsonExtract($.j.value, "$.dau", SQLite.integer) }))
			.where(($) => [$.day.eq(SQLite.jsonExtract($.j.value, "$.day", SQLite.text))])
		const compiled = SQLite.compileUnsafe(update)
		expect(oneLine(compiled.sql)).toBe(
			`UPDATE "daily" SET "dau" = json_extract("j"."value", '$.dau') FROM json_each(?) AS "j" WHERE "daily"."day" = json_extract("j"."value", '$.day')`,
		)
		expect(compiled.parameters).toEqual([`[{"day":"2026-01-01","dau":9}]`])
	})

	it("A chunked DELETE with ORDER BY and LIMIT", () => {
		const Steps = MySQL.table("steps", { id: MySQL.bigint, runId: MySQL.varchar(36) })
		const chunk = MySQL.deleteFrom(Steps)
			.where(($) => [$.runId.eq(MySQL.param.string("runId"))])
			.orderBy(["id", "asc"])
			.limit(20000)
		const compiled = MySQL.compileUnsafe(chunk, { runId: "r" })
		expect(oneLine(compiled.sql)).toBe("DELETE FROM `steps` WHERE `runId` = ? ORDER BY `id` ASC LIMIT 20000")
		expect(compiled.parameters).toEqual(["r"])
		// @ts-expect-error -- Postgres has no DELETE ... LIMIT
		expect(() => PG.compileUnsafe(chunk, { runId: "r" })).toThrow(/orderBy\(\) and limit\(\) have no meaning for the postgres dialect/)
	})
})
