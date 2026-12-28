---
"@reddoorla/maintenance": patch
---

Report writes no longer land on the wrong state: a preview refresh stores only against the due date it rendered with, a withdrawn report takes no refreshed figures, and a report sent again after a bounce starts its delivery status afresh.
