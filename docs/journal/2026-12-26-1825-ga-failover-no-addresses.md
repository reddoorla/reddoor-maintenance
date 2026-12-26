# 2026-12-26: the analytics failover warning no longer prints addresses

Landed in the PR that closes #2096.

`withSubjectFailover` named every failed account, and the one that worked, by address. This repo's Actions logs are public, and GitHub masks only the whole `GA_SUBJECT` value, so each address in the list was readable. The warning now says `subject 1 of 2`: the runbook's reader can map that to the list, and nobody else can.

The error text beside it was a second way out. Google's messages, and our own "no property is visible to <address>", can quote the account, so the text goes through the same mask the traffic block already used. That mask is now one shared function.

Review found the third: when every account fails, the original error comes back to the draft, whose two "skipped" lines printed it as it came. They mask it now too.

Not covered: logs already written still hold the addresses. Deleting a run's logs is the operator's call.

The merged branch's review found one more place: a refused URL Inspection stored Google's message as it came in the report's evidence, and the send log prints that note. It is masked now. Notes stored earlier stay as they are until the preview is refreshed.
