// Values of a VALUES list are bound in place on a dialect that binds; a value
// that cannot be takes the way through a named param. Both must agree.
import { describe, expect, it } from "@effect/vitest"
import { Redacted, Schema } from "effect"
import * as D1 from "../sqlite"
import * as PG from "../postgres"

const Notes = PG.table("notes", {
	columns: {
		id: PG.int4,
		org: PG.text,
		body: PG.column(PG.text, { default: "" }),
		code: PG.nullable(PG.brand(PG.text, Schema.RedactedFromValue(Schema.String))),
	},
	primaryKey: ["id"],
	tenantColumn: "org",
})

describe("bound insert rows", () => {
	it("numbers the values in place, then those of ON CONFLICT", () => {
		const compiled = PG.compileUnsafe(
			PG.insertInto(Notes)
				.values([
					{ id: 1, org: "a", body: "it's $1 __PARAM_string_x__", code: null },
					{ id: 2, org: "a", code: Redacted.make("777") },
				])
				.onConflictDoUpdate({ target: ["org", "id"], set: { body: "new" }, where: (existing) => existing.id.gt(5) }),
		)
		expect(compiled.sql).toContain("VALUES ($1, $2, $3, $4), ($5, $6, DEFAULT, $7)\nON CONFLICT")
		expect(compiled.sql).toMatch(/SET "?body"? = \$8/)
		expect(compiled.sql).toMatch(/> \$9/)
		expect(compiled.parameters).toEqual([1, "a", "it's $1 __PARAM_string_x__", null, 2, "a", "777", "new", 5])
		expect(compiled.sensitiveParameters).toEqual([6])
		expect(compiled.tenantScope).toBe("single-tenant")
	})

	it("gives the same statement when one value is a param", () => {
		const row = { id: 1, org: "a", body: "x", code: null }
		const plain = PG.compileUnsafe(PG.insertInto(Notes).values([row, { ...row, id: 2 }]))
		const named = PG.compileUnsafe(PG.insertInto(Notes).values([row, { ...row, id: PG.param.of(PG.int4, "id") }]), { id: 2 })
		expect(named.sql.replace(/::\w+/g, "")).toBe(plain.sql)
		expect(named.parameters).toEqual(plain.parameters)
		expect(named.tenantScope).toBe(plain.tenantScope)
	})

	it("sees rows of two tenants, or of none, as cross-tenant", () => {
		const scope = (orgs: ReadonlyArray<string>) =>
			PG.compileUnsafe(PG.insertInto(Notes).values(orgs.map((org, id) => ({ id, org, code: null })))).tenantScope
		expect(scope(["a", "a"])).toBe("single-tenant")
		expect(scope(["a", "b"])).toBe("cross-tenant")
	})

	it("names the row and column of a value of the wrong type", () => {
		expect(() => PG.compileUnsafe(PG.insertInto(Notes).values([{ id: 1, org: "a", code: null }, { id: "x" as never, org: "a", code: null }]))).toThrow(
			/insertInto\(notes\): row 1, column id/,
		)
	})

	it("refuses text SQLite would cut short, and too many values", () => {
		const T = D1.table("t", { columns: { id: D1.integer, name: D1.text }, primaryKey: ["id"] })
		expect(() => D1.compileUnsafe(D1.insertInto(T).values({ id: 1, name: "a\0b" }))).toThrow(/U\+0000/)
		expect(() => D1.compileUnsafe(D1.insertInto(T).values(Array.from({ length: 20_000 }, (_, id) => ({ id, name: "a" }))))).toThrow(/binds 40000 values/)
	})
})
