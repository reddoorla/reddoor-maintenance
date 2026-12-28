# 2026-12-26: eight minors and nits from review rounds, one commit each

Landed on branch `claude/ic-misc` in reddoorla/reddoor-maintenance (not yet pushed), closing #1733, #2320, #2028, #2016, #2375, #2391, #2051 and #1745.

Each issue was checked against the code before it was touched. #1733's line had moved from 277 to 289 in SETUP.md, but the stale name was still there. #2051's fix is the pre-#2050 text plus a marker before each block, which is what prettier's block-level ignore needs. Nothing was pushed: the branch is local.

**#2016, the race in the upload's commit answers.** The handler recorded a commit answer only after its body was read, so a 403 whose body arrived first could be the last word the poll saw. The poll then ended the wait and reported a file FAILED that had committed. The fix keeps a count of answers still being read for each file, and a file is final only when that count is zero. The handler is now `recordCommit`, extracted so a test can resolve each body by hand. The four new tests use fake responses: the issue's input in both orders, a body that never resolves (the deadline still ends the wait, and the verdict uses what was recorded), and an unreadable body (it settles as an empty answer). A fake-page test drives `uploadBatch` itself, and `reading` is now required, so an omitted argument fails rather than defaulting.

**#2391, the leak guard, which had a real gap.** A key written with numeric entities in a page (`key=AIza&#45;…`) matched no pattern in the raw bytes. Its reference decoded to the key, so the asset was stored under the redacted name while check.mjs re-derived the unredacted one from the page. The entity pass lives in `scripts/webflow-capture/redact-entities.mjs`: it decodes the body once, keeps each entity's offsets rather than each character's, and replaces only the raw span of a match. A body with no numeric entity returns at once. The two coverage tests the issue asked for (a key in an excluded URL, and a key in a fetch error's text) were already green, and they are the ones that turn red when their redaction is reverted.

The first version built per-character arrays and ran per pattern. On random bytes it took 6 s for 5 MB and 1.2 GB for a single run, so the review's objection was right. Measured for random bodies, one process at a time, time and peak RSS for the redaction call alone (main is the raw pass that main has; the branch adds the entity pass):

| size  | main           | branch         |
| ----- | -------------- | -------------- |
| 5 MB  | 36 ms, 65 MB   | 62 ms, 76 MB   |
| 20 MB | 102 ms, 96 MB  | 272 ms, 136 MB |
| 60 MB | 215 ms, 177 MB | 644 ms, 297 MB |

An entity without its semicolon (`&#45`) was decoded for one round and cut: `decodeEntities` in `lib.mjs` needs the semicolon, so the page and the asset's name disagreed and a capture that passes on `main` exited 2. Not handled, and left so: `&#45` with no semicolon, named entities (`&lowbar;`, `&hyphen;`) and double-encoded forms (`&amp;#45;`). No real page is known to write a key that way, and gitleaks would not catch them either.

**#2028, a failed master download named no step.** `downloadTo` labels any error from the fetch or the stream as `FAILED download`, with the cause appended; a `StepError` from inside passes through once, so the size-limit message keeps a single label. Messages name the origin and path, never the query, which can hold a credential. A cause with an empty message (an AggregateError) is named by its code.

**#2320, the `--base` refusal.** The `?query`/`#hash` refusal no longer echoes the base, so a token in its query stays out of the output. A test pins the `outside` message to the normalised root, not the raw `--base`.

**#2375, LHCI_VERSION in the built output.** `LHCI_VERSION` is not on `dist/index.js`. The check imports each built `lighthouse-*.js` chunk and requires exactly one to export the constant, then compares its value with the `@lhci/cli` pin in package.json; `lighthouse-fields-*.js` is skipped, and none or several fail by name. Built with `pnpm build` and the smoke run once: green on the fresh build; red when the chunk's package name is changed by hand (`LHCI_VERSION is ''`); red by name when the chunk exports no constant (found 0) and when a probe chunk re-exports it (found 2).

**#1745, the `$app/server` tripwire.** It also catches a dynamic `import("$app/server")`, and a missing shim fails naming the files the adapter ships now. The installed adapter-netlify (7.1.2) still reads `.netlify/server/${file}`, so the test forbids `$app/server` imports under `cockpit/src` while that holds, and passes unconditionally once it does not. No cockpit file imports it today. Two control fixtures check the import detector and the shim detector.
