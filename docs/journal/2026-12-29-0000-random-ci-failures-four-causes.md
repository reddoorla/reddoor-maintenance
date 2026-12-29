# 2026-12-28: four causes behind "one test fails at random"

Landed in reddoorla/reddoor-maintenance (this PR), for #2519 and #2520, package 33 of the issue cleanup (P1-168). Tests and the test harness only.

**1. The cockpit's browser tests waited on Adobe and Google.** `cockpit/src/app.html` links stylesheets on `use.typekit.net` and `fonts.googleapis.com`. `page.goto` waits for `load`, `load` waits for them, and no test blocked them. With one of the two hosts held open, `page.goto` fails with CI's exact message after 30,004 ms. This is the "30 s `page.goto` timeout" that P1-161 left unexplained on 12-15, and #2147 saw on 11-19. Which host was slow on 12-28 was not recorded; that it was one of these is inferred. The test browser now gets a dead proxy, so every other host is refused at once.

**2. The row moved on while the runner stalled.** The drag tests hover the ticker to pause it, then press link 1 where it is. With 6 s of stall before the hover, link 1 was at -310 to 75 px and the window started at 90, so the press landed on `BODY`: "a drag started on the window at 1280px: expected false to be true". The 12-26 failure is the same message at 768px. P1-161 had listed this one as unexplained too. That the runner stalled on 12-26 is inferred: no log times the step. Eleven places now pause the row and put it back at its start before they look for link 1. Review found two more, the tests with a synthetic pen, whose hover pauses nothing: a 6 s stall failed both. They hold the row by its playback rate until the press is done. A second review found one more: the touch tap on link 2 or 3 read the link's place and then tapped, and half a second of stall between the two put the tap beside the link. It now pauses the row first, and steps the row on until the link is in the window instead of waiting for the lap to bring it.

**3. Any process on vite's port could answer for it.** The negative control asked "does this port answer 200", which any process can say yes to. The failed run took 337 ms in all. Here one vite takes about 220 ms to come up, and a second needs about 200 more, so the second "up" came too early to be vite. That another process gave it is inferred. With a server put on the port on purpose, the old test reads "up" in 3 to 15 ms and the fixed one passes. "Up" now also needs that server's own printed URL, and the port comes from below the range the system hands out. Which process held the port on 12-28 is not known.

**4. The time-travel clock ran slow.** Vitest's fake `Date` with `shouldAdvanceTime` moves 20 ms per interval that fires, so a busy process loses time: 40 ms in 3 s on an idle machine. `findFormPath` allows a navigation timer 50 ms against the clock. Under load the old shim failed "one route that loaded does not make up for the routes the budget cut off" 5 times of 5 with the alarm's message; the new one passed 5 of 5. The shim is now the real clock plus a fixed shift. So the alarm was about the shim, not about a test that depends on today, and the product code was right.

**`migrate-processes` needed nothing.** All four failures (12-24 twice, 12-26 twice) ran on heads without #2501, which fixed the marker that never committed. None since, and 48 rounds here were clean.

**Beliefs corrected on contact.**

- I first took vite's second "up" for its lock check misreading the boot time in `/proc/stat`. The 337 ms ruled that out.
- I thought a web font arriving mid-gesture moved link 1. It does not: font files hold up `load` as well, so they add a third host to cause 1.
- `--host-resolver-rules` keeps a browser offline only where nothing sets a proxy. In a cloud container it did nothing. A dead `--proxy-server` works in both.

**The first full run at +90 days caught a flake of this PR's own.** 18,186 tests passed and one failed: the shim's own test compared `new Date().getTime()` with a second `Date.now()` and got 1 ms less. Two reads differ about 67 times in a million here. The old clock stood still between ticks, which hid it. The instance is now held between two readings.

**A gap closed on the way.** With the old shim, a test that called `vi.useRealTimers()` dropped back to today and the weekly run could not see it. Now it gets the shifted clock back.

Usage: see ledger, session_013FT5PCBPTZCZDWuJg6fjwE
