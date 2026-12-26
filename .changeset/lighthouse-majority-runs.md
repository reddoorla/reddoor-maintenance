---
"@reddoorla/maintenance": patch
---

A Lighthouse category now counts toward the stored score only when more than half of the finished runs measured it, so one run of three no longer stands in for the site, and the audit names what it dropped. `launch` stops when a category was not measured instead of storing it as 0. A pinned @lhci/cli range that is not a caret range (`^X.Y.Z`) now fails the audit with a clear error, instead of sending every run to npx without a word.
