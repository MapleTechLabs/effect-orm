---
"@maple-dev/effect-orm": minor
---

`findMany` loads the relations of one level, and their `_count`s, at the same time (up to 10) instead of one after another, so it waits for one round trip per level rather than one per relation. Inside a transaction they still run one at a time. A `findMany` with several relations now takes several connections from the pool for a moment.
