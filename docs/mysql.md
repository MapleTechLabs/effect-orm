# MySQL and MariaDB

Import `@maple-dev/effect-orm/mysql` for the shared query builder, MySQL codecs and functions.
`mysqlDialect` targets MySQL 8.0.17 and later (it casts to `DOUBLE`); `mariadbDialect` targets MariaDB 10.6 and later.
Both compile to backtick identifiers and positional `?` bindings, and the fuzzer runs every
property on MySQL 8.4 and MariaDB 11.4, over prepared statements and over the text protocol.
The package opens no connection: use the Effect `SqlClient` you already provide.

## Define and compile a query

```ts title="mysql-quickstart.ts"
import * as MySQL from "@maple-dev/effect-orm/mysql"

export const Tours = MySQL.table("tours", {
	id: MySQL.bigint,
	org_id: MySQL.varchar(36),
	title: MySQL.text,
	starts_at: MySQL.datetime,
}, { tenantColumn: "org_id" })

export const upcoming = MySQL.from(Tours)
	.select("id", "title", "starts_at")
	.where(($) => [$.org_id.eq(MySQL.param.string("orgId")), $.starts_at.gt(MySQL.param.dateTime("after"))])
	.orderBy(["starts_at", "asc"])
	.limit(20)

export const compiled = MySQL.compileUnsafe(upcoming, { orgId: "org_1", after: new Date("2026-01-01T00:00:00Z") })
// compiled.sql uses `tours`.`org_id` = ?; compiled.tenantScope is "single-tenant".

// MariaDB: pass its dialect, or provide it as CurrentDialect.
export const forMariadb = MySQL.compileUnsafe(upcoming, { orgId: "org_1", after: new Date() }, { dialect: MySQL.mariadbDialect })
```

`table(name, columns, options?)` is a query schema only. Pass `{ columns, primaryKey, indexes }`
to declare the table's DDL too.

## Declare a table with its DDL

With `{ columns, primaryKey, indexes }`, `table` returns a `MysqlSchemaTable`: still a query
`Table`, with its DDL beside it. `mysqlEntitiesOf` from `/schema` checks a set of tables as one
schema, and `renderMysqlSchema` writes their `CREATE TABLE` and `CREATE INDEX` statements:

```ts title="mysql-ddl.ts"
import { Effect, Schema } from "effect"
import * as S from "@maple-dev/effect-orm/schema"
import * as MySQL from "@maple-dev/effect-orm/mysql"

export const Tours = MySQL.table("tours", {
	casing: "snake_case",
	columns: {
		id: MySQL.bigint,
		orgId: MySQL.varchar(36),
		title: MySQL.column(MySQL.text, { default: "" }),
		tags: MySQL.column(MySQL.json(Schema.Array(Schema.String)), { default: [] }),
		seats: MySQL.column(MySQL.int, { default: 10 }),
		code: MySQL.column(MySQL.varchar(16), { unique: true }),
		startsAt: MySQL.column(MySQL.datetime, { defaultExpr: MySQL.dateTimeNow }),
		codeLower: MySQL.column(MySQL.varchar(16), { generated: { as: ($) => MySQL.lower($.code), stored: true } }),
	},
	primaryKey: ["orgId", "id"],
	indexes: [MySQL.index("tours_starts", ["orgId", "startsAt"])],
	tenantColumn: "orgId",
})

export const statements = S.mysqlEntitiesOf([Tours]).pipe(Effect.map(S.renderMysqlSchema))
// CREATE TABLE IF NOT EXISTS `tours` (
// 	`id` bigint NOT NULL,
// 	`org_id` varchar(36) NOT NULL,
// 	`title` text NOT NULL DEFAULT (''),
// 	`tags` json NOT NULL DEFAULT ('[]'),
// 	`seats` int NOT NULL DEFAULT 10,
// 	`code` varchar(16) NOT NULL,
// 	`starts_at` datetime(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
// 	`code_lower` varchar(16) GENERATED ALWAYS AS (LOWER(`code`)) STORED,
// 	PRIMARY KEY (`org_id`, `id`),
// 	CONSTRAINT `tours_code_unique` UNIQUE (`code`)
// ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
// CREATE INDEX `tours_starts` ON `tours` (`org_id`, `starts_at`)
```

