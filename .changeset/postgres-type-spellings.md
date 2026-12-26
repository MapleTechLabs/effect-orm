---
"@maple-dev/effect-orm": patch
---

Postgres migrations know the other spellings of `varchar(n)` and `char(n)`: `char varying(5)`, `nchar(5)`, `national character(5)` and the like, as in `PG.custom("nchar(5)", ...)`. A migration that changed a column to one of these cut longer text off without a word; it is now refused, as for `varchar(5)`. `verify` no longer reports such a column as different from the database, which calls it `character(5)`. If your schema already uses one, the next `generate` writes the type once more under that name; it changes no rows.
