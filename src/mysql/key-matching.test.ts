// `findMany`, `_count`, `findById` and `findAllBy` give each row to the keys the
// database matches it to, on every database that runs here. The expected rows
// are those of a plain SQL join. It is in this folder because CI has MySQL for it.
import * as MysqlClient from "@effect/sql-mysql2/MysqlClient"
import { PgliteClient } from "@effect/sql-pglite"
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient"
import { citext } from "@electric-sql/pglite/contrib/citext"
import { Effect, Exit, Layer, Redacted } from "effect"
import { describe, expect, it } from "vitest"
import { pgliteLayer } from "../__fixtures__/pglite"
import * as Db from "../database"
import { spellingOf } from "../database/key-list"
import * as MySQL from "../mysql"
import * as PG from "../postgres"
import * as SQLite from "../sqlite"

const url = process.env.EFFECT_ORM_MYSQL_URL
const sqlite = () => SqliteClient.layer({ filename: ":memory:" })
const mysql = (collation: string) =>
	[`mysql ${collation}`, MySQL.mysqlDialect, () => MysqlClient.layer({ url: Redacted.make(url!) }), `VARCHAR(40) CHARACTER SET utf8mb4 COLLATE ${collation}`, url !== undefined] as const
const mariadbUrl = process.env.EFFECT_ORM_MARIADB_URL
const mariadb = (collation: string) =>
	[`mariadb ${collation}`, MySQL.mariadbDialect, () => MysqlClient.layer({ url: Redacted.make(mariadbUrl!) }), `VARCHAR(40) CHARACTER SET utf8mb4 COLLATE ${collation}`, mariadbUrl !== undefined] as const
const targets = [
	["sqlite", SQLite.sqliteDialect, sqlite, "TEXT", true],
	["sqlite nocase", SQLite.sqliteDialect, sqlite, "TEXT COLLATE NOCASE", true],
	["d1 nocase", SQLite.d1Dialect, sqlite, "TEXT COLLATE NOCASE", true],
	["postgres", PG.postgresDialect, () => pgliteLayer(), "TEXT", true],
	["postgres citext", PG.postgresDialect, () => PgliteClient.layer({ extensions: { citext } } as never), "CITEXT", true],
	mysql("utf8mb4_0900_ai_ci"),
	mysql("utf8mb4_general_ci"),
	mysql("utf8mb4_german2_ci"),
	mysql("utf8mb4_swedish_ci"),
	mysql("utf8mb4_bin"),
	mariadb("utf8mb4_uca1400_ai_ci"),
	mariadb("utf8mb4_general_ci"),
	mariadb("utf8mb4_bin"),
] as const

const columnsOf = (name: string) => {
	const parent = { id: "km_parents", child: "km_children" }
	if (name.startsWith("mysql") || name.startsWith("mariadb"))
		return {
			Parents: MySQL.table(parent.id, { org: MySQL.varchar(40), id: MySQL.int, k: MySQL.varchar(40) }, { tenantColumn: "org" }),
			Children: MySQL.table(parent.child, { org: MySQL.varchar(40), id: MySQL.int, k: MySQL.varchar(40) }, { tenantColumn: "org" }),
		} as unknown as { Parents: typeof Parents; Children: typeof Children }
	if (name.startsWith("postgres"))
		return {
			Parents: PG.table(parent.id, { external: true, columns: { org: PG.text, id: PG.int4, k: PG.text }, tenantColumn: "org" }),
			Children: PG.table(parent.child, { external: true, columns: { org: PG.text, id: PG.int4, k: PG.text }, tenantColumn: "org" }),
		} as unknown as { Parents: typeof Parents; Children: typeof Children }
	return { Parents, Children }
}
const Parents = SQLite.table("km_parents", { org: SQLite.text, id: SQLite.integer, k: SQLite.text }, { tenantColumn: "org" })
const Children = SQLite.table("km_children", { org: SQLite.text, id: SQLite.integer, k: SQLite.text }, { tenantColumn: "org" })

type Rows = ReadonlyArray<readonly [org: string, key: string]>
const literal = (text: string) => `'${text.replaceAll("'", "''")}'`
const sorted = (ids: ReadonlyArray<number>) => [...ids].sort((a, b) => a - b)

/** The same numbers on every run. */
const random = (seed: number) => () => {
	seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff
	return seed / 0x7fffffff
}
const spellings = [
	"Weiss", "Weis", "Weiß", "weiss", "Muller", "Myller", "Mueller", "Müller", "Mu\u0308ller", "MÜLLER", "muller ", "jose", "José", "JOSE", "Jose\u0301",
	"BOB", "bob", "bob ", "É", "é", "e", "E", "ae", "æ", "Ä", "ä", "o", "ø", "ö", "oe", "1", "01", "1.0", "", " ", "a-b", "ab", "日本", "🙂", "🙃", "ı", "i", "I", "İ",
]

