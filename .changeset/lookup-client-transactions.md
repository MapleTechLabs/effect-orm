---
"@maple-dev/effect-orm": patch
---

`findById` and `findAllBy` no longer batch lookups of two transactions opened with `sql.withTransaction`. When the context held the `Database` but no `SqlClient`, lookups running at the same time in two transactions could go out as one statement, in the first one's transaction. The other then read rows as that transaction sees them, past its own row-level security settings. This affects every version since 0.9.0. Transactions opened with `Db.transaction` were not affected.

Lookups are now sent one by one on a `Database` that `fromSqlClient` or `layerSqlClient` did not make, and on a copy of one with its own `run` (`{ ...db, run }`), as the library cannot tell which transaction they are in.
