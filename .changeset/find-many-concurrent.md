---
"@maple-dev/effect-orm": minor
---

`findMany` loads the relations of one level, and their `_count`s, at the same time (up to 5) instead of one after another, so it waits for fewer round trips. All `findMany` calls on one database share 4 extra connections for this; a call that finds none free loads its relations one after another, as before. Inside a transaction they always run one at a time.
