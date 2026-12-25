---
"@maple-dev/effect-orm": patch
---

Large ClickHouse inserts compile much faster. Each value took a detour through a named placeholder that ClickHouse does not need; it is now written as its literal at once. The SQL is unchanged. A value ClickHouse has no literal for now names its row and column in the error.
