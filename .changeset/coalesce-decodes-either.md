---
"@maple-dev/effect-orm": patch
---

`coalesce` on Postgres and MySQL reads a value its fallback's type refuses with the first argument's type. Only the fallback's type was tried, so `PG.coalesce($.at, PG.param.dateTime("since"))` failed with `CompiledQueryDecodeError` on every row whose `at` was set and sent as a `Date`. Every row that decoded before decodes to the same value, with one exception: a `coalesce` whose first argument has a custom codec, in a branch of a `UNION ALL` before the last, or as the value of `lead` or `lag` with a fallback expression. There that codec can now also read values of the other branch or of the fallback.
