---
"@maple-dev/effect-orm": minor
---

A generated SQLite or D1 table rebuild now stops when the table has a trigger, or an index the definitions do not know, such as a partial unique index. The rebuild drops the old table, which took them away without an error. The failure names `triggers_or_undeclared_indexes_prevent_rebuild` and leaves the database as it was. Add the `DROP` and the `CREATE` to the rebuild's own `migration.sql`, before and after its statements. Rebuilds that are already generated do not have the check; regenerate the ones not yet applied.

The exported `rebuild_table` op has two new required fields, `indexes` and `formerUniques`, for code that builds the op by hand.
