---
"@maple-dev/effect-orm": patch
---

`PG.coalesce` carries `PostgresOnly` in its type, as the other Postgres functions do. Using it in a query compiled for ClickHouse, SQLite or MySQL is now a type error; before, it passed the typecheck and failed at compile.
