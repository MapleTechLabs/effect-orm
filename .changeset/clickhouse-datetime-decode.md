---
"@maple-dev/effect-orm": patch
---

ClickHouse `DateTime` and `DateTime64` values decode faster: the format ClickHouse sends is read directly instead of through a regex and `Date.parse`, twice per value. What is accepted and the decoded values are unchanged.
