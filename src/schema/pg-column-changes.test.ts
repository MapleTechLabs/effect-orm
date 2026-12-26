// Column changes Postgres is strict about, each applied to a PGlite database that holds rows.
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import * as PG from "../postgres"
import * as S from "../schema"
import { openPglite } from "../__fixtures__/pglite"

type Tables = ReadonlyArray<S.SchemaObject>
const entities = (tables: Tables) => Effect.runSync(S.pgEntitiesOf(tables))

/** Create `before` with rows, migrate it to `after`, and answer `query`. The database must then match `after`. */
const migrate = async (before: Tables, after: Tables, seed: string, query: string) => {
	const db = await openPglite()
	try {
		for (const sql of S.renderPgSchema(entities(before))) await db.exec(sql)
		await db.exec(seed)
		const { ops, missingHints, unsupported } = S.diffPgSchemas(entities(before), entities(after))
		expect({ missingHints, unsupported }).toEqual({ missingHints: [], unsupported: [] })
		await db.transaction(async (tx) => {
			for (const sql of ops.flatMap(S.renderPgOp)) await tx.exec(sql)
		})
		return (await db.query(query)).rows
	} finally {
		await db.close()
	}
}

const varchar = (length: number) => PG.custom(`varchar(${length})`, PG.text.schema)
const Status = PG.enumType("status", ["active", "done"])

