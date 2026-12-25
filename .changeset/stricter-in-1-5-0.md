---
"@maple-dev/effect-orm": minor
---

Fails in this release where the one before went on, each described in its own entry:

- `findMany` with a relation key or tenant that is a rounded number past 2^53.
- A ClickHouse insert that leaves out a column declared `default: undefined` or `defaultExpr: undefined`.
- `transaction` whose body caught a deadlock on MySQL or MariaDB, or a statement error on PGlite.
- `migrate` after a ClickHouse statement that timed out or lost its connection: the migration is `uncertain` until you record its outcome.
- `null` written to a column that is `nullable()` JSON in the schema but `NOT NULL` in the database.
- A Postgres migration that shortens a text column holding longer values, or makes a `boolean` a plain `char`.
- A SQLite or D1 table rebuild, when the table has a trigger or an index the definitions do not know.
- `PG.coalesce` in a query for another database, which is now a type error.
- `Db.batch` on ClickHouse with Effect 4.2 or later, which ran the statements one by one.
