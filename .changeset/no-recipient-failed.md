---
"@reddoorla/maintenance": patch
---

A real lead on a site with nobody to email is now recorded as a failed notification, so it raises the same alarm as a send that failed, and the alarm says the site has no Point of Contact. Before, it read "skipped", like spam. A dead-letter replay counts it as `notify_failed` too.
