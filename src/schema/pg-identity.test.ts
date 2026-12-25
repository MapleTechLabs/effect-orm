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
