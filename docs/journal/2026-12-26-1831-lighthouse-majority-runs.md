# 2026-12-26 Lighthouse: majority of runs, checkedAt, lhci range (#1662, #1924, #2282, #2376)

A category present on one run of three was averaged over that one run and read as a real score. The audit now keeps a category only when more than half the runs carry it, so a flaky run cannot throw away two good ones, and a category one run carries is left out and counted missing. Scheduled drafts and announce already refuse a missing score, so a site in that state now waits for a good audit instead of reporting one run's number.

The review found the cost of that: `launch` turned a missing category into 0 and drafted the launch email with it. That was already so when every run lacked it; one run of three would have made it common. It now stops there. The rule counts the runs that finished: when two of three crash outright, the one that is left still stands.
The lhci pin check now refuses a range that is not a caret, since the installed copy can only satisfy the caret form and any other pin would send every run to npx quietly.

The checkedAt tests (#1924) and the spawn-equals-lhciInvocation tests (#2282) pin behaviour the code already had, on both the checkout and deployed paths. Their mutants show the tests can fail, but the live lhci runs were not exercised here. Not covered: a checkout run where the spawn itself fails with a port retry.
