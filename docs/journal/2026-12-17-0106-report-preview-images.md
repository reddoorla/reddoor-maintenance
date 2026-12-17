# 2026-12-17 — Report previews show their images

Landed in reddoorla/reddoor-maintenance#2403, from the brief `briefs/2026-12-16-report-preview-images/worker-brief.md` in the workspace.

The operator asked why a report's preview, opened from the dashboard, shows no images. The cause was the one the cockpit had read. The stored body is the email's HTML, and its images are inline attachments addressed as `cid:` URLs, which a browser can't load. On live data, Julia Johnson's Launch draft (`report_01MA0JGV5Z026RR17MMRTX9AZE`) holds one image, `cid:julia-johnson-header`. Sonder's 12-04 Maintenance report holds fourteen. In Chromium, all 1 and all 14 were broken.

**The belief corrected on contact.** The brief said to reuse the send path's image resolver in the preview endpoint. That works for the check, which is a fixed file. It can't work for the header: the send stamps the report type's headline onto the stored plate and downscales it with sharp, and no dashboard function bundles sharp, deliberately (`report-rerender.ts` sends Refresh preview to Actions for that reason). That was a fork, so I asked it with a decision file first (workspace `decisions/2026-12-16-2337-report-preview-header-source.md`). The options were the plate as stored, with no headline lettering; the exact header stored at render time; or sharp in the dashboard. The operator chose (b), "Exact, stored at render".

**What was built.**

- **New column.** `reports.preview_header` (migration 0068) holds the header exactly as the send attaches it. It is made by one `prepareSentHeader`, shared with the send, and written with the body by the draft, the launch and announce recipes, Refresh preview and the nightly re-date.
- **The endpoint.** It swaps each `cid:` the body holds for a `data:` URI. The header ids are read from the body itself, so renaming a site doesn't lose them. The check is `check.png`, inlined by Vite. In the built bundle, the decoded URI `cmp`s equal to the file.
- **Fallbacks.** A body stored without a header shows the site's plate. Storing a new plate clears the header on unsent reports, because the send renders from the plate in place at send time.
- **`getReportById`.** It no longer uses `selectAll`, which would have hauled both blobs into every approve.

**Measured.**

- **The sent email is unchanged.** `renderReportFromRow` gives the same `{html, attachments, subject}` hash on main and on the branch for all four report types, with real sharp on `plate-clean.png`. Changing the header filename changes the hash, which proves the comparison can see a difference.
- **Browser check.** Two real reports were read from production with main's code, so that 0068 never ran there. They were served through the branch's handler from a scratch database and loaded at 1280, 900 and 390, before round 1 and again before landing: 0 broken images and 0 `cid:` left in all 12 page loads. Previews weigh 0.24 MB to 1.1 MB.
- **Mutations.** 22 named mutations all went red: 13 at first, 6 more after round 1 and 2 after round 2. One more, a send-path change, shows up as a changed hash.

**Review: three rounds, two dirty.**

- **Round 1, three Opus lenses.** All three found that the launch and announce recipes stored no header, so the brief's own example, a Launch draft, would still have shown a plain plate. The decision file I wrote had listed only "draft, Refresh preview, the nightly re-date" as writers, and the PR inherited that gap. The round also found a test gap: hard-coding the draft's header type to Maintenance passed every test, because the e2e plate was 80×40 and the headline stamp is skipped on anything off-canvas, so every report type gave the same bytes. Two minors (stale header after a plate change, header keyed on the current site name) were fixed in the same round.
- **Round 2, three lenses.** One test gap: the Refresh preview and re-date bindings could drop the header unseen.
- **Round 3, fix-scoped.** Clean.
- **Issues filed.** The minors not fixed are #2404 to #2407: no committed golden test of the sent email, the dump's blob check, `cid:` typed as text in commentary, and a sent report's header record and the render/plate race.

**Honest accounting.** The full suite in this container has one failure, `tests/scripts/dropbox.test.ts` "re-executes through HTTPS_PROXY". It fails on main here too (an undici proxy warning on stderr) and passes in CI. Not using the deploy preview for the browser check was deliberate: its sign-in isn't open to a session, and pointing the branch's `openDb` at production would have applied 0068 before review.

Usage: $20.35, 3261/163230 tokens, 57375531/924397 cache, rate limit allowed
