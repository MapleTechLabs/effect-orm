---
"@maple-dev/effect-orm": minor
---

`Db.batch` on Postgres sends its statements in one round trip, with `@effect/sql-pg` 4.2 or later. It used one per statement, plus `BEGIN` and `COMMIT`. On a server 20 ms away, 10 queries take 21 ms instead of 228 ms, and 10 writes 58 ms instead of 227 ms. A failed statement, or a row that does not decode, still rolls every write back.

Such a batch is one client span instead of one per statement, and a `DatabaseError` from it carries the SQL of all its statements. Earlier versions of the client, and other clients, behave as before.
