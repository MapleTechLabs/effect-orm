---
"@maple-dev/effect-orm": patch
---

On D1, `findMany`, `findById` and `findAllBy` send up to 1,000 text or whole-number keys in one statement, as a JSON array read with `json_each`. D1 binds at most 100 values, so they sent one statement per 99 or 100 keys, one after another. The rows are unchanged, and so is every statement with 100 keys or fewer.
