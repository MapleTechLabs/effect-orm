// The core builder suite on MySQL 8.4 and MariaDB 11.4, live when
// EFFECT_ORM_MYSQL_URL / EFFECT_ORM_MARIADB_URL are set (CI runs both).
import { afterAll, describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { contexts, coreCases, coreSkips, expectedFor } from "./core-cases"
import * as MySQL from "@maple-dev/effect-orm/mysql"
import { mariadbServer, mysqlDatabase, mysqlServer, scratchDatabase } from "./mysql-support"

const servers = { mysql: mysqlServer, mariadb: mariadbServer }
const databases = { mysql: mysqlDatabase(mysqlServer), mariadb: mysqlDatabase(mariadbServer) }
afterAll(() => Promise.all(Object.values(databases).map((db) => db.close())))

for (const dialect of ["mysql", "mariadb"] as const) {
	describe.skipIf(servers[dialect].url === undefined)(`core builder suite on ${dialect}`, () => {
		for (const fixture of coreCases) {
			if (fixture.rejects?.[dialect] || Object.hasOwn(coreSkips[dialect], fixture.id)) continue
			it.effect(fixture.id, () =>
				Effect.gen(function* () {
					const compiled = fixture.build(contexts[dialect])
					if (fixture.metadata) expect(compiled).toMatchObject(fixture.metadata)
					const wire = yield* Effect.promise(() => databases[dialect].query(compiled.sql, compiled.parameters))
					const rows = yield* compiled.decodeRows(wire)
					expect(rows, compiled.sql).toEqual(expectedFor(fixture, dialect))
				}),
			)
		}
	})
}

// `orderBy` and `limit` of a union are written into its branches too: every page must still be that page of the whole union.
for (const [server, dialect] of [[mysqlServer, MySQL.mysqlDialect], [mariadbServer, MySQL.mariadbDialect]] as const) {
	it.skipIf(server.url === undefined)(`a limited union returns the rows of the whole one (${server.name})`, async () => {
		const scratch = await scratchDatabase(server, "union_limit")
		try {
			const columns = { id: MySQL.int, key: MySQL.varchar(10), n: MySQL.nullable(MySQL.int), at: MySQL.nullable(MySQL.datetime) }
			const [A, B] = [MySQL.table("a", { columns, primaryKey: ["id"] }), MySQL.table("b", { columns, primaryKey: ["id"] })]
			for (const [name, base] of [["a", 0], ["b", 100]] as const) {
				await scratch.query(`CREATE TABLE ${name} (id int PRIMARY KEY, \`key\` varchar(10) NOT NULL, n int NULL, at datetime(3) NULL, KEY (at), KEY (n, id))`, [])
				// NULLs, and keys shared within a table and across the two.
				const rows = Array.from({ length: 40 }, (_, i) => `(${base + i}, '${"aAbB"[i % 4]}${i % 3}', ${i % 5 === 0 ? "NULL" : (i * 7) % 11}, ${i % 6 === 0 ? "NULL" : `'2026-01-0${1 + (i % 4)} 00:00:00.${100 + (i % 3)}'`})`)
				await scratch.query(`INSERT INTO ${name} VALUES ${rows.join(", ")}`, [])
			}
			const run = async (union: unknown, target: typeof dialect) => {
				const compiled = MySQL.compileUnionUnsafe(union as MySQL.CHUnionQuery<any, {}>, {}, { dialect: target })
				return scratch.query(compiled.sql, compiled.parameters)
			}
			const whole = { ...dialect, clauses: { ...dialect.clauses, limitUnionBranches: false } }
			const select = (table: typeof A) => MySQL.from(table).select("id", "key", "n", "at")
			const unions = [
				MySQL.unionAll(select(A), select(B as unknown as typeof A)).orderBy(["at", "desc"], ["id", "asc"]),
				MySQL.unionAll(select(A), select(B as unknown as typeof A)).orderBy(["n", "asc"], ["at", "desc"], ["id", "desc"]),
				MySQL.unionAll(select(A), select(A)).orderBy(["key", "asc"], ["id", "asc"]),
				MySQL.unionAll(select(A), select(B as unknown as typeof A).where(($) => [$.id.gte(20)])).orderBy(["at", "asc"], ["id", "desc"]),
				MySQL.unionAll(select(A).orderBy(["id", "asc"]).limit(7), select(B as unknown as typeof A).where(($) => [$.id.eq(-1)])).orderBy(["n", "desc"], ["id", "asc"]),
			]
			for (const union of unions) {
				const all = await run(union, whole)
				for (const [limit, offset] of [[0, 0], [1, 0], [7, 0], [7, 5], [30, 25], [100, 0], [5, 200]] as const) {
					expect(await run(union.limit(limit).offset(offset), dialect), `${limit} from ${offset}`).toEqual(all.slice(offset, offset + limit))
				}
			}
		} finally {
			await scratch.close()
		}
	})
}
