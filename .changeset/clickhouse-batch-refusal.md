---
"@maple-dev/effect-orm": patch
---

`Db.batch` on ClickHouse fails with `TransactionUnsupported` and sends nothing on Effect 4.2 too, as it does on earlier versions. Effect 4.2 gave every SQL client a `batch` method, which was taken for D1's atomic one, so the statements ran one by one and a failure left the earlier writes in place.
