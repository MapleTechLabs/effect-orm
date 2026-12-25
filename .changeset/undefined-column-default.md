---
"@maple-dev/effect-orm": patch
---

Postgres and ClickHouse `column(type, { default: undefined })` is now refused, as SQLite and MySQL already did: a type error, and a definition problem when the table is built. It made the column optional on insert while writing no `DEFAULT`, so on Postgres an insert that left the column out failed on `NOT NULL`, and on ClickHouse it stored the type's empty value (`0`, `""`) without an error. The same holds for `defaultExpr`, for Postgres `identity`, and for ClickHouse `materialized` and `alias`, where `undefined` made a plain column that no insert could write. Postgres `defaultFn` and `onUpdate` are refused in the type only.

Code that passes `undefined`, or a value that may be `undefined`, to one of these options stops compiling, and `generate` fails on such a table: leave the option out, or give it a value. `default: null` on a nullable column still works.
