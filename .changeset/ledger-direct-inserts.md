---
"@maple-dev/effect-orm": patch
---

ClickHouse migrations write their ledger rows with `async_insert = 0`. Recent servers turn `async_insert` on by default and hold each small insert back for about 50 ms to group it with others, and the runner writes three such rows for every step. Where a server is set not to wait for those inserts, the runner could also miss a row it had just written, and run a finished migration again. For a user whose profile pins `async_insert`, the runner writes them as before.

A run now waits 100 ms after it writes its lease and before it checks who else holds one. On a replicated ledger with `async_insert` off, runs started at the same moment often did not see each other's lease, and both migrated.
