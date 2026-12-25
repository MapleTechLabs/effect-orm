---
"@maple-dev/effect-orm": patch
---

On MySQL and MariaDB, a `unionAll` with `orderBy` and `limit` also writes them into its branches, so an index on the sort key serves the newest rows of several tables. Both servers read every row of every branch before. It applies when each sort key is a plain column of the same number, date, time or boolean type in every branch, or the same `varchar` column of one table. Which of several rows that tie on the whole sort key are returned was never defined and can differ.
