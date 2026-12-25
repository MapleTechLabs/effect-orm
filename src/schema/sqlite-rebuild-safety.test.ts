import { DatabaseSync } from "node:sqlite"
import { Effect } from "effect"
import { Miniflare } from "miniflare"
import { expect, it } from "vitest"
import * as SQLite from "../sqlite"
import { diffSqliteSchemas, renderSqliteOp, renderSqliteSchema, sqliteEntitiesOf } from "../schema"

const rebuild = () => {
	const before = SQLite.table("Parent", { columns: { id: SQLite.text, value: SQLite.text }, primaryKey: ["id"] })
	const after = SQLite.table("Parent", { columns: { id: SQLite.text, value: SQLite.column(SQLite.text, { default: "new" }) }, primaryKey: ["id"] })
	return diffSqliteSchemas(Effect.runSync(sqliteEntitiesOf([before])), Effect.runSync(sqliteEntitiesOf([after]))).ops.flatMap(renderSqliteOp)
}
const seed = (action: string) => [
	"CREATE TABLE Parent (id TEXT PRIMARY KEY, value TEXT NOT NULL)",
	`CREATE TABLE child (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES pArEnT(id) ON DELETE ${action})`,
	"INSERT INTO Parent VALUES ('p', 'old')",
	"INSERT INTO child VALUES ('c', 'p')",
]
const inTransaction = (db: DatabaseSync, statements: ReadonlyArray<string>) => {
	db.exec("BEGIN")
	try {
		for (const sql of statements) db.exec(sql)
		db.exec("COMMIT")
	} catch (error) {
		db.exec("ROLLBACK")
		throw error
	}
}

it.each(["CASCADE", "SET NULL", "NO ACTION"])("refuses a referenced parent's rebuild before ON DELETE %s can affect child rows", (action) => {
	const db = new DatabaseSync(":memory:")
	try {
		db.exec("PRAGMA foreign_keys=ON; PRAGMA ignore_check_constraints=ON")
		for (const sql of seed(action)) db.exec(sql)
		expect(() => inTransaction(db, rebuild())).toThrow(/foreign_key_references_prevent_rebuild/)
		expect(db.prepare("SELECT * FROM Parent").all()).toEqual([{ id: "p", value: "old" }])
		expect(db.prepare("SELECT * FROM child").all()).toEqual([{ id: "c", parent_id: "p" }])
		expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all()).toEqual([{ name: "Parent" }, { name: "child" }])
	} finally {
		db.close()
	}
})

it.each([
	["a trigger", "CREATE TRIGGER audit AFTER INSERT ON pArEnT BEGIN INSERT INTO log VALUES (new.id); END"],
	["a partial index", "CREATE UNIQUE INDEX live ON Parent (value) WHERE value <> ''"],
])("refuses to rebuild a table with %s the definitions do not know, and keeps it", (_, extra) => {
	const db = new DatabaseSync(":memory:")
	try {
		db.exec("CREATE TABLE Parent (id TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE log (id TEXT); INSERT INTO Parent VALUES ('p', 'old')")
		db.exec(extra)
		const objects = () => db.prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all()
		const before = objects()
		expect(() => inTransaction(db, rebuild())).toThrow(/triggers_or_undeclared_indexes_prevent_rebuild/)
		expect(objects()).toEqual(before)
		expect(db.prepare("SELECT * FROM Parent").all()).toEqual([{ id: "p", value: "old" }])
	} finally {
		db.close()
	}
})

it("rebuilds a table whose indexes are declared, before or after", () => {
	const table = (value: string, indexes: ReadonlyArray<string>) =>
		Effect.runSync(
			sqliteEntitiesOf([
				SQLite.table("Parent", {
					columns: { id: SQLite.text, value: SQLite.column(SQLite.text, { default: value }) },
					primaryKey: ["id"],
					indexes: indexes.map((name) => SQLite.index(name, ["value"])),
				}),
			]),
		)
	const db = new DatabaseSync(":memory:")
	try {
		for (const sql of renderSqliteSchema(table("a", ["gone", "Kept"]))) db.exec(sql)
		inTransaction(db, diffSqliteSchemas(table("a", ["gone", "Kept"]), table("b", ["Kept"])).ops.flatMap(renderSqliteOp))
		expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND sql IS NOT NULL").all()).toEqual([{ name: "Kept" }])
	} finally {
		db.close()
	}
})

