---
"@maple-dev/effect-orm": minor
---

Relations take `crossTenant`. With `crossTenant: false`, `findMany` always gives each row the related rows and `_count` of its own tenant. Without it, a level whose parent rows carry several tenants still matches on the key alone, so ids that two tenants both use mix their rows; `findMany` now logs a warning, once per relation, when it loads such rows. `crossTenant: true` says that it is meant, and lets the level run under `requireTenantScope`. The next major version makes `false` the default.

`findMany` also refuses to load a relation from a whole number past 2^53, such as an `int8` id read through `PG.int8`. JavaScript rounds it, so the related rows could be another row's. The whole `findMany` then fails; before, the relation came back wrong, empty or right by luck. A key in a float column is exact and still works. `paginate` now takes several bigint keys.
