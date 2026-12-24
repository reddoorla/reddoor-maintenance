# 2026-12-24 — The clocks warn before their token expires, and something that needs no token checks they fired (O02-06, roadmap R4)

Both nightly clocks dispatch with one GitHub token, the dashboard's `GH_TOKEN`. On 12-15 it ran out, most likely on its 90th day, and the first sign was GitHub's late fallback cron 7.4 hours after the miss. There are two alarms now, and both email the operator through Resend.

**The expiry check.** After `nightly-clock` dispatches, it asks GitHub for the repo with `GH_TOKEN` and reads the date GitHub puts in the `github-authentication-token-expiration` response header. It logs that date every night and emails every night from 14 days out. An email only on day 14 and day 7 was considered and dropped: one missed night would swallow a warning, and the nightly email stops the day the token is replaced. A check that fails can never fail the clock, because it runs after the dispatch and swallows its own errors.

**The watchdog.** The finding asked for a second function that opens an issue itself. Opening an issue needs a GitHub token, which is the thing being watched, so `clock-watch` emails instead. It also reads the run list with no token: this repo is public, and GitHub refuses a bad token even on a public repo, so sending the clocks' token would have blinded it on exactly the wrong day. A test runs it with that token dead and with it unset, and fails if any request carries a credential. It looks 30 and 90 minutes after each clock. GitHub's limit without a token is per address and Netlify's addresses are shared, so one refused read is only logged; a second is emailed as "could not check", never counted as fired. Both looks share one Resend idempotency key, so a miss is one email.

**What it does not cover.** It runs on Netlify, as the clocks do. If Netlify is down, only GitHub's two fallback crons notice, hours late.

**The token's type is the operator's choice, so it is only two variables.** With `CLOCK_APP_ID` and `CLOCK_APP_KEY` set, the clocks mint a one-hour token from a GitHub App and nothing expires; with neither, they keep using `GH_TOKEN`. A broken App fails the clock and does not fall back, because a quiet fallback would hide it until `GH_TOKEN` ran out too. The cockpit's buttons use `GH_TOKEN` in either case, so its expiry is checked in either case.

**Not confirmed: the date itself.** The token is a secret in Netlify and nothing here reads it out, and a cloud session's proxy swaps the credential on every GitHub request, so the header it sees describes another token. The first night's log line will give the real date. 03-16-2027 is still an inference, from a 90-day token set on 12-16.

Usage: not readable (`get_session` returned no usage figures before the session's first turn ended).
