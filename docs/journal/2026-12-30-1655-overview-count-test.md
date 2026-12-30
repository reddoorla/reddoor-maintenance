# 2026-12-30: the overview test read a figure while it was still counting up

The release PR, reddoorla/reddoor-maintenance#2527, went red on one test out of 18,292: the overview's
"changes shipped" tile read "1212" instead of "12". Nothing in the release caused it. The tile holds the
figure twice for a moment: its own text, and the digits of the count-up, which are emptied when the count
ends. The test read the whole tile, so it saw both until the count finished, and polled for one second.
On a slow runner the count was still running when the second was up.

The test now reads `.ov-num-final`, the figure itself, which never changes during the count. The count-up
has its own tests. The first idea, a longer poll, would only have moved the odds.
