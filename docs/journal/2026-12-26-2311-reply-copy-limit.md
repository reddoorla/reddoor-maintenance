# 2026-12-26: A Prismic that hangs no longer loses a contact message (hedloc#88)

A site asks Prismic for the confirmation email's wording before it sends the visitor's message to us. `resolveReplyCopy` swallowed Prismic's errors but had no limit on a call that never answers, so the site's function could time out with the message recorded nowhere. Each read now gets 2 seconds, then the message goes out with the default wording. An RSVP form makes two reads, so it waits 4 seconds at worst.

**The limit is per read, not for the whole lookup.** An event that hangs then still leaves the site's own wording in the email, as an event that fails always has.

**A limit alone would have made something else worse.** Prismic's client shares one in-flight request per URL and signal across the process. Before, the hung function was killed and took that request with it. With only a limit, the function lives on, and every later read of the same address, page loads included, waits on the dead request. So each read also carries an abort signal, in the shape the client's own methods take. The sites' adapters drop that argument today: a version bump saves the message, and passing the argument on (`reply-copy.ts`, two lines) saves the page loads after it. The review measured the rest of that gap on the real client: after one hang, the next submission also waited 2 s and lost its wording, and a 429 with no `retry-after` was retried without a pause for as long as it lasted (1,253 requests in the 2 s, on localhost). With the argument passed on, both stop at the limit.

**A false start.** The first red run never ended: the tests read a constant that did not exist yet, and a fake clock told to advance by `NaN` loops. With the constant in place and no limit, three tests failed for the right reason. They failed by timing out, which `mutate.mjs` rightly refuses to count, so the tests now ask for an answer within the limit and fail on that.

**Where it is needed.** 21 site repos carry `reply-copy.ts`, all with the same lookup. The list is in the workspace's `briefs/2026-12-26-issue-cleanup/pkg-fleet-rollups.md`. GitHub's code search found only five of them, so the list comes from reading every repo's `main` and `staging`.

Usage: see ledger, session_013FT5PFQzMXSQNJ3hqSWp1o
