# 2026-12-26: the digest's badge answers to the last mail

Landed in the PR that closes #1776 and #1778.

**#1776.** P1-78d let the send log raise a badge from standing to NEW or WORSE, but never lower one. The snapshot compares with last night, mailed or not: a line mailed at 3, at 2 on a skipped night, and back at 3 was badged WORSE though the last email had said 3. The snapshot's badge is now dropped where the last mail carried the line at least as bad.

**Tried first and dropped:** the issue's own sketch, taking the badge from `digestChanges` alone. Review ran it and found it hid real news, because the send log did not know what the last mail said. It keeps the highest value ever mailed, so a noisy score is not mailed twice: a Lighthouse score mailed at 60, then at 70, and back at 60 lost its WORSE. It also remembers a line the last mail left out. The log now records each line as last mailed (its count, whether it was critical, and whether Renovate had given up on it), for the badge only; what triggers a send is unchanged. A critical line that dips and returns is still WORSE, because its return is what sends the mail. For the first mail after this ships nothing is recorded yet, so badges read as they did.

**#1778.** An item with no level falls back to its kind's level. No production path gets there today, so it is a test and a mutant only.
