// Relations and batched lookups under the default, case-insensitive collation of
// MySQL 8.4 and MariaDB 11.4. Live when EFFECT_ORM_MYSQL_URL /
// EFFECT_ORM_MARIADB_URL are set.
import * as MysqlClient from "@effect/sql-mysql2/MysqlClient"
import { Effect, Redacted } from "effect"
import { expect, it } from "vitest"
import * as Db from "../database"
import * as MySQL from "../mysql"

const servers = [
	["mysql", process.env.EFFECT_ORM_MYSQL_URL, MySQL.mysqlDialect],
	["mariadb", process.env.EFFECT_ORM_MARIADB_URL, MySQL.mariadbDialect],
] as const

for (const [name, url, dialect] of servers) {
	it.skipIf(url === undefined)(`matches keys as the foreign key does on ${name}`, async () => {
		const users = `key_users_${name}_${process.pid}`
		const members = `key_members_${name}_${process.pid}`
		const Users = MySQL.table(users, { email: MySQL.varchar(50), name: MySQL.varchar(50) })
		const Members = MySQL.table(members, { id: MySQL.int, email: MySQL.varchar(50) })
		const schema = Db.defineRelations({ users: Users, members: Members }, (r) => ({
			users: { members: r.many("members", { from: "email", to: "email" }) },
			members: { user: r.one("users", { from: "email", to: "email" }) },
		}))
		const drop = Effect.orDie(Db.execute({ sql: `DROP TABLE IF EXISTS \`${members}\`, \`${users}\`` }))
		const seen = await Effect.runPromise(
			Effect.gen(function* () {
				yield* drop
				yield* Db.execute({ sql: `CREATE TABLE \`${users}\` (email VARCHAR(50) PRIMARY KEY, name VARCHAR(50) NOT NULL) DEFAULT CHARSET=utf8mb4` })
				yield* Db.execute({
					sql: `CREATE TABLE \`${members}\` (id INT PRIMARY KEY, email VARCHAR(50) NOT NULL, FOREIGN KEY (email) REFERENCES \`${users}\` (email)) DEFAULT CHARSET=utf8mb4`,
				})
				yield* Db.run(MySQL.insertInto(Users).values({ email: "José@x.io", name: "José" }))
				yield* Db.run(MySQL.insertInto(Members).values([{ id: 1, email: "jose@x.io" }, { id: 2, email: "JOSÉ@x.io" }]))
				const [user] = yield* Db.findMany(schema.users, { with: { members: true }, _count: { members: true } })
				const back = yield* Db.findMany(schema.members, { orderBy: ($) => [[$.id, "asc"]], with: { user: true } })
				const byId = yield* Db.findById(MySQL.from(Users).select("email", "name"), { key: "email" })("JOSE@X.IO")
				return { members: user!.members.length, count: user!._count.members, users: back.map((member) => member.user?.name), byId: byId.name }
			}).pipe(
				Effect.ensuring(drop),
				Effect.provide(Db.layerSqlClient({ dialect })),
				Effect.provide(MysqlClient.layer({ url: Redacted.make(url!) })),
			),
		)
		expect(seen).toEqual({ members: 2, count: 2, users: ["José", "José"], byId: "José" })
	})
}