- A column is `NOT NULL` unless its type is `nullable(...)`. A primary key column cannot be
  nullable: MySQL would make it `NOT NULL` without saying so.
- The primary key is a table constraint, `PRIMARY KEY (...)`; MySQL names every one `PRIMARY`.
  Tables are `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`; the collation is the server's default for
  utf8mb4. Indexes are separate `CREATE [UNIQUE] INDEX` statements (MySQL has no
  `CREATE INDEX IF NOT EXISTS`).
- `default` takes a literal of the column type. MySQL takes no literal default on a `TEXT`, `BLOB`
  or `JSON` column, so there it is written as an expression, `DEFAULT ('…')`, which MySQL 8.0.13+
  and MariaDB accept. `defaultExpr` takes SQL as written, so add the parentheses MySQL requires
  around an expression (`"(UUID())"`), or a DSL callback, which is parenthesized for you; a
  callback may not read another column. `dateTimeNow` is the `defaultExpr` for a `datetime`.
  Either lets an insert leave the column out.
- `generated: { as, stored? }` declares a generated column,
  `GENERATED ALWAYS AS (<as>) STORED` or `VIRTUAL` (the default). `as` is SQL as written, without
  the parentheses, or a DSL callback, which may read the row's columns: any base column, and a
  generated one only when it is declared before. Those checks, and the NULL check below, apply to
  a callback only: SQL written as a string is not read, so a mistake in it surfaces when MySQL
  runs the DDL. The database computes the column, so it is
  `computed` on the table: an insert row or an update SET that writes it is a type error (and a
  `QueryBuilderError` when the row comes from data), `excludedAll` never copies it, and
  `tableSchemas(table).insert` / `.update` leave it out. It is selected like any column. It takes
  no `default`, `defaultExpr`, `defaultFn` or `onUpdate`, and is written without `NOT NULL`, which
  MariaDB refuses on a generated column. So a NULL the expression computes is stored, and the
  column type decides whether a read can decode it: declare `MySQL.nullable(...)` unless the
  expression cannot be NULL. A callback that reads a nullable column into a column of a
  non-nullable type is a definition problem; with a string `as`, that is yours to get right. It
  cannot be in the primary key or be the `tenantColumn`; an index or `unique` on it works on both
  servers.
- `unique: true` writes `CONSTRAINT <table>_<column>_unique UNIQUE (...)`; a string names it.
- An index takes column names. MariaDB has no index on an expression, so there is no callback form.
- A `TEXT`, `BLOB` or `JSON` column cannot be in the primary key, an index or a UNIQUE constraint:
  MySQL needs a prefix length there, which a column list cannot give. Use `varchar(n)`. A key over
  `varchar` columns must fit InnoDB's 3072 bytes, four a character in utf8mb4.
- Table, column, index and constraint names are plain identifiers of at most 64 characters. A
  table's indexes and UNIQUE constraints share one namespace, and `PRIMARY` is taken. Column names
  compare without case, so `Id` and `id` collide; so do two table names in one schema.
