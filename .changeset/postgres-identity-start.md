---
"@maple-dev/effect-orm": patch
---

Making an existing Postgres column an identity (for example, moving from `serial`) now continues after the column's highest value. The new sequence started at 1, so the next inserts failed with a duplicate key, or repeated ids already in use where the column had no unique key.
