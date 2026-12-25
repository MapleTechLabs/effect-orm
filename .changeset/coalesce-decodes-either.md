---
"@maple-dev/effect-orm": patch
---

`coalesce` on Postgres and MySQL reads a value its fallback's type refuses with the first argument's type. Only the fallback's type was tried, so `PG.coalesce($.at, PG.param.dateTime("since"))` failed with `CompiledQueryDecodeError` on every row whose `at` was set and sent as a `Date`. Every row that decoded before decodes to the same value.
