# 2026-12-24 — The usage ledger priced three models at $0, and said nothing (O04-03, roadmap R4)

`PRICES` in `scripts/model-bakeoff/lib/ledger.mjs` had no card for Fable 5.2, Opus 5.6 or Sonnet 5.6. A transcript row on a model with no card is stored as `unpriced` with `cost_usd` 0, and the weekly report summed the 0. The review counted 41 such rows on 12-22, on two models. By this morning there were 383: 199 Fable 5.2, 126 Opus 5.6 and 58 Sonnet 5.6, which nobody had named because it was two days old.

The page gave the rates (platform.claude.com pricing, read 12-24). Fable 5.2 is not Fable 5.1's price: $8/$40 against $10/$50, so the finding's own estimate, made at 5.1's rate, was high. The better evidence is the server's: Fable 5.2 had 54 `modelUsage` rows with a full cache-write split, each carrying Anthropic's own cost, and the new card reproduces all 54 to within half a cent. Opus 5.6 and Sonnet 5.6 have no server rows yet, so their cards rest on the page alone; the next `mcp` harvest will test them.

The prices were the small half. What hid the gap was that a zero looks like a cheap week, so `report` now says `N rows UNPRICED at $0 (…)` on its first line, the one the Monday pass copies, and lists each model with its rows and requests under the subagent table. `<synthetic>` rows are also `unpriced` but use no tokens, so they are left out; counting them would have printed the warning every week and taught everyone to skip it.

No repricing command was needed. Transcript rows are rebuilt from `messages.jsonl` on every write, so any harvest re-prices them. Run on a scratch copy of the real ledger, the rebuild moved the cost of those 383 rows and no other of 4,232 (every priced transcript row also takes the new price-list date in `cost_basis`, so the diff is far larger than the change), and the past week's Opus share of subagent spend moved from 66% to 30%: the Fable reviews had been invisible.

Usage: not readable (`get_session` returned no usage figures before the session's first turn ended).
