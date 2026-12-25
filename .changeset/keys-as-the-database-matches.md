---
"@maple-dev/effect-orm": patch
---

`findMany`, `findById` and `findAllBy` keep rows whose key the database matched and JavaScript did not. Under a case-insensitive collation, which is the default on MySQL and MariaDB, a child with `ada@x.io` belongs to the parent `Ada@x.io`, also by a foreign key. `findMany` read it and then dropped it: the relation was empty or `null`, `_count` was 0, and `findById` failed with `NoSuchElementError`. The same held for SQLite's `NOCASE`, Postgres's `citext`, and a Postgres uuid looked up in capitals. When a batch holds several spellings of one key, those are read with statements of their own; a case-sensitive column takes one such statement, not one per key.
