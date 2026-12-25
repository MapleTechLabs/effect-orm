---
"@maple-dev/effect-orm": minor
---

An insert into a ClickHouse table that leaves out a column declared `default: undefined` or `defaultExpr: undefined` now fails when it compiles. The option makes the column optional in the insert's type but writes no `DEFAULT`, so ClickHouse stored the type's empty value (`0`, `""`) without an error. Write the column, or give its definition a default.

No type changes. The table still builds, its DDL and its reads are the same, and an insert that writes the column works as before. A nullable column can still be left out, and so can any column of an `external` table, whose `DEFAULT` the definition does not know. Postgres is unchanged: it refuses the row itself, with a `NOT NULL` error.
