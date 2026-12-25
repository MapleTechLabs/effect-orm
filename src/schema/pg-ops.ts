// Postgres migration operations and the DDL they render to.
//
// The Postgres counterpart of `ops.ts`. A Postgres migration runs inside one
// transaction, so its statements do not have to be safe to repeat; they still
// use `IF EXISTS` / `IF NOT EXISTS` where Postgres has it, so a migration
// replayed against a hand-fixed database does not trip over its own objects.

import { Schema } from "effect"
import {
	PgColumnEntity,
	PgEnumEntity,
	PgForeignKeyEntity,
	PgIndexEntity,
	PgTableEntity,
	PgUniqueEntity,
	type PgSchemaEntity,
} from "./pg-entities"

const PrimaryKey = Schema.NullOr(Schema.Struct({ name: Schema.String, columns: Schema.Array(Schema.String) }))

/** An enum type, by name: `schema` is `null` for the schema migrations run in. */
const EnumRef = { schema: Schema.NullOr(Schema.String), name: Schema.String }

export const PgMigrationOp = Schema.Union([
	Schema.Struct({ op: Schema.Literal("create_enum"), enum: PgEnumEntity }),
	Schema.Struct({ op: Schema.Literal("drop_enum"), ...EnumRef }),
	/** `ALTER TYPE ... ADD VALUE`, placed `BEFORE` an existing label, or appended when `before` is `null`. */
	Schema.Struct({ op: Schema.Literal("add_enum_value"), ...EnumRef, value: Schema.String, before: Schema.NullOr(Schema.String) }),
	Schema.Struct({ op: Schema.Literal("rename_enum_value"), ...EnumRef, from: Schema.String, to: Schema.String }),
	Schema.Struct({ op: Schema.Literal("create_table"), table: PgTableEntity, columns: Schema.Array(PgColumnEntity) }),
	Schema.Struct({ op: Schema.Literal("drop_table"), name: Schema.String }),
	Schema.Struct({ op: Schema.Literal("add_column"), column: PgColumnEntity }),
	Schema.Struct({ op: Schema.Literal("drop_column"), table: Schema.String, name: Schema.String }),
	/** Type, nullability, or default changed. */
	Schema.Struct({ op: Schema.Literal("alter_column"), from: PgColumnEntity, to: PgColumnEntity }),
	Schema.Struct({ op: Schema.Literal("set_primary_key"), table: Schema.String, from: PrimaryKey, to: PrimaryKey }),
	Schema.Struct({ op: Schema.Literal("create_index"), index: PgIndexEntity }),
	Schema.Struct({ op: Schema.Literal("drop_index"), table: Schema.String, name: Schema.String }),
	Schema.Struct({ op: Schema.Literal("add_unique"), unique: PgUniqueEntity }),
	Schema.Struct({ op: Schema.Literal("drop_unique"), table: Schema.String, name: Schema.String }),
	Schema.Struct({ op: Schema.Literal("add_foreign_key"), foreignKey: PgForeignKeyEntity }),
	Schema.Struct({ op: Schema.Literal("drop_foreign_key"), table: Schema.String, name: Schema.String }),
])
export type PgMigrationOp = typeof PgMigrationOp.Type

/** A generated Postgres migration. `dialect` tells it apart from a ClickHouse `migration.json`. */
export const PgMigrationFile = Schema.Struct({
	version: Schema.Literal("1"),
	dialect: Schema.Literal("postgres"),
	ops: Schema.Array(PgMigrationOp),
})
export type PgMigrationFile = typeof PgMigrationFile.Type

/** An identifier, always double-quoted, so mixed case and keywords survive. */
export const pgIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`

const list = (names: ReadonlyArray<string>): string => names.map(pgIdent).join(", ")

/** A string literal, quotes doubled. */
const pgString = (value: string): string => `'${value.replace(/'/g, "''")}'`

/** An enum's name as DDL writes it: always quoted, qualified when it has a schema. */
const enumIdent = (ref: { readonly schema: string | null; readonly name: string }): string =>
	ref.schema === null ? pgIdent(ref.name) : `${pgIdent(ref.schema)}.${pgIdent(ref.name)}`

/**
 * `CREATE TYPE ... AS ENUM`, skipped when the type exists: Postgres has no
 * `IF NOT EXISTS` for it, and a type created by hand (behind `PG.custom`)
 * before it was declared with `enumType` must not fail the migration. A type
 * that exists with other labels is left as it is, and `verify` reports it.
 */
export const renderPgCreateEnum = (entity: PgEnumEntity): string =>
	`DO $effect_orm$ BEGIN CREATE TYPE ${enumIdent(entity)} AS ENUM (${entity.values.map(pgString).join(", ")}); EXCEPTION WHEN duplicate_object THEN NULL; END $effect_orm$`

