---
"@maple-dev/effect-orm": patch
---

`findMany`, `findById` and `findAllBy` keep rows whose key the database matched and JavaScript did not. Under a case-insensitive collation, such as MySQL's default, a child with `ada@x.io` belongs to the parent `Ada@x.io`. `findMany` read it and then dropped it: the relation was empty or `null`, `_count` was 0, and `findById` failed with `NoSuchElementError`. The same held for SQLite's `NOCASE`, Postgres's `citext`, and a Postgres uuid looked up in capitals.

Text keys that a collation could call equal, such as `ada` and `Ada`, are now read by separate statements: 500 such pairs take two statements instead of one, also on a case-sensitive column. After eight spellings of one key the rest are read together, and the database is asked which key each row matched. Where a row's key differs from every key asked for in more than case, trailing spaces or a number's zeros, or looks like a key with characters other than ASCII, the database is asked which one it matched, in about two statements for each halving of the keys. The related table's column decides how keys are compared: where the two key columns have different collations, such as `utf8mb4_bin` and MySQL's default, a parent can now get rows that a join would give to another spelling of its key. Give both columns the same collation. Other reads send the same SQL as before.
