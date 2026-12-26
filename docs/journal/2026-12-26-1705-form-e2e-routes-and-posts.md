# 2026-12-26: the form probe finishes its look before it gives a verdict

Landed in reddoorla/reddoor-maintenance (this PR), closing #1997, #1999, #2000, #2001, #2002, #2005, #1991, #1817, #1818, #1819, #1820, #1948, #1800 and #1803. Part of the workspace brief `briefs/2026-12-26-issue-cleanup/pkg-maint-forms.md`. One PR, because every one of them edits `src/audits/form-e2e.ts`.

**n/a now needs a look that finished.** n/a clears a site's last verdict. A `/contact` answering 503 with a formless home page earned it, so a form that was down read as a site without one. That was wider than #1997, which named only the sitemap routes. Such a night now writes nothing and the workflow names the site and the routes. A 404 or 410 is still an answer, so a stale sitemap entry does not hold a site uncovered.

**Declared routes are loaded, not submitted (#2002).** The issue offered a second submission a night, or a load and a check. This is the load. No site declares a route beside a working `/contact` today.

**A dry run of the click fixes the consent reload (#1800).** The probe answers a gate when an action meets it, and that action was the submit click, so a gate that reloads the page handed the click an empty form. Playwright's `trial` click waits for everything the real one waits for and presses nothing, so the reload now happens before the fields are checked, and the refill that already existed does the rest. A gate that mounts after the dry run can still do it the old way. The form is marked then too, so nothing reaches a client.

**`form.submit()` fires no submit event**, so the marker guard never saw it. The guard now wraps the method as well.

**The unreadable body.** Playwright cannot read a multipart body that holds a file, and any such POST used to count as the form's. It counts now only when the page's form has a file field. An upload beside a form that does have one is still taken for the action. The null body could not be reached through the live runner, whose request interception makes multipart bodies readable, so only the unit test covers this.

**Not fixed, on purpose**: the retry does not see a form the site sends to another host in an encoding that hides the field name. Only the site itself could send that twice.

The live-runner test file grew from 84 cases to 114 and takes about four minutes, most of it in cases that must wait out a timeout.

**What review round 1 changed.** One discovered route that loaded made up for every route the 90 s budget never reached, so a form on an untried route read as n/a: the defect #1997 names, through another door. A routes list cut off by the budget now holds the site uncovered. The dry run could end on the reloaded page before it had parsed, and the form then went out with no second settle, so the page is asked whether it is new and the parse is waited for. A tracking pixel's own form, marked by the guard, no longer stops the retry, and a half-filled form the page saves as it is typed does.

**A test that failed 3 runs in 12, and what hid behind it.** "Names the host a 308 sent the POST to" used a fetch. For a fetch refused by CORS, Chromium leaves the second hop out of its events: 31 of 80 runs, against 0 of 80 for a native form. The test now posts natively. Until then its failures had also counted as kills for two mutants no test caught.

**A check with no test was hiding a gap.** The mutant that removed the host check before the fills survived, because the later check reported the same thing. Once the test watched for typing on the other host, it failed on unmutated code: after a move during the settle, the refill typed the probe's details there. The host is now checked before the refill too.

**Round 2 found the same mistake in the next test.** "A reload that is still parsing is waited for" mounted its gate 300 ms after load. On a slow machine a fill met it instead of the dry run, and the test failed 5 runs of 5 under load. The gate now mounts after the last field is typed. The probe had the same blind spot: a gate already up when the fills start reloaded the page before the probe had noted which document it was in, and a page that hydrates late was then clicked too early, on `main` too. It notes the document before the fills now.

**What counts as the probe's own entry.** The first version looked for the word "monitor" and stopped the retry on a page titled "Monitor Homes". It now looks for the whole name, address, message or phone, the phone in any mask.

Usage: see ledger, session_013FT5PFzJppNh2bguATroLU
