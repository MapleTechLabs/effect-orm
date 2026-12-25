---
"@maple-dev/effect-orm": patch
---

`paginate` on MySQL and MariaDB seeks to the cursor through the index when the sort key has several columns in one direction. It used a row comparison, `(a, b) < (?, ?)`, for which both databases read every earlier row, so a page got slower the deeper it was. The rows and the cursors are unchanged.
