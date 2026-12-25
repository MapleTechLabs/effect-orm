---
"@maple-dev/effect-orm": patch
---

On MySQL and MariaDB, a `unionAll` with `orderBy` and `limit` also writes them into each branch that reads one whole table, so an index on the sort key serves the newest rows of several tables. Both servers read every row of every branch before. It applies when each sort key is a plain column of the same number, date, time or boolean type in every branch, or the same `varchar` column of one table, and `limit + offset` is at most 10,000. A branch with a `where`, a join or a subquery compiles as before; the docs say how to limit one yourself. Which of several rows that tie on the whole sort key are returned was never defined and can differ.
