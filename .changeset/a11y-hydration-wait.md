---
"@reddoorla/maintenance": patch
---

The accessibility scan's wait for hydration no longer switches itself off for the whole run when the first page is slow to start. The artifact records how long each route waited, and a wait the page refused is no longer recorded as one that ran out. The summary names any route that may have been scanned before it hydrated; the verdict is unchanged.
