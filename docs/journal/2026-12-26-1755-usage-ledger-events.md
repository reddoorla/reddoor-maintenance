# 2026-12-26: the usage ledger takes server assistant events as per-agent rows

On branch `claude/ic-ledger` for reddoorla/reddoor-maintenance#1901 (follow-up to #1900), not yet a PR. Model-bakeoff ledger only; no `src/` change, so no changeset.

Before this, per-agent rows came only from container transcripts, so a cloud session whose container had gone had no agent split. The server's `assistant` events carry `agent_id` and `subagent_type` beside each message, so the split can be kept. `assistantEventRows` already read them correctly from #1900 but nothing called it.

What now happens. `mcp` keeps every assistant message from a harvest's `list_events` pages as one record, with no text, in `usage/events.jsonl`, unioned by message id. Where two readings of a message differ, the larger output wins, because a stream-start count only grows. A message a transcript also holds is left to the transcript row, whose output is the true count. Event rows are rebuilt from the stored events on each write, as transcript rows are. They never enter the cloud total or the residual, and `weeklyReport` counts them in the main-thread and subagent split only.

The agent ID is now written `agent-<id>` for the server's bare ID, so it joins a transcript row's name. A message with only `parent_tool_use_id` takes the agent that another event with that ID names, else keeps the tool call's ID.

Output on event rows is a floor, as before. The report prints the event share's cost and request count as a lower bound and says so in the heading. It prints no estimate. With no event rows the report text is byte-identical to before, checked by diffing a fixed store's output.

Tests: `usage-ledger.test.ts` 81 of 81 and `usage-report.test.ts` 31 of 31, including a CLI run of `mcp` over two harvests in either order, which writes the same three files, then `report`, which labels the floor. Five mutations each went red: transcript no longer wins, agent prefix dropped, events added to `CLOUD_SOURCES`, smaller output wins, floor label removed.

One existing assertion changed: the `assistantEventRows` test that pinned agent `a1` now pins `agent-a1`, because the ID format changed.
