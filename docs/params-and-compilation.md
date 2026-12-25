# Params and compilation

## Declaring params

```ts
CH.param.string("orgId")
CH.param.int("limit")
CH.param.float("threshold")
CH.param.bool("includeDrafts")
CH.param.dateTime("startTime")
CH.param.dateTimeString("stringTimestamp")
CH.param.dateTimeSeconds("secondPrecisionTimestamp")
CH.param.of(CH.uint64, "customNumber")
```

A param is an `Expr` placeholder usable anywhere an expression
is — most often on the right of a comparison:

```ts
.where(($) => [$.OrgId.eq(CH.param.string("orgId"))])
```

Calling a comparison method **on** an unresolved param (rather than passing it as an argument)
is a `QueryBuilderDefect` when the query compiles: there is nothing to compare yet, and which side of the comparison the
param sits on is written in the source, so no input can cause or avoid it. See
[Failures and defects](#failures-and-defects).

Param names must be letters, digits and `$`, optionally separated by single underscores — the name travels
through the placeholder that `compile` later matches, and `__` would make its boundary
ambiguous. A name that cannot round-trip is a `QueryBuilderDefect` when the query compiles.

## Params are in the query's type

A query remembers the params it uses, with their types, and `compile`, `compileUnion` and
`Database.run` require them:

```ts
const byOrg = CH.from(Events)
	.select("Name")
	.where(($) => [$.OrgId.eq(CH.param.string("orgId")), $.Ms.gt(CH.param.int("minMs"))])

CH.compile(byOrg, { orgId: "org_1", minMs: 100 }) // ok
CH.compile(byOrg, { orgId: "org_1" }) // type error: paramsRequired { orgId: string; minMs: number }
CH.compile(byOrg, { orgId: 1, minMs: 100 }) // type error: orgId is a string
```

Params are collected from `where`, `having`, `select`, join `on` callbacks, subqueries in
`FROM`, joins, CTEs and `EXISTS`/`IN`, union branches, and insert rows, `SET` records and
write `where`s. Extra keys are allowed, so one params object can serve several queries. A
query without params takes none.

A param whose use is decided at runtime is optional in the type: one inside `when` or
`whenTrue`, and one whose name is a union (`CH.param.string(previous ? "prevStart" : "start")`).
Leaving its value out type-checks; if the branch renders without it, `compile` fails as below.
A value that is given must still have the param's type.

A function the builder does not know passes its arguments' params on only if its signature
says so: `defineFn`, `defineCondFn` and `compileTypedFnCall` from the extending API do, a
hand-written `makeExpr` does not. A param the type does not see is still checked when
compiling, as below.

## Checked in the type

The same channel carries three more facts, and `compile`, `compileUnion` and `run` check them
before the query runs.

**The dialect of a function.** A built-in function of one dialect marks its result:
`CH.countIf` with `ClickHouseOnly`, `PG.countIf` with `PostgresOnly`, `SQLite.count` with
`SqliteOnly` (SQLite and D1 share the `"sqlite"` set). A query that uses one is a type error
where it is compiled or run for another dialect:

```ts
const slow = CH.from(Events).select(($) => ({ n: CH.countIf($.DurationMs.gt(500)) }))

CH.compile(slow) // ok: ClickHouse is the /clickhouse default
PG.compile(slow) // type error: wrongDialect "this query uses ClickHouse functions; it cannot compile for the postgres dialect"
PG.compile(slow, {}, { dialect: CH.clickhouseDialect }) // ok: options.dialect decides
```

The target is `options.dialect` when it is given, else the entry's dialect. A `Database` built
with `fromSqlClient(client, { dialect: postgresDialect })` is a `DatabaseApi<"postgres">`, and
its `run` checks the same way. A dialect typed as a plain `Dialect` (a custom one, or the
`Database` in context) is not checked against one set, but a query with functions of both
dialects is refused everywhere (`mixedDialects`): no dialect can compile it. `/sqlite`'s
`compile` checks against `"sqlite"`, and so does a `DatabaseApi<"sqlite">` from
`fromSqlClient(client, { dialect: d1Dialect })`. Portable functions
(`nullIf`, `/clickhouse`'s `lower`) and the shared operators add nothing. `CurrentDialect` is
read at run time, so the type cannot see it: under a `CurrentDialect` of another dialect, pass
`options.dialect` too. The compile-time `QueryBuilderDefect` stays, for a caller past the types.

**A clause only some dialects write.** A row lock (`forUpdate`, `forNoKeyUpdate`, `forShare`,
`forKeyShare`) adds a `RowLock` (`ClauseEntry<"FOR UPDATE", "postgres" | "mysql">`): Postgres
writes every lock and MySQL `FOR UPDATE` and `FOR SHARE`, so compiling or running the query for
ClickHouse, SQLite or D1 (or `forNoKeyUpdate` for MySQL) is a type error
(`unsupportedClause "FOR UPDATE has no meaning for the sqlite dialect"`). On SQLite and D1, claim a
row with a conditional update instead (`update(…).set(…).where(($) => [$.status.eq("pending")]).returning(…)`),
or keep the writer single (a Durable Object). As with functions, a dialect typed as a plain `Dialect`
is not checked, and the compile still refuses the lock at run time.

**The source of a column.** A column ref names its source: the FROM alias, else the table
name, or the join alias. A query provides its own sources, so a column of a source it does not
have is a type error where it is compiled or run. That is a column of another query's accessor,
kept outside the callback it came from:

```ts
let services!: CH.JoinedColumnAccessor<(typeof Services)["columns"], {}, "s">
CH.from(Services, "s").select(($) => ((services = $), { id: $.Id }))

const leaked = CH.from(Events).select("Id").where(() => [services.Team.eq("core")])
CH.compile(leaked) // type error: sourceNotInQuery "a column of `s` is used, but no FROM or JOIN of the query is named `s`"
```

A subquery may read a source of the query it is nested in. The inner query carries the outer
source on, and the outer query provides it, so a correlated subquery can use the outer
accessor in place of a string `outerRef`:

```ts
CH.from(Services, "s")
	.select(($) => ({ team: $.Team }))
	.where(($) => [
		$.OrgId.eq("org_123"),
		CH.exists(
			CH.from(Events)
				.select((e) => ({ n: e.Name }))
				.where((e) => [e.OrgId.eq("org_123"), e.Name.eq($.Name)]),
		),
	])
// ... WHERE EXISTS (SELECT events.Name AS n FROM events WHERE ... AND events.Name = s.Name)
```

A source whose name the type does not know (a `Table<string, …>`, a non-literal alias) is not
checked. Writes are not checked: their accessors do not name a source.

_(Backed by `src/ch/dialect.test-d.ts`, `src/ch/sources.test-d.ts` and `docs/params-and-compilation.md > A correlated subquery reads the outer accessor`.)_

## What each kind accepts

The declared kind is checked when the value arrives, so a value of the wrong shape is a
compilation failure rather than SQL text that happens to contain it:

| Kind       | Accepts                                                | Emits                           |
| ---------- | ------------------------------------------------------ | ------------------------------- |
| `string`   | a string                                               | an escaped literal, `'org_123'` |
| `int`      | a safe integer                                         | `50`                            |
| `float`    | any finite number                                      | `0.95`                          |
| `bool`     | a boolean                                              | `1` / `0`                       |
| `dateTime` | `'YYYY-MM-DD hh:mm:ss'`, a `Date`, or a `DateTime.Utc` | `'2026-01-01 00:00:00'`         |

Each kind names a column type, and the value is encoded through that type's
schema — the same schema a column of that type decodes rows with, read backwards. The two
directions cannot drift, because there is only one of them.

`param.dateTime` and `param.dateTimeString` preserve milliseconds in `Date` and `DateTime.Utc`
values, as well as fractions already present in strings. Use `param.dateTimeSeconds` for a
whole-second DateTime bound, or `param.of(CH.dateTime, name)` for the parsed UTC flavour.
`param.dateTimeSeconds` converts zoned strings to UTC before flooring: for example,
`2026-01-02T00:00:00.500+02:00` becomes `2026-01-01 22:00:00`.

`param.of` keeps each codec distinct even when several types share the same SQL name.
Reuse type definitions across queries when practical.

`param.of(type, name)` takes it further: any column type, including one you declared with
`CH.custom`, works as a param.

```ts
const Level = CH.custom("Enum8('warn' = 1, 'error' = 2)", Schema.Literals(["warn", "error"]))
const Logs = CH.table("logs", { columns: { Level }, engine: CH.engine.mergeTree(), orderBy: ["Level"] })
const query = CH.from(Logs)
	.select("Level")
	.where(($) => [$.Level.eq(CH.param.of(Level, "level"))])

const compiled = await Effect.runPromise(CH.compile(query, { level: "warn" }))
// WHERE logs.Level = 'warn'
// CH.compile(query, { level: "banana" }) fails when run: the codec rejects the value.
```

Compilation returns an `Effect`, so a value the query cannot accept is a typed failure rather
than a throw. That matters because these are runtime values: a param bag comes from a request
as often as from your own code, and a route that can `catchTag` a bad one can answer with a
400 instead of crashing.

Inside an `Effect.gen` program:

```ts
const byDuration = CH.from(Events)
	.select("Name")
	.where(($) => [$.DurationMs.gte(CH.param.int("minDurationMs"))])

const compiled = yield * CH.compile(byDuration, { minDurationMs: 100 })
// WHERE events.DurationMs >= 100
// Replacing 100 with 10.5 fails with code "InvalidLiteral".
// Passing {} fails with code "UnresolvedParam".
```

A throw that is _not_ a `QueryBuilderError` — a bug inside one of your callbacks — stays a
defect. Turning it into a typed failure would hand you a value to pattern-match on where the
honest answer is that something is broken.

`compileUnsafe` (and `compileUnionUnsafe`) throw instead, for the places where that is the
contract: a fixture or a catalog sweep should fail loudly rather than produce an entry nobody
notices is missing.

Params the query never mentions are ignored, so one bag of params can serve a family of
queries.

_(Backed by `src/ch/core-dsl.test.ts > param resolution`.)_

## How params are resolved

> **On ClickHouse, params are resolved at compile time, not execution time.** `compile`
> substitutes each value into the SQL text. This is _not_ server-side parameter binding —
> ClickHouse never sees a placeholder.

```ts
const compiled = CH.compileUnsafe(query, { orgId: "org_123" })
compiled.sql // … WHERE events.OrgId = 'org_123'
```

Postgres, SQLite and MySQL bind instead: the SQL holds `$1` or `?`, and the values are in
`compiled.parameters`, encoded by each column's codec (see [Dialects](#dialects)). The rest of
this section is about ClickHouse.

Two consequences worth planning around:

- **Every distinct parameter set produces a distinct SQL string.** If you cache or fingerprint
  by SQL text, each value is its own entry.
- **Escaping is the safety mechanism**, not binding. String values go through
  `escapeClickHouseString`, which escapes backslashes and single quotes:

    ```ts
    CH.compileUnsafe(query, { orgId: "a'b\\c" })
    // … WHERE events.OrgId = 'a\'b\\c'
    ```

    Values flowing through `param.*` and the comparison methods are escaped. Values you splice
    in via [`rawExpr` / `rawCond`](./extending.md#raw-escape-hatches) are **not** — never build
    those from user input.

A query is a reusable template: compile the same one repeatedly with different params.

_(Backed by `docs/params-and-compilation.md > Params are resolved at compile time`,
`> String params are escaped`, `> One query, many parameter sets`.)_

## `compile`

```ts
CH.compile(query, params, options?)   // Effect<CompiledQuery, QueryBuilderError>
CH.compileUnsafe(query, params, options?)  // CompiledQuery, throws
```

| Argument              | Meaning                                                              |
| --------------------- | -------------------------------------------------------------------- |
| `query`               | The `CHQuery` to compile                                             |
| `params`              | Record resolving every `param.*` placeholder by name                 |
| `options.rowSchema`   | Effect `Schema` used by `decodeRows` / `decodeFirstRow`              |
| `options.skipFormat`  | Omit a trailing `FORMAT` clause (used internally for subqueries)     |
| `options.deferParams` | Leave placeholders unresolved, for SQL spliced into an outer compile |
| `options.dialect`     | Overrides `CurrentDialect` and the entry's dialect (`clickhouseDialect` from `/clickhouse`, `postgresDialect` from `/postgres`, `sqliteDialect` from `/sqlite`, `mysqlDialect` from `/mysql`; `/sqlite` also has `d1Dialect`, `/mysql` `mariadbDialect`) |

Each dialect entry exports its own `compile`, defaulting to that dialect. Unions use
`compileUnion(union, params, options?)`, whose options are `rowSchema`, `deferParams` and
`dialect`. Inserts, updates and deletes take only `dialect`.

## The `CompiledQuery`

```ts
interface CompiledQuery<Output> {
	readonly sql: string
	readonly parameters: ReadonlyArray<unknown>
	readonly sensitiveParameters?: ReadonlyArray<number>
	readonly tenantScope: "single-tenant" | "cross-tenant" | "untenanted"
	readonly rowSchemaSource: "declared" | "derived" | "none"
	readonly rowSchema: CompiledQueryRowSchema<Output> | undefined
	readonly untypedColumns: ReadonlyArray<string>
	readonly rowSchemaMismatch: RowSchemaMismatch | undefined
	readonly rawSql?: { readonly reason: string; readonly justification: string }
	readonly route?: string
	readonly decodeRows: (rows) => Effect<ReadonlyArray<Output>, CompiledQueryDecodeError>
	readonly decodeFirstRow: (rows) => Effect<Option<Output>, CompiledQueryDecodeError>
	readonly encodeRows: (rows) => Effect<ReadonlyArray<Record<string, unknown>>, CompiledQueryEncodeError>
}
```

| Field                           | Purpose                                                                                  |
| ------------------------------- | ---------------------------------------------------------------------------------------- |
| `sql`                           | The statement to execute. The builder never runs it.                                     |
| `parameters`                    | Values a binding dialect sends beside `sql`, in placeholder order; empty by default      |
| `sensitiveParameters`           | Indexes in `parameters` of values given as `Redacted`; see [Redaction](./database.md#redaction) |
| `tenantScope`                   | Whether the query pins a single tenant — see [Tenant scoping](./tenant-scoping.md)       |
| `rowSchemaSource`               | Where the row schema came from, so a caller can tell real validation from a pass-through |
| `rowSchema`                     | The codec itself, for a caller that needs a `Schema` rather than a call                  |
| `untypedColumns`                | When `rowSchemaSource` is `"none"`, the selected aliases responsible                     |
| `rowSchemaMismatch`             | How a _declared_ schema disagrees with the SELECT by field name, when it does            |
| `rawSql`                        | Present only for `rawCompiledQuery`: the `reason` and `justification` it was given       |
| `route`                         | Set by `.route(tag)`; opaque metadata for your executor                                  |
| `decodeRows` / `decodeFirstRow` | See [Decoding results](./decoding-results.md)                                            |
| `encodeRows`                    | The same codec backwards — decoded rows to the wire shape                                |

Use `decodeRows` to validate wire values against the row schema.

## Dialects

A `Dialect` is the database a query is compiled for: how identifiers and literals are written,
how resolved params reach the server, and which clauses exist. It is installed for the length of
the compile, so every column reference, string fragment, compared value and inline param goes
through it. `clickhouseDialect`, the default of the `/clickhouse` entry's `compile`, writes a plain name bare
and quotes any other in backticks (see [Names](#names)), writes each param value into the SQL as a
ClickHouse literal, and leaves `parameters` empty. `postgresDialect`, the default of the `/postgres`
entry's `compile`, is the other built-in one; see [Postgres](./postgres.md).

A dialect whose `params` style is `bind` leaves a placeholder instead and returns the encoded
values in `parameters`, numbered once across the whole statement, unions and subqueries
included:

```ts
const numbered: CH.Dialect = {
	...CH.clickhouseDialect,
	name: "numbered",
	params: { _tag: "bind", placeholder: (index) => `$${index}`, reuse: true },
}

const compiled = CH.compileUnsafe(query, { orgId: "org_1" }, { dialect: numbered })
// compiled.sql:        ... WHERE events.OrgId = $1
// compiled.parameters: ["org_1"]
```

`reuse: true` lets one numbered placeholder stand for every use of a param; set it to `false`
for positional `?` placeholders, which bind a value each time they appear. Either way a bound
value is the column codec's wire form, the same value an inline literal is written from, and a
missing or ill-typed param still fails the compile. `paramCodecs` re-encodes a portable param
kind where the database wants another form: Postgres binds `param.bool` as a boolean rather
than `1`/`0`.

| Member | Purpose |
| --- | --- |
| `quoteIdent` | One identifier: a column, alias, table or schema name |
| `rawTableNames` | Whether a table name that is not a path of plain identifiers is written as given (ClickHouse: a table function, a subquery) |
| `quoteString`, `literal` | A string, or any encoded wire value, as a literal |
| `dateTimeLiteral` | A point in time compared against an expression with no declared type |
| `params` | `inline`, or `bind` with a placeholder function |
| `clauses.format` | Whether `FORMAT` exists; `.format()` fails to compile where it does not |
| `clauses.derivedTableAlias` | Whether a subquery in FROM needs an alias |
| `clauses.groupByAlias` | Whether GROUP BY resolves select aliases; if not, keys are written by position |
| `clauses.parenthesizeUnionBranches` | Whether each `UNION ALL` branch is wrapped in parentheses |
| `clauses.limitUnionBranches` | Whether a union's `ORDER BY … LIMIT` is also written into its whole-table branches (MySQL, MariaDB) |
| `paramCodecs` | Per-kind codec overrides for `param.*` |

### The dialect in Effect context

`CurrentDialect` is a `Context.Reference`. Provide it, and every `compile` in that Effect writes
for that dialect when no `options.dialect` is given. Each fiber has its own value, so compiles
for two dialects can run at the same time in one program:

```ts
const compiled = yield* CH.compile(query, { orgId: "org_1" }).pipe(
	Effect.provideService(CH.CurrentDialect, numbered),
)
// compiled.sql:        ... WHERE events.OrgId = $1
// compiled.parameters: ["org_1"]
```

The order is: `options.dialect`, then `CurrentDialect`, then the entry's dialect. The rest of a
compile's state (its syntax, bound values and failures) is kept in the fiber's context too, not in
module state.

_(Backed by `docs/params-and-compilation.md > The dialect can come from Effect context`.)_

Params are resolved by rewriting placeholders in the finished SQL, so a dialect's literals and
names must never spell the param marker `__PARAM_`. ClickHouse escapes it, in a string literal
and in a quoted name alike, as `\x5F_PARAM_`: a select key `"__PARAM_x"` is written
`` `\x5F_PARAM_x` `` and comes back as `__PARAM_x`. Postgres, SQLite and MySQL have no such
escape in a name, so a name that contains the marker (a select key, an alias, a CTE name) fails
the compile with `InvalidLiteral`, as does any literal of a custom dialect that spells it.

### Names

A select key, a column name, a CTE name and a source alias are identifiers, and each dialect
quotes them. Postgres, SQLite and MySQL quote every one. ClickHouse writes a plain name (letters,
digits, `_`, and dots for a Nested column such as `Events.Name`) bare, and any other in
backticks, so a key is always one name, whatever it holds:

```ts
CH.from(Events)
	.select(($) => ({ "p-95": CH.max($.Duration), "by service": $.Service }))
	.groupBy("by service")
// SELECT max(events.Duration) AS `p-95`, events.Service AS `by service` FROM events GROUP BY `by service`
```

That includes a key built from input (a dashboard grouping by a user's choice of label): it
reaches the SQL as a quoted name and comes back as the row's key, never as SQL.

A few words mean something else to ClickHouse where a statement names something of its own:
`ORDER BY null` orders by the literal, and `FROM t AS all` does not parse. As a select key, a
source or join alias or a CTE name, these are quoted: `all`, `cube`, `distinct`, `false`, `inf`,
`infinity`, `nan`, `not`, `null`, `recursive`, `rollup`, `select`, `top`, `true`. A column of
such a name is read and written bare (`events.top`), as it always was, so the SQL of a table's
index and `MATERIALIZED` expressions does not change, and `generate` does not treat a
materialized view as changed over the backticks. ClickHouse 25.8 and 26.2 refuse `all` as an
`ORDER BY` key whatever the quoting, unless `enable_order_by_all = 0`; 26.8 accepts it.

A select key with a dot is quoted as well, since a key is one name and not a path. Selecting a
Nested column by name reads `spans.Events.Name` and returns it under the key `Events.Name`:

```ts
CH.from(Spans).select("Events.Name").orderBy(["Events.Name", "asc"])
// SELECT spans.Events.Name AS `Events.Name` FROM spans ORDER BY `Events.Name` ASC
```

A ClickHouse table name is the exception, on purpose: an external table's name is its FROM
target, written as given, so it can be a table function (`numbers(10)`) or a subquery. A table
whose own name needs quoting is declared quoted: ``CH.table("`my-db`.events", { external: true, … })``.

## Handwritten SQL

When you need SQL the builder cannot express, `rawCompiledQuery` wraps a string in the same
`CompiledQuery` interface so downstream code is uniform. `tenantScope` is required there,
because it cannot be inferred from a string. See [Extending the DSL](./extending.md).

## Failures and defects

Two classes, and the line between them is what a runtime value can reach.

`QueryBuilderError` describes a **value** the builder was handed and cannot turn into SQL. Code
that assembles a query from a request body can hit every one of these with correct code and bad
input, so `compile` puts them in the Effect error channel, catchable by the tag
`"@maple-dev/effect-orm/QueryBuilderError"`:

| Code               | Cause                                                                    |
| ------------------ | ------------------------------------------------------------------------ |
| `UnresolvedParam`  | A param the params bag has no value for                                  |
| `InvalidLiteral`   | A param value, or a comparison operand, the column's codec rejects; a name or literal that spells `__PARAM_` (not on ClickHouse) |
| `InvalidArguments` | Arguments a function cannot use — an empty condition list, a bad pattern |

`QueryBuilderDefect` describes a **call** that could not be right for any value: a query with no
`select()`, an `orderBy` entry that is not a tuple, a param name that is not an identifier, a
placeholder compared as if it were resolved.
No input reaches these; only a rewrite does — a missing `select()` is written in the query
definition, not steered by a request. `compile` maps
only `QueryBuilderError` into the error channel and dies on everything else, so a defect arrives
as a defect in the `Cause` — where a bug belongs, and where no `catchTag` can swallow it.

## Handling compilation failures

Use the full namespaced error tag with Effect 4's `catchTag`. This example deliberately omits
a required parameter and recovers only that typed builder failure; defects are not swallowed.

```ts title="compile-errors.ts"
import { Effect } from "effect"
import * as CH from "@maple-dev/effect-orm/clickhouse"

const Events = CH.table("events", { columns: { Name: CH.string }, engine: CH.engine.mergeTree(), orderBy: ["Name"] })
const query = CH.from(Events)
	.select("Name")
	.where(($) => [$.Name.eq(CH.param.string("name"))])

export const outcome = await Effect.runPromise(
	// @ts-expect-error -- a missing param is a type error too; this shows the runtime failure
	CH.compile(query, {}).pipe(
		Effect.map((compiled) => ({ ok: true as const, sql: compiled.sql })),
		Effect.catchTag("@maple-dev/effect-orm/QueryBuilderError", (error) =>
			Effect.succeed({ ok: false as const, code: error.code, message: error.message }),
		),
	),
)
console.log(outcome) // { ok: false, code: "UnresolvedParam", message: ... }
```

This is a demonstration result, not an HTTP error contract. In your service, map expected
failures to your domain errors at the boundary. Validate page sizes, bucket sizes, dates,
and allowed sort fields before query construction. Do not retry an invalid parameter.

Nothing in the builder throws. A bad argument (a pattern, an empty funnel, a param name) is
recorded where its SQL renders, so it fails the `compile` that uses it, however early the
expression was built. Only your own callbacks can throw; `compile` turns that into a defect.