export const renderPgAddUnique = (unique: PgUniqueEntity): string =>
	`ALTER TABLE ${pgIdent(unique.table)} ADD CONSTRAINT ${pgIdent(unique.name)} UNIQUE${unique.nullsNotDistinct ? " NULLS NOT DISTINCT" : ""} (${list(unique.columns)})`

export const renderPgColumnDefinition = (column: PgColumnEntity): string => {
	const parts = [pgIdent(column.name), column.type]
	if (column.notNull) parts.push("NOT NULL")
	if (column.default !== null) parts.push(`DEFAULT ${column.default}`)
	if (column.identity !== null) parts.push(`GENERATED ${column.identity.toUpperCase()} AS IDENTITY`)
	return parts.join(" ")
}

export const renderPgCreateTable = (table: PgTableEntity, columns: ReadonlyArray<PgColumnEntity>): string => {
	const body = [...columns].sort((a, b) => a.position - b.position).map(renderPgColumnDefinition)
	if (table.primaryKey !== null) {
		body.push(`CONSTRAINT ${pgIdent(table.primaryKey.name)} PRIMARY KEY (${list(table.primaryKey.columns)})`)
	}
	return `CREATE TABLE IF NOT EXISTS ${pgIdent(table.name)} (\n\t${body.join(",\n\t")}\n)`
}

export const renderPgCreateIndex = (index: PgIndexEntity): string =>
	`CREATE ${index.unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${pgIdent(index.name)} ON ${pgIdent(index.table)} USING ${index.method} (${index.columns.join(", ")})${index.where === null ? "" : ` WHERE ${index.where}`}`

export const renderPgAddForeignKey = (fk: PgForeignKeyEntity): string => {
	const actions = [
		...(fk.onDelete === "NO ACTION" ? [] : [`ON DELETE ${fk.onDelete}`]),
		...(fk.onUpdate === "NO ACTION" ? [] : [`ON UPDATE ${fk.onUpdate}`]),
	]
	return `ALTER TABLE ${pgIdent(fk.table)} ADD CONSTRAINT ${pgIdent(fk.name)} FOREIGN KEY (${list(fk.columns)}) REFERENCES ${pgIdent(fk.foreignTable)} (${list(fk.foreignColumns)})${actions.map((a) => ` ${a}`).join("")}`
}

const alter = (table: string, action: string): string => `ALTER TABLE ${pgIdent(table)} ${action}`

/**
 * Moves a new identity's sequence, which starts at 1, past the values the table's rows already use.
 * A column that was `serial` still owns its old sequence too, and `pg_get_serial_sequence` answers
 * with that one; the identity's own is the internal dependency (`deptype = 'i'`).
 */
const startIdentityAfterRows = (column: PgColumnEntity): string => {
	const table = pgIdent(column.table)
	const name = pgIdent(column.name)
	const sequence = `SELECT d.objid::regclass FROM pg_depend d JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'i' AND d.refobjid = ${pgString(table)}::regclass AND a.attname = ${pgString(column.name)}`
	// The highest value counts as used, so nothing goes past the type's maximum. Without a positive one it starts at 1.
	return `SELECT setval((${sequence}), GREATEST(MAX(${name}), 1), COALESCE(MAX(${name}) > 0, false)) FROM ${table}`
}

/**
 * Every CREATE statement for a schema: enums, tables, unique constraints,
 * indexes, then foreign keys, so every type a column uses exists before its
 * table, and every table and unique key a foreign key references exists
 * before the key.
 */
export const renderPgSchema = (entities: ReadonlyArray<PgSchemaEntity>): ReadonlyArray<string> => {
	const pick = <K extends PgSchemaEntity["kind"]>(kind: K) =>
		entities.filter((e): e is Extract<PgSchemaEntity, { kind: K }> => e.kind === kind)
	const columns = pick("column")
	return [
		...pick("enum").map(renderPgCreateEnum),
		...pick("table").map((table) => renderPgCreateTable(table, columns.filter((c) => c.table === table.name))),
		...pick("unique").map(renderPgAddUnique),
		...pick("index").map(renderPgCreateIndex),
		...pick("foreign_key").map(renderPgAddForeignKey),
	]
}

/** Labels the plan prints. `rewrite`: a column type change, which rewrites the table under a lock. */
export type PgOpLabel = "metadata" | "destructive" | "rewrite"

export const labelOfPg = (op: PgMigrationOp): PgOpLabel => {
	switch (op.op) {
		case "drop_table":
		case "drop_column":
		case "drop_enum":
			return "destructive"
		case "alter_column":
			return op.from.type === op.to.type ? "metadata" : "rewrite"
		default:
			return "metadata"
	}
}

