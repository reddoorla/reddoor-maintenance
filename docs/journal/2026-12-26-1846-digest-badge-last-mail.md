# 2026-12-26: the digest's badge answers to the last mail alone

Landed in the PR that closes #1776 and #1778.

**#1776.** P1-78d let the send log raise a badge from standing to NEW or WORSE, but never lower one. The snapshot compares with last night, mailed or not: a line mailed at 3, at 2 on a skipped night, and back at 3 was badged WORSE though the last email had said 3. When the send log was read, it now decides alone. When it was not, the snapshot's badge stands, as before.

**#1778.** An item with no level falls back to its kind's level. No production path gets there today, so it is a test and a mutant only.
