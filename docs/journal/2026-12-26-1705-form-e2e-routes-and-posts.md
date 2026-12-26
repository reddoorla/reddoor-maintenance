# 2026-12-26: the form probe finishes its look before it gives a verdict

Landed in reddoorla/reddoor-maintenance (this PR), closing #1997, #1999, #2000, #2001, #2002, #2005, #1991, #1817, #1818, #1819, #1820, #1948, #1800 and #1803. Part of the workspace brief `briefs/2026-12-26-issue-cleanup/pkg-maint-forms.md`. One PR, because every one of them edits `src/audits/form-e2e.ts`.

**n/a now needs a look that finished.** n/a clears a site's last verdict. A `/contact` answering 503 with a formless home page earned it, so a form that was down read as a site without one. That was wider than #1997, which named only the sitemap routes. Such a night now writes nothing and the workflow names the site and the routes. A 404 or 410 is still an answer, so a stale sitemap entry does not hold a site uncovered.

**Declared routes are loaded, not submitted (#2002).** The issue offered a second submission a night, or a load and a check. This is the load. No site declares a route beside a working `/contact` today.

**A dry run of the click fixes the consent reload (#1800).** The probe answers a gate when an action meets it, and that action was the submit click, so a gate that reloads the page handed the click an empty form. Playwright's `trial` click waits for everything the real one waits for and presses nothing, so the reload now happens before the fields are checked, and the refill that already existed does the rest. A gate that mounts after the dry run can still do it the old way. The form is marked then too, so nothing reaches a client.

**`form.submit()` fires no submit event**, so the marker guard never saw it. The guard now wraps the method as well.

**The unreadable body.** Playwright cannot read a multipart body that holds a file, and any such POST used to count as the form's. It counts now only when the page's form has a file field. An upload beside a form that does have one is still taken for the action.

**Not fixed, on purpose**: the retry does not see a form the site sends to another host in an encoding that hides the field name. Only the site itself could send that twice.

The live-runner test file grew from 84 cases to 108 and takes about four minutes, most of it in cases that must wait out a timeout.

Usage: see ledger, session_013FT5PFzJppNh2bguATroLU
