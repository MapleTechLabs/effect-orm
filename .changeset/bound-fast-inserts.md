---
"@maple-dev/effect-orm": patch
---

Inserts of many rows compile much faster on Postgres, MySQL, MariaDB, SQLite and D1. Each value took a detour through a named placeholder that was then searched for in the finished statement; it is now numbered as it is written. The SQL and its parameters are unchanged.
