---
"@reddoorla/maintenance": minor
---

The dashboard emails the operator before its GitHub token expires, and again if a nightly clock starts no run. The clocks can dispatch with a GitHub App (`CLOCK_APP_ID`, `CLOCK_APP_KEY`) instead of `GH_TOKEN`.
