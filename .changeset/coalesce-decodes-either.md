---
"@maple-dev/effect-orm": patch
---

`coalesce` on Postgres and MySQL decodes a value from its first argument with that argument's type. It used the fallback's type for both, so `PG.coalesce($.at, PG.param.dateTime("since"))` failed with `CompiledQueryDecodeError` on every row whose `at` was set and sent as a `Date`. On Postgres, MySQL and SQLite the result now refuses NULL unless both arguments can be NULL.
