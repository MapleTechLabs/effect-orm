import { describe, expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import * as Db from "../database"
import * as MySQL from "../mysql"

const Posts = MySQL.table("posts", { columns: { id: MySQL.int, score: MySQL.int }, primaryKey: ["id"] })

describe("paginate on MySQL", () => {
	for (const dialect of [MySQL.mysqlDialect, MySQL.mariadbDialect])
		it.effect(`${dialect.name} seeks key by key, which its indexes can serve`, () =>
			Effect.gen(function* () {
				const read = (after?: string) =>
					Db.paginate(MySQL.from(Posts).select("id", "score"), { orderBy: [["score", "desc"], ["id", "desc"]], limit: 1, after })
				const first = yield* read()
				yield* read(Option.getOrThrow(first.nextCursor))
				const [, second] = yield* (yield* Db.TestDatabase).statements
				const sql = second!.sql.replaceAll("`", "").replace(/\s+/g, " ")
				expect(sql).toMatch(/score <= \? AND .*score < \? OR .*score = \? AND .*id < \?/)
				expect(second!.parameters.slice(0, 4)).toEqual([40, 40, 40, 7])
			}).pipe(
				Effect.provide(Db.layerTest({ dialect, respond: () => [{ id: 7, score: 40 }, { id: 6, score: 39 }] })),
			),
		)
})