- `table(name, { external: true, columns })` declares a table another tool owns: no DDL. Its
  column options still say what an insert may do: a `default` or `defaultExpr` lets it leave a
  column out, and `generated` marks a column the database computes, which an insert or update
  never writes (MySQL refuses one that does: "The value specified for generated column ... is not
  allowed"). Nothing reads `as` there; give the expression the other tool declares, or any
  string.

The tests apply this DDL to MySQL 8.4 and MariaDB 11.4 and read every default back through the
builder. `effect-orm generate` with `dialect: "mysql"` diffs these tables against the migrations
folder and writes the next migration; see [MySQL migrations](./migrations.md#mysql).
effect-orm does not apply MySQL migrations yet, and has no MySQL introspection or drift check.
`AUTO_INCREMENT`, foreign keys, `CHECK` constraints, prefix and expression indexes and column
collations are not declared yet.

## Execute through `@effect/sql-mysql2`

Install `@effect/sql-mysql2` and give the pool `timezone: "Z"`, so a `DATETIME` is read and
written in UTC. With a `url`, put it in the URL (`?timezone=Z`), which mysql2 reads as an option.
`Db.run` compiles a query for the layer's dialect, runs it and decodes its rows; with
`requireTenantScope: true` it refuses a statement not confined to one `orgId`. Create the table
first, with the DDL from [Declare a table with its DDL](#declare-a-table-with-its-ddl) or a
migration. For MariaDB, give the layer `dialect: MySQL.mariadbDialect`.

```ts title="mysql-client.ts"
import * as MysqlClient from "@effect/sql-mysql2/MysqlClient"
import { Effect, Layer, Redacted } from "effect"
import * as Db from "@maple-dev/effect-orm/database"
import * as MySQL from "@maple-dev/effect-orm/mysql"

const Tours = MySQL.table("tours", {
	columns: {
		id: MySQL.bigint,
		orgId: MySQL.column(MySQL.varchar(36), { name: "org_id" }),
		title: MySQL.text,
		seats: MySQL.column(MySQL.int, { default: 10 }),
		startsAt: MySQL.column(MySQL.datetime, { name: "starts_at", defaultExpr: MySQL.dateTimeNow }),
	},
	primaryKey: ["orgId", "id"],
	tenantColumn: "orgId",
})

export const MysqlLive = Db.layerSqlClient({
	dialect: MySQL.mysqlDialect,
	requireTenantScope: true,
}).pipe(Layer.provide(MysqlClient.layer({ url: Redacted.make("mysql://app:secret@localhost:3306/app?timezone=Z") })))

export const upcoming = (orgId: string) =>
	Effect.gen(function* () {
		yield* Db.run(MySQL.insertInto(Tours).values({ id: 1, orgId, title: "Old town walk" }))
		yield* Db.run(
			MySQL.update(Tours)
				.set({ seats: 12 })
				.where(($) => [$.orgId.eq(orgId), $.id.eq(1)]),
		)
		// [{ id: 1, title: "Old town walk", seats: 12, startsAt: DateTime.Utc }]
		return yield* Db.run(
			MySQL.from(Tours)
				.select("id", "title", "seats", "startsAt")
				.where(($) => [$.orgId.eq(MySQL.param.string("orgId"))])
				.orderBy(["startsAt", "asc"])
				.limit(20),
			{ orgId },
		)
	})

// Effect.runPromise(upcoming("org_1").pipe(Effect.provide(MysqlLive)))
```

For a proxy without prepared statements, such as Cloudflare Hyperdrive (as `@effect/sql-mysql2`
documents its `disablePreparedStatements` option), pass `disablePreparedStatements: true` to
`MysqlClient.layer`: mysql2 then writes each value into the statement, escaped with backslashes
(so the server must not run with `NO_BACKSLASH_ESCAPES`, see below). Both paths are fuzzed. In a
Worker, mysql2 also needs `disableEval: true`; `MysqlClient.layer` passes `poolConfig` through
only with `host`, `port`, `database`, `username` and `password`, not with `url`, so give those
and `poolConfig: { timezone: "Z", disableEval: true }`. Over the text protocol the server prints some `DOUBLE` results one ULP off
(93188483.89857809 reads back as …808); prepared statements send the exact bits.

**Cap the prepared statements.** mysql2 keeps up to 16,000 of them open on each connection, while
the server allows 16,382 by default in total (`max_prepared_stmt_count`), for all its clients. Statements
whose text varies fill that up: a number in arithmetic (`$.balance.add(5)`), `limit` and `offset`
are part of the text, and so is the length of an `IN` list or of a multi-row insert. From then on
every new statement fails with `Can't create more than max_prepared_stmt_count statements`. Set
`maxPreparedStatements` so that it, times the connections of all your processes, stays below the
server's limit: `?timezone=Z&maxPreparedStatements=100` in the `url`, or in `poolConfig` when you
give `host` and the rest. mysql2 then closes the least recently used one.

`Db.stream` reads through mysql2's row stream. In a transaction, do not run a statement for each
row of a stream: the statement waits for the stream to end, and the stream waits for its
reader. Past what fits in the buffers, from about a thousand rows depending on their size, both
wait forever. Read the rows in pages, or stream outside the transaction.

Transactions and nested savepoints use the
client's `withTransaction`. `isolationLevel` (`read committed`, `repeatable read`,
`serializable`) and `accessMode` are applied by the statement that starts the transaction:
`SET TRANSACTION ISOLATION LEVEL …; START TRANSACTION READ ONLY`, since MySQL refuses
`SET TRANSACTION` inside a transaction. An isolation level therefore needs a client that runs
several statements in one; `@effect/sql-mysql2` does (it sets `multipleStatements`). An access
mode alone is one statement. `deferrable` is refused.

## Upsert with `onDuplicateKeyUpdate`

MySQL has no `ON CONFLICT`; its upsert is `INSERT ... ON DUPLICATE KEY UPDATE`, which
`onDuplicateKeyUpdate({ set })` writes. `set` is a record, a callback of the existing row and the
proposed one, `excluded(columns)` or `excludedAll(except?)`, as for `onConflictDoUpdate`:

```ts title="mysql-upsert.ts"
import * as MySQL from "@maple-dev/effect-orm/mysql"

export const Counters = MySQL.table("counters", {
	columns: { id: MySQL.bigint, key: MySQL.varchar(32), count: MySQL.int, note: MySQL.text },
	primaryKey: ["id"],
})

export const bump = MySQL.insertInto(Counters)
	.values({ id: 1, key: "a", count: MySQL.param.int("n"), note: "x" })
	.onDuplicateKeyUpdate({ set: ($, excluded) => ({ count: $.count.add(excluded.count) }) })

export const mysql = MySQL.compileUnsafe(bump, { n: 1 })
// INSERT INTO `counters` (`id`, `key`, `count`, `note`)
// VALUES (?, ?, ?, ?) AS `excluded`
// ON DUPLICATE KEY UPDATE `count` = `counters`.`count` + `excluded`.`count`

export const mariadb = MySQL.compileUnsafe(bump, { n: 1 }, { dialect: MySQL.mariadbDialect })
// ... ON DUPLICATE KEY UPDATE `count` = `counters`.`count` + VALUES(`count`)

// MySQL before 8.0.19 has no row alias: read the proposed row as MariaDB does.
export const mysql57Dialect = { ...MySQL.mysqlDialect, clauses: { ...MySQL.mysqlDialect.clauses, onDuplicateKey: "valuesFunction" as const } }
export const mysql57 = MySQL.compileUnsafe(bump, { n: 1 }, { dialect: mysql57Dialect })
// ... ON DUPLICATE KEY UPDATE `count` = `counters`.`count` + VALUES(`count`)
```

- It fires on a conflict with **any** unique key, the primary key or a UNIQUE index, and has no
  target and no `where`.
- **Upserts on `mysqlDialect` need MySQL 8.0.19 or later**, for the row alias
  `VALUES (...) AS excluded`. The rest of the dialect targets 8.0.17. On an older server, spread
  `mysqlDialect` with `clauses.onDuplicateKey: "valuesFunction"`, as above: it reads `VALUES(col)`
  as MariaDB does, which MySQL 8.0.20+ deprecates. MariaDB always reads `VALUES(col)`.
- `excludedAll` leaves out the declared `primaryKey` and the `tenantColumn`, since the conflict
  may be on another key, whose row may be another tenant's. On a table that declares no key (an
  `external` one), a bare `excludedAll()` is refused: put the key in `except`. A row that leaves
  a column out writes `DEFAULT` there, and `excludedAll` copies that default over the existing
  value.
- A proposed-row column the SET reads but no row writes joins the insert with `DEFAULT` cells.
- Assignments run left to right; a later one reads the values the earlier ones wrote.
- An inserted row counts as 1 affected row and an updated one as 2. An unchanged one counts 0,
  or 1 with `CLIENT_FOUND_ROWS`, which mysql2 sets by default.
- In raw SQL inside a `set`, qualify columns (`` `counters`.`count` ``): the row alias has the
  same column names, so an unqualified one is ambiguous on MySQL.
- VALUES rows only: with `select`, compiling is a defect. On a table with a `tenantColumn` it is
  `"cross-tenant"`, since another tenant's row can hold the duplicate key.

`onDuplicateKeyDoNothing()` skips a duplicate instead: it writes
`ON DUPLICATE KEY UPDATE col = table.col` on the first written column, an update that changes
nothing.

**It is not `INSERT IGNORE`, and code moving from Drizzle's `.ignore()` should know why.**
`IGNORE` downgrades every error it can to a warning, not only the duplicate key: a string too
long for its column is truncated and stored, a NULL in a NOT NULL column is stored as `0` or
`''`, a value out of range is clamped, and a row whose foreign key has no parent is silently
dropped. `onDuplicateKeyDoNothing` skips only the duplicate; those still fail the statement
(`Data too long for column`, and so on).

- `affectedRows` for a skipped row is 1 when the connection sets `CLIENT_FOUND_ROWS`, which
  mysql2 (and so `@effect/sql-mysql2`) does by default, and 0 without it (mysql2's
  `flags: ["-FOUND_ROWS"]`). An inserted row is 1 either way. Checked on MySQL 8.4 and
  MariaDB 11.4.
- It is still an UPDATE of the matched row: a `BEFORE UPDATE` trigger on the table runs and
  writes what it sets, even on another tenant's row. Then `affectedRows` is 2 and `insertId` is
  the matched row's id.
- It keeps the rows' tenant scope: the statement itself writes no existing row (a trigger
  aside).

