---
"@maple-dev/effect-orm": patch
---

A Postgres migration that shortens a `varchar(n)` or `char(n)` column, or makes a text column a plain `char`, no longer cuts off longer text without a word: Postgres now refuses it, and the migration rolls back. These changes, which always failed, now apply: text to an enum or `jsonb` with the same default, a type change on a column a partial index compares or on both sides of a foreign key, a column that leaves the primary key and becomes nullable, and an identity column that gets a default or becomes nullable.
