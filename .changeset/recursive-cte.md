---
"@maple-dev/effect-orm": minor
---

`withRecursiveCTE(name, base, step)`: a CTE that reads itself (`WITH RECURSIVE`), for trees and chains, on Postgres and SQLite. The two parts are checked against each other as the branches of a `unionAll` are, the tenant scope is derived through every round, and `{ distinct: true }` ends a walk through data with a cycle.
