---
"@maple-dev/effect-orm": minor
---

`PG.int8Exact`: an `int8` that decodes to `bigint`, exact past 2^53, for money in its smallest unit. `add`, `sub`, `mul`, `PG.sum` and `PG.sumIf` take a `bigint` expression and give one back, and `lit` takes a `bigint`. `PG.int8` and every number result are unchanged, and the two do not mix: adding a `number` to a `bigint` column is a type error.
