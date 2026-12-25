// Relations over keys and tenants that a JavaScript number may not hold exactly.
import { Cause, Effect, Exit, Layer, Option, Schema, SchemaGetter } from "effect"
import { expect, it } from "vitest"
import { pgliteLayer } from "../__fixtures__/pglite"
import * as Db from "../database"
import * as PG from "../postgres"

const NumberToBigInt = Schema.Int.pipe(
	Schema.decodeTo(Schema.BigInt, {
		decode: SchemaGetter.transform((value: number) => BigInt(value)),
		encode: SchemaGetter.transform((value: bigint) => Number(value)),
	}),
)
// As docs/postgres.md shows it.
const exact = PG.custom("int8", Schema.Union([Schema.BigIntFromString, Schema.BigInt, NumberToBigInt]))
const tablesOf = <T extends typeof PG.int8 | typeof exact | typeof PG.numeric>(type: T, crossTenant?: boolean) => {
	const Users = PG.table("u", { external: true, columns: { org: type, id: PG.int4, name: PG.text }, tenantColumn: "org" })
	const Posts = PG.table("p", { external: true, columns: { org: type, id: PG.int4, author: PG.int4 }, tenantColumn: "org" })
	return Db.defineRelations({ users: Users, posts: Posts }, (r) => ({ users: { posts: r.many("posts", { from: "id", to: "author", crossTenant }) }, posts: {} }))
}
const run = <A, E>(body: Effect.Effect<A, E, Db.Database>) =>
	Effect.gen(function* () {
		for (const sql of [
			"CREATE TABLE u (org int8 NOT NULL, id int4 NOT NULL, name text NOT NULL)",
			"CREATE TABLE p (org int8 NOT NULL, id int4 NOT NULL, author int4 NOT NULL)",
			"INSERT INTO u VALUES (9007199254740992, 1, 'even'), (9007199254740993, 1, 'odd'), (9007199254740991, 1, 'safe')",
			"INSERT INTO p VALUES (9007199254740992, 10, 1), (9007199254740993, 20, 1), (9007199254740991, 30, 1)",
		])
			yield* Db.execute({ sql })
		return yield* Effect.exit(body)
	}).pipe(Effect.provide(Db.layerSqlClient({ dialect: PG.postgresDialect }).pipe(Layer.provideMerge(pgliteLayer()))), (effect) => Effect.runPromise(effect as Effect.Effect<Exit.Exit<A, E>>))
const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? String((Cause.squash(exit.cause) as Error).message) : "succeeded")

it("refuses a relation from a rounded numeric tenant", async () => {
	expect(failure(await run(Db.findMany(tablesOf(PG.numeric).users, { crossTenant: true, with: { posts: true } })))).toMatch(/past 2\^53/)
})

it("relates several small bigint tenants, each to its own rows", async () => {
	const body = Effect.gen(function* () {
		yield* Db.execute({ sql: "INSERT INTO u VALUES (7, 5, 'a'), (8, 5, 'b')" })
		yield* Db.execute({ sql: "INSERT INTO p VALUES (7, 70, 5), (8, 80, 5)" })
		return yield* Db.findMany(tablesOf(exact, false).users, { crossTenant: true, where: ($) => [$.id.eq(5)], orderBy: ($) => [[$.name, "asc"]], with: { posts: true }, _count: { posts: true } })
	})
	const found = await run(body)
	expect(Exit.isSuccess(found) && found.value.map((row) => [row.org, row.posts.map((post) => post.id), row._count.posts])).toEqual([[7n, [70], 1], [8n, [80], 1]])
})

it("relates large whole numbers in a float column, which holds them exactly", async () => {
	const Big = PG.table("f", { external: true, columns: { key: PG.nullable(PG.float8), id: PG.int4 } })
	const schema = Db.defineRelations({ big: Big }, (r) => ({ big: { same: r.many("big", { from: "key", to: "key" }) } }))
	const found = await run(
		Effect.gen(function* () {
			yield* Db.execute({ sql: "CREATE TABLE f (key float8, id int4 NOT NULL)" })
			yield* Db.execute({ sql: "INSERT INTO f VALUES (1e20, 1), (1152921504606846976, 2)" })
			return yield* Db.findMany(schema.big, { orderBy: ($) => [[$.id, "asc"]], with: { same: true } })
		}),
	)
	expect(Exit.isSuccess(found) && found.value.map((row) => row.same.map((each) => each.id))).toEqual([[1], [2]])
})

it("pages by two bigint keys", async () => {
	const Users = PG.table("u", { external: true, columns: { org: exact, name: PG.text }, tenantColumn: "org" })
	const query = PG.from(Users).select(($) => ({ org: $.org, again: $.org, name: $.name })).crossTenant()
	const body = Effect.gen(function* () {
		const names: Array<string> = []
		let after: string | undefined
		do {
			const page: Db.Page<{ readonly name: string }> = yield* Db.paginate(query, { orderBy: [["org", "asc"], ["again", "asc"]], limit: 1, after })
			names.push(...page.rows.map((row) => row.name))
			after = Option.getOrUndefined(page.nextCursor)
		} while (after !== undefined && names.length < 5)
		return names
	})
	expect(await run(body)).toEqual(Exit.succeed(["safe", "even", "odd"]))
})
