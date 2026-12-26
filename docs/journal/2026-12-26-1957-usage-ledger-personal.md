# 2026-12-26 — The usage ledger reads session tags, and prices the models it could not

Two leftovers of the ledger's first issues, on top of #2489.

**Side projects (reddoorla/reddoor-workspace#4).** The shape was settled on 2026-11-03: a separate home base whose sessions tag themselves `personal`. The ledger harvested those sessions but never read a tag, so personal spend sat inside Reddoor's. `sessions.csv` now has a `tags` column, and `report` splits the cloud total under the model table. A stored session gets its tags at the next harvest that lists it, even when its `updated_at` has not moved, because tagging may not move it. A tag taken off later stays: an empty reading never blanks a stored field here, and a reading cannot be told from one that left tags out. Laptop sessions have neither tags nor a cloud cost, so they are in neither part.

**Prices (reddoorla/reddoor-workspace#2).** `claude-opus-5`, `claude-opus-4-5-20251101`, `claude-sonnet-5` and `claude-haiku-4-5-20251001` have cards, read from the pricing page on 2026-12-26. Without the first, 30,671 of that issue's 41,942 requests cost nothing. The tests that used `claude-opus-5` as a model with no price now use `claude-opus-0`. The other half of that issue, measuring 30 days of the laptop's transcripts again, needs the laptop.
