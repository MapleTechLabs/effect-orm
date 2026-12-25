---
"@maple-dev/effect-orm": patch
---

A generated SQLite or D1 table rebuild now stops when the table has a trigger, or an index the definitions do not know, such as a partial unique index. The rebuild drops the old table, which took them away without an error. The failure names `triggers_or_undeclared_indexes_prevent_rebuild` and leaves the database as it was. Drop them in a custom migration before the rebuild and create them again after it. Rebuilds that are already generated do not have the check; regenerate the ones not yet applied.
