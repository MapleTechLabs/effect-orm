---
"@maple-dev/effect-orm": patch
---

Text compared with an expression is bound on a dialect that binds values: `PG.lower($.email).eq("a@x")` is `lower(…) = $1`. It was written into the statement, so it showed in `db.query.text` on spans and in logs, and each value made another statement to plan.
