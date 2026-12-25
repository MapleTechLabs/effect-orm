---
"@maple-dev/effect-orm": patch
---

ClickHouse migrations write their ledger rows with `async_insert = 0`. Recent servers turn `async_insert` on by default and hold each small insert back for about 50 ms to group it with others, and the runner writes three such rows for every step. Where a server is set not to wait for those inserts, the runner could also miss a row it had just written, and run a finished migration again. For a user whose profile pins `async_insert`, the runner writes them as before.

A run now waits 100 ms after it writes its lease and before it checks who else holds one, and renewing a lease no longer makes it look newer than another run's. On a replicated ledger, runs started together often did not see each other's lease, and both migrated. An interrupted run also releases its lease while it is still waiting.

Do not run migrations with this version and an older one at the same time: an older run's renewals still make its lease look newer, so both can migrate.
