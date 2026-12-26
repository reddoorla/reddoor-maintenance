# 2026-12-26: the usage ledger takes server assistant events as per-agent rows

On branch `claude/ic-ledger` for reddoorla/reddoor-maintenance#1901 (follow-up to #1900), not yet a PR. Model-bakeoff ledger only; no `src/` change, so no changeset.

Before this, per-agent rows came only from container transcripts, so a cloud session whose container had gone had no agent split. The server's `assistant` events carry `agent_id` and `subagent_type` beside each message, so the split can be kept. `assistantEventRows` already read them correctly from #1900 but nothing called it.

What now happens. `mcp` keeps every assistant message from a harvest's `list_events` pages as one record, with no text, in `usage/events.jsonl`, unioned by message id. The record keeps the server's own `agent_id`, `parent_tool_use_id` and `subagent_type`, unresolved. Two readings of a message merge field by field, the same whichever is read first: the reading with the larger output supplies the usage, since a stream-start count only grows; the non-empty agent fields are kept; the later timestamp wins. A message a transcript also holds is left to the transcript row, whose output is the true count. Event rows are rebuilt from the whole stored file on each write, as transcript rows are, and the owning agent is worked out then, per session. They never enter the cloud total or the residual, and `weeklyReport` counts them in the main-thread and subagent split only.

Resolving at harvest time was the defect this round fixed. A message that arrived before the one naming its agent (same `parent_tool_use_id`, no `agent_id`) was stored under the tool call's ID and never healed, so the rows depended on the order of harvests. Now the rule runs over the whole store, so a later harvest heals it.

An agent's type is the first known `subagent_type` among its events. The old code let an event with no type overwrite a typed one, so a row could read `(unknown)` after a harvest that held the type.

The agent ID is written `agent-<id>` for the server's bare ID, so it joins a transcript row's name. A message with only `parent_tool_use_id` takes the agent that another event with that ID names, else keeps the tool call's ID.

Output on event rows is a floor, as before. The report prints the event share's cost and request count as a lower bound: the first line carries a clause saying so, and the heading and a floor line say so too. It prints no estimate. With no event rows the report text is byte-identical to before, checked by diffing a fixed store's output. The totals line of `report` and `check` now says assistant-event rows are inside the cloud total where there are any.

Tests: `usage-ledger.test.ts` and `usage-report.test.ts` pass in full, including a CLI run of `mcp` over two harvests in either order, which writes the same three files, then `report`, which labels the floor. Eleven mutations each went red: resolve at harvest time, merge keeps stored agent_id, type erased by an untyped event, earlier timestamp wins, line-1 clause removed, session lookup replaced by `{}`, transcript no longer wins, agent prefix dropped, events added to `CLOUD_SOURCES`, smaller output wins, floor label removed.

Assertions changed: the `assistantEventRows` test that pinned agent `a1` now pins `agent-a1`, because the ID format changed (from the earlier commit). The record-keys test gained `parent_tool_use_id`, and the record test now pins the server's raw `agent_id`. The "names each agent" test moved from `eventRecords` to the rows it feeds, since records no longer resolve. The mergeEvents tie test that let the stored reading name the agent is replaced: a tie now takes the non-empty agent and the same answer in either order.
