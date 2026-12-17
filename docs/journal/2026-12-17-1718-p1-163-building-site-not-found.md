# 2026-12-17 — No false "site-not-found" for a report on a `building` site

Landed in reddoorla/reddoor-maintenance (this PR), from the brief `briefs/2026-12-17-p1-163-site-not-found/worker-brief.md` in the workspace. Backlog: P1-163.

On the 12-17 cockpit, Julia Johnson's approved Launch report (`report_01MA0JGV5Z026RR17MMRTX9AZE`, approved 3:27pm PT on 12-16) showed as "NEW (unlinked site) · Approved Launch will fail at send — site-not-found". It was a false alarm. The send ran at 8:07am PT (run 50096467887, success), and its log has `✓ sent: Julia Johnson — Launch — 2026-12-16` and `↳ launched: Julia Johnson flipped to maintained`, with no `Site row not found` line. I re-ran that check myself before editing.

**Why it happened.** Three readers look a report's site up, and they disagree on which rows exist. The send (`sendApprovedReports`) and the digest (`collectAttention`) both resolve against `listSites`, which has every row. The cockpit's `buildCockpitModel` resolved against `websites.filter(isDashboardVisible)`, which drops `building`. The preflight collector reads a miss as "the send will fail", so for this report the cockpit was the only reader that was wrong.

**The fix.** It is one lookup. `collectFleetAttentionItems` already receives the whole roster, as `deadLetterSites`, for dead letters and the url probe. The preflight collector now resolves against a map built from it. On the per-site page that roster is `[site]`, so that page is unchanged. A `building` site's real blocker, such as having no recipients, now shows as a cardless item under the site's own name with a `/s/<slug>` link, instead of "(unlinked site)". That is right, because the send would fail on it.

**Belief corrected.** The brief allowed that the digest might have the same bug. It doesn't: the digest has read the full roster since #646. It now has a test so that stays true.

**Mutations (all red).** (1) With the lookup reverted to the visible map, the cockpit's `building` test and its real-blocker test both go red. (2) With the collector treating every site as found, the existing collector test, the cockpit's dangling-id test and the digest test go red. (3) With the digest's `sitesById` filtered to `maintained`, the digest test goes red, along with 8 existing digest tests whose fixtures carry no status.

**Review.** One Opus round, minors only, so clean. Minor 2 (no test pinned a `building` site's real blocker) was folded in. Minor 1, a hidden row's item landing on a visible card that has the same name, is filed as reddoorla/reddoor-maintenance#2409. A `decision`, settled by the brief's scope: `collectDeliveryFailures` still uses the visible map, so a bounced report on a non-visible site shows in the digest but not on the cockpit.

**Full suite in the container:** 15853 passed and 1 failed. The failure is `t4-plan-task` "runs pnpm on a project whose install is stale", which wants pnpm ≥ 11 in a temp directory, while the container's global pnpm is 10.28. It is environmental and unrelated to this change; CI runs it.

Usage: not readable