const uniqueRebuild = (before: boolean, after: boolean) => {
	const table = (unique: boolean, value: string) =>
		Effect.runSync(
			sqliteEntitiesOf([
				SQLite.table("links", {
					columns: { id: SQLite.text, url: unique ? SQLite.column(SQLite.text, { unique: true }) : SQLite.text, v: SQLite.column(SQLite.text, { default: value }) },
					primaryKey: ["id"],
				}),
			]),
		)
	return diffSqliteSchemas(table(before, "a"), table(after, "b")).ops.flatMap(renderSqliteOp)
}
const links = ["CREATE TABLE links (id text PRIMARY KEY NOT NULL, url text NOT NULL, v text DEFAULT 'a' NOT NULL)", "INSERT INTO links VALUES ('1', 'u', 'v')"]

it.each([
	["still declared", true, true],
	["declared from now on", false, true],
	["no longer declared", true, false],
])("rebuilds a table whose unique exists as a unique index of its name: %s", (_, before, after) => {
	const db = new DatabaseSync(":memory:")
	try {
		for (const sql of [...links, "CREATE UNIQUE INDEX Links_url_unique ON links (URL)"]) db.exec(sql)
		inTransaction(db, uniqueRebuild(before, after))
		expect(db.prepare("SELECT * FROM links").all()).toEqual([{ id: "1", url: "u", v: "v" }])
		const again = () => db.exec("INSERT INTO links VALUES ('2', 'u', 'v')")
		if (after) expect(again).toThrow(/UNIQUE constraint failed: links.url/)
		else again()
	} finally {
		db.close()
	}
})

