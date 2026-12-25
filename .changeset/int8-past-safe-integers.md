---
"@maple-dev/effect-orm": major
---

`PG.int8` refuses a value past 2^53 (`Number.MAX_SAFE_INTEGER`) with an error, as `MySQL.bigint` and `SQLite.integer` already do. It used to round it, so two ids, or two tenants, could become the same number, and a lookup or a relation could then return the other one's row. `findMany` also refuses to load a relation from such a rounded key or tenant on every database, such as a ClickHouse `UInt64`; a key in a float column is exact and still works.

**Breaking:** a query that reads, compares or writes such a value through `PG.int8` now fails as a whole instead of rounding it. Besides ids this meets nanosecond timestamps, `max` and `coalesce` over them, a server default such as the largest `int8` when it is returned, and a bound such as `lt(2 ** 63)`. Declare the column as a bigint, as docs/postgres.md shows, and with it the columns it is related to. `paginate` now takes several bigint keys.
