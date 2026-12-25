---
"@maple-dev/effect-orm": patch
---

`findMany` no longer fails with "Maximum call stack size exceeded" when one relation returns more than about 100,000 rows, or on ClickHouse when a level has that many parents. On ClickHouse, a level with more than 50,000 keys is now read in several statements.
