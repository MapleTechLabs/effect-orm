---
"@maple-dev/effect-orm": patch
---

A ClickHouse backfill or hand-written statement that ends in a client timeout or a dropped connection is no longer run again by the next `migrate`. The server may still be running it, or have finished it, so a second run could insert the same rows twice. The migration is now `uncertain`, as it already was after a crash: check the database, then record the outcome with `effect-orm resolve` (or `resolveStep`).
