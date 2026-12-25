---
"@maple-dev/effect-orm": minor
---

Exact division of `bigint`s on Postgres. `PG.divRound(a, b, { mode, scale })` and `PG.avgRound(x, { mode, scale })` divide exactly and round once, in any of Effect's `BigDecimal` rounding modes, where `round(a / b)` rounds twice. They give a `bigint`, or decimal text with a `scale`. `PG.allocate(total, weight, { partitionBy, orderBy })` splits a total into whole parts that add up to it.
