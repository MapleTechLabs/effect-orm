---
"@maple-dev/effect-orm": patch
---

Writing `null` to a nullable JSON column whose schema also accepts `null`, such as `PG.nullable(PG.jsonb())`, now stores SQL NULL. It stored the JSON text `null`, so `isNull()` did not find the row and `isNotNull()` did. The same holds on SQLite, MySQL, MariaDB and for a custom JSON column on ClickHouse. Both read back as `null`, so rows written earlier are unchanged; to turn them into SQL NULL on Postgres, run `UPDATE t SET c = NULL WHERE c = 'null'::jsonb`.
