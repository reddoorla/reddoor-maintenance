---
"@reddoorla/maintenance": patch
---

The dependency audit asks the registry a second time before it gives up on a capped package, and prints `DEPS_CAP_UNREAD <site> <package>` when both tries fail.
