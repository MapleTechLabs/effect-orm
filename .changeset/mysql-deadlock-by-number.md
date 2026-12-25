---
"@maple-dev/effect-orm": patch
---

A MySQL or MariaDB deadlock is recognised by its error number (1213) too, not only by the reason `@effect/sql-mysql2` gives it. With a client that labels every driver error `UnknownError`, a transaction whose body caught a deadlock still succeeded, without what it had written before. It now fails with the deadlock, as with `@effect/sql-mysql2`. The error's `errorCode` and `sqlState` are also found behind an error whose `reason` is a text. A lock wait timeout (1205) still undoes only its statement.