const otherRules = [
	["is partial", "CREATE UNIQUE INDEX links_url_unique ON links (url) WHERE v <> ''"],
	["is not unique", "CREATE INDEX links_url_unique ON links (url)"],
	["covers another column", "CREATE UNIQUE INDEX links_url_unique ON links (v)"],
	["covers one more column", "CREATE UNIQUE INDEX links_url_unique ON links (url, v)"],
	["ignores case", "CREATE UNIQUE INDEX links_url_unique ON links (url COLLATE NOCASE)"],
	["is on an expression", "CREATE UNIQUE INDEX links_url_unique ON links (lower(url))"],
] as const
it.each(otherRules)("refuses the rebuild when the index with a unique's name %s", (_, index) => {
	const db = new DatabaseSync(":memory:")
	try {
		for (const sql of [...links, index]) db.exec(sql)
		expect(() => inTransaction(db, uniqueRebuild(true, true))).toThrow(/triggers_or_undeclared_indexes_prevent_rebuild/)
		expect(db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'links_url_unique'").all()).toEqual([{ sql: index }])
	} finally {
		db.close()
	}
})

it("tells a declared unique's index from another one on D1 too, and takes a trigger dropped and created in the same batch", async () => {
	const mf = new Miniflare({ modules: true, script: "export default { fetch() { return new Response('') } }", compatibilityDate: "2026-07-01", d1Databases: ["DB"] })
	try {
		const db = await mf.getD1Database("DB")
		const run = (statements: ReadonlyArray<string>) => db.batch(statements.map((sql) => db.prepare(sql)))
		await run(links)
		for (const [, index] of otherRules) {
			await run([index])
			await expect(run(uniqueRebuild(true, true))).rejects.toThrow(/triggers_or_undeclared_indexes_prevent_rebuild/)
			expect((await db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'links_url_unique'").all()).results).toEqual([{ sql: index }])
			await run(["DROP INDEX links_url_unique"])
		}
		const trigger = "CREATE TRIGGER audit AFTER INSERT ON links BEGIN DELETE FROM links WHERE id = 'none'; END"
		await run(["CREATE UNIQUE INDEX links_url_unique ON links (url)", trigger])
		await expect(run(uniqueRebuild(true, true))).rejects.toThrow(/triggers_or_undeclared_indexes_prevent_rebuild/)
		await run(["DROP TRIGGER audit", ...uniqueRebuild(true, true), trigger])
		expect((await db.prepare("SELECT name FROM sqlite_schema WHERE type = 'trigger'").all()).results).toEqual([{ name: "audit" }])
		await expect(db.prepare("INSERT INTO links VALUES ('2', 'u', 'v')").run()).rejects.toThrow(/UNIQUE constraint failed/)
	} finally {
		await mf.dispose()
	}
}, 30_000)

it("fails closed on a pre-existing guard table without reusing or dropping it", () => {
	const db = new DatabaseSync(":memory:")
	try {
		db.exec("CREATE TABLE Parent (id TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO Parent VALUES ('p', 'old')")
		db.exec("CREATE TABLE __effect_orm_rebuild_guard_Parent (value TEXT); INSERT INTO __effect_orm_rebuild_guard_Parent VALUES ('keep')")
		expect(() => inTransaction(db, rebuild())).toThrow(/already exists/)
		expect(db.prepare("SELECT * FROM __effect_orm_rebuild_guard_Parent").all()).toEqual([{ value: "keep" }])
		expect(db.prepare("SELECT * FROM Parent").all()).toEqual([{ id: "p", value: "old" }])
	} finally {
		db.close()
	}
})

it("checks internal-looking user table names and case-sensitive LIKE settings too", () => {
	const db = new DatabaseSync(":memory:")
	try {
		db.exec("PRAGMA foreign_keys=ON; PRAGMA case_sensitive_like=ON")
		db.exec("CREATE TABLE Parent (id TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO Parent VALUES ('p', 'old')")
		db.exec("CREATE TABLE _cf_user_child (parent_id TEXT references Parent(id) ON DELETE CASCADE); INSERT INTO _cf_user_child VALUES ('p')")
		expect(() => inTransaction(db, rebuild())).toThrow(/foreign_key_references_prevent_rebuild/)
		expect(db.prepare("SELECT * FROM _cf_user_child").all()).toEqual([{ parent_id: "p" }])
	} finally {
		db.close()
	}
})

it.each(["CASCADE", "SET NULL"])("refuses a real D1 batch with ON DELETE %s, rolls back the guard, and permits a later safe rebuild", async (action) => {
	const mf = new Miniflare({ modules: true, script: "export default { fetch() { return new Response('') } }", compatibilityDate: "2026-07-01", d1Databases: ["DB"] })
	try {
		const db = await mf.getD1Database("DB")
		await db.batch(seed(action).map((sql) => db.prepare(sql)))
		expect((await db.prepare("SELECT name FROM sqlite_schema WHERE name='_cf_METADATA'").all()).results).toEqual([{ name: "_cf_METADATA" }])
		await db.prepare("PRAGMA ignore_check_constraints=ON").run()
		await expect(db.batch(rebuild().map((sql) => db.prepare(sql)))).rejects.toThrow(/foreign_key_references_prevent_rebuild/)
		expect((await db.prepare("SELECT * FROM Parent").all()).results).toEqual([{ id: "p", value: "old" }])
		expect((await db.prepare("SELECT * FROM child").all()).results).toEqual([{ id: "c", parent_id: "p" }])
		expect((await db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE '__effect_orm_%'").all()).results).toEqual([])
		await db.prepare("DROP TABLE child").run()
		await db.batch(rebuild().map((sql) => db.prepare(sql)))
		expect((await db.prepare("SELECT * FROM Parent").all()).results).toEqual([{ id: "p", value: "old" }])
		expect((await db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE '__effect_orm_%'").all()).results).toEqual([])
		expect((await db.prepare("SELECT dflt_value FROM pragma_table_info('Parent') WHERE name='value'").all()).results).toEqual([{ dflt_value: "'new'" }])
	} finally {
		await mf.dispose()
	}
}, 30_000)