for (const [name, dialect, client, type, on] of targets) {
	describe.skipIf(!on)(`keys on ${name}`, () => {
		const { Parents, Children } = columnsOf(name)
		const schema = Db.defineRelations({ parents: Parents, children: Children }, (r) => ({
			parents: { children: r.many("children", { from: "k", to: "k" }) },
		}))
		const sent: Array<string> = []
		const run = <A, E>(body: Effect.Effect<A, E, Db.Database>) =>
			body.pipe(
				Effect.provide(
					Db.layerSqlClient({ dialect, observe: (statement) => Effect.sync(() => void sent.push(statement.sql)) }).pipe(Layer.provideMerge(client() as never)),
				),
				(effect) => Effect.runPromise(effect as Effect.Effect<A>),
			)
		const create = Effect.gen(function* () {
			if (type === "CITEXT") yield* Db.execute({ sql: "CREATE EXTENSION IF NOT EXISTS citext" })
			for (const table of ["km_parents", "km_children"]) {
				yield* Db.execute({ sql: `DROP TABLE IF EXISTS ${table}` })
				yield* Db.execute({ sql: `CREATE TABLE ${table} (org ${type} NOT NULL, id INTEGER NOT NULL, k ${type} NOT NULL)` })
			}
		})
		const fill = (table: string, rows: Rows) =>
			Effect.gen(function* () {
				yield* Db.execute({ sql: `DELETE FROM ${table}` })
				if (rows.length > 0)
					yield* Db.execute({ sql: `INSERT INTO ${table} VALUES ${rows.map(([org, key], id) => `(${literal(org)}, ${id}, ${literal(key)})`).join(", ")}` })
			})

		/** Every read of `parents` and `children`, next to the join's. */
		const compare = (parents: Rows, children: Rows) =>
			Effect.gen(function* () {
				yield* fill("km_parents", parents)
				yield* fill("km_children", children)
				const joined = yield* (Db.query({
					sql: "SELECT p.id AS p, c.id AS c, CASE WHEN p.org = c.org THEN 1 ELSE 0 END AS own FROM km_parents p JOIN km_children c ON p.k = c.k",
				}) as Effect.Effect<ReadonlyArray<{ p: number; c: number; own: unknown }>, unknown, Db.Database>)
				const expected = (id: number, own: boolean) => sorted(joined.filter((row) => Number(row.p) === id && (!own || Number(row.own) === 1)).map((row) => Number(row.c)))
				sent.length = 0
				const found = yield* Db.findMany(schema.parents, { crossTenant: true, with: { children: true }, _count: { children: true } })
				const statements = sent.length
				const show = (id: number, ids: ReadonlyArray<number>) => `${parents[id]!.join(":")} -> ${ids.map((child) => children[child]!.join(":")).join(" | ")}`
				expect(found.map((row) => show(row.id, sorted(row.children.map((child) => child.id))))).toEqual(found.map((row) => show(row.id, expected(row.id, true))))
				expect(found.map((row) => row._count.children)).toEqual(found.map((row) => expected(row.id, true).length))

				const query = SQLite.from(Children).select("id", "k").crossTenant()
				const all = Db.findAllBy(query, { key: "k" })
				const one = Db.findById(query, { key: "k" })
				const lists = yield* Effect.forEach(parents, ([, key]) => all(key), { concurrency: "unbounded" })
				expect(lists.map((rows, id) => show(id, sorted(rows.map((row) => row.id))))).toEqual(lists.map((_, id) => show(id, expected(id, false))))
				const single = yield* Effect.forEach(parents, ([, key]) => Effect.exit(one(key)), { concurrency: "unbounded" })
				single.forEach((exit, id) => {
					const ids = expected(id, false)
					expect(Exit.isSuccess(exit) ? ids.includes(exit.value.id) : ids.length === 0, show(id, ids)).toBe(true)
				})
				return statements
			})
		const inOneTenant = (keys: ReadonlyArray<string>): Rows => keys.map((key) => ["t", key])

		it("gives no row to a key that only looks like it", async () => {
			await run(
				Effect.gen(function* () {
					yield* create
					for (const [keys, rows] of [
						[["Weiss", "Weis"], ["Weiß"]],
						[["Muller", "Myller", "Mueller"], ["Müller"]],
						[["É", "é", "BOB", "bob"], ["bob"]],
						[["Ada@x.io", "eve@x.io"], ["ada@x.io", "ADA@x.io"]],
						[["ab", "c"], ["a\u00adb"]],
						[["1", "１.0"], ["1.0"]],
					] as const)
						yield* compare(inOneTenant(keys), inOneTenant(rows))
				}),
			)
		})

		it("agrees with a join for two tenants and two spellings of one key", async () => {
			await run(
				Effect.gen(function* () {
					yield* create
					const rows: Rows = ["a", "b"].flatMap((org) => ["k", "K", "José", "jose"].map((key) => [org, key] as const))
					yield* compare(rows, rows)
					yield* compare(rows, [["a", "K"], ["b", "k"], ["A", "k"], ["a", "JOSE"]])
				}),
			)
		})

		it("agrees with a join for random spellings", async () => {
			await run(
				Effect.gen(function* () {
					yield* create
					const next = random(208)
					const some = (count: number): Rows =>
						Array.from({ length: count }, () => [["a", "b", "A"][Math.floor(next() * 3)]!, spellings[Math.floor(next() * spellings.length)]!])
					for (let round = 0; round < 15; round++) yield* compare(some(12), some(20))
				}),
			)
		})

		// Older MySQL collations call all emoji equal, so there each key matches every row.
		it.skipIf(/general|german2|swedish/.test(name))("reads 500 different emoji in few statements", async () => {
			const emoji = Array.from({ length: 500 }, (_, i) => String.fromCodePoint(0x1f300 + i))
			const statements = await run(Effect.andThen(create, compare(inOneTenant(emoji), inOneTenant(emoji))))
			expect(statements).toBeLessThanOrEqual(3 + 2 * 2 * 9 + 16)
		})

		it("reads 500 pairs of keys in few statements", async () => {
			const numbers = Array.from({ length: 500 }, (_, i) => i)
			const counts = await run(
				Effect.gen(function* () {
					yield* create
					const count = (keys: ReadonlyArray<string>) => compare(inOneTenant(keys), inOneTenant(keys))
					return {
						plain: yield* count(numbers.map((i) => `k${i}`)),
						letterCase: yield* count(numbers.flatMap((i) => [`k${i}`, `K${i}`])),
						accent: yield* count(numbers.flatMap((i) => [`jose${i}`, `josé${i}`])),
						// Nine spellings of one word do not fit the lists. The 300 other keys still do.
						nine: yield* count([
							...numbers.slice(0, 150).flatMap((i) => [`p${i}`, `P${i}`]),
							...["cafe", "Cafe", "CAFE", "café", "Café", "CAFÉ", "cafè", "Cafè", "càfe"],
						]),
						odd: yield* compare(inOneTenant([...numbers.map((i) => `k${i}`), "ab"]), inOneTenant(["a\u00adb"])),
					}
				}),
			)
			// On D1 1,000 keys are one JSON array.
			expect(counts.plain).toBe(3)
			expect(counts.letterCase).toBe(5)
			// Two halves for each halving of 500 keys, for two lists of keys, for the relation and its count.
			expect(counts.accent).toBeLessThanOrEqual(5 + 2 * 2 * 2 * 9)
			expect(counts.nine).toBeLessThan(60)
			expect(counts.odd).toBeLessThanOrEqual(3 + 2 * 2 * 9)
		})
	})
}

