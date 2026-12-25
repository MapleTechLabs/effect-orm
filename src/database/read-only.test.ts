import { describe, expect, it } from "vitest"
import * as PG from "../postgres"
import { onlyReads } from "./read-only"

describe("onlyReads", () => {
	it.each([
		`SELECT "id" FROM "items" WHERE "id" IN ($1, $2) AND ("n" > $3 OR "n" IS NULL)`,
		`WITH "a" AS (SELECT count(*) AS "c" FROM "items") SELECT coalesce(sum("c"), $1) AS "s" FROM "a"`,
		`SELECT row_number() OVER (PARTITION BY "n" ORDER BY "id") AS "r" FROM (SELECT * FROM "items") AS "t"`,
		`SELECT ((1 + (2)) * (3)) AS "x"`,
	])("knows a read: %s", (sql) => expect(onlyReads(sql)).toBe(true))

	it.each([
		`WITH "c" AS (UPDATE items SET n = 1 RETURNING id) SELECT "id" FROM "items"`,
		`WITH "c" AS (\n\tdelete\tFROM items RETURNING id) SELECT "id" FROM "items"`,
		`SELECT * INTO copied FROM items`,
		`SELECT nextval('ids')`,
		`SELECT write_it (1)`,
		`SELECT write_it/* */(1)`,
		`SELECT write_it -- \n(1)`,
		`SELECT "write_it"(1)`,
		`SELECT app.count(1)`,
		`SELECT app . count(1)`,
		`SELECT app."count"(1)`,
		`SELECT écrire(1)`,
		`SELECT my_count(1)`,
		`SELECT 1; SELECT 2`,
	])("takes the unknown for a write: %s", (sql) => expect(onlyReads(sql)).toBe(false))

	it("knows the builder's everyday queries", () => {
		const Items = PG.table("items", { columns: { id: PG.int4, n: PG.int4, name: PG.text }, primaryKey: ["id"] })
		const page = PG.from(Items).select("id", "n").where(($) => [$.id.eq(1), $.name.in_("a", "b")]).limit(10)
		const totals = PG.from(Items).select(($) => ({ n: $.n, total: PG.count() })).groupBy("n").orderBy(["total", "desc"])
		for (const { sql } of [PG.compileUnsafe(page), PG.compileUnsafe(totals)]) {
			expect([sql, onlyReads(sql)]).toEqual([sql, true])
		}
	})
})
