---
"@maple-dev/effect-orm": patch
---

Writing `null` to a nullable JSON column whose schema also accepts `null`, such as `PG.nullable(PG.jsonb())`, now stores SQL NULL. It stored the JSON text `null`, so `isNull()` did not find the row and `isNotNull()` did. The same holds on SQLite, MySQL, MariaDB and for a custom JSON column on ClickHouse. Reads do not change: both forms read back as before, and a codec that reads NULL as a value of its own, such as `Schema.OptionFromNullOr`, still does.

- Rows written earlier keep the JSON `null`. To turn them into SQL NULL:
  - Postgres (`jsonb`): `UPDATE t SET c = NULL WHERE c = 'null'::jsonb`
  - MySQL and MariaDB: `UPDATE t SET c = NULL WHERE JSON_TYPE(c) = 'NULL'`
  - SQLite: `UPDATE t SET c = NULL WHERE c = 'null'`
  - ClickHouse: `ALTER TABLE t UPDATE c = NULL WHERE c = 'null'`
- If the column is `nullable()` in the schema but `NOT NULL` in the database, writing `null` stored JSON `null` before and now fails. Make the column nullable in the database, or take `nullable()` off: `PG.jsonb()` still stores JSON `null`.
