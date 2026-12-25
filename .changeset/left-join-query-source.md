---
"@maple-dev/effect-orm": patch
---

`Query.leftJoinQuery` keeps the query's source in its type, so a later `where` that proves a column of the main table is not null removes `| null` from it, as it does after the fluent `leftJoinQuery` and the other joins. Types only; the SQL and the rows are unchanged.
