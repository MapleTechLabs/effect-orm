---
"@maple-dev/effect-orm": patch
---

A `bigint` compared with a column is bound. It threw "Do not know how to serialize a BigInt", so an exact `int8` column (`PG.custom("int8", Schema.Union([Schema.BigInt, Schema.BigIntFromString]))`, as docs/postgres.md shows) could be read and not filtered on.

On Postgres, one text compared with columns of two types (`$.number.eq("2026-01-31")` beside a `date` column) is two params. It was one, and Postgres refused the statement, because it gives a param one type.

A value given both plain and as `Redacted`, for columns of two types, is marked in `sensitiveParameters` in both params. `NaN` and `Infinity` in a `PG.custom` column are two params, and were one.

A param named `$$l0` or `$$v0` keeps its own value. It got the value of a literal the compile bound under that name, also when the caller gave none.
