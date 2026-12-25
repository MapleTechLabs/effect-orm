---
"@maple-dev/effect-orm": patch
---

A transaction the server has already rolled back no longer succeeds when its body catches the error.

- **MySQL and MariaDB.** A deadlock rolls back the whole transaction. When the body caught that error, what it had written was gone, each later statement was committed on its own, and `transaction` succeeded. Later statements are now refused, and `transaction` fails with the deadlock's `DatabaseError`. A deadlock inside a nested transaction is reported as the deadlock too, so `retry: "contention"` retries it.
- **PGlite.** After a caught statement error Postgres answers COMMIT with a rollback. `transaction` succeeded and ran its `afterCommit` hooks, although nothing was written. It now fails with `TransactionCommitFailed`, as it does on `@effect/sql-pg`. Put a statement that may fail in a nested transaction to keep the rest.
