# 2026-12-26: a lead with nobody to email counts as a failed notification

Landed in reddoorla/reddoor-maintenance (this PR), closing #1626 and #2378. Part of the workspace brief `briefs/2026-12-26-issue-cleanup/pkg-maint-forms.md`.

#1626 asked whether a missing recipient should be its own notify status or a cockpit item. It is neither: it is `failed`. #2459 made `failed` mean "nobody was told", with an alarm at one lead, an acknowledge button and a place on the site page however old the lead is. A new status would have needed each of those again. The one thing that differs is the remedy, so the alarm adds that the site has no Point of Contact when that is so.

**No live site is in this state today**: no maintained site lacks a contact, and every other status sends to the operator. The two `failed` rows from 2026-11-10 are a Resend failure and read as before.

#2378 is a test only: a stored `sites.forms_from` is read with `getSiteBySlug` and reaches the From of both sent emails. The issue calls that function `getWebsiteBySlug`, the name of the ingest dependency it fills.

**One assertion changed**: the test that pinned `skipped` for a site with no contact, which is the defect.

Review added the partly routed site: one route resolves, so the site has an audience, but a lead on any other topic has nobody. The alarm asks whether an unrouted lead reaches anyone, and not whether the site emails someone.

Usage: see ledger, session_013FT5PFzJppNh2bguATroLU