describe("Postgres column changes", () => {
	it("refuses to shorten a varchar that holds longer text, and keeps the text", async () => {
		const names = (length: number) => PG.table("names", { columns: { name: varchar(length) } })
		await expect(migrate([names(20)], [names(5)], "INSERT INTO names VALUES ('Alexandria')", "SELECT * FROM names")).rejects.toThrow(/value too long/)
		expect(await migrate([names(20)], [names(5)], "INSERT INTO names VALUES ('Alex')", "SELECT * FROM names")).toEqual([{ name: "Alex" }])
	})

	it("refuses to cut text down to a plain char, or to a varchar array's length", async () => {
		const names = (type: string) => PG.table("names", { columns: { name: PG.custom(type, PG.text.schema) } })
		const to = (from: string, type: string, value: string) =>
			migrate([names(from)], [names(type)], `INSERT INTO names VALUES ('${value}')`, "SELECT name::text FROM names")
		await expect(to("text", "char", "Alexandria")).rejects.toThrow(/value too long/)
		expect(await to("text", "char", "A")).toEqual([{ name: "A" }])
		for (const type of ["varchar(5)[]", "char(5)[]"]) {
			await expect(to("text", type, "{Alexandria}")).rejects.toThrow(/value too long/)
			expect(await to("text", type, "{Alexa,Maria}")).toEqual([{ name: "{Alexa,Maria}" }])
			await expect(to("text[]", type, "{Alexandria}")).rejects.toThrow(/value too long/)
		}
	})

	it.each([
		["char varying(5)", "character varying(5)"],
		["nchar varying(5)", "character varying(5)"],
		["national char varying(5)", "character varying(5)"],
		["national character varying(5)", "character varying(5)"],
		["nchar(5)", "character(5)"],
		["national char(5)", "character(5)"],
		["national character(5)", "character(5)"],
	])("knows %s as the type Postgres calls %s, and refuses to cut text down to it", async (spelling, reported) => {
		const names = (type: string) => PG.table("names", { columns: { name: PG.custom(type, PG.text.schema) } })
		const format = "SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'names'::regclass AND attnum = 1"
		expect(S.canonicalPgType(spelling)).toBe(reported)
		expect(await migrate([names("text")], [names(spelling)], "INSERT INTO names VALUES ('Maria')", format)).toEqual([{ type: reported }])
		await expect(migrate([names("text")], [names(spelling)], "INSERT INTO names VALUES ('Alexandria')", format)).rejects.toThrow(/value too long/)
	})

	it("turns text into an enum or jsonb when the default is written the same", async () => {
		const jobs = (typed: boolean) =>
			PG.table("jobs", {
				columns: {
					id: PG.int4,
					status: typed ? PG.column(Status, { default: "active" }) : PG.column(PG.text, { default: "active" }),
					data: typed ? PG.column(PG.jsonb(), { default: {} }) : PG.column(PG.text, { default: "{}" }),
				},
			})
		expect(await migrate([jobs(false)], [jobs(true)], "INSERT INTO jobs VALUES (1, 'done', '[1]')", "INSERT INTO jobs (id) VALUES (2) RETURNING status, data")).toEqual([
			{ status: "active", data: {} },
		])
	})

	it("changes the type of a column a partial index compares", async () => {
		const jobs = (status: typeof Status | typeof PG.text) =>
			PG.table("jobs", { columns: { id: PG.int4, status }, indexes: [PG.index("jobs_active", ["id"], { where: `"status" = 'active'` })] })
		expect(
			await migrate([jobs(PG.text)], [jobs(Status)], "INSERT INTO jobs VALUES (1, 'active')", "SELECT indexdef FROM pg_indexes WHERE indexname = 'jobs_active'"),
		).toEqual([{ indexdef: "CREATE INDEX jobs_active ON public.jobs USING btree (id) WHERE (status = 'active'::status)" }])
	})

	it("changes the type of both sides of a foreign key", async () => {
		const schema = (id: typeof PG.text | typeof PG.uuid): Tables => {
			const users = PG.table("users", { columns: { id }, primaryKey: ["id"] })
			const posts = PG.table("posts", {
				columns: { id: PG.int4, user_id: id },
				foreignKeys: [PG.foreignKey({ columns: ["user_id"], references: users, foreignColumns: ["id"], onDelete: "cascade" })],
			})
			return [users, posts]
		}
		const id = "00000000-0000-0000-0000-000000000001"
		expect(
			await migrate(
				schema(PG.text),
				schema(PG.uuid),
				`INSERT INTO users VALUES ('${id}'); INSERT INTO posts VALUES (1, '${id}')`,
				"SELECT confdeltype AS on_delete, pg_typeof(p.user_id)::text AS type FROM pg_constraint, posts p WHERE contype = 'f'",
			),
		).toEqual([{ on_delete: "c", type: "uuid" }])
	})

	it("makes a column that leaves the primary key nullable", async () => {
		const items = (narrow: boolean) =>
			PG.table("items", { columns: { org: narrow ? PG.nullable(PG.text) : PG.text, id: PG.int4 }, primaryKey: narrow ? ["id"] : ["org", "id"] } as never) as unknown as S.SchemaObject
		expect(await migrate([items(false)], [items(true)], "INSERT INTO items VALUES ('o', 1)", "INSERT INTO items VALUES (NULL, 2) RETURNING id")).toEqual([{ id: 2 }])
	})

	it("changes the type of a column that joins the primary key", async () => {
		const docs = (keyed: boolean) =>
			PG.table("docs", { columns: { id: PG.int4, key: keyed ? PG.jsonb() : PG.custom("json", PG.jsonb().schema) }, primaryKey: keyed ? ["id", "key"] : ["id"] } as never) as unknown as S.SchemaObject
		expect(
			await migrate([docs(false)], [docs(true)], `INSERT INTO docs VALUES (1, '"a"')`, "SELECT pg_get_constraintdef(oid) AS key FROM pg_constraint WHERE conrelid = 'docs'::regclass AND contype = 'p'"),
		).toEqual([{ key: "PRIMARY KEY (id, key)" }])
	})

	it("gives an identity column a default, or makes it nullable", async () => {
		const rows = (n: unknown) => PG.table("counted", { columns: { id: PG.int4, n } } as never) as unknown as S.SchemaObject
		const identity = PG.column(PG.int4, { identity: "always" })
		const insert = "INSERT INTO counted (id) VALUES (2) RETURNING n"
		expect(await migrate([rows(identity)], [rows(PG.column(PG.int4, { default: 0 }))], "INSERT INTO counted (id) VALUES (1)", insert)).toEqual([{ n: 0 }])
		expect(await migrate([rows(identity)], [rows(PG.nullable(PG.int4))], "INSERT INTO counted (id) VALUES (1)", insert)).toEqual([{ n: null }])
	})
})
