---
"@maple-dev/effect-orm": patch
---

A transaction on MariaDB no longer succeeds after the server rolled it back with error 1020 ("Record has changed since last read"). MariaDB sends it when a transaction writes to or locks a row that another one changed after its snapshot; `innodb_snapshot_isolation` turns this on, and it is on by default since MariaDB 11.6.2. When the body caught the error, what it had written was gone, and what it wrote after was committed. `transaction` now fails with the error, as after a deadlock, and `isContention` and `retry: "contention"` treat it as one.
