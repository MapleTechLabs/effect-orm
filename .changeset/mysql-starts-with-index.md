---
"@maple-dev/effect-orm": patch
---

On MySQL and MariaDB, a case-sensitive `$.column.startsWith("abc")` uses the column's index. It compared `CAST(column AS BINARY)`, which no index serves, so it read the whole table. It now also writes `column LIKE 'abc%'` for the index to narrow the rows; the byte comparison still decides which match, so the result is unchanged.
