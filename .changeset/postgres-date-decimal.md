---
"@maple-dev/effect-orm": minor
---

Postgres `date` and `decimal(p, s)`, as MySQL has them. `PG.date` is a calendar date as `YYYY-MM-DD` text that never moves to another day, whichever midnight the driver's `Date` is at. `PG.decimal(p, s)` is `numeric(p, s)` as its exact decimal text. `PG.startOf(unit, day)` gives the first day of a date's week, month, quarter or year, to group by.
