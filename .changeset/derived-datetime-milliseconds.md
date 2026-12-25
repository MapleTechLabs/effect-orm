---
"@maple-dev/effect-orm": patch
---

On Postgres, MySQL and SQLite, comparing a subquery's column that comes from `param.dateTime` (selected as it is, or as a `coalesce` fallback) with a `Date` or `DateTime.Utc` compares that instant. The milliseconds were dropped, and Postgres read the value in the session's time zone, so a comparison could return the wrong rows. Compared text, a whole second on MySQL and SQLite, and ClickHouse SQL are unchanged.
