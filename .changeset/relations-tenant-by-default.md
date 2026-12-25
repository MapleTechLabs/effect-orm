---
"@maple-dev/effect-orm": major
---

`findMany` with parent rows of several tenants gives each row only the related rows and `_count` of its own tenant, as it already did for one tenant and as relation filters do. Before, a level whose parent rows carried several tenants matched on the key alone, so ids that two tenants both use mixed their rows. A parent row whose tenant is NULL now has no related rows.

**Breaking:** a relation meant to reach rows of another tenant (a shared owner, a globally unique id) finds none of them any more. Set `crossTenant: true` on that relation: `r.one("users", { from: "authorId", to: "id", crossTenant: true })`. Under `requireTenantScope` that level then runs without `crossTenant: true` on the whole `findMany`. Relations where one of the tables has no `tenantColumn` are unchanged. `crossTenant: false`, which 1.5.0 needed for this, is now the default and can go.
