---
"@maple-dev/effect-orm": patch
---

`paginate` fixes for two silent wrong-result bugs. A query that selects a window function (`over(...)`) is now paged as a subquery: the seek used to land in the query's own `WHERE`, which runs before the window, so a running total or row number restarted on every page. A timestamp key that keeps more than milliseconds (ClickHouse `DateTime64(6)`/`DateTime64(9)`, Postgres `timestamptz`) now seeks from the database's own text for the value, selected alongside the row and not returned: a cursor rounded to the millisecond skipped the rows that shared its millisecond (descending) or repeated them, possibly forever (ascending). On Postgres, a cursor whose key values were equal (`amount` 5, `id` 5) bound one param twice in the row comparison, which Postgres refuses when the keys' types differ (`inconsistent types deduced for parameter $1`); such a page now seeks with the expanded form. New: `Dialect.keysetText`.
