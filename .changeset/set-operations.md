---
"@maple-dev/effect-orm": minor
---

`union`, `except` and `intersect` on `/postgres` and `/sqlite`: `unionAll`'s siblings that give each row once. They check the branches' shapes, decode, order and derive the tenant scope as `unionAll` does. Other dialects refuse them.
