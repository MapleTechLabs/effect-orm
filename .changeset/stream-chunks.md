---
"@maple-dev/effect-orm": patch
---

`Database.stream` and the ClickHouse HTTP client's streams handle rows a chunk at a time instead of one Effect per row and stage. The rows, their order, row indexes in decode errors and the rows delivered before a failure are unchanged. When a consumer stops a stream early, the row count given to `observeExit` now includes the rest of the last chunk read.
