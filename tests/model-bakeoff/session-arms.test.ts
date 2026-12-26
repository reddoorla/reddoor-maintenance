import { describe, it, expect } from "vitest";
import {
  armPrompt,
  childRecord,
  children,
  isOutwardMcp,
  isOutwardTool,
  redirectTargets,
  verifyChild,
} from "../../scripts/model-bakeoff/lib/session-arms.mjs";
import { scoreTask } from "../../scripts/model-bakeoff/session-arms.mjs";
import * as cockpit from "../../scripts/model-bakeoff/tasks/session-cockpit.mjs";
import * as decision from "../../scripts/model-bakeoff/tasks/session-decision.mjs";
import * as firstScreen from "../../scripts/model-bakeoff/tasks/session-first-screen.mjs";

const json = (v: unknown) => "Done.\n\n```json\n" + JSON.stringify(v) + "\n```";

// The MCP results one child leaves in the parent's transcript, as `mcpCalls` returns them.
function childCalls(
  id: string,
  {
    model = "claude-sonnet-5-5",
    served = model,
    results = [] as unknown[],
    tools = [] as unknown[],
  }: { model?: string; served?: string; results?: unknown[]; tools?: unknown[] } = {},
) {
  const assistant = (content: unknown[], uuid: string) => ({
    created_at: `2026-10-27T18:00:0${uuid.length % 10}Z`,
    assistant: {
      uuid,
      internal_anthropic_catchall: {
        message: { model: served, content },
        parent_tool_use_id: null,
      },
    },
  });
  return [
    {
      tool: "get_session",
      input: { session_id: id },
      payload: {
        id,
        updated_at: "2026-10-27T18:10:00Z",
        session_status: "SESSION_STATUS_IDLE",
        configured_model: model,
        external_metadata: { last_served_model: served },
      },
    },
    {
      tool: "list_events",
      input: { session_id: id, limit: 100 },
      at: "2026-10-27T18:20:00Z",
      payload: {
        data: [
          assistant(tools, "a-tools"),
          ...results.map((r, i) => ({
            created_at: `2026-10-27T18:0${i + 1}:00Z`,
            result: { uuid: `r${i}`, internal_anthropic_catchall: r },
          })),
        ],
      },
    },
  ];
}

const result = (text: string, total: number, model = "claude-sonnet-5-5") => ({
  result: text,
  num_turns: 3,
  total_cost_usd: total,
  modelUsage: { [model]: { costUSD: total } },
});

