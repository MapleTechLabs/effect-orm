---
"@maple-dev/effect-orm": minor
---

`Db.batch` on Postgres sends its statements in one round trip, with `@effect/sql-pg` 4.2 or later. It used one per statement, plus `BEGIN` and `COMMIT`. On a server 20 ms away, 10 queries take 21 ms instead of 228 ms, and 10 writes 58 ms instead of 227 ms. A failed statement, or a row that does not decode, still rolls every write back.

What changes with it:

- A `DatabaseError` carries the SQL of the whole batch, so it no longer says which statement failed.
- The batch is one client span instead of one per statement.
- A batch of only queries, outside a transaction, is sent without `BEGIN` and `COMMIT`. Handwritten SQL, a write inside a query and any function that is not a common built-in keep them. The library cannot see a write behind a view, an operator, or a function of your own named like a built-in. If such a query is in the batch and a row then fails to decode, that write stays; it used to roll back. Run such a batch inside `db.transaction` to keep the rollback.

Earlier versions of the client, and other clients, behave as before.
