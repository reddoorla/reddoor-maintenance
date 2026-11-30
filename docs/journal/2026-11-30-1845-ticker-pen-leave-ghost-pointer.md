# 2026-11-30 — the ticker's pen-leave test raced a pointer it never moved

Landed in the PR from `claude/p1-133-ticker-escape-race` (Backlog: P1-133), after [reddoorla/reddoor-maintenance#2309](https://github.com/reddoorla/reddoor-maintenance/issues/2309). A worker session started from the 11-30 cockpit card.

**Unblocked first.** Release run 46110690508 (the [reddoorla/reddoor-maintenance#2235](https://github.com/reddoorla/reddoor-maintenance/pull/2235) push) failed 1 test of 15,428. Re-running the failed job (attempt 2) went green at 10:20am PT. The release PR [reddoorla/reddoor-maintenance#2299](https://github.com/reddoorla/reddoor-maintenance/pull/2299) refreshed the same minute. A dispatched release-health run (46484268328) closed #2309 at 10:26am PT. Merging #2299 is still the operator's.

**The failing test.** "a pen resting on link 1, a right press, Escape, then the pen leaving the window stands the row still…". Both red release runs failed the same `expect.poll` (line 4274 on `main`, "Matcher did not succeed in time"): 45720983240 on 11-25 at 390px, and 46110690508 on 11-28 at 1280px.

**What races.** The pen's hover and leave are synthetic `PointerEvent`s, but its right press is a real CDP pen press at link 1. That press moves Chromium's own pointer onto link 1, and the synthetic leave never moves it back. Logged in the page across 6 runs, the window then got trusted `pointerout`, `pointerover` and `pointerenter` events with `pointerType: "mouse"`, 31 to 75 ms after the synthetic leave. Those are Chromium re-hovering its stale point after a layout. `onFinePointer` reads them, correctly, as a pointer over the ticker. `onLeave` re-checks only once, on its next frame, which landed 2 to 14 ms after the leave in those runs. If a re-hover lands before that frame, `recheck` sees `finePointerOver` and returns. Nothing calls it again, so `data-still` never comes and the 1.6 s poll fails. Under CI load the frame comes later, so the window for this grows.

**Belief corrected.** I first suspected the 1000 ms touch-and-pen press window (`lastRelease` with its 1050 ms re-check timer). The page log shows `contextmenu` arriving before `pointerup` (Linux Chromium fires it on press). `onAbandon` clears `pressing`, the release is never counted, and that timer never starts. The single test took about 1.4 s per width because of page setup, not because it waited for a timer.

**Could not reproduce by load alone.** The original test passed 40 of 40 idle, 60 of 60 with eight busy loops on 4 cores, and 4 of 4 with the whole ticker block under six busy loops. The race is shown with a forced event instead. Right after the synthetic leave, one trusted CDP pen `mouseMoved` at the real pointer's resting point (what a re-hover delivers) gives the CI message word for word on the original: "the row stands still once the pen has left at 1280px: expected false to be true".

**The fix, in the test only.** The real pointer leaves the window, through a CDP pen move to a point outside it, after the press and before Escape. At that moment link 1's focus came from a press, so it is not `:focus-visible`, and `recheck` cannot stand the row still. The synthetic pen then rests again, so the synthetic leave is still the one event that stands the row still. Its trusted re-hovers now land outside the window. A new precondition pins that: two frames after Escape, the resting pen still keeps the row moving. The component is unchanged: a pointer that really rests over the ticker should keep it moving.

**Mutations** (each run on the single test):

| #   | Mutation                                                                          | Result                                                                                                                                                               |
| --- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | A forced re-hover at the real pointer after the synthetic leave: original test    | red, the CI message                                                                                                                                                  |
| M1  | The same forced re-hover (at the pointer's new resting point): fixed test         | green, though this shows only that the forced event now lands outside the window; the evidence that the race is gone under load is the 60-of-60 loop and the CI runs |
| M2  | `onLeave` schedules no re-check (the row keeps moving after Escape and the leave) | red, "stands still once the pen has left"                                                                                                                            |
| M3  | `onLeave` clears the flag only for a mouse (pen leaves ignored)                   | red, the same                                                                                                                                                        |
| M4  | `recheck` ignores a resting pointer                                               | red, the new "the resting pen keeps the row moving after Escape"                                                                                                     |

After the fix: 60 of 60 under eight busy loops, the whole file 159 of 159, and repeated full-suite CI runs on the PR (in the PR body).

Usage: see the workspace pointer entry.