it("a uuid written in capitals finds its row on Postgres", async () => {
	const Items = PG.table("km_items", { columns: { id: PG.uuid, name: PG.text }, primaryKey: ["id"] })
	const ids = ["ABCDEF00-0000-4000-8000-00000000000A", "abcdef00-0000-4000-8000-00000000000b"]
	const found = await Effect.gen(function* () {
		yield* Db.execute({ sql: "CREATE TABLE km_items (id uuid PRIMARY KEY, name text NOT NULL)" })
		yield* Db.run(PG.insertInto(Items).values(ids.map((id, i) => ({ id, name: `${i}` }))))
		const byId = Db.findById(PG.from(Items).select("id", "name"), { key: "id" })
		return yield* Effect.forEach([...ids, ids[0]!.toLowerCase()], (id) => byId(id), { concurrency: "unbounded" })
	}).pipe(Effect.provide(Db.layerSqlClient({ dialect: PG.postgresDialect }).pipe(Layer.provideMerge(pgliteLayer()))), (effect) => Effect.runPromise(effect as unknown as Effect.Effect<ReadonlyArray<{ name: string }>>))
	expect(found.map((row) => row.name)).toEqual(["0", "1", "0"])
})

it("reads the spelling of a very long number in linear time", () => {
	const number = `1.${"0".repeat(300_000)}1`
	expect(spellingOf(number)).toBe(number)
	expect(spellingOf("001.500")).toBe("1.5")
	expect(spellingOf("10.0")).toBe("10")
})
