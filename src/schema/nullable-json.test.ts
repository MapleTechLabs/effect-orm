// `null` in a nullable JSON column is SQL NULL, also where the JSON schema takes `null` itself.
import { DatabaseSync } from "node:sqlite"
import { Effect, Schema } from "effect"
import { expect, it } from "vitest"
import * as CH from "../clickhouse"
import * as MySQL from "../mysql"
import * as PG from "../postgres"
import * as SQLite from "../sqlite"
import { openPglite } from "../__fixtures__/pglite"

it("Postgres: isNull finds a jsonb column inserted or updated with null", async () => {
	const docs = PG.table("docs", { columns: { id: PG.int4, extra: PG.nullable(PG.jsonb()), list: PG.nullable(PG.array(PG.nullable(PG.jsonb()))) }, primaryKey: ["id"] })
	const db = await openPglite()
	try {
		await db.exec("CREATE TABLE docs (id int4 PRIMARY KEY, extra jsonb, list jsonb[])")
		const run = async (query: { readonly sql: string; readonly parameters: ReadonlyArray<unknown> }) => (await db.query<Record<string, unknown>>(query.sql, [...query.parameters])).rows
		await run(PG.compileUnsafe(PG.insertInto(docs).values([{ id: 1, extra: null, list: [null, { a: 1 }] }, { id: 2, extra: { a: null }, list: null }])))
		const missing = PG.compileUnsafe(PG.from(docs).select("id", "extra").where(($) => [$.extra.isNull()]).orderBy(["id", "asc"]))
		expect(await Effect.runPromise(missing.decodeRows(await run(missing)))).toEqual([{ id: 1, extra: null }])
		expect((await db.query("SELECT list[1] IS NULL AS missing FROM docs WHERE id = 1")).rows).toEqual([{ missing: true }])

		await run(PG.compileUnsafe(PG.update(docs).set({ extra: null }).where(($) => [$.id.eq(2)])))
		expect((await run(missing)).map((row) => row.id)).toEqual([1, 2])
	} finally {
		await db.close()
	}
})

it("SQLite: a json column inserted with null is NULL", () => {
	const docs = SQLite.table("docs", { columns: { id: SQLite.integer, extra: SQLite.nullable(SQLite.json(Schema.Unknown)) }, primaryKey: ["id"] })
	const db = new DatabaseSync(":memory:")
	db.exec("CREATE TABLE docs (id integer PRIMARY KEY, extra text)")
	const insert = SQLite.compileUnsafe(SQLite.insertInto(docs).values({ id: 1, extra: null }))
	db.prepare(insert.sql).run(...(insert.parameters as Array<any>))
	expect(db.prepare("SELECT extra FROM docs").all().map((row) => row.extra)).toEqual([null])
})

it("MySQL and ClickHouse: null is not encoded as JSON text", () => {
	const json = MySQL.nullable(MySQL.json(Schema.Unknown))
	const custom = CH.nullable(CH.custom("String", Schema.fromJsonString(Schema.Unknown)))
	for (const type of [json, custom]) {
		for (const schema of [type.schema, type.literalSchema]) {
			expect(Schema.encodeUnknownSync(schema)(null)).toBe(null)
			expect(Schema.encodeUnknownSync(schema)({ a: null })).toBe('{"a":null}')
			expect(Schema.decodeUnknownSync(schema)("null")).toBe(null)
			expect(Schema.decodeUnknownSync(schema)(null)).toBe(null)
		}
	}
})
