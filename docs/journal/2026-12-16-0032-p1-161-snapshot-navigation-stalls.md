# 2026-12-15 — P1-161: the snapshot-navigation flakes were runner stalls hitting wall-clock windows; five tests stall-proofed

Landed as reddoorla/reddoor-maintenance#2394 (the overview motion tests) and #2397 (the ticker drags, with this entry). It covers parts 1 and 2 of P1-161 (reddoorla/reddoor-maintenance#2223). Part 1's finding and the operator's pick are in the workspace's `decisions/2026-12-15-2111-p1-161-snapshot-navigation-runner-stalls.md`.

**Part 1: the cause.** `tests/cockpit/snapshot-navigation.test.ts` failed 24 of 511 `ci` and `release` runs since 11-20, a different browser test almost every time. Part 1 showed each failing test's verdict rode a wall-clock window that a runner stall of about a second breaks. It reproduced the count-up with a 900 ms pause before sampling, and the bottom-edge drag with a 1.5 s hold before the drop. A `SIGSTOP` injector on the browser processes brought CI's messages back. CPU load, 4× and 6× throttle and four full local runs never did. Draft #2389's telemetry ran 22 copies on calm runners, all green, which is also why 20 green CI reruns could not gate a fix. The source of the stalls on GitHub's runners is still not found. The operator chose to stall-proof the tests in place (option 1) on 12-15 at about 1:50pm PT.

**The motion tests (#2394).** Three overview tests: the count-up, the fail-safe over a running count, and the `MAX_MOTION_MS` list. They depended on the 900 ms count, on `countUp`'s 2 s `FAILSAFE_MS` skip, and on the intro's 2 s `setTimeout` that drops `data-intro`. CI's messages for them matched exactly. 11-21 and 11-26 gave "the bars animate: expected 0 to be greater than 0": the timer had already removed every intro animation. 12-07 and 12-08 timed out in `waitForFunction` waiting for a count that had ended. They now run on Playwright's clock, paused before the page loads (`page.clock.pauseAt`). I read Playwright 1.65.2's clock source first. Under it, `performance.now()` is the fake tick count, rAF is a fake timer on a 16 ms grid whose callback gets the fake tick, and nothing moves until the test calls `runFor`. Under a 2.5 s pause after `motionReady`, the original failed 5 of 5 with CI's three messages and the fix passed 5 of 5. With the app's script held 2.5 s, the original failed the count-up and fail-safe tests 3 of 3 and the fix passed 5 of 5. Under random stalls the original failed 3 of 12 loops, the fix 0 of 12 (twice: before and after review).

**Beliefs corrected on contact, motion.**

- My first count-up sampler was an `addInitScript` rAF loop, as the brief suggested. It runs before the count's own frame at each tick, so its first counting frame shows empty digits, which already counts as "below the model's". The mutation "the count jumps straight to the final string" stayed green. Reading after each stepped frame fixed it.
- The first `MAX_MOTION_MS` mutation, `ov-spark-dot` at 5 s, stayed green: the seeded overview has no sparkline dots, so neither the old test nor the new can see that rule.
- Round 1 found that `install` then `pauseAt` lets the real time between the two calls into the page's clock. `pauseAt` alone starts the page at exactly 0 (probed).

**The ticker drags (#2397).** Both drag helpers rest the pointer at the viewport's bottom edge, where Chromium auto-scrolls. `holdScroll` sets `overflow: hidden` on `<html>` for the length of the gesture and checks that the layout did not move and the page did not scroll. For the bottom-edge test, the original failed a 1.5 s hold 6 of 6 with CI's message, and the guard passed 5 of 5.

**Defects, named.**

- My first guard also set `scrollbar-gutter: stable`. Headless Chromium here has no classic scrollbar, so the gutter reserved 15 px that was never there. At 390px the window narrowed from 358 to 343 px and dropped from y 866 to 888, the press missed it, and "a drag started on the window at 390px: false" failed 4 of 4.
- My width check compared `clientWidth`, which the gutter does not change, so the check passed. The instrument was wrong before the guard was. It now compares the window's box and `scrollWidth`.
- That "a drag started: false" is the message of two 12-14 CI failures part 1 could not explain. I found no link: CI sets no gutter.

**A contradiction left standing.** Part 1 reported that the 1.5 s hold failed both drag tests. Here it never failed "a drag dropped inside the window, then the mouse moved out…": 0 of 6 runs. In 60 more held drags (a hold then a move to the same point, and a hold then a 1 px move), its page never scrolled at all. Random stalls did fail it once in 10 loops, at 768px in the one-move variant, against 0 of 10 with the guard. So its failure under stalls is real, but I could not show it is auto-scroll. The guard stays on that helper too: same gesture, same edge, no layout change, and its "did not scroll" check would name a scroll if one happened. Reviving the question would take a drag-event log from a failing stalled run.

**Mutations.** All went red except one, which found a gap: `dragToBottomEdgeAndLeave` checks "the drop is inside" at a fixed point, not where the drop was made. A drop 1 px below the window stays green. That predates this work and is filed as reddoorla/reddoor-maintenance#2396, since fixing it changes an assertion.

**Left unexplained (#2223 closes on these notes):**

- the two "a drag started on the window: false" failures and the "1 px move is a pointermove alone: []" one;
- the 30 s `page.goto` timeout on "How this works fits a 390px-wide screen";
- "at 1x a normal load … the count runs", which shares the 2 s skip window and stays on the real clock, since it is what still pins `FAILSAFE_MS`.

**Review.** Both PRs closed review in one clean round: three Opus lenses each (correctness, test strength, maintainability), minors and nits only, all folded in. The two folds that changed behaviour were `pauseAt` alone for #2394 and the post-release layout check for #2397. The ticker review also made me reword the cause, which the first draft of the comment and the PR body claimed for both helpers, though it was shown for only one.

Usage (part 1, its whole session, from the usage ledger at 1:52pm PT): $11.47, 292/107,292 tokens, 34,327,134/306,930 cache, rate limit allowed
Usage (part 2, this session, from the usage ledger's transcript rows at 4:30pm PT, before #2397 landed): $17.30, 317/157,207 tokens, 29,976,208/1,282,009 cache, rate limit allowed
