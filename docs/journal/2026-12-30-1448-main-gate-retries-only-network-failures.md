# 2026-12-30 — main-gate stops retrying what cannot get better

Landed as a PR for #1897 item 1, #2369 and one comment. Issue cleanup package 30.

`main-gate` read a GitHub call again for 40 seconds whenever `gh` failed with no HTTP status. That was meant for a dropped connection. A broken `--jq` and a missing sign-in have no status either, so both cost 40 seconds and were then reported as "no HTTP status after 4 tries", which reads as a network fault. Now a failure with no status is read again only when `gh`'s words are a network failure's.

**The words were read off gh 2.89.0, not guessed**, by pointing it at a closed port, a listener that hangs up, an unknown host, two broken jq programs and no token. That is how the trap showed: a jq program that does not parse also prints "unexpected EOF", at the end of its caret line. So the pattern is anchored to the start of a line, and a test pins it.

**Review round 1 found the miss that mattered.** With `--jq`, `gh` parses the body before it reports the status, so a 502 page in HTML, or an empty one, prints a JSON parse error and no status. The first version failed those at once, which undid part of #1624. The reviewer showed it with the real `gh` against a local server. Both wordings are retried now.

**The cost of the choice:** a network failure in words the pattern does not know now fails at once instead of after 40 seconds. The gate fails closed either way, and a re-run clears it.

#2501 had already added the missing tests of #1897 item 2. One of them pinned the old jq behaviour on purpose; it is replaced by its opposite.

**CI caught what two reviews and I missed.** The nightly actions-gate audit pins the template's git blob, and I ran only the gate's own tests. Moving the pin alone would have turned the nightly red for all 16 staging repos until each one's promotion merged, some of which wait on a person. So the audit now knows two reviewed templates, this one and the one before it: a repo still on the old one is a note, and any other text is a gap as before. This is the first template change since the pin was added in #2346.

The template reaches a site only by that site's own PR, so #1897 stays open until the staging repos have it.

For #2369 the operator accepted on 12-26 that a direct push to `main` with blank privacy details only warns. The privacy gate's header (`src/content-check/privacy.ts`) and the staging runbook now say it relies on a protected `main`.
