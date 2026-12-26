# 2026-12-26: eight minors and nits from review rounds, one commit each

Landed on branch `claude/ic-misc` in reddoorla/reddoor-maintenance (not yet pushed), closing #1733, #2320, #2028, #2016, #2375, #2391, #2051 and #1745.

Each issue was checked against the code before it was touched. #1733's line had moved from 277 to 289 in SETUP.md, but the stale name was still there. #2051's fix is the pre-#2050 text plus a marker before each block, which is what prettier's block-level ignore needs. Nothing was pushed: the branch is local.

**#2016, the race in the upload's commit answers.** The handler recorded a commit answer only after its body was read, so a 403 whose body arrived first could be the last word the poll saw. The poll then ended the wait and reported a file FAILED that had committed. The fix keeps a count of answers still being read for each file, and a file is final only when that count is zero. The handler is now `recordCommit`, extracted so a test can resolve each body by hand. The four new tests use fake responses: the issue's input in both orders, a body that never resolves (the deadline still ends the wait, and the verdict uses what was recorded), and an unreadable body (it settles as an empty answer).

**#2391, the leak guard, which had a real gap.** A key written with numeric entities in a page (`key=AIza&#45;…`) matched no pattern in the raw bytes. Its reference decoded to the key, so the asset was stored under the redacted name while check.mjs re-derived the unredacted one from the page. `capture.mjs` now also matches each pattern on the decoded text and replaces only the raw span of the match. Without it the capture exits 2 with a missing asset. The two coverage tests the issue asked for (a key in an excluded URL, and a key in a fetch error's text) were already green, and they are the ones that turn red when their redaction is reverted.

**#2028, a failed master download named no step.** `downloadTo` now labels any error from the fetch or the stream as `FAILED download`, with the cause appended. A `StepError` from inside passes through once, so the size-limit message keeps a single label.

**#2320, the `--base` refusal.** The `?query`/`#hash` refusal no longer echoes the base, so a token in its query stays out of the output. A test pins the `outside` message to the normalised root, not the raw `--base`.

**#2375, LHCI_VERSION in the built output.** `LHCI_VERSION` is not on `dist/index.js`, so the check finds the built `lighthouse-*.js` chunk by name and compares its value with the `@lhci/cli` pin in package.json. Built with `pnpm build` and run once: green on the fresh build, and red (`LHCI_VERSION is ''`) when the chunk's package name is changed by hand.

**#1745, the `$app/server` tripwire.** The installed adapter-netlify (7.1.2) still reads `.netlify/server/${file}`, so the test forbids `$app/server` imports under `cockpit/src` while that holds, and passes unconditionally once it does not. No cockpit file imports it today. Two control fixtures check the import detector and the shim detector.
