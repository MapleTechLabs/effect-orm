---
"@maple-dev/effect-orm": minor
---

`Db.batch` on Postgres sends its statements in one round trip between `BEGIN` and `COMMIT`, with `@effect/sql-pg` 4.2 or later. It used one round trip per statement. A failed statement, or a row that does not decode, still rolls the whole batch back.

What changes with it:

- A `DatabaseError` carries the SQL of the whole batch, so it no longer says which statement failed.
- The batch is one client span instead of one per statement.

Earlier versions of the client, and other clients, behave as before.
