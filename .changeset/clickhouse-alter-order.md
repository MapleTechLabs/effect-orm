---
"@maple-dev/effect-orm": patch
---

Three generated ClickHouse migrations that the server refused now apply. A column is dropped after the TTL and the column defaults that read it have changed, not before, and a dropped computed column goes before the columns it reads. Turning a `materialized` or `alias` column into a plain one writes `REMOVE MATERIALIZED` or `REMOVE ALIAS` instead of `REMOVE DEFAULT`; this one also repairs a migration that is already generated and stopped there.