/** `varchar(n)`, `char(n)`, `char` (which is `char(1)`) and arrays of them, spelled as an entity's type is. */
const LENGTH_LIMITED = /^(?:(character varying)\(\d+\)|character(?:\(\d+\))?(?=\[|$)|bpchar\(\d+\))/

/**
 * How a column's values become the new type. A cast to `varchar(n)` or `char(n)` cuts longer text
 * off, so there Postgres converts by itself, which refuses instead. It does not turn text into an
 * array by itself: that is cast to the array without its length, and the length is checked after.
 */
const usingOf = (name: string, from: string, to: string): string => {
	if (!LENGTH_LIMITED.test(to)) return ` USING ${name}::${to}`
	if (!to.endsWith("]") || from.endsWith("]")) return ""
	return ` USING ${name}::${to.replace(LENGTH_LIMITED, (_, varying?: string) => varying ?? "bpchar")}`
}

/** The statements one op runs, in order. */
export const renderPgOp = (op: PgMigrationOp): ReadonlyArray<string> => {
	switch (op.op) {
		case "create_enum":
			return [renderPgCreateEnum(op.enum)]
		case "drop_enum":
			return [`DROP TYPE IF EXISTS ${enumIdent(op)}`]
		case "add_enum_value":
			return [`ALTER TYPE ${enumIdent(op)} ADD VALUE IF NOT EXISTS ${pgString(op.value)}${op.before === null ? "" : ` BEFORE ${pgString(op.before)}`}`]
		case "rename_enum_value":
			return [`ALTER TYPE ${enumIdent(op)} RENAME VALUE ${pgString(op.from)} TO ${pgString(op.to)}`]
		case "create_table":
			return [renderPgCreateTable(op.table, op.columns)]
		case "drop_table":
			return [`DROP TABLE IF EXISTS ${pgIdent(op.name)}`]
		case "add_column":
			return [alter(op.column.table, `ADD COLUMN IF NOT EXISTS ${renderPgColumnDefinition(op.column)}`)]
		case "drop_column":
			return [alter(op.table, `DROP COLUMN IF EXISTS ${pgIdent(op.name)}`)]
		case "alter_column": {
			const { from, to } = op
			const name = pgIdent(to.name)
			const out: Array<string> = []
			const typeChanged = from.type !== to.type
			// The old default may not cast to the new type, even when both are written alike
			// ('active' as text and as an enum label), so it goes before the type changes.
			if (from.default !== null && (to.default === null || typeChanged)) {
				out.push(alter(to.table, `ALTER COLUMN ${name} DROP DEFAULT`))
			}
			// An identity column takes no default and cannot be nullable.
			if (from.identity !== null && to.identity === null) out.push(alter(to.table, `ALTER COLUMN ${name} DROP IDENTITY IF EXISTS`))
			if (typeChanged) out.push(alter(to.table, `ALTER COLUMN ${name} SET DATA TYPE ${to.type}${usingOf(name, from.type, to.type)}`))
			if (to.default !== null && (from.default !== to.default || typeChanged)) {
				out.push(alter(to.table, `ALTER COLUMN ${name} SET DEFAULT ${to.default}`))
			}
			if (from.notNull !== to.notNull) out.push(alter(to.table, `ALTER COLUMN ${name} ${to.notNull ? "SET" : "DROP"} NOT NULL`))
			if (to.identity !== null && from.identity !== to.identity) {
				out.push(
					from.identity === null
						? alter(to.table, `ALTER COLUMN ${name} ADD GENERATED ${to.identity.toUpperCase()} AS IDENTITY`)
						: alter(to.table, `ALTER COLUMN ${name} SET GENERATED ${to.identity.toUpperCase()}`),
				)
			}
			if (from.identity === null && to.identity !== null) out.push(startIdentityAfterRows(to))
			return out
		}
		case "set_primary_key":
			return [
				...(op.from === null ? [] : [alter(op.table, `DROP CONSTRAINT IF EXISTS ${pgIdent(op.from.name)}`)]),
				...(op.to === null ? [] : [alter(op.table, `ADD CONSTRAINT ${pgIdent(op.to.name)} PRIMARY KEY (${list(op.to.columns)})`)]),
			]
		case "create_index":
			return [renderPgCreateIndex(op.index)]
		case "drop_index":
			return [`DROP INDEX IF EXISTS ${pgIdent(op.name)}`]
		case "add_unique":
			return [renderPgAddUnique(op.unique)]
		case "drop_unique":
			return [alter(op.table, `DROP CONSTRAINT IF EXISTS ${pgIdent(op.name)}`)]
		case "add_foreign_key":
			return [renderPgAddForeignKey(op.foreignKey)]
		case "drop_foreign_key":
			return [alter(op.table, `DROP CONSTRAINT IF EXISTS ${pgIdent(op.name)}`)]
	}
}
