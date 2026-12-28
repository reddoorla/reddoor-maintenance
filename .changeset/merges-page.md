---
"@reddoorla/maintenance": minor
---

The dashboard has a Merges page: every open pull request that waits on the operator, with its CI on its newest commit, and each site whose `staging` is ahead of `main` with no promotion open. It reads GitHub with its own read-only App (`DASHBOARD_READ_APP_ID`, `DASHBOARD_READ_APP_KEY`).