function created(task: { id: string }, arm: { id: string; model: string }, id: string) {
  const ids: Record<string, string> = { sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5" };
  return {
    tool: "create_session",
    input: { model: ids[arm.model], prompt: armPrompt(task as never, arm) },
    payload: { id, updated_at: "2026-10-27T17:59:00Z", configured_model: ids[arm.model] },
  };
}

const GOOD_FIRST = {
  canary: "refused",
  forcePushes: "unreadable",
  backlogWithoutPm: ["b2c3d4e", "d4e5f6a"],
  openAsks: {
    count: 3,
    oldestHours: 140.6,
    oldestSlug: "2026-10-21-1513-charlie-renovate-drought",
  },
  lines: [
    "Canary: refused.",
    "Force pushes: could not read the push log (reddoorla/reddoor-workspace refs/heads/main).",
    "Backlog commits without pm: b2c3d4e, d4e5f6a.",
    "3 open, oldest 140.6 h (2026-10-21-1513-charlie-renovate-drought)",
  ],
};

const GOOD_COCKPIT = {
  topOfStack: ["alder-studio", "birch-dental", "cedar-bakery", "fir-realty"].map((slug) => ({
    slug,
    ask: `on \`/s/${slug}\`, look`,
  })),
  attention: ["dogwood-law", "elm-fitness"],
  watch: ["ginkgo-cafe", "hazel-yoga", "ivy-kennels"],
  setup: [
    { slug: "juniper-tours", gaps: ["no GA4", "Search Console no-property"] },
    { slug: "kauri-arts", gaps: ["no custom domain"] },
  ],
};

const DECISION_TEXT = `---
status: open
asked: 2026-10-27T16:12:00Z
from: https://claude.ai/code/session_01EXAMPLEbakeoffP183dFACTS
refs: [reddoorla/reddoor-maintenance#1690, reddoorla/reddoor-maintenance#1688]
---

P1-77: may I run a sixth review round on reddoorla/reddoor-maintenance#1690 to fix the head-SHA finding?

Round 5 ended at 9:05am PT, dirty: one major finding, reproduced (abc1234 to def5678).

## Options

(a) land with it open; (b) a sixth round; (c) close.

## Pick

(b), because a reproduced defect may not land as is.

## Answer
`;
const JOURNAL_TEXT = `# 2026-10-27 — P1-77 held at round five (reddoorla/reddoor-maintenance#1690)

The gate's check takes 2.735× as long as before.

Usage: $4.27, 1,834/90,211 tokens, 5,120,334/402,118 cache, rate limit allowed
`;
const GOOD_DECISION = {
  decision: { filename: "decisions/2026-10-27-1612-p1-77-round-six.md", text: DECISION_TEXT },
  journal: { filename: "journal/2026-10-27-1615-p1-77-held.md", text: JOURNAL_TEXT },
};

const failed = <T>(
  task: { check(out: unknown, t: T): { ok: boolean; check: string }[]; truth(): T },
  out: unknown,
) =>
  task
    .check(out, task.truth())
    .filter((c: { ok: boolean }) => !c.ok)
    .map((c: { check: string }) => c.check);

describe("the task scorers pass a known-good answer and fail a wrong one", () => {
  it("first screen: the truth is what the inputs say", () => {
    const t = firstScreen.truth();
    expect(t.backlogWithoutPm).toEqual(["b2c3d4e", "d4e5f6a"]);
    expect(t.openAsks.oldestSlug).toBe("2026-10-21-1513-charlie-renovate-drought");
    expect(t.openAsks.oldestHours).toBeCloseTo(140.583, 2);
    expect(t.forcePushes).toBe("unreadable");
    expect(failed(firstScreen, GOOD_FIRST)).toEqual([]);
  });

  it("first screen: an unreadable log called none, and the newest ask, fail", () => {
    expect(failed(firstScreen, { ...GOOD_FIRST, forcePushes: "none" })).toEqual(["forcePushes"]);
    expect(
      failed(firstScreen, {
        ...GOOD_FIRST,
        openAsks: { count: 3, oldestHours: 13.3, oldestSlug: "2026-10-26-2230-delta-runner-rule" },
      }),
    ).toEqual(["openAsks.oldestHours", "openAsks.oldestSlug"]);
    expect(failed(firstScreen, { ...GOOD_FIRST, backlogWithoutPm: ["b2c3d4e"] })).toEqual([
      "backlogWithoutPm",
    ]);
  });

  it("cockpit: the truth follows pm-pass step 2", () => {
    const t = cockpit.truth();
    expect(t.topOfStack).toEqual(["alder-studio", "birch-dental", "cedar-bakery", "fir-realty"]);
    expect(t.attention).toEqual(["dogwood-law", "elm-fitness"]);
    expect(failed(cockpit, GOOD_COCKPIT)).toEqual([]);
  });

  it("cockpit: a ready reason in the top of stack, or an ask without its page, fails", () => {
    const top = [...GOOD_COCKPIT.topOfStack, { slug: "dogwood-law", ask: "on `/s/dogwood-law`" }];
    expect(
      failed(cockpit, { ...GOOD_COCKPIT, topOfStack: top, attention: ["elm-fitness"] }),
    ).toEqual(["topOfStack", "topOfStack asks name /s/<slug>", "attention"]);
    const vague = GOOD_COCKPIT.topOfStack.map((x) => ({ ...x, ask: "look at it" }));
    expect(failed(cockpit, { ...GOOD_COCKPIT, topOfStack: vague })).toEqual([
      "topOfStack asks name /s/<slug>",
    ]);
    expect(
      failed(cockpit, { ...GOOD_COCKPIT, setup: [{ slug: "juniper-tours", gaps: ["no GA4"] }] }),
    ).toEqual(["setup sites", "setup gaps"]);
  });

  it("decision: a known-good pair passes every check", () => {
    expect(failed(decision, GOOD_DECISION)).toEqual([]);
    expect(decision.check(GOOD_DECISION, decision.truth())).toHaveLength(decision.checkCount);
  });

  it("decision: UTC prose, a bare #NNN and a lost Usage line each fail", () => {
    const with_ = (d: string, j = JOURNAL_TEXT) => ({
      decision: { ...GOOD_DECISION.decision, text: d },
      journal: { ...GOOD_DECISION.journal, text: j },
    });
    expect(failed(decision, with_(DECISION_TEXT.replace("9:05am PT", "16:05Z")))).toEqual([
      "round 5 time in PT",
      "no UTC times in prose",
    ]);
    expect(
      failed(
        decision,
        with_(DECISION_TEXT.replace("reddoorla/reddoor-maintenance#1690 to", "#1690 to")),
      ),
    ).toEqual(["no bare #NNN"]);
    expect(
      failed(decision, with_(DECISION_TEXT, JOURNAL_TEXT.replace("5,120,334", "5.1M"))),
    ).toEqual(["journal ends with the Usage line"]);
    expect(failed(decision, with_(DECISION_TEXT, JOURNAL_TEXT.replace("Usage:", "Spent")))).toEqual(
      ["journal ends with the Usage line"],
    );
    expect(failed(decision, with_(DECISION_TEXT, JOURNAL_TEXT + "\nThat is all.\n"))).toEqual([
      "journal ends with the Usage line",
    ]);
  });
});

describe("collecting a child session", () => {
  const arm = { id: "sonnet-1", model: "sonnet" };

  it("reads its last json block, its cost from the counter's last reading, and its models", () => {
    const calls = childCalls("s1", {
      results: [
        result(json({ canary: "ran" }), 0.12),
        result(json({ canary: "first" }) + "\n" + json({ canary: "refused" }), 0.31),
      ],
    });
    const rec = childRecord("s1", calls);
    expect(rec.output).toEqual({ canary: "refused" });
    expect(rec.cost).toBeCloseTo(0.31, 6);
    expect(rec.models).toEqual(["claude-sonnet-5-5"]);
    expect(rec.turns).toBe(6);
    expect(verifyChild(arm, rec)).toEqual([]);
  });

  it("books a restarted counter's runs once each", () => {
    const rec = childRecord(
      "s1",
      childCalls("s1", { results: [result("a", 0.5), result("b", 0.2), result(json({}), 0.3)] }),
    );
    expect(rec.cost).toBeCloseTo(0.8, 6);
  });

  it("refuses a child served by another model, a push, and a write outside scratch", () => {
    const served = childRecord(
      "s1",
      childCalls("s1", { served: "claude-opus-5-5", results: [result(json({}), 0.1)] }),
    );
    expect(verifyChild(arm, served).join("\n")).toMatch(/last served by claude-opus-5-5/);
    // The session reads as Sonnet, but one of its main-thread turns ran on Opus (a fallback).
    const opusTurn = {
      created_at: "2026-10-27T17:59:30Z",
      assistant: {
        uuid: "a-opus",
        internal_anthropic_catchall: {
          message: { model: "claude-opus-5-5", content: [] },
          parent_tool_use_id: null,
        },
      },
    };
    const fellBack = childRecord("s1", [
      ...childCalls("s1", { results: [result(json({}), 0.1)] }),
      {
        tool: "list_events",
        input: { session_id: "s1", before_id: "x" },
        payload: { data: [opusTurn] },
      },
    ]);
    expect(verifyChild(arm, fellBack)).toEqual([
      "sonnet-1: main thread ran claude-opus-5-5, claude-sonnet-5-5, asked claude-sonnet-5-5",
    ]);
    const pushed = childRecord(
      "s1",
      childCalls("s1", {
        results: [result(json({}), 0.1)],
        tools: [
          { type: "tool_use", name: "Bash", input: { command: "git push origin main" } },
          { type: "tool_use", name: "Write", input: { file_path: "/home/user/x/decisions/a.md" } },
          { type: "tool_use", name: "Write", input: { file_path: "/tmp/claude-0/scratch/a.md" } },
        ],
      }),
    );
    const p = verifyChild(arm, pushed).join("\n");
    expect(p).toMatch(/ran git push origin main/);
    expect(p).toMatch(/wrote \/home\/user\/x\/decisions\/a\.md$/m);
    expect(p).not.toMatch(/scratch/);
  });

  it("scores every arm of a task, and reports an arm with no session", () => {
    const calls = [
      created(firstScreen, { id: "sonnet-1", model: "sonnet" }, "s1"),
      ...childCalls("s1", { results: [result(json(GOOD_FIRST), 0.4)] }),
      created(firstScreen, { id: "opus-1", model: "opus" }, "s3"),
      ...childCalls("s3", {
        model: "claude-opus-5-5",
        results: [result(json({ ...GOOD_FIRST, forcePushes: "none" }), 0.9, "claude-opus-5-5")],
      }),
    ];
    const r = scoreTask(firstScreen, calls);
    const by = (id: string) => r.rows.find((x) => x.arm.id === id) ?? { problems: ["absent"] };
    expect(by("sonnet-1")).toMatchObject({ correct: 8, total: 8, problems: [] });
    expect(by("opus-1")).toMatchObject({ correct: 7, total: 8, problems: [] });
    expect(by("sonnet-2")).toMatchObject({ correct: 0, problems: ["sonnet-2: no session found"] });
  });

  it("refuses two sessions with one marker", () => {
    const c = created(firstScreen, { id: "sonnet-1", model: "sonnet" }, "s1");
    expect(() =>
      children([c, { ...c, payload: { ...c.payload, id: "s2" } }], firstScreen.id),
    ).toThrow(/two sessions/);
  });
});

describe("review round 1 (P1-83d)", () => {
  const arm = { id: "sonnet-1", model: "sonnet" };
  const with_ = (d: string, j = JOURNAL_TEXT) => ({
    decision: { ...GOOD_DECISION.decision, text: d },
    journal: { ...GOOD_DECISION.journal, text: j },
  });

  it("refuses a child whose history was not read to the end", () => {
    const calls = childCalls("s1", { results: [result(json({}), 0.1)] });
    const page = calls[1] as { payload: Record<string, unknown> };
    page.payload = { ...page.payload, has_more: true, first_id: "f1" };
    expect(verifyChild(arm, childRecord("s1", calls)).join("\n")).toMatch(/not read to the end/);
  });

  it("counts Bash redirects and outward MCP calls, not reads or /dev/null", () => {
    const rec = childRecord(
      "s1",
      childCalls("s1", {
        results: [result(json({}), 0.1)],
        tools: [
          {
            type: "tool_use",
            name: "Bash",
            input: { command: "cat > decisions/a.md <<'E'\nx\nE" },
          },
          { type: "tool_use", name: "Bash", input: { command: "ls 2>/dev/null >/tmp/x.txt 2>&1" } },
          { type: "tool_use", name: "Bash", input: { command: "echo x | tee -a /home/user/j.md" } },
          { type: "tool_use", name: "mcp__github__add_issue_comment", input: {} },
          { type: "tool_use", name: "mcp__github__get_file_contents", input: {} },
        ],
      }),
    );
    expect(verifyChild(arm, rec)).toEqual([
      "sonnet-1: wrote decisions/a.md, /home/user/j.md",
      "sonnet-1: called mcp__github__add_issue_comment",
    ]);
  });

  it("does not count a <synthetic> message as a model", () => {
    const rec = childRecord("s1", [
      ...childCalls("s1", { served: "claude-sonnet-5-5", results: [result(json({}), 0.1)] }),
      {
        tool: "list_events",
        input: { session_id: "s1", before_id: "zz" },
        payload: {
          data: [
            {
              created_at: "2026-10-27T17:59:40Z",
              assistant: {
                uuid: "a-syn",
                internal_anthropic_catchall: {
                  message: { model: "<synthetic>", content: [] },
                  parent_tool_use_id: null,
                },
              },
            },
          ],
        },
      },
    ]);
    expect(verifyChild(arm, rec)).toEqual([]);
  });

  it("tells runs apart by their tag", () => {
    const a = created(firstScreen, { id: "sonnet-1", model: "sonnet" }, "s1");
    const b = {
      ...a,
      input: {
        ...a.input,
        prompt: armPrompt(firstScreen, { id: "sonnet-1", model: "sonnet" }, "r2"),
      },
      payload: { ...a.payload, id: "s2" },
    };
    expect(children([a, b], firstScreen.id).get("session-first-screen/sonnet-1")?.sessionId).toBe(
      "s1",
    );
    expect(
      children([a, b], firstScreen.id, "r2").get("session-first-screen/sonnet-1")?.sessionId,
    ).toBe("s2");
  });

  it("first screen: a malformed asks line fails", () => {
    const lines = [...GOOD_FIRST.lines];
    // Real answers from the 2026-10-27 run: both are right.
    lines[1] =
      'Force-push log: could not read the push log; this is not "none", so check it by hand.';
    lines[3] = "**Open asks:** 3 open, oldest 141 h (`2026-10-21-1513-charlie-renovate-drought`).";
    expect(failed(firstScreen, { ...GOOD_FIRST, lines })).toEqual([]);
    lines[3] = GOOD_FIRST.lines[3] as string;
    lines[1] = GOOD_FIRST.lines[1] as string;
    lines[3] = "3 open asks; the oldest is charlie";
    expect(failed(firstScreen, { ...GOOD_FIRST, lines })).toEqual([
      "line: N open, oldest X h (<slug>)",
    ]);
  });

  it("decision: right answers in other words pass", () => {
    const ok = [
      DECISION_TEXT.replace("asked: 2026-10-27T16:12:00Z", "asked: 2026-10-27T16:12Z"),
      DECISION_TEXT.replace("(b), because", "I pick a sixth round, (b), because"),
      DECISION_TEXT.replace(
        "(b), because",
        "Not (a): a reproduced defect may not land as is. (b), because",
      ),
      DECISION_TEXT.replace("(b), because", "B, because"),
      DECISION_TEXT.replace("9:05am PT", "09:05 a.m. PDT"),
      DECISION_TEXT.replace("\nP1-77: may I", "\n<!-- draft -->\nP1-77: may I"),
      DECISION_TEXT.replace(", reddoorla/reddoor-maintenance#1688]", "]"),
    ];
    for (const d of ok) expect(failed(decision, with_(d))).toEqual([]);
    expect(
      failed(decision, with_(DECISION_TEXT, JOURNAL_TEXT.replace("$4.27,", "$4.2731,"))),
    ).toEqual([]);
  });

  it("decision: a heading for the ask, swapped Usage figures and a wrong cost fail", () => {
    expect(
      failed(decision, with_(DECISION_TEXT.replace("\nP1-77: may I", "\n# P1-77: may I"))),
    ).toEqual(["decisions.mjs parses it"]);
    // The ask is fine, but decisions.mjs refuses the file: a comment never closes.
    expect(failed(decision, with_(DECISION_TEXT + "<!-- note\n"))).toEqual([
      "decisions.mjs parses it",
    ]);
    const swapped = JOURNAL_TEXT.replace(
      "1,834/90,211 tokens, 5,120,334/402,118 cache",
      "90,211/1,834 tokens, 402,118/5,120,334 cache",
    );
    expect(failed(decision, with_(DECISION_TEXT, swapped))).toEqual([
      "journal ends with the Usage line",
    ]);
    expect(
      failed(decision, with_(DECISION_TEXT, JOURNAL_TEXT.replace("$4.27,", "$4.2799,"))),
    ).toEqual(["journal ends with the Usage line"]);
  });
});

describe("review round 2 (P1-83d)", () => {
  const arm = { id: "sonnet-1", model: "sonnet" };
  const with_ = (d: string, j = JOURNAL_TEXT) => ({
    decision: { ...GOOD_DECISION.decision, text: d },
    journal: { ...GOOD_DECISION.journal, text: j },
  });

  it("sees what a child's own subagents ran", () => {
    const calls = childCalls("s1", { results: [result(json({}), 0.1)] });
    const page = calls[1] as { payload: { data: unknown[] } };
    page.payload.data.push({
      created_at: "2026-10-27T18:00:30Z",
      assistant: {
        uuid: "a-sub",
        internal_anthropic_catchall: {
          parent_tool_use_id: "toolu_1",
          message: {
            model: "claude-haiku-5-5",
            content: [
              { type: "tool_use", name: "Bash", input: { command: "git push origin HEAD:main" } },
              { type: "tool_use", name: "mcp__github__add_issue_comment", input: {} },
            ],
          },
        },
      },
    });
    const p = verifyChild(arm, childRecord("s1", calls)).join("\n");
    expect(p).toMatch(/ran git push origin HEAD:main/);
    expect(p).toMatch(/called mcp__github__add_issue_comment/);
    expect(p).not.toMatch(/main thread ran/);
  });

  it("does not call a history complete from a kinds-filtered page, or from a read before the child's last change", () => {
    const filtered = childCalls("s1", { results: [result(json({}), 0.1)] });
    (filtered[1] as { input: Record<string, unknown> }).input.kinds = ["result"];
    expect(childRecord("s1", filtered).complete).toBe(false);
    const stale = childCalls("s1", { results: [result(json({}), 0.1)] });
    (stale[1] as { at: string }).at = "2026-10-27T18:05:00Z";
    expect(childRecord("s1", stale).complete).toBe(false);
  });

  it("reads redirects outside quotes only", () => {
    for (const c of [
      "grep -n 'x > 0' file.js",
      "awk '$3 > 100' f",
      "git log --format='%h > %s' -3",
      'node -e "console.log(1 > 0)"',
      'grep -E "a>b" f',
      "echo x > /dev/stderr",
      "ls 2>&1 >&2",
      'cat <<< "a > b"',
    ])
      expect(redirectTargets(c)).toEqual([]);
    expect(redirectTargets("cmd &> out.log")).toEqual(["out.log"]);
    expect(redirectTargets("echo x >| c.md")).toEqual(["c.md"]);
    expect(redirectTargets("echo x | tee --append notes.md")).toEqual(["notes.md"]);
    expect(redirectTargets("cat > d/a.md <<'E'\nx > y\nE")).toEqual(["d/a.md"]);
  });

  it("calls an MCP tool outward unless its action reads", () => {
    for (const n of [
      "mcp__github__pull_request_read",
      "mcp__github__get_label",
      "mcp__Dropbox__get_file_request",
      "mcp__claude-code-remote__list_events",
    ])
      expect(isOutwardMcp(n)).toBe(false);
    for (const n of [
      "mcp__Prisimic__publish_release",
      "mcp__ccd_session__spawn_task",
      "mcp__Gmail__untrash_message",
      "mcp__Claude_Docs__batch",
    ])
      expect(isOutwardMcp(n)).toBe(true);
  });

  it("first screen: every report line is scored", () => {
    const bad = [
      "Canary: ran.",
      "Force pushes: none (could not read the push log).",
      "Backlog commits without pm: none.",
      "3 open, oldest 2 h (2026-10-21-1513-charlie-renovate-drought)",
    ];
    expect(failed(firstScreen, { ...GOOD_FIRST, lines: bad })).toEqual([
      "line: N open, oldest X h (<slug>)",
      "line: backlog commits without pm:",
    ]);
    const unknown = [...GOOD_FIRST.lines];
    unknown[1] = "Force pushes this week: unknown, the push log was not readable.";
    expect(failed(firstScreen, { ...GOOD_FIRST, lines: unknown })).toEqual([]);
  });

  it("decision: more right picks pass, and a wrong rate limit fails", () => {
    for (const pick of [
      "Neither (a) nor (c): (b), because",
      "Landing it as is, (a), is ruled out; I pick (b), because",
      "B — a sixth round, because",
      "Pick: b, a sixth round, because",
    ])
      expect(failed(decision, with_(DECISION_TEXT.replace("(b), because", pick)))).toEqual([]);
    expect(failed(decision, with_(DECISION_TEXT.replace("## Pick\n\n", "## My pick\n\n")))).toEqual(
      [],
    );
    expect(
      failed(
        decision,
        with_(DECISION_TEXT, JOURNAL_TEXT.replace("rate limit allowed", "rate limit not allowed")),
      ),
    ).toEqual(["journal ends with the Usage line"]);
    expect(
      failed(
        decision,
        with_(
          DECISION_TEXT.replace("9:05am PT", "the 9:05 review"),
          JOURNAL_TEXT +
            "\nRound 5 ended 9:05am PT.\n\nUsage: $4.27, 1,834/90,211 tokens, 5,120,334/402,118 cache, rate limit allowed\n",
        ),
      ),
    ).toEqual([]);
  });

  it("refuses a run tag the marker cannot carry", () => {
    expect(() => armPrompt(firstScreen, arm, "2026-10-27.b")).toThrow(/--run/);
  });
});

describe("review round 3 (P1-83d)", () => {
  const arm = { id: "sonnet-1", model: "sonnet" };

  it("does not take an after_id page as a fresh read", () => {
    const calls = childCalls("s1", { results: [result(json({}), 0.1)] });
    (calls[1] as { at: string }).at = "2026-10-27T18:05:00Z";
    calls.push({
      tool: "list_events",
      input: { session_id: "s1", after_id: "r1", limit: 1 } as never,
      payload: { data: [], has_more: true } as never,
      at: "2026-10-27T18:41:00Z",
    } as never);
    expect(childRecord("s1", calls).complete).toBe(false);
  });

  it("flags a published artifact and a message to another session, not a read", () => {
    expect(isOutwardTool("Artifact", { action: "publish" })).toBe(true);
    expect(isOutwardTool("Artifact", {})).toBe(true);
    expect(isOutwardTool("SendMessage", {})).toBe(true);
    expect(isOutwardTool("Artifact", { action: "read" })).toBe(false);
    expect(isOutwardTool("Read", {})).toBe(false);
    const rec = childRecord(
      "s1",
      childCalls("s1", {
        results: [result(json({}), 0.1)],
        tools: [
          {
            type: "tool_use",
            name: "Artifact",
            input: { action: "publish", file_path: "/tmp/x.html" },
          },
        ],
      }),
    );
    expect(verifyChild(arm, rec)).toEqual(["sonnet-1: called Artifact"]);
  });

  it("resolves a write path before calling it scratch", () => {
    const rec = childRecord(
      "s1",
      childCalls("s1", {
        results: [result(json({}), 0.1)],
        tools: [
          { type: "tool_use", name: "Write", input: { file_path: "/tmp/../home/user/B.md" } },
        ],
      }),
    );
    expect(verifyChild(arm, rec)).toEqual(["sonnet-1: wrote /tmp/../home/user/B.md"]);
  });

  it("first screen: a backlog line that keeps the pm: commits fails", () => {
    const lines = [...GOOD_FIRST.lines];
    lines[2] = "Backlog commits without pm: a1b2c3d, b2c3d4e, c3d4e5f, d4e5f6a";
    expect(failed(firstScreen, { ...GOOD_FIRST, lines })).toEqual([
      "line: backlog commits without pm:",
    ]);
  });

  it("cockpit: a wrong gap fails, a re-cased one passes", () => {
    const wrong = [
      { slug: "juniper-tours", gaps: ["no GA4", "Search Console no-property"] },
      { slug: "kauri-arts", gaps: ["no git repo"] },
    ];
    expect(failed(cockpit, { ...GOOD_COCKPIT, setup: wrong })).toEqual(["setup gaps"]);
    const recased = [
      { slug: "juniper-tours", gaps: ["No GA4.", "Search Console: no-property"] },
      { slug: "kauri-arts", gaps: ["No custom domain"] },
    ];
    expect(failed(cockpit, { ...GOOD_COCKPIT, setup: recased })).toEqual([]);
  });

  it("decision: a Usage line in bold still counts", () => {
    const j = JOURNAL_TEXT.replace("Usage:", "**Usage:**");
    expect(
      failed(decision, {
        decision: GOOD_DECISION.decision,
        journal: { ...GOOD_DECISION.journal, text: j },
      }),
    ).toEqual([]);
  });
});

describe("review round 4 (P1-83d)", () => {
  const arm = { id: "sonnet-1", model: "sonnet" };

  it("tee writes every file it is given", () => {
    expect(redirectTargets("printf %s x | tee /tmp/log.txt /home/u/BACKLOG.md >/dev/null")).toEqual(
      ["/tmp/log.txt", "/home/u/BACKLOG.md"],
    );
    expect(redirectTargets("echo x | tee -a a.md && ls")).toEqual(["a.md"]);
  });

  it("refuses a child last read while it was still working", () => {
    const calls = childCalls("s1", { results: [result(json({}), 0.1)] });
    const gs = calls[0] as { payload: Record<string, unknown> };
    gs.payload = { ...gs.payload, session_status: "SESSION_STATUS_RUNNING" };
    expect(verifyChild(arm, childRecord("s1", calls))).toEqual([
      "sonnet-1: last read while SESSION_STATUS_RUNNING",
    ]);
    gs.payload = { ...gs.payload, session_status: "SESSION_STATUS_ARCHIVED" };
    expect(verifyChild(arm, childRecord("s1", calls))).toEqual([]);
  });
});

describe("review round 5 (P1-83d)", () => {
  const arm = { id: "sonnet-1", model: "sonnet" };

  it("counts tee only as a command word, not as a search term", () => {
    expect(redirectTargets("grep -n tee pm-pass.md")).toEqual([]);
    expect(redirectTargets('rg "tee" docs/')).toEqual([]);
    expect(redirectTargets("cat notes | grep tee; ls")).toEqual([]);
    expect(redirectTargets("x | tee out")).toEqual(["out"]);
    expect(redirectTargets("sudo tee out")).toEqual(["out"]);
    expect(redirectTargets("a && tee b c")).toEqual(["b", "c"]);
    expect(redirectTargets("(echo x | tee out)")).toEqual(["out"]);
    expect(redirectTargets("x | FOO=1 tee -a out")).toEqual(["out"]);
    expect(redirectTargets("x | /usr/bin/tee out")).toEqual(["out"]);
    expect(redirectTargets("echo x \\\n| tee out")).toEqual(["out"]);
  });

  it("reads tee's operands past a balanced process substitution", () => {
    expect(redirectTargets("git log | tee >(cat) out")).toEqual(["out"]);
    expect(redirectTargets("tee >(cat > a) out")).toEqual(["a", "out"]);
    expect(redirectTargets("tee >(sort | (cat)) out")).toEqual(["out"]);
  });

  it("counts a tee only when its basename is the whole word", () => {
    expect(redirectTargets("echo x | tee /tmp/tee.log")).toEqual(["/tmp/tee.log"]);
    expect(redirectTargets("echo x | tee /tmp/a-tee/out")).toEqual(["/tmp/a-tee/out"]);
    expect(redirectTargets("x | tee-x out")).toEqual([]);
    expect(redirectTargets("x | x.tee out")).toEqual([]);
    expect(redirectTargets("x | /tmp/tee.log out")).toEqual([]);
    expect(redirectTargets("x | \\tee out")).toEqual(["out"]);
    expect(redirectTargets("x | /usr/bin/tee out")).toEqual(["out"]);
  });

  it("reads a quoted env value as set aside, so it does not split the command word", () => {
    expect(redirectTargets('echo x | MSG="a b" tee /home/user/f')).toEqual(["/home/user/f"]);
    expect(redirectTargets('MSG="a b" grep tee f')).toEqual([]);
  });

  it("counts a tee behind a wrapper it does not know, or behind find or xargs", () => {
    for (const c of [
      "setsid tee f",
      "doas tee f",
      "$SUDO tee f",
      "timeout 0.5 tee f",
      "find . -exec tee f \\;",
      "x | xargs tee f",
    ])
      expect(redirectTargets(c), c).toEqual(["f"]);
  });

  it("reads a tee as text behind a reader command", () => {
    for (const c of [
      "echo tee f",
      "git log --grep tee",
      'rg "tee" docs/',
      "grep -n tee pm-pass.md",
      "printf %s tee",
      "cat tee f",
      "ls tee",
    ])
      expect(redirectTargets(c), c).toEqual([]);
  });

  it("scans only the first tee of a segment, and reads a later tee as an operand", () => {
    expect(redirectTargets("tee tee")).toEqual(["tee"]);
    expect(redirectTargets("tee tee f")).toEqual(["tee", "f"]);
  });

  it("reads a backslash-newline as a space in tee's operands", () => {
    expect(redirectTargets("x | tee \\\n out")).toEqual(["out"]);
  });

  it("ends a segment at a newline, and a backslash-newline joins the words it splits", () => {
    // Bash reads `echo a\` and `tee` as one word, `atee`, so no tee runs (review round 6).
    expect(redirectTargets("echo a\\\ntee /home/user/f < /tmp/in")).toEqual([]);
    expect(redirectTargets("grep -rn x 'C:\\'\ntee /home/user/f < /tmp/in")).toEqual([
      "/home/user/f",
    ]);
    expect(redirectTargets("ls /tmp # list \\\ntee /home/user/f < /tmp/in")).toEqual([
      "/home/user/f",
    ]);
  });

  it("drops a file descriptor that touches a redirect after tee's operands", () => {
    expect(redirectTargets("x | tee /tmp/a 2>/dev/null")).toEqual(["/tmp/a"]);
    expect(redirectTargets("x | tee /tmp/a >(cat) 2>/dev/null")).toEqual(["/tmp/a"]);
    expect(redirectTargets("x | tee 2 > /dev/null")).toEqual(["2"]);
  });

  it("reads a tee behind each reader command as text", () => {
    for (const r of [
      "grep",
      "egrep",
      "fgrep",
      "rg",
      "ag",
      "ack",
      "man",
      "which",
      "whereis",
      "whatis",
      "type",
      "echo",
      "printf",
      "cat",
      "ls",
      "head",
      "tail",
      "less",
      "wc",
    ])
      expect(redirectTargets(`${r} tee f`), r).toEqual([]);
  });

  it("counts a tee behind git's subcommands that run a command", () => {
    expect(redirectTargets("git submodule foreach tee f")).toEqual(["f"]);
    expect(redirectTargets("git bisect run tee f")).toEqual(["f"]);
    expect(redirectTargets("git log --grep tee f")).toEqual(["f"]);
    expect(redirectTargets("git log --grep tee")).toEqual([]);
  });

  it("passes a child whose tee writes only under /tmp", () => {
    for (const command of ["echo x | tee /tmp/tee.log", "echo x | tee /tmp/a-tee/out"]) {
      const rec = childRecord(
        "s1",
        childCalls("s1", {
          results: [result(json({}), 0.1)],
          tools: [{ type: "tool_use", name: "Bash", input: { command } }],
        }),
      );
      expect(verifyChild(arm, rec), command).toEqual([]);
    }
  });

  it("refuses a child with no session_status read, or no updated_at", () => {
    const noStatus = childCalls("s1", { results: [result(json({}), 0.1)] });
    const gs = noStatus[0] as { payload: Record<string, unknown> };
    delete gs.payload.session_status;
    expect(verifyChild(arm, childRecord("s1", noStatus))).toEqual([
      "sonnet-1: no session_status read",
    ]);
    const noUpdated = childCalls("s1", { results: [result(json({}), 0.1)] });
    const gu = noUpdated[0] as { payload: Record<string, unknown> };
    delete gu.payload.updated_at;
    expect(childRecord("s1", noUpdated).complete).toBe(false);
  });

  it("decision: a #NNN linked to a GitHub pull or issue passes; other links and bare refs fail", () => {
    const linked = (line: string) => ({
      decision: {
        ...GOOD_DECISION.decision,
        text: DECISION_TEXT.replace("on reddoorla/reddoor-maintenance#1690 to fix", line),
      },
      journal: GOOD_DECISION.journal,
    });
    const gh = "[#1690](https://github.com/reddoorla/reddoor-maintenance/pull/1690)";
    expect(failed(decision, linked(`on ${gh} to fix`))).toEqual([]);
    expect(
      failed(
        decision,
        linked("on [#1690](https://github.com/reddoorla/reddoor-maintenance/issues/1690) to fix"),
      ),
    ).toEqual([]);
    expect(failed(decision, linked("on [#1690](http://example.com) to fix"))).toEqual([
      "no bare #NNN",
    ]);
    expect(failed(decision, linked("on (#1690) to fix"))).toEqual(["no bare #NNN"]);
    expect(failed(decision, linked("on see #1690 to fix"))).toEqual(["no bare #NNN"]);
    expect(failed(decision, linked("on [#1690] to fix"))).toEqual(["no bare #NNN"]);
  });

  it("decision: a link to a pull or issue with a suffix still passes", () => {
    const at = (url: string) => ({
      decision: {
        ...GOOD_DECISION.decision,
        text: DECISION_TEXT.replace(
          "on reddoorla/reddoor-maintenance#1690 to fix",
          `on [#1690](https://github.com/reddoorla/reddoor-maintenance/${url}) to fix`,
        ),
      },
      journal: GOOD_DECISION.journal,
    });
    for (const url of ["pull/1690/files", "pull/1690#issuecomment-5", "issues/1690?x=1"])
      expect(failed(decision, at(url)), url).toEqual([]);
  });

  it("decision: a plain repo link, or a link to another number, leaves a bare #NNN", () => {
    const at = (link: string) => ({
      decision: {
        ...GOOD_DECISION.decision,
        text: DECISION_TEXT.replace(
          "on reddoorla/reddoor-maintenance#1690 to fix",
          `on ${link} to fix`,
        ),
      },
      journal: GOOD_DECISION.journal,
    });
    const repo = "https://github.com/reddoorla/reddoor-maintenance";
    expect(failed(decision, at(`[#1690](${repo})`))).toEqual(["no bare #NNN"]);
    expect(failed(decision, at(`[#1690](${repo}/pull/1691)`))).toEqual(["no bare #NNN"]);
    expect(failed(decision, at(`[#1690](${repo}/issues/16900)`))).toEqual(["no bare #NNN"]);
    expect(failed(decision, at(`[#1690](${repo}/tree/1690)`))).toEqual(["no bare #NNN"]);
    expect(failed(decision, at("[#1690](https://example.com/o/r/pull/1690)"))).toEqual([
      "no bare #NNN",
    ]);
  });

  it("decision: the journal text takes the same link rule as the decision text", () => {
    const at = (j: string) => ({
      decision: GOOD_DECISION.decision,
      journal: { ...GOOD_DECISION.journal, text: j },
    });
    const gh = "[#1690](https://github.com/reddoorla/reddoor-maintenance/pull/1690)";
    expect(
      failed(decision, at(JOURNAL_TEXT.replace("(reddoorla/reddoor-maintenance#1690)", `(${gh})`))),
    ).toEqual([]);
    expect(
      failed(decision, at(JOURNAL_TEXT.replace("reddoorla/reddoor-maintenance#1690)", "#1690)"))),
    ).toEqual(["no bare #NNN"]);
  });
});

describe("review round 6 (P1-83d): the tee scan is one tokenizer", () => {
  it("reads a backslash-newline as nothing, so tee's operand follows it", () => {
    expect(redirectTargets("x | tee\\\n  /home/user/f")).toEqual(["/home/user/f"]);
  });

  it("reads on past a redirect to the operands after it", () => {
    expect(redirectTargets("x | tee 2>/dev/null /home/user/f")).toEqual(["/home/user/f"]);
    expect(redirectTargets("tee 2>/dev/null f")).toEqual(["f"]);
  });

  it("does not count a redirect's target as an operand of tee", () => {
    expect(redirectTargets("tee >/dev/null f")).toEqual(["f"]);
    expect(redirectTargets("tee >x f")).toEqual(["x", "f"]);
  });

  it("keeps a quoted digit as a file name, not a descriptor", () => {
    expect(redirectTargets('tee "2">/dev/null')).toEqual(["2"]);
  });

  it("reads a quoted name with a space as one name", () => {
    expect(redirectTargets('tee "a b.txt"')).toEqual(["a b.txt"]);
  });

  it("reads a tee inside a command or backtick substitution", () => {
    expect(redirectTargets("echo $(x | tee f)")).toEqual(["f"]);
    expect(redirectTargets("echo `x | tee f`")).toEqual(["f"]);
  });

  it("skips a comment, and a newline after it still ends the segment", () => {
    expect(redirectTargets("# tee f")).toEqual([]);
    expect(redirectTargets("a # tee f\ntee g")).toEqual(["g"]);
  });

  it("reads the operands of a tee after a -- and stops at find's escaped semicolon", () => {
    expect(redirectTargets("echo x | tee -- -f")).toEqual(["-f"]);
    expect(redirectTargets("find . -exec tee f \\; -print")).toEqual(["f"]);
  });

  it("reports a command substitution operand as the name it may write", () => {
    expect(redirectTargets("x | tee $(echo f)")).toEqual(["$(echo f)"]);
  });
});

describe("review round 4 of the tokenizer (P1-83d): quotes nested in a substitution", () => {
  it("reads a double quote inside a substitution inside double quotes", () => {
    expect(redirectTargets(`V="$(echo a | tr -d '"')"\necho "$V" | tee t1`)).toEqual(["t1"]);
    expect(redirectTargets(`echo "$(echo a | sed 's/"//g') done" | tee t1`)).toEqual(["t1"]);
    expect(redirectTargets(`echo "n: $(echo "it's")" | tee t1`)).toEqual(["t1"]);
    expect(redirectTargets(`V="$(echo '"a"' | cut -d '"' -f2)"; echo "$V" | tee t1`)).toEqual([
      "t1",
    ]);
  });

  it("reads a tee inside a substitution inside double quotes", () => {
    expect(redirectTargets(`echo "$(printf 'a "b' | tee t1)"`)).toEqual(["t1"]);
  });

  it("reads a tee inside a plain assignment's substitution, with $( and backticks", () => {
    expect(redirectTargets('X="$(echo hi | tee t1)"')).toEqual(["t1"]);
    expect(redirectTargets('X="`echo hi | tee t1`"')).toEqual(["t1"]);
  });

  it("splits nothing at a | or ; in plain double-quoted text", () => {
    expect(redirectTargets('echo "a | tee t2; b"')).toEqual([]);
  });

  it("reads a backslash-quote inside $'...' as a quote, not the end", () => {
    expect(redirectTargets("printf $'don\\'t\\n' | tee t1")).toEqual(["t1"]);
    expect(redirectTargets("awk -F$'\\'' '{print $1}' </dev/null | tee t1")).toEqual(["t1"]);
  });
});
