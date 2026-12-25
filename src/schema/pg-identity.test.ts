import { Effect } from "effect"
import { expect, it } from "vitest"
import * as PG from "../postgres"
import * as S from "../schema"
import { openPglite } from "../__fixtures__/pglite"

it("an existing column made an identity continues after its highest value", async () => {
	const table = (identity: boolean) =>
		Effect.runSync(S.pgEntitiesOf([PG.table("Orders", { columns: { Id: identity ? PG.column(PG.int4, { identity: "always" }) : PG.int4, note: PG.text }, primaryKey: ["Id"] })]))
	for (const [seed, next] of [["", 1], [`INSERT INTO "Orders" VALUES (1, 'a'), (7, 'b')`, 8], [`INSERT INTO "Orders" VALUES (-5, 'a')`, 1]] as const) {
		const db = await openPglite()
		try {
			for (const sql of S.renderPgSchema(table(false))) await db.exec(sql)
			if (seed !== "") await db.exec(seed)
			for (const sql of S.diffPgSchemas(table(false), table(true)).ops.flatMap(S.renderPgOp)) await db.exec(sql)
			expect((await db.query(`INSERT INTO "Orders" (note) VALUES ('new') RETURNING "Id"`)).rows).toEqual([{ Id: next }])
		} finally {
			await db.close()
		}
	}
})

it("a serial column made an identity continues after its highest value, past 2^53 too", async () => {
	for (const [serial, type, highest, next] of [
		["serial", PG.int4 as typeof PG.int4 | typeof PG.int8, "7", "8"],
		["bigserial", PG.int8, "9007199254740993", "9007199254740994"],
	] as const) {
		const table = (identity: boolean) =>
			Effect.runSync(
				S.pgEntitiesOf([
					PG.table("Orders", {
						columns: { Id: identity ? PG.column(type, { identity: "always" }) : PG.column(type, { defaultExpr: `nextval('"Orders_Id_seq"'::regclass)` }), note: PG.text },
						primaryKey: ["Id"],
					}),
				]),
			)
		const db = await openPglite()
		try {
			await db.exec(`CREATE TABLE "Orders" ("Id" ${serial}, note text NOT NULL, CONSTRAINT "Orders_pkey" PRIMARY KEY ("Id")); INSERT INTO "Orders" VALUES (1, 'a'), (${highest}, 'b')`)
			for (const sql of S.diffPgSchemas(table(false), table(true)).ops.flatMap(S.renderPgOp)) await db.exec(sql)
			expect((await db.query(`INSERT INTO "Orders" (note) VALUES ('new') RETURNING "Id"::text AS id`)).rows).toEqual([{ id: next }])
		} finally {
			await db.close()
		}
	}
})

it("a column that holds its type's highest value still becomes an identity", async () => {
	const table = (identity: boolean) =>
		Effect.runSync(S.pgEntitiesOf([PG.table("Orders", { columns: { Id: identity ? PG.column(PG.int4, { identity: "by default" }) : PG.int4, note: PG.text }, primaryKey: ["Id"] })]))
	const db = await openPglite()
	try {
		for (const sql of S.renderPgSchema(table(false))) await db.exec(sql)
		await db.exec(`INSERT INTO "Orders" VALUES (2147483647, 'a')`)
		for (const sql of S.diffPgSchemas(table(false), table(true)).ops.flatMap(S.renderPgOp)) await db.exec(sql)
		expect((await db.query(`INSERT INTO "Orders" VALUES (5, 'given') RETURNING "Id"`)).rows).toEqual([{ Id: 5 }])
		await expect(db.query(`INSERT INTO "Orders" (note) VALUES ('new')`)).rejects.toThrow(/reached maximum value/)
	} finally {
		await db.close()
	}
})
