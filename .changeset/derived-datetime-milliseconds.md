---
"@maple-dev/effect-orm": patch
---

On Postgres, MySQL and SQLite, comparing a subquery's column that comes from `param.dateTime` (selected as it is, or as a `coalesce` fallback) with a `Date` or `DateTime.Utc` keeps the milliseconds. They were dropped, so a comparison could return rows it should not, or miss some. ClickHouse SQL is unchanged.
