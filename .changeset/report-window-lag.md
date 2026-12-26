---
"@reddoorla/maintenance": minor
---

A report's 30-day windows, for analytics and leads, end the day before yesterday instead of yesterday, because Google Analytics can take a day or two to finish counting one. The dashboard's lead panel and its `/submissions` links still end yesterday. A traffic read that times out no longer goes on trying further accounts and properties.