See [On duplicate key update](./inserts.md#on-duplicate-key-update).

## Types

| Type | SQL | Decodes to |
| --- | --- | --- |
| `text`, `longtext`, `varchar(n)` | `text`, `longtext`, `varchar(n)` | `string` |
| `tinyint`, `smallint`, `int`, `intUnsigned` | the integer types | `number`, checked against the type's range |
| `bigint` | `bigint` | a safe JavaScript integer; a value past 2^53 is a decode error |
| `double` | `double` | `number` |
| `decimal(p, s)` | `decimal(p,s)` | the exact decimal text, as mysql2 sends it (`"12.5000"`) |
| `boolean` | `boolean` (`tinyint(1)`) | `boolean`, from 0/1; other integers fail |
| `datetime` | `datetime(3)` | `DateTime.Utc`, years 1000-9999 |
| `date` | `date` | `YYYY-MM-DD` text, a calendar date with no time zone |
| `blob`, `varbinary(n)` | `blob`, `varbinary(n)` | `Uint8Array` |
| `json(schema)` | `json` | the schema's type; MySQL sends JSON parsed, MariaDB as text. A string on the wire is read as JSON text, so a top-level JSON *string* (`"hello"`, quotes included) reads back as `hello` on MySQL: wrap such a value in an object or array |
| `nullable`, `custom`, `brand` | | type composition |

`MysqlType` is the descriptor type and `MysqlInteger` the integer wire codec. `dateTimeNow` is a
`defaultExpr` for a `datetime` column: `UTC_TIMESTAMP(3)`, since `CURRENT_TIMESTAMP` is in the
session's time zone and the column is read as UTC. A `DATETIME` itself is stored as written, so
mysql2's `timezone: "Z"` is all reading and writing need. And `mysqlDateTimeText(epochMillis)` is the `DATETIME(3)` text of an
instant, for raw SQL and seeds.

`date` refuses a day that does not exist. mysql2 also builds a `Date` for a year before 100 in
the 1900s (`0099-01-01` arrives as 1999), which the codec cannot tell from a real date; read
such dates as text with `dateStrings: ["DATE"]`. MariaDB's default `sql_mode` stores zero dates
(`2024-02-00`), which mysql2 turns into another day's `Date` before the codec sees it: run with
`NO_ZERO_IN_DATE,NO_ZERO_DATE`, or read DATE as text (mysql2's `dateStrings: ["DATE"]`).

A JSON column is compared with `CAST(? AS JSON)` on MySQL, which compares documents; MariaDB
compares the text.

An integer column compares with any number: `id.in_(-1)` on an `intUnsigned` column is false,
and `amount.gt(9.75)` compares numerically. Inserting a value outside the type is refused.

With `supportBigNumbers` (which `@effect/sql-mysql2` sets), mysql2 sends a `BIGINT` or a JSON
integer past 2^53 as a string. `bigint` refuses it; inside `json(schema)` the schema sees a
string, so declare such a field as one. mysql2 can only keep a JSON integer exact where the runtime's
`JSON.parse` hands its reviver the source text (current V8, as in recent Node); elsewhere it is rounded before the schema
sees it. Store an integer that must stay exact as a JSON string.

MySQL's own JSON parser reads some doubles up to one ULP off (`7.33277286497045e+62`), on every
path: a JSON column, `CAST(… AS JSON)` and `JSON_EXTRACT`. Store an exact number as `decimal` or
text.

## Functions

`count`, `countDistinct`, `countIf` (`COUNT(CASE WHEN … THEN 1 END)`), `sum`, `avg`, `min`, `max`,
`lower`, `upper`, `length` (`CHAR_LENGTH`: characters, not bytes), `coalesce`, and `asBoolean(c)`,
a condition as a boolean value to select or `set` (`((c) IS TRUE)`, so an unknown, NULL, condition
reads as `false`; in `set`, MySQL assigns left to right, so it reads a column an earlier assignment
already changed). `sum` and `avg`
of integers are `DECIMAL`, which mysql2 sends as text; they decode to `number`. A function of
another dialect is refused in the type and at compile time.

## What differs from the other dialects

- **Text comparison follows the collation.** Under MySQL's default `utf8mb4_0900_ai_ci`, `=`,
  `GROUP BY`, `DISTINCT` and `like` ignore case and accents (`'a' = 'Á'`), and under a `PAD SPACE`
  collation such as `utf8mb4_bin` trailing spaces do not count (`'a' = 'a '`). Use a binary,
  no-pad collation (`utf8mb4_0900_bin` on MySQL, `utf8mb4_nopad_bin` on MariaDB) where text must
  match exactly; the fuzzer runs under these. A case-sensitive `contains`, `startsWith` or
  `endsWith` does not depend on it: it compares bytes (`CAST(x AS BINARY) LIKE …`).
  `{ insensitive: true }` compares `lower()` of both sides under the collation, so under an
  accent-insensitive one it ignores accents too (`'é'` matches `'e'`).
- **`/` is DECIMAL division.** `7 / 2` is `3.5000`: four places past the dividend's, nine kept
  internally. A comparison of a quotient sees the internal digits, and MySQL and MariaDB differ
  there (`1/3*3 = 1` is false on MySQL 8.4, true on MariaDB 11.4).
- **Unsigned arithmetic does not go below zero.** On an `UNSIGNED` column, `id - 5` fails with
  `BIGINT UNSIGNED value is out of range` when the result would be negative. Use a signed type,
  or `CAST`.
- **Not supported, and refused at compile time:** `RETURNING` (read an `AUTO_INCREMENT` key and
  the affected rows with `Db.runWrite`, [Write results](./database.md#write-results)), `ON CONFLICT` (MySQL's
  `ON DUPLICATE KEY UPDATE` reacts to every unique key, not one target: use
  [`onDuplicateKeyUpdate`](#upsert-with-onduplicatekeyupdate)), `DISTINCT ON`, `ILIKE`,
  `FOR NO KEY UPDATE` and `FOR KEY SHARE`. MariaDB has no lock `OF` at all.
- **Row locks:** `forUpdate` and `forShare` with `skipLocked`, `noWait` and, on MySQL, `of`.
  MariaDB writes a shared lock as `LOCK IN SHARE MODE`.
- **`NO_BACKSLASH_ESCAPES` is not supported.** String literals escape `\` with a backslash, as
  MySQL reads them by default. With prepared statements bound values never enter the SQL text,
  but over the text protocol (`disablePreparedStatements`) mysql2 escapes them with backslashes
  too, so under `NO_BACKSLASH_ESCAPES` a quote in a value can end the string: an injection. Do not
  run that mode on such a server. A literal containing the builder's reserved `__PARAM_` text is
  written as a `CONCAT` of parts. A name (select key, alias, CTE name) that spells it has no
  such escape and fails the compile with `InvalidLiteral`.
- **OFFSET without LIMIT** is written with MySQL's largest row count.
- **UPDATE and DELETE take `orderBy` and `limit`**, MySQL's single-table `ORDER BY ... LIMIT n`,
  for chunked deletes; no other dialect does. See
  [ORDER BY and LIMIT](./updates-and-deletes.md#order-by-and-limit-mysql).
- **MariaDB 11.4 pages `DISTINCT` over a join wrongly.** It counts `OFFSET` over the join's rows
  before `DISTINCT` removes their duplicates, so a page can repeat a row from the page before.
  Page a de-duplicated join from a subquery (`fromQuery(query.distinct(), "d")`) or with `groupBy`.
- **MariaDB 11.4 orders a VARCHAR by a NUL-padded key,** so values that differ only in trailing
  NUL bytes (`''` and `'\0'`) tie in `ORDER BY` under `utf8mb4_nopad_bin`, although `=` and `<`
  tell them apart and a `TEXT` column sorts them. MySQL 8.4 orders them.
- **A `unionAll` column is a DECIMAL of its widest branch.** `14 / 3` is `4.6667` alone and
  `4.66666667` beside a branch of scale 8: the value is stored from the nine digits kept
  internally. On MariaDB a branch with `distinct`, `limit` or `offset` is computed first, at its
  own scale, and comes back `4.66670000`.
- On MariaDB a selected integer literal is written `CAST(… AS SIGNED) + 0`. MariaDB 11.4 sizes
  an integer literal one digit short when a union branch is a derived table, which is how this
  dialect writes branches, and cuts it down to fit a DECIMAL the same column has in another
  branch: `97` beside a `DECIMAL(5,4)` came back `9.9999`. The sum has the room.
- A selected integer literal, and a selected `param.int`, `param.float` or `param.bool`, is
  written `CAST(… AS SIGNED)` (or `DOUBLE`): MySQL 8.4 replaces an alias with its expression
  inside a merged derived table, and would read `ORDER BY e1` over `10 AS e1` as column 10, an
  error, or over `1 AS e1` as the first column, silently. Over the text protocol a param is
  written into the SQL, so it needs the cast too. A literal of 2^63 or more is left as it is: MySQL
  reads it as a DECIMAL, no position.
