---
"@maple-dev/effect-orm": patch
---

ClickHouse `avg`, `avgIf` and `quantile` now render as `avgOrNull`, `avgIfOrNull` and `quantileOrNull`. Plain `avg()` over no rows is `nan`, which `ifNull` and `coalesce` pass through, so `CH.coalesce(CH.avg($.DurationMs), CH.lit(0))` was typed `number` but failed to decode over an empty time range. Over no rows these are now SQL NULL, as in Postgres, SQLite and MySQL, and a fallback replaces it. Results over rows are unchanged; only the SQL text differs.
