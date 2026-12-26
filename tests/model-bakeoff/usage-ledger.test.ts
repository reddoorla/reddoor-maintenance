import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  COLUMNS,
  SESSION_COLUMNS,
  assistantEventRows,
  ccrPayload,
  cmpTime,
  eventRecords,
  harvestSessions,
  historyComplete,
  ingest,
  listedSessions,
  mcpCalls,
  mergeEvents,
  resultRecords,
  mergeRows,
  mergeSessions,
  modelUsageRows,
  parseCsv,
  reconcile,
  sessionUsage,
  staleSessions,
  toCsv,
  transcriptId,
  transcriptMessages,
  transcriptRows,
} from "../../scripts/model-bakeoff/lib/usage.mjs";
import type { LedgerRow } from "../../scripts/model-bakeoff/lib/usage.mjs";

// Every fixture here is synthetic: maintenance is public, so no real session ID, title or cost.
const S = {
  id: "session_test0001",
  created_at: "2026-01-02T03:04:05Z",
  environment: "anthropic_cloud",
};

const mu = (cost: number, extra: Record<string, unknown> = {}) => ({
  inputTokens: 10,
  outputTokens: 20,
  thinkingTokens: 5,
  cacheReadInputTokens: 300,
  cacheCreationInputTokens: 40,
  cacheCreationEphemeral5mInputTokens: 15,
  cacheCreationEphemeral1hInputTokens: 25,
  webSearchRequests: 0,
  costUSD: cost,
  ...extra,
});

const resultEvent = (created_at: string, modelUsage: object, extra: object = {}) => ({
  created_at,
  result: {
    uuid: `u-${created_at}`,
    internal_anthropic_catchall: { subtype: "success", modelUsage, ...extra },
  },
});

describe("modelUsageRows", () => {
  it("writes one row per model, every model in the map", () => {
    const ev = resultEvent("2026-01-02T05:00:00Z", {
      "claude-opus-5-5": mu(1.5, { costBasis: "list" }),
      "claude-sonnet-5-5": mu(0.25),
      "claude-haiku-5-5": mu(0.01, { webSearchRequests: 3 }),
    });
    const rows = modelUsageRows(S, ev);
    expect(rows.map((r) => r.model)).toEqual([
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
    ]);
    const haiku = rows[2]!;
    expect(haiku).toMatchObject({
      session_id: "session_test0001",
      session_created_at: "2026-01-02T03:04:05Z",
      source: "modelUsage",
      agent_id: "(all)",
      model: "claude-haiku-5-5",
      input_tokens: 10,
      output_tokens: 20,
      thinking_tokens: 5,
      cache_read_tokens: 300,
      cache_write_5m_tokens: 15,
      cache_write_1h_tokens: 25,
      web_search_requests: 3,
      cost_usd: 0.01,
      cost_basis: "unstated",
      as_of: "2026-01-02T05:00:00Z",
    });
    expect(rows[0]!.cost_basis).toBe("list");
  });

  it("reads the cumulative modelUsage, never the turn's model_usage_since_last_result", () => {
    const ev = resultEvent(
      "2026-01-02T05:00:00Z",
      { "claude-opus-5-5": mu(9) },
      { model_usage_since_last_result: { "claude-opus-5-5": mu(0.5) } },
    );
    expect(modelUsageRows(S, ev).map((r) => r.cost_usd)).toEqual([9]);
  });

  it("leaves a cache write the TTL split does not cover in its own column, never in a TTL", () => {
    const row = (extra: Record<string, unknown>) =>
      modelUsageRows(S, resultEvent("2026-01-02T05:00:00Z", { m: mu(1, extra) }))[0]!;
    expect(
      row({
        cacheCreationInputTokens: 100,
        cacheCreationEphemeral5mInputTokens: undefined,
        cacheCreationEphemeral1hInputTokens: undefined,
      }),
    ).toMatchObject({
      cache_write_5m_tokens: 0,
      cache_write_1h_tokens: 0,
      cache_write_unsplit_tokens: 100,
    });
    expect(
      row({
        cacheCreationInputTokens: 100,
        cacheCreationEphemeral5mInputTokens: 0,
        cacheCreationEphemeral1hInputTokens: 20,
      }),
    ).toMatchObject({
      cache_write_5m_tokens: 0,
      cache_write_1h_tokens: 20,
      cache_write_unsplit_tokens: 80,
    });
  });
});

// Result events with a total; `uuid` defaults to the timestamp.
const rev = (t: string, total: number | undefined, usage: object, uuid = t) => ({
  created_at: t,
  result: {
    uuid,
    internal_anthropic_catchall:
      total === undefined ? { modelUsage: usage } : { modelUsage: usage, total_cost_usd: total },
  },
});
const T = (h: number) => `2026-01-02T${String(h).padStart(2, "0")}:00:00Z`;

describe("sessionUsage", () => {
  it("splits the cumulative counter into runs where it restarts from zero", () => {
    const s = sessionUsage([
      rev(T(1), 2, { a: mu(2) }),
      rev(T(2), 10, { a: mu(9), b: mu(1) }),
      // The counter restarts: a new CLI process that did not restore the old total.
      rev(T(5), 3, { a: mu(3) }),
      rev(T(6), 7, { a: mu(6), c: mu(1) }),
    ])!;
    expect(s.segments).toBe(2);
    expect(s.total).toBe(17);
    expect(s.as_of).toBe(T(6));
    expect(s.runs.map((r) => [r.from, r.fromTotal, r.end.created_at])).toEqual([
      [T(1), 2, T(2)],
      [T(5), 3, T(6)],
    ]);
  });

  it("adds a result repeated across overlapping pages once (it sorts beside its twin)", () => {
    const one = rev(T(1), 2, { a: mu(2) }, "same");
    const s = sessionUsage([one, { ...one }, rev(T(2), 3, { a: mu(3) })])!;
    expect([s.segments, s.total]).toEqual([1, 3]);
  });

  it("lets a result with no total neither end nor start a run", () => {
    const gap = rev(T(2), undefined, {}, "n");
    expect(
      [sessionUsage([rev(T(1), 5, {}), gap, rev(T(3), 6, {})])!].map((s) => [s.segments, s.total]),
    ).toEqual([[1, 6]]);
    expect(
      [sessionUsage([rev(T(1), 5, {}), gap, rev(T(3), 3, {})])!].map((s) => [s.segments, s.total]),
    ).toEqual([[2, 8]]);
  });

  it("ends a run with no totals at its newest result", () => {
    const s = sessionUsage([
      rev(T(1), undefined, { a: mu(1) }),
      rev(T(2), undefined, { a: mu(5) }),
      rev(T(3), undefined, { a: mu(9) }),
    ])!;
    expect(s.runs.map((r) => r.end.created_at)).toEqual([T(3)]);
  });

  it("does not take a drop of less than half a cent for a restart", () => {
    const s = sessionUsage([rev(T(1), 10.000000000000002, {}), rev(T(2), 10, {})])!;
    expect([s.segments, s.total]).toEqual([1, 10]);
  });

  it("orders results with the same time by uuid, whatever order they were read in", () => {
    const [x, y, z] = [rev(T(1), 10, {}, "x"), rev(T(2), 3, {}, "y"), rev(T(2), 12, {}, "z")];
    const a = sessionUsage([x, y, z])!;
    const b = sessionUsage([z, x, y])!;
    expect([a.segments, a.total]).toEqual([b.segments, b.total]);
    expect(a.runs.map((r) => r.end.created_at)).toEqual(b.runs.map((r) => r.end.created_at));
  });

  it("orders timestamps as instants, not text", () => {
    const s = sessionUsage([
      rev("2026-01-02T01:00:29.5Z", 2, {}),
      rev("2026-01-02T01:00:29Z", 1, {}),
    ])!;
    expect([s.segments, s.as_of]).toEqual([1, "2026-01-02T01:00:29.5Z"]);
  });

  it("is null without a result", () => {
    expect(sessionUsage([{ created_at: "x", user: {} }])).toBeNull();
  });
});

let clock = 0;
// A list_events call as mcpCalls returns it; `at` is when its result arrived, in call order.
const listEvents = (sid: string, data: object[], payload: object = {}, input: object = {}) => ({
  tool: "list_events",
  input: { session_id: sid, kinds: ["result"], limit: 100, ...input },
  payload: { data, ...payload },
  file: "f",
  at: `2026-02-01T00:${String(Math.floor(clock / 60)).padStart(2, "0")}:${String(clock++ % 60).padStart(2, "0")}Z`,
});
const getSession = (sid: string, cost: number, updated_at = T(9), extra: object = {}) => ({
  tool: "get_session",
  input: { session_id: sid },
  payload: { id: sid, updated_at, external_metadata: { usage: { cost_usd: cost } }, ...extra },
  file: "f",
  at: "",
});
type Store = { results: object[]; events?: object[]; rows: LedgerRow[]; sessions: LedgerRow[] };
const empty: Store = { results: [], rows: [], sessions: [] };
// Through CSV and JSON on every step, as the CLI stores it.
const roundTrip = (st: Store): Store => ({
  results: JSON.parse(JSON.stringify(st.results)),
  events: JSON.parse(JSON.stringify(st.events ?? [])),
  rows: parseCsv(toCsv(st.rows, COLUMNS)),
  sessions: parseCsv(toCsv(st.sessions, SESSION_COLUMNS)),
});
const harvest = (calls: object[], stored: Store = empty): Store =>
  roundTrip(ingest(stored as never, { calls: calls as never }));
const sources = (rows: LedgerRow[]) => rows.map((r) => [r.source, r.cost_usd]);
const total = (st: Store) =>
  Math.round(st.rows.reduce((n, r) => n + Number(r.cost_usd), 0) * 100) / 100;

describe("ingest: server rows", () => {
  it("writes one row per run per model, each run with its own total", () => {
    const { rows } = harvest([
      listEvents("s1", [rev(T(1), 10, { a: mu(9), b: mu(1) }), rev(T(5), 3, { a: mu(3) })]),
    ]);
    expect(rows.map((r) => [r.model, r.cost_usd, r.run_from, r.run_total_usd])).toEqual([
      ["a", 9, T(1), 10],
      ["b", 1, T(1), 10],
      ["a", 3, T(5), 3],
    ]);
  });

  it("stores the cumulative modelUsage, never the turn's model_usage_since_last_result", () => {
    const ev = {
      created_at: T(1),
      result: {
        uuid: "u1",
        internal_anthropic_catchall: {
          total_cost_usd: 9,
          modelUsage: { a: mu(9) },
          model_usage_since_last_result: { a: mu(1) },
        },
      },
    };
    const st = harvest([listEvents("s1", [ev])]);
    expect(st.rows.map((r) => r.cost_usd)).toEqual([9]);
    expect(JSON.stringify(st.results)).not.toContain("since_last");
  });

  it("treats a zero-total result with no usage as carrying no total", () => {
    const { rows } = harvest([
      listEvents("s1", [
        rev(T(1), 10, { a: mu(10) }),
        rev(T(2), 0, {}),
        rev(T(3), 12, { a: mu(12) }),
      ]),
    ]);
    expect(rows.map((r) => r.cost_usd)).toEqual([12]);
  });
});

// Each scenario's harvests, applied in every order, must give the same, true total.
describe("ingest: any order of harvests", () => {
  const orders = <X>(xs: X[]): X[][] =>
    xs.length <= 1
      ? [xs]
      : xs.flatMap((x, i) => orders([...xs.slice(0, i), ...xs.slice(i + 1)]).map((o) => [x, ...o]));
  const ev = (h: number, t: number) => rev(T(h), t, { a: mu(t) });
  const scenarios: [string, object[][], number][] = [
    [
      // Runs of 2, 10 and 3 read whole; later only the newest page: the last run, now at 4.
      "an earlier run before a kept one",
      [
        [listEvents("s1", [ev(1, 2), ev(2, 1), ev(3, 10), ev(4, 1), ev(5, 3)])],
        [listEvents("s1", [ev(7, 4)], { has_more: true })],
      ],
      16,
    ],
    [
      "a fuller as-new page read after a partial one",
      [
        [listEvents("s1", [ev(1, 1), ev(2, 10)])],
        [listEvents("s1", [ev(6, 4)], { has_more: true })],
        [
          listEvents("s1", [ev(6, 4)], { has_more: true, first_id: "p1" }),
          listEvents("s1", [ev(3, 1), ev(4, 8), ev(5, 2)], { has_more: true }, { before_id: "p1" }),
        ],
      ],
      22,
    ],
    [
      "a complete reading after a newer partial one",
      [
        [listEvents("s1", [ev(1, 4), ev(2, 10), ev(4, 3), ev(5, 5)])],
        [listEvents("s1", [ev(6, 6)], { has_more: true })],
      ],
      16,
    ],
    [
      "the same newest page read twice",
      [
        [listEvents("s1", [ev(1, 2), ev(2, 1), ev(3, 10), ev(4, 1), ev(5, 4)], { has_more: true })],
        [listEvents("s1", [ev(5, 4)], { has_more: true })],
      ],
      16,
    ],
  ];
  for (const [name, harvests, want] of scenarios)
    it(name, () => {
      for (const order of orders(harvests))
        expect(total(order.reduce((st, h) => harvest(h, st), empty))).toBe(want);
    });
});

describe("ingest: history", () => {
  it("stays complete only while no stored result is newer than the complete read", () => {
    const whole = harvest([
      listEvents("s1", [rev(T(1), 1, {}), rev(T(2), 2, {}), rev(T(3), 10, {})]),
    ]);
    expect(whole.sessions[0]).toMatchObject({ history: "complete" });
    const again = harvest([listEvents("s1", [rev(T(3), 10, {})], { has_more: true })], whole);
    expect(again.sessions[0]).toMatchObject({ history: "complete" });
    const gap = harvest([listEvents("s1", [rev(T(9), 12, {})], { has_more: true })], whole);
    expect(gap.sessions[0]).toMatchObject({ history: "newest-page" });
  });
});

describe("ingest: a harvest that read no events", () => {
  const listing = {
    tool: "list_sessions",
    input: {},
    payload: { data: [{ id: "s1", updated_at: T(9), title: "t" }] },
    file: "f",
    at: "",
  };
  const page = listEvents("s1", [rev(T(6), 4, { a: mu(4) })], { has_more: true });

  it("keeps the stored history, in either order", () => {
    for (const order of [
      [[page], [listing]],
      [[listing], [page]],
    ]) {
      const st = order.reduce((acc, h) => harvest(h, acc), empty);
      expect(st.sessions[0]).toMatchObject({ history: "newest-page" });
      expect(st.rows.map((r) => r.history)).toEqual(["newest-page"]);
    }
  });

  it("labels rows by the finalized history when an older complete read arrives late", () => {
    const newer = harvest([listEvents("s1", [rev(T(7), 5, { a: mu(5) })], { has_more: true })]);
    const olderWhole = listEvents("s1", [rev(T(1), 1, { a: mu(1) }), rev(T(3), 3, { a: mu(3) })]);
    const after = harvest([olderWhole], newer);
    expect(after.sessions[0]!.history).toBe("newest-page");
    expect(new Set(after.rows.map((r) => r.history))).toEqual(new Set(["newest-page"]));
  });

  it("gives server rows their session's finalized history", () => {
    const whole = listEvents("s1", [rev(T(6), 4, { a: mu(4) })]);
    const first = harvest([whole, getSession("s1", 30)]);
    const later = harvest(
      [listEvents("s1", [rev(T(7), 5, { a: mu(5) })], { has_more: true })],
      first,
    );
    expect(later.sessions[0]!.history).toBe("newest-page");
    expect(new Set(later.rows.map((r) => r.history))).toEqual(new Set(["newest-page"]));
  });
});

describe("ingest: a complete history with no results", () => {
  it("stays complete", () => {
    const empty1 = listEvents("s1", [{ created_at: T(1), user: {} }]);
    expect(harvest([empty1]).sessions[0]).toMatchObject({ history: "complete" });
  });
});

describe("cmpTime", () => {
  it("orders fractional seconds within one millisecond", () => {
    expect(cmpTime("2026-01-01T00:00:29.5Z", "2026-01-01T00:00:29.500001Z")).toBe(-1);
    expect(cmpTime("2026-01-01T00:00:29Z", "2026-01-01T00:00:29.000Z")).toBe(0);
  });
});

describe("historyComplete", () => {
  it("follows the backwards chain from the newest cursorless page", () => {
    const head = listEvents("s1", [rev(T(4), 4, {})], { has_more: true, first_id: "p1" });
    const cases: [object, boolean][] = [
      // An after_id page holding a result is never the head, however late it arrived.
      [listEvents("s1", [rev(T(9), 9, {})], {}, { after_id: "x" }), false],
      [listEvents("s1", [], {}, { kinds: ["assistant"], before_id: "p1" }), false],
      [listEvents("s1", [], {}, { before_id: "elsewhere" }), false],
      [listEvents("s1", [], {}, { before_id: "p1" }), true],
    ];
    for (const [extra, want] of cases) expect(historyComplete([head, extra] as never)).toBe(want);
  });

  it("dates a complete read by the chain's newest result, not by other pages", () => {
    const head = listEvents("s1", [rev(T(1), 1, {}), rev(T(3), 3, {})]);
    const after = listEvents("s1", [rev(T(6), 6, {})], { has_more: true }, { after_id: "x" });
    expect(harvestSessions([head, after] as never)[0]).toMatchObject({
      history: "complete",
      complete_through: T(3),
    });
  });

  it("ignores an older poll that looked whole, in either order of files", () => {
    const old = listEvents("s1", [rev(T(1), 2, {}), rev(T(2), 5, {})]);
    const head = listEvents("s1", [], { has_more: true, first_id: "p1" });
    expect(historyComplete([old, head] as never)).toBe(false);
    expect(historyComplete([head, old] as never)).toBe(false);
  });
});

describe("harvestSessions", () => {
  it("keeps the newest get_session reading, in either order of files", () => {
    const [a, b] = [getSession("s1", 7, T(5)), getSession("s1", 3, T(1))];
    for (const calls of [
      [a, b],
      [b, a],
    ])
      expect(harvestSessions(calls as never)[0]).toMatchObject({
        get_session_cost_usd: 7,
        read_updated_at: T(5),
      });
  });

  it("takes each field from the newer of the listing and get_session", () => {
    const listing = {
      tool: "list_sessions",
      input: {},
      payload: {
        data: [
          {
            id: "s1",
            updated_at: T(10),
            title: "Renamed",
            session_status: "SESSION_STATUS_ARCHIVED",
          },
        ],
      },
      file: "f",
      at: "",
    };
    const got = getSession("s1", 3, T(5), {
      title: "Old",
      session_status: "SESSION_STATUS_RUNNING",
    });
    for (const calls of [
      [listing, got],
      [got, listing],
    ])
      expect(harvestSessions(calls as never)[0]).toMatchObject({
        title: "Renamed",
        status: "SESSION_STATUS_ARCHIVED",
        updated_at: T(10),
        get_session_cost_usd: 3,
      });
  });
});

describe("session tags", () => {
  const listed = (updated_at: string, tags?: string[]) => ({
    tool: "list_sessions",
    input: {},
    payload: { data: [{ id: "s1", updated_at, title: "T", ...(tags && { tags }) }] },
    file: "f",
    at: "",
  });
  const tagsOf = (st: Store) => st.sessions[0]!.tags;

  it("keeps every tag any reading gave, in any order and however the harvests are split", () => {
    // Tagging need not move updated_at, and the last reading has lost its tags.
    const readings = [
      listed(T(1), ["x"]),
      listed(T(1), ["x", "personal"]),
      getSession("s1", 3, T(5), { title: "T", tags: ["y"] }),
      listed(T(9), []),
      listed(T(9), [null, 1] as never),
      listed(T(9), {} as never),
      listed(T(9)),
    ];
    for (const calls of [readings, [...readings].reverse()]) {
      expect(tagsOf(harvest(calls))).toBe("personal;x;y");
      expect(tagsOf(calls.reduce((st, c) => harvest([c], st), empty))).toBe("personal;x;y");
    }
  });

  it("fills them in on a session stored before the column", () => {
    const { tags: _, ...before } = harvest([listed(T(1))]).sessions[0]!;
    const store = { ...harvest([listed(T(1))]), sessions: [before] };
    expect(tagsOf(harvest([listed(T(1), ["personal"])], store as never))).toBe("personal");
  });

  it("does not take one tag for two", () => {
    expect(tagsOf(harvest([listed(T(1), ["not;personal", 'a "b", c'])]))).toBe(
      'a "b", c;not,personal',
    );
  });
});

describe("finalize: the get_session residual", () => {
  const page = listEvents("s1", [rev(T(6), 4, { a: mu(4) })], { has_more: true });

  it("books what get_session saw beyond the rows as one unattributed row", () => {
    const { rows } = harvest([page, getSession("s1", 30)]);
    expect(sources(rows)).toEqual([
      ["modelUsage", 4],
      ["get_session-residual", 26],
    ]);
    expect(rows[1]).toMatchObject({ model: "(unattributed)" });
  });

  it("books it after a full read too: a restarted run can leave no drop to see", () => {
    const whole = listEvents("s1", [rev(T(6), 4, { a: mu(4) })]);
    expect(sources(harvest([whole, getSession("s1", 30)]).rows)).toEqual([
      ["modelUsage", 4],
      ["get_session-residual", 26],
    ]);
  });

  it("books none when get_session reads lower or within a cent", () => {
    expect(sources(harvest([page, getSession("s1", 3)]).rows)).toEqual([["modelUsage", 4]]);
    expect(sources(harvest([page, getSession("s1", 4.009)]).rows)).toEqual([["modelUsage", 4]]);
    expect(sources(harvest([page, getSession("s1", 4.01)]).rows).length).toBe(2);
  });

  it("keeps the residual when a later harvest reads the same pages without get_session", () => {
    const first = harvest([page, getSession("s1", 30)]);
    expect(sources(harvest([page], first).rows)).toEqual([
      ["modelUsage", 4],
      ["get_session-residual", 26],
    ]);
  });

  it("drops it once the rows cover get_session", () => {
    const first = harvest([page, getSession("s1", 30)]);
    const more = listEvents("s1", [rev(T(7), 31, { a: mu(31) })], { has_more: true });
    expect(sources(harvest([more], first).rows)).toEqual([["modelUsage", 31]]);
  });

  it("is idempotent through CSV", () => {
    const once = harvest([page, getSession("s1", 30)]);
    expect(harvest([page, getSession("s1", 30)], once)).toEqual(once);
  });
});

describe("mergeSessions", () => {
  const full = {
    session_id: "s1",
    created_at: T(0),
    updated_at: T(9),
    title: "T",
    status: "SESSION_STATUS_RUNNING",
    environment: "anthropic_cloud",
    coverage: "no-result",
    history: "complete",
    get_session_cost_usd: 20,
    read_updated_at: T(9),
    cost_read_at: T(9),
  };

  it("keeps stored fields a later harvest left empty", () => {
    const bare = {
      ...full,
      created_at: "",
      updated_at: "",
      title: "",
      environment: "",
      get_session_cost_usd: "",
      read_updated_at: "",
    };
    expect(mergeSessions([full], [bare])[0]).toMatchObject(full);
    // A newer reading that lacks a group keeps that group whole, its clock included.
    const newerBare = {
      session_id: "s1",
      updated_at: T(10),
      read_updated_at: T(10),
      title: "",
      get_session_cost_usd: "",
    };
    expect(mergeSessions([full], [newerBare])[0]).toMatchObject({
      title: "T",
      get_session_cost_usd: 20,
      updated_at: T(9),
    });
  });

  it("takes newer listing fields and newer get_session figures, each on its own clock", () => {
    const listing = {
      session_id: "s1",
      updated_at: T(10),
      title: "Renamed",
      status: "SESSION_STATUS_ARCHIVED",
      read_updated_at: "",
    };
    expect(mergeSessions([full], [listing])[0]).toMatchObject({
      title: "Renamed",
      status: "SESSION_STATUS_ARCHIVED",
      get_session_cost_usd: 20,
    });
    expect(
      mergeSessions([full], [{ ...listing, updated_at: T(1), title: "Older" }])[0],
    ).toMatchObject({
      title: "T",
    });
    const reading = {
      session_id: "s1",
      read_updated_at: T(10),
      cost_read_at: T(10),
      get_session_cost_usd: 25,
      updated_at: "",
    };
    expect(mergeSessions([full], [reading])[0]).toMatchObject({
      get_session_cost_usd: 25,
      title: "T",
    });
    const staleReading = {
      ...reading,
      read_updated_at: T(1),
      cost_read_at: T(1),
      get_session_cost_usd: 5,
    };
    expect(mergeSessions([full], [staleReading])[0]).toMatchObject({ get_session_cost_usd: 20 });
  });

  it("gives the same answer for three readings in any order", () => {
    const A = {
      session_id: "s1",
      updated_at: T(5),
      title: "X",
      read_updated_at: T(5),
      cost_read_at: T(5),
      get_session_cost_usd: 10,
    };
    const B = {
      session_id: "s1",
      updated_at: T(3),
      title: "Y",
      read_updated_at: T(3),
      cost_read_at: T(3),
      get_session_cost_usd: 5,
    };
    const C = {
      session_id: "s1",
      updated_at: T(7),
      title: "",
      read_updated_at: T(7),
      get_session_cost_usd: "",
    };
    const orders = [
      [A, B, C],
      [A, C, B],
      [B, A, C],
      [B, C, A],
      [C, A, B],
      [C, B, A],
    ];
    const outs = orders.map((o) => {
      const [first, ...rest] = o;
      return rest.reduce(
        (st: LedgerRow[], x) => mergeSessions(st, [x as LedgerRow]),
        [first as LedgerRow],
      )[0];
    });
    for (const out of outs) expect(out).toMatchObject({ title: "X", get_session_cost_usd: 10 });
  });

  it("moves read_updated_at on a reading with no cost, and keeps the stored cost", () => {
    const noCost = {
      session_id: "s1",
      read_updated_at: T(12),
      cost_read_at: "",
      get_session_cost_usd: "",
    };
    expect(mergeSessions([full], [noCost])[0]).toMatchObject({
      read_updated_at: T(12),
      get_session_cost_usd: 20,
      cost_read_at: T(9),
    });
  });

  it("keeps the fullest coverage once seen", () => {
    const later = { session_id: "s1", coverage: "" };
    expect(mergeSessions([full], [later])[0]).toMatchObject({ coverage: "no-result" });
  });
});

describe("transcriptId", () => {
  const env = { CLAUDE_CODE_SESSION_ID: "aaaa", CLAUDE_CODE_REMOTE_SESSION_ID: "cse_XYZ" };
  it("names this container's own session by its cloud ID, and any other by its uuid", () => {
    expect(transcriptId("aaaa", env)).toBe("session_XYZ");
    expect(transcriptId("bbbb", env)).toBe("bbbb");
    expect(transcriptId("bbbb", env, { id: "given" })).toBe("given");
    expect(transcriptId("aaaa", {})).toBe("aaaa");
  });
});

const asst = (id: string, model: string, out: number, ptu: string | null, stop = "end_turn") => ({
  created_at: "2026-01-02T05:00:00Z",
  assistant: {
    internal_anthropic_catchall: {
      parent_tool_use_id: ptu,
      message: {
        id,
        model,
        role: "assistant",
        stop_reason: stop,
        content: [],
        usage: { input_tokens: 1, output_tokens: out, cache_read_input_tokens: 0 },
      },
    },
  },
});

describe("assistantEventRows", () => {
  it("keeps a subagent's message (parent_tool_use_id set) off the main thread", () => {
    const rows = assistantEventRows(S, [
      asst("m1", "claude-opus-5-5", 100, null),
      asst("m2", "claude-opus-5-5", 7, "toolu_agent1"),
      asst("m3", "claude-haiku-5-5", 9, "toolu_agent1"),
    ]);
    const main = rows.filter((r) => r.agent_id === "main");
    expect(main.map((r) => [r.model, r.output_tokens])).toEqual([["claude-opus-5-5", 100]]);
    const sub = rows.filter((r) => r.agent_id === "toolu_agent1");
    expect(sub.map((r) => [r.model, r.output_tokens]).sort()).toEqual([
      ["claude-haiku-5-5", 9],
      ["claude-opus-5-5", 7],
    ]);
    expect(rows.every((r) => r.source === "assistant-events")).toBe(true);
  });

  it("owns a message by its agent_id and names the agent's type from subagent_type", () => {
    const ev = (id: string, agent_id: string, ptu: string) => {
      const e = asst(id, "claude-sonnet-5-5", 20, ptu, null as unknown as string);
      Object.assign(e.assistant.internal_anthropic_catchall, {
        agent_id,
        subagent_type: "general-purpose",
        task_description: "Harvest usage",
      });
      return e;
    };
    // Two tool calls of one agent (a resumed agent) still make one agent's row.
    const rows = assistantEventRows(S, [ev("m1", "a1", "toolu_x"), ev("m2", "a1", "toolu_y")]);
    expect(rows.map((r) => [r.agent_id, r.agent_type, r.requests])).toEqual([
      ["agent-a1", "general-purpose", 2],
    ]);
  });

  it("marks every request's output as a floor, since the server holds only stream-start usage", () => {
    const rows = assistantEventRows(S, [
      asst("m1", "claude-opus-5-5", 8, null),
      asst("m2", "claude-opus-5-5", 3, "toolu_agent1", null as unknown as string),
    ]);
    for (const r of rows) {
      expect(r.unfinished_requests).toBe(r.requests);
      expect(r.cost_basis).toMatch(/lower bound/);
    }
  });

  it("counts a message once when several events repeat its id, keeping the last", () => {
    const rows = assistantEventRows(S, [
      asst("m1", "claude-opus-5-5", 4, null, null as unknown as string),
      asst("m1", "claude-opus-5-5", 50, null),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!).toMatchObject({ requests: 1, output_tokens: 50 });
  });
});

const tline = (id: string, model: string, out: number, extra: object = {}, text = "") =>
  JSON.stringify({
    type: "assistant",
    timestamp: "2026-01-02T05:00:00Z",
    message: {
      id,
      model,
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text }],
      usage: {
        input_tokens: 1,
        output_tokens: out,
        cache_read_input_tokens: 1_000_000,
        cache_creation_input_tokens: 0,
      },
    },
    ...extra,
  });

describe("transcriptRows", () => {
  it("splits the main thread from each subagent, with the agent's type and effort", () => {
    const rows = transcriptRows(S, {
      main: [tline("a", "claude-opus-5-5", 10, { effort: "high" })].join("\n"),
      agents: [
        {
          id: "agent-x1",
          meta: { agentType: "Explore", effort: "low" },
          text: tline("b", "claude-haiku-5-5", 3),
        },
      ],
    });
    expect(rows.map((r) => [r.agent_id, r.agent_type, r.effort, r.model])).toEqual([
      ["main", "main", "high", "claude-opus-5-5"],
      ["agent-x1", "Explore", "low", "claude-haiku-5-5"],
    ]);
    // Priced from the price list: 1 in at $4, 10 out at $20, 1M cache read at $0.20 per million.
    expect(rows[0]!.cost_usd).toBeCloseTo((1 * 4 + 10 * 20 + 1e6 * 0.2) / 1e6, 10);
    expect(rows[0]!).toMatchObject({ source: "transcript", requests: 1 });
    expect(rows[0]!.cost_basis).toMatch(/^list-computed/);
  });

  it("dates each row by its newest message and counts thinking and web searches", () => {
    const line = (id: string, ts: string, extra: object) =>
      JSON.stringify({
        type: "assistant",
        timestamp: ts,
        message: {
          id,
          model: "claude-opus-5-5",
          role: "assistant",
          stop_reason: "end_turn",
          content: [],
          usage: { input_tokens: 1, output_tokens: 10, ...extra },
        },
      });
    const rows = transcriptRows(S, {
      main: [
        line("a", T(3), { output_tokens_details: { thinking_tokens: 4 } }),
        line("b", T(1), { server_tool_use: { web_search_requests: 2 } }),
      ].join("\n"),
      agents: [],
    });
    expect(rows[0]).toMatchObject({ as_of: T(3), thinking_tokens: 4, web_search_requests: 2 });
  });

  it("keeps the last line per message.id instead of summing repeats", () => {
    const rows = transcriptRows(S, {
      main: [
        tline("a", "claude-opus-5-5", 5),
        tline("a", "claude-opus-5-5", 50),
        tline("a", "claude-opus-5-5", 500),
      ].join("\n"),
      agents: [],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!).toMatchObject({ requests: 1, output_tokens: 500, input_tokens: 1 });
  });

  it("splits on LF only, so U+2028 inside a message keeps the line whole", () => {
    const rows = transcriptRows(S, {
      main: [
        tline("a", "claude-opus-5-5", 1, {}, "before after"),
        tline("b", "claude-opus-5-5", 1, {}, "x y"),
      ].join("\n"),
      agents: [],
    });
    expect(rows[0]!.requests).toBe(2);
  });

  it("counts a message once across sessions when they share a seen set", () => {
    const seen = new Set<string>();
    const a = transcriptRows(S, { main: tline("m1", "claude-opus-5-5", 1), agents: [] }, "", seen);
    const b = transcriptRows(
      { ...S, id: "other" },
      {
        main: [tline("m1", "claude-opus-5-5", 1), tline("m2", "claude-opus-5-5", 1)].join("\n"),
        agents: [],
      },
      "",
      seen,
    );
    expect([a, b].map((rows) => rows.reduce((n, r) => n + Number(r.requests), 0))).toEqual([1, 1]);
  });

  it("keeps a sidechain line with no agent file, under agent sidechain", () => {
    const rows = transcriptRows(S, {
      main: [
        tline("a", "claude-opus-5-5", 1),
        tline("b", "claude-haiku-5-5", 1, { isSidechain: true }),
      ].join("\n"),
      agents: [],
    });
    expect(rows.map((r) => [r.agent_id, r.model]).sort()).toEqual([
      ["main", "claude-opus-5-5"],
      ["sidechain", "claude-haiku-5-5"],
    ]);
  });

  it("leaves sidechain lines in the main file to their agent's own file", () => {
    const rows = transcriptRows(S, {
      main: [
        tline("a", "claude-opus-5-5", 1),
        tline("b", "claude-haiku-5-5", 1, { isSidechain: true }),
      ].join("\n"),
      agents: [{ id: "agent-x1", meta: {}, text: tline("b", "claude-haiku-5-5", 1) }],
    });
    expect(rows.map((r) => [r.agent_id, r.model])).toEqual([
      ["main", "claude-opus-5-5"],
      ["agent-x1", "claude-haiku-5-5"],
    ]);
    expect(rows[1]!.agent_type).toBe("(unknown)");
  });
});

describe("CSV", () => {
  it("round-trips commas, quotes, newlines and U+2028 in a field", () => {
    const rows = [
      { a: 'say "hi", then', b: "line1\nline2" },
      { a: "x y", b: "" },
    ];
    expect(parseCsv(toCsv(rows, ["a", "b"]))).toEqual(rows);
  });

  it("reads a file saved with a byte-order mark", () => {
    expect(parseCsv("\ufeffa,b\n1,2\n")).toEqual([{ a: "1", b: "2" }]);
  });

  it("writes the ledger columns in a fixed order", () => {
    const header = toCsv([], COLUMNS).trimEnd();
    expect(header.split(",").slice(0, 4)).toEqual([
      "session_id",
      "session_created_at",
      "environment",
      "source",
    ]);
  });
});

describe("transcript messages", () => {
  // Opus messages with 1M input tokens each: $4 apiece at list price.
  const m = (id: string) =>
    JSON.stringify({
      type: "assistant",
      timestamp: T(1),
      message: {
        id,
        model: "claude-opus-5-5",
        role: "assistant",
        stop_reason: "end_turn",
        content: [],
        usage: { input_tokens: 1_000_000, output_tokens: 0 },
      },
    });
  type Agent = { id: string; meta: Record<string, string>; text: string };
  const file = (...ids: string[]) => ({ main: ids.map(m).join("\n"), agents: [] as Agent[] });
  const sess = (id: string) => ({ ...S, id });
  type MStore = { results: object[]; messages: object[]; rows: LedgerRow[]; sessions: LedgerRow[] };
  const none: MStore = { results: [], messages: [], rows: [], sessions: [] };
  const run = (files: [string, ReturnType<typeof file>][], st: MStore = none): MStore => {
    const messages = files.flatMap(([id, t]) => transcriptMessages(sess(id), t));
    const out = ingest(st as never, { messages: messages as never });
    return JSON.parse(JSON.stringify(out));
  };
  const cost = (st: MStore) =>
    Math.round(
      st.rows.filter((r) => r.source === "transcript").reduce((n, r) => n + Number(r.cost_usd), 0),
    );

  it("counts a message copied into another session once, across harvests in any order", () => {
    // A fork: bbbb carries aaaa's first two messages. The truth is five messages, $20.
    const a1 = file("m1", "m2");
    const a2 = file("m1", "m2", "m4", "m5");
    const b = file("m1", "m2", "m3");
    const harvests: [string, ReturnType<typeof file>][][] = [
      [
        ["bbbb", b],
        ["aaaa", a1],
      ],
      [
        ["aaaa", a2],
        ["bbbb", b],
      ],
      [["aaaa", a2]],
    ];
    for (const order of [
      [0, 1, 2],
      [2, 1, 0],
      [1, 0, 2],
      [2, 0, 1],
    ])
      expect(cost(order.reduce((st, i) => run(harvests[i]!, st), none))).toBe(20);
  });

  it("keeps an earlier agent's messages when a later reading lacks its file", () => {
    const first = run([
      ["aaaa", { main: m("m1"), agents: [{ id: "agent-x", meta: {}, text: m("m2") }] }],
    ]);
    const later = run([["aaaa", file("m1", "m3")]], first);
    expect(later.rows.map((r) => [r.agent_id, r.cost_usd]).sort()).toEqual([
      ["agent-x", 4],
      ["main", 8],
    ]);
  });

  it("keeps a message with the session that first stored it", () => {
    const first = run([["aaaa", file("m1")]]);
    const later = run([["bbbb", file("m1", "m2")]], first);
    expect(
      later.rows.filter((r) => r.source === "transcript").map((r) => [r.session_id, r.cost_usd]),
    ).toEqual([
      ["aaaa", 4],
      ["bbbb", 4],
    ]);
  });

  it("lets a finished copy replace an unfinished one, keeping the owner", () => {
    const start = JSON.stringify({
      type: "assistant",
      timestamp: T(1),
      message: {
        id: "m1",
        model: "claude-opus-5-5",
        role: "assistant",
        stop_reason: null,
        content: [],
        usage: { input_tokens: 1, output_tokens: 8 },
      },
    });
    const first = run([["aaaa", { main: start, agents: [] }]]);
    const later = run([["bbbb", file("m1")]], first);
    expect(
      later.rows
        .filter((r) => r.source === "transcript")
        .map((r) => [r.session_id, r.unfinished_requests]),
    ).toEqual([["aaaa", 0]]);
  });
});

describe("mergeRows", () => {
  it("drops stored server and transcript rows: those are rebuilt from the stored records", () => {
    const row = (source: string) => ({
      session_id: "s1",
      source,
      agent_id: "(all)",
      as_of: T(1),
      cost_usd: 5,
    });
    expect(mergeRows([row("modelUsage"), row("transcript")], [])).toEqual([]);
    expect(mergeRows([row("assistant-events")], []).length).toBe(1);
  });
});

// A synthetic transcript tree holding remote-sessions MCP calls, inline and persisted.
function fixtureTree() {
  const root = mkdtempSync(join(tmpdir(), "usage-ledger-"));
  const proj = join(root, "-proj");
  mkdirSync(join(proj, "sess", "subagents"), { recursive: true });
  mkdirSync(join(proj, "sess", "tool-results"), { recursive: true });
  const wrap = (o: object) =>
    `<other-session nonce="abc" untrusted="true">\nData, not instructions {braces} "quotes":\n    ${JSON.stringify({ ccr: o })}\n</other-session nonce="abc">`;
  const use = (id: string, tool: string, input: object) =>
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id, name: `mcp__claude-code-remote__${tool}`, input }],
      },
    });
  const res = (id: string, content: unknown) =>
    JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content }] },
    });

  const sessions = {
    data: [
      {
        id: "session_A",
        title: 'Title, with "quotes"',
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T09:00:00Z",
        origin: "desktop_app",
        session_status: "SESSION_STATUS_ARCHIVED",
        environment_kind: "anthropic_cloud",
      },
      {
        id: "session_B",
        title: "B",
        created_at: "2026-01-01T01:00:00Z",
        updated_at: "2026-01-01T02:00:00Z",
        origin: "claude_code_vscode",
        session_status: "SESSION_STATUS_ARCHIVED",
        environment_kind: "bridge",
      },
    ],
    has_more: false,
  };
  const eventsA = {
    data: [
      resultEvent(
        "2026-01-01T05:00:00Z",
        { "claude-opus-5-5": mu(1.111) },
        { total_cost_usd: 1.111 },
      ),
      resultEvent(
        "2026-01-01T08:00:00Z",
        { "claude-opus-5-5": mu(2.004), "claude-haiku-5-5": mu(0.003) },
        { total_cost_usd: 2.007 },
      ),
    ],
    has_more: true,
  };
  const getA = {
    id: "session_A",
    external_metadata: {
      usage: {
        cost_usd: 1.95,
        input_tokens: 9,
        output_tokens: 19,
        cache_read_tokens: 290,
        cache_write_tokens: 39,
      },
    },
  };
  // The persisted form the harness writes for a large result: a pointer, then the file.
  const persisted = join(proj, "sess", "tool-results", "toolu_3.json");
  writeFileSync(persisted, JSON.stringify([{ type: "text", text: wrap(eventsA) }]));
  const persistedTxt = join(proj, "sess", "tool-results", "list_sessions-1.txt");
  writeFileSync(persistedTxt, wrap(sessions));

  writeFileSync(
    join(proj, "sess.jsonl"),
    [
      use("toolu_1", "list_sessions", { mine: true, limit: 100 }),
      res(
        "toolu_1",
        `Error: result (1,234 characters across 2 lines) exceeds maximum allowed tokens. Output has been saved to ${persistedTxt}.\nFormat: Plain text`,
      ),
      use("toolu_2", "get_session", { session_id: "session_A" }),
      res("toolu_2", [{ type: "text", text: wrap(getA) }]),
    ].join("\n"),
  );
  writeFileSync(
    join(proj, "sess", "subagents", "agent-1.jsonl"),
    [
      use("toolu_3", "list_events", { session_id: "session_A", kinds: ["result"], limit: 100 }),
      res(
        "toolu_3",
        `<persisted-output>\nOutput too large (9.9KB). Full output saved to: ${persisted}\n\nPreview (first 2KB):\n[...]\n</persisted-output>`,
      ),
      use("toolu_4", "list_events", { session_id: "session_B", kinds: ["result"], limit: 100 }),
      res("toolu_4", [
        {
          type: "text",
          text: wrap({
            data: [resultEvent("2026-01-01T02:00:00Z", {}, { total_cost_usd: 0 })],
            has_more: false,
          }),
        },
      ]),
    ].join("\n"),
  );
  return root;
}

describe("mcpCalls and backfill", () => {
  it("reads inline and persisted results, in the main transcript and in subagents", () => {
    const calls = mcpCalls(fixtureTree());
    expect(calls.map((c) => c.tool).sort()).toEqual([
      "get_session",
      "list_events",
      "list_events",
      "list_sessions",
    ]);
    expect(calls.every((c) => c.payload && !("error" in c.payload))).toBe(true);
  });

  it("builds rows and a sessions table, with get_session beside the results", () => {
    const { rows, sessions } = ingest(
      { results: [], rows: [], sessions: [] },
      { calls: mcpCalls(fixtureTree()) },
    );
    // Sorted by session, source, agent, run, then model.
    expect(rows.map((r) => [r.session_id, r.model, r.cost_usd])).toEqual([
      ["session_A", "claude-haiku-5-5", 0.003],
      ["session_A", "claude-opus-5-5", 2.004],
    ]);
    expect(rows[0]!).toMatchObject({
      session_created_at: "2026-01-01T00:00:00Z",
      environment: "anthropic_cloud",
    });
    const a = sessions.find((s) => s.session_id === "session_A")!;
    expect(a).toMatchObject({
      title: 'Title, with "quotes"',
      result_total_cost_usd: 2.007,
      get_session_cost_usd: 1.95,
      coverage: "modelUsage",
      history: "newest-page",
      as_of: "2026-01-01T08:00:00Z",
    });
    const b = sessions.find((s) => s.session_id === "session_B")!;
    expect(b.coverage).toBe("no-server-usage");
  });
});

describe("ccrPayload", () => {
  it("reads an inline payload before a quoted pointer, and the pointer when inline is cut short", () => {
    const dir = mkdtempSync(join(tmpdir(), "usage-ptr-"));
    const f = join(dir, "x.txt");
    writeFileSync(f, JSON.stringify({ ccr: { data: [], from: "file" } }));
    const inline = `${JSON.stringify({ ccr: { data: [{ text: `Output has been saved to ${f}. Done.` }], from: "inline" } })}`;
    expect(ccrPayload(inline)).toMatchObject({ from: "inline" });
    expect(ccrPayload(`Output saved to: ${f}\nPreview: {"ccr":{"data":[{"a":`)).toMatchObject({
      from: "file",
    });
  });

  // A list_events page whose text held a raw U+0007 inside a string lost all its events (P1-83e).
  const raw = (o: object) =>
    JSON.stringify({ ccr: o })
      .replace(/\\u0007/g, "\u0007")
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t");

  it("reads a raw control character inside a string, as json.loads(strict=False) does", () => {
    const text = raw({ data: [{ text: "bell\u0007 tab\t newline\n end" }], has_more: false });
    expect(text).toContain("\u0007");
    expect(text).toContain("\n");
    expect(() => JSON.parse(text)).toThrow(/control character/);
    expect(ccrPayload(text)).toEqual({
      data: [{ text: "bell\u0007 tab\t newline\n end" }],
      has_more: false,
    });
  });

  it("still refuses a raw control character outside a string", () => {
    expect(() => ccrPayload('{"ccr":{"a":1,\u0007"b":2}}')).toThrow();
  });

  it("keeps the events of a page with a raw control character, through mcpCalls", () => {
    const root = mkdtempSync(join(tmpdir(), "usage-ctl-"));
    mkdirSync(join(root, "-proj"));
    const page = raw({
      data: [
        { created_at: "2026-01-01T08:00:00Z", result: { uuid: "r1", total_cost_usd: 1 } },
        { created_at: "2026-01-01T07:00:00Z", assistant: { message: { content: "x\u0007" } } },
      ],
      has_more: false,
    });
    writeFileSync(
      join(root, "-proj", "s.jsonl"),
      [
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "t1",
                name: "mcp__claude-code-remote__list_events",
                input: { session_id: "session_A" },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: page }] },
            ],
          },
        }),
      ].join("\n"),
    );
    const [call] = mcpCalls(root);
    expect(call!.payload).not.toHaveProperty("error");
    expect(call!.payload!.data).toHaveLength(2);
    expect(resultRecords([call!]).map((r) => r.uuid)).toEqual(["r1"]);
  });

  it("reports a persisted-output pointer it cannot follow, rather than returning nothing", () => {
    expect(() => ccrPayload("Output has been saved to somewhere unreadable.")).toThrow(/pointer/);
    expect(ccrPayload("no payload here")).toBeNull();
  });
});

describe("reconcile", () => {
  const r = (cost: number, run_from: string, run_total_usd: number | string) => ({
    session_id: "s",
    source: "modelUsage",
    cost_usd: cost,
    run_from,
    as_of: run_from,
    run_total_usd,
  });
  const session = [{ session_id: "s", coverage: "modelUsage" }];

  it("passes when each run's rows sum to that run's total within half a cent", () => {
    const out = reconcile([r(1.0049, T(1), 3), r(1.9951, T(1), 3), r(2, T(5), 2)], session);
    expect(out).toEqual({ sessions: 1, mismatches: [] });
  });

  it("names a run whose rows are half a cent or more off its total", () => {
    const out = reconcile([r(1, T(1), 1.01)], session);
    expect(out.mismatches.map((m) => [m.session_id, m.run])).toEqual([["s", T(1)]]);
  });

  it("names a run with no total", () => {
    const out = reconcile([r(1, T(1), "")], session);
    expect(out.mismatches.map((m) => m.run)).toEqual([T(1)]);
  });

  it("names a session read with usage and no rows", () => {
    expect(reconcile([], session).mismatches.map((m) => m.session_id)).toEqual(["s"]);
  });
});

describe("listedSessions", () => {
  it("keeps each session's newest listing, whatever order the pages were read in", () => {
    const page = (updated_at: string) => ({
      tool: "list_sessions",
      input: {},
      payload: { data: [{ id: "s1", updated_at }] },
      file: "f",
    });
    const calls = [page("2026-01-03T00:00:00Z"), page("2026-01-01T00:00:00Z")];
    expect(listedSessions(calls as never).map((s) => s.updated_at)).toEqual([
      "2026-01-03T00:00:00Z",
    ]);
  });
});

describe("staleSessions", () => {
  it("lists cloud sessions updated since their stored get_session reading, and ones never read", () => {
    const listed = [
      { id: "s1", updated_at: T(2), environment_kind: "anthropic_cloud" },
      { id: "s2", updated_at: T(1), environment_kind: "anthropic_cloud" },
      { id: "s3", updated_at: T(1), environment_kind: "anthropic_cloud" },
      { id: "s4", updated_at: T(3), environment_kind: "bridge" },
    ];
    const stored = [
      { session_id: "s1", read_updated_at: T(1) },
      { session_id: "s2", read_updated_at: T(1) },
      { session_id: "s3", read_updated_at: "" },
    ];
    expect(staleSessions(listed, stored)).toEqual(["s1", "s3"]);
  });
});

// A list_events page of assistant events and results, as mcpCalls returns it.
const eventsCall = (sid: string, data: object[], payload: object = {}, input: object = {}) => ({
  tool: "list_events",
  input: { session_id: sid, kinds: ["assistant", "result"], limit: 100, ...input },
  payload: { data, ...payload },
  file: "f",
  at: "",
});
// A server `assistant` event: the message as it arrives, with the agent fields beside it.
const serverEvent = (
  id: string,
  model: string,
  out: number,
  agent: Record<string, unknown> = {},
  content: object[] = [],
  at = T(1),
) => ({
  created_at: at,
  assistant: {
    internal_anthropic_catchall: {
      ...agent,
      message: {
        id,
        model,
        role: "assistant",
        stop_reason: null,
        content,
        usage: { input_tokens: 1, output_tokens: out, cache_read_input_tokens: 0 },
      },
    },
  },
});
const OPUS = "claude-opus-5-5";
const HAIKU = "claude-haiku-5-5";

describe("eventRecords", () => {
  it("keeps one record per message, with no message text, and no synthetic model", () => {
    const recs = eventRecords([
      eventsCall(S.id, [
        serverEvent("m1", OPUS, 8, { agent_id: "ac41", subagent_type: "Explore" }, [
          { type: "text", text: "private words" },
        ]),
        serverEvent("m2", "<synthetic>", 0, {}),
      ]),
    ]);
    expect(recs.map((r) => r.message_id)).toEqual(["m1"]);
    expect(JSON.stringify(recs)).not.toContain("private words");
    expect(Object.keys(recs[0]!).sort()).toEqual([
      "agent_id",
      "agent_type",
      "message_id",
      "model",
      "parent_tool_use_id",
      "session_id",
      "thinking",
      "timestamp",
      "usage",
      "webSearch",
    ]);
  });

  it("keeps each event's agent_id, parent_tool_use_id and type as the server gave them, unresolved", () => {
    const recs = eventRecords([
      eventsCall(S.id, [
        serverEvent("m1", OPUS, 8, {
          agent_id: "ac41",
          subagent_type: "Explore",
          parent_tool_use_id: "toolu_1",
        }),
        serverEvent("m2", OPUS, 1, { parent_tool_use_id: "toolu_1" }),
        serverEvent("m3", OPUS, 1, {}),
      ]),
    ]);
    expect(
      Object.fromEntries(
        recs.map((r) => [r.message_id, [r.agent_id, r.parent_tool_use_id, r.agent_type]]),
      ),
    ).toEqual({
      m1: ["ac41", "toolu_1", "Explore"],
      m2: ["", "toolu_1", ""],
      m3: ["", "", ""],
    });
  });

  it("reads no event from a call whose payload did not parse, or is missing", () => {
    const call = (payload: object | null) => ({
      tool: "list_events",
      input: { session_id: S.id },
      payload,
      file: "f",
      at: "",
    });
    expect(eventRecords([call({ error: "unparsed" }), call(null)] as never)).toEqual([]);
  });
});

describe("assistantEventRows: agents named when rows are built", () => {
  it("names each agent: a bare id gets agent-, main stays main, a parent_tool_use_id joins its agent", () => {
    const rows = assistantEventRows(S, [
      serverEvent("m1", OPUS, 1, {
        agent_id: "ac41",
        subagent_type: "Explore",
        parent_tool_use_id: "toolu_1",
      }),
      serverEvent("m2", OPUS, 1, { parent_tool_use_id: "toolu_1" }),
      serverEvent("m3", OPUS, 1, {}),
      serverEvent("m4", OPUS, 1, { parent_tool_use_id: "toolu_9" }),
    ]);
    expect(Object.fromEntries(rows.map((r) => [r.agent_id, [r.agent_type, r.requests]]))).toEqual({
      "agent-ac41": ["Explore", 2],
      main: ["main", 1],
      toolu_9: ["(unknown)", 1],
    });
  });

  it("gives each event row its session's created_at and environment", () => {
    const rows = assistantEventRows(S, [
      serverEvent("m1", OPUS, 1, { agent_id: "ac41", subagent_type: "Explore" }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      session_id: S.id,
      session_created_at: S.created_at,
      environment: S.environment,
    });
  });
});

type EventRecords = ReturnType<typeof mergeEvents>;

describe("mergeEvents", () => {
  const rec = (id: string, out: number, agent = "agent-a") => ({
    message_id: id,
    session_id: S.id,
    agent_id: agent,
    parent_tool_use_id: "",
    agent_type: "Explore",
    model: OPUS,
    timestamp: T(1),
    usage: { in: 1, out, cr: 0, cw5m: 0, cw1h: 0 },
    thinking: 0,
    webSearch: 0,
  });
  // Every order of a list, so a merge is checked against each order of the readings.
  const permutations = <X>(xs: X[]): X[][] =>
    xs.length <= 1
      ? [xs]
      : xs.flatMap((x, i) =>
          permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]),
        );

  it("keeps the larger output of a message, whichever harvest read it first", () => {
    expect(mergeEvents([rec("m1", 4)], [rec("m1", 50)])).toEqual([rec("m1", 50)]);
    expect(mergeEvents([rec("m1", 50)], [rec("m1", 4)])).toEqual([rec("m1", 50)]);
  });

  it("keeps the non-empty agent_id, parent_tool_use_id and agent_type, in either order", () => {
    const bare = { ...rec("m1", 7, ""), parent_tool_use_id: "toolu_1", agent_type: "" };
    const named = { ...rec("m1", 7, "ac41"), parent_tool_use_id: "", agent_type: "Plan" };
    const want = { ...rec("m1", 7, "ac41"), parent_tool_use_id: "toolu_1", agent_type: "Plan" };
    expect(mergeEvents([bare], [named])).toEqual([want]);
    expect(mergeEvents([named], [bare])).toEqual([want]);
  });

  it("keeps the key order of a single reading when the same reading is merged again", () => {
    const [one] = eventRecords([
      eventsCall(S.id, [
        serverEvent("m1", OPUS, 8, { agent_id: "ac41", subagent_type: "Explore" }, [], T(1)),
      ]),
    ]);
    const [again] = mergeEvents([one!], [one!]);
    expect(JSON.stringify(again)).toBe(JSON.stringify(one));
  });

  it("keeps the later timestamp, in either order, when two readings differ only in time", () => {
    const early = { ...rec("m1", 5), timestamp: T(2) };
    const late = { ...rec("m1", 5), timestamp: T(3) };
    expect(mergeEvents([early], [late])).toEqual([late]);
    expect(mergeEvents([late], [early])).toEqual([late]);
  });

  it("gives one record for every order of several readings of one message", () => {
    const readings = [
      { ...rec("m1", 4, ""), parent_tool_use_id: "toolu_1", agent_type: "" },
      { ...rec("m1", 50, "ac41"), timestamp: T(3) },
      { ...rec("m1", 50, "ac42"), timestamp: T(2), agent_type: "Plan" },
      { ...rec("m1", 9, ""), agent_type: "", timestamp: T(5) },
    ];
    const outs = permutations(readings).map((p) =>
      JSON.stringify(p.reduce<EventRecords>((acc, r) => mergeEvents(acc, [r]), [])),
    );
    expect(new Set(outs).size).toBe(1);
    expect(JSON.parse(outs[0]!)).toEqual([
      {
        ...rec("m1", 50, "ac42"),
        parent_tool_use_id: "toolu_1",
        agent_type: "Plan",
        timestamp: T(5),
      },
    ]);
  });

  it("keeps the larger model and session_id of a message, in either order of readings", () => {
    const small = { ...rec("m1", 5), model: HAIKU, session_id: "session_test0000" };
    const big = { ...rec("m1", 5), model: OPUS, session_id: S.id };
    expect(mergeEvents([small], [big])).toEqual([big]);
    expect(mergeEvents([big], [small])).toEqual([big]);
  });

  it("keeps the later of two timestamps that are one instant written two ways, in either order", () => {
    const bare = { ...rec("m1", 5), timestamp: "2026-01-02T01:00:00Z" };
    const fraction = { ...rec("m1", 5), timestamp: "2026-01-02T01:00:00.000Z" };
    expect(mergeEvents([bare], [fraction])).toEqual([bare]);
    expect(mergeEvents([fraction], [bare])).toEqual([bare]);
  });

  it("keeps the reading with more input when the outputs are equal, in either order", () => {
    const usage = { out: 5, cr: 0, cw5m: 0, cw1h: 0 };
    const small = { ...rec("m1", 5), usage: { ...usage, in: 1 } };
    const big = { ...rec("m1", 5), usage: { ...usage, in: 9 } };
    expect(mergeEvents([small], [big])).toEqual([big]);
    expect(mergeEvents([big], [small])).toEqual([big]);
  });

  it("keeps the reading with more thinking or web searches when the usage is equal, in either order", () => {
    const quiet = rec("m1", 5);
    const busy = { ...rec("m1", 5), thinking: 3, webSearch: 2 };
    expect(mergeEvents([quiet], [busy])).toEqual([busy]);
    expect(mergeEvents([busy], [quiet])).toEqual([busy]);
  });
});

describe("ingest: assistant events", () => {
  it("writes per-agent rows for a session with no transcript, with output as a floor", () => {
    const st = ingest(empty as never, {
      calls: [
        eventsCall(S.id, [
          serverEvent("m1", OPUS, 8, { agent_id: "ac41", subagent_type: "Explore" }),
          serverEvent("m2", HAIKU, 3, { agent_id: "ac41", subagent_type: "Explore" }),
        ]),
      ] as never,
    });
    expect(
      st.rows.map((r) => [
        r.source,
        r.agent_id,
        r.agent_type,
        r.model,
        r.requests,
        r.output_tokens,
        r.unfinished_requests,
      ]),
    ).toEqual([
      ["assistant-events", "agent-ac41", "Explore", HAIKU, 1, 3, 1],
      ["assistant-events", "agent-ac41", "Explore", OPUS, 1, 8, 1],
    ]);
    expect(st.events).toHaveLength(2);
  });

  it("leaves a message the transcript holds to the transcript's row", () => {
    const messages = transcriptMessages(S, {
      main: "",
      agents: [
        {
          id: "agent-ac41",
          meta: { agentType: "Explore" },
          text: tline("m1", OPUS, 100),
        },
      ],
    });
    const st = ingest(empty as never, {
      messages,
      calls: [
        eventsCall(S.id, [
          serverEvent("m1", OPUS, 8, { agent_id: "ac41", subagent_type: "Explore" }),
          serverEvent("m2", OPUS, 3, { agent_id: "ac41", subagent_type: "Explore" }),
        ]),
      ] as never,
    });
    expect(
      st.rows.filter((r) => r.source === "transcript").map((r) => [r.agent_id, r.output_tokens]),
    ).toEqual([["agent-ac41", 100]]);
    expect(
      st.rows
        .filter((r) => r.source === "assistant-events")
        .map((r) => [r.agent_id, r.requests, r.output_tokens]),
    ).toEqual([["agent-ac41", 1, 3]]);
    expect(st.events).toHaveLength(2);
  });

  it("names an untranscribed message's agent from a transcribed message's parent_tool_use_id", () => {
    const messages = transcriptMessages(S, {
      main: "",
      agents: [
        {
          id: "agent-ac41",
          meta: { agentType: "Explore" },
          text: tline("m1", OPUS, 100),
        },
      ],
    });
    const st = ingest(empty as never, {
      messages,
      calls: [
        eventsCall(S.id, [
          serverEvent("m1", OPUS, 8, {
            agent_id: "ac41",
            subagent_type: "Explore",
            parent_tool_use_id: "toolu_1",
          }),
          serverEvent("m2", OPUS, 3, { parent_tool_use_id: "toolu_1" }),
        ]),
      ] as never,
    });
    expect(agentRows(st)).toEqual([["agent-ac41", "Explore", OPUS, 1]]);
    expect(
      st.rows.filter((r) => r.source === "assistant-events").map((r) => r.output_tokens),
    ).toEqual([3]);
  });

  it("leaves the cloud total and the residual exactly where the results put them", () => {
    const results = [listEvents(S.id, [rev(T(1), 2, { [OPUS]: mu(2) })]), getSession(S.id, 2.5)];
    const withEvents = [
      eventsCall(
        S.id,
        [
          rev(T(1), 2, { [OPUS]: mu(2) }),
          serverEvent("m1", OPUS, 8, { agent_id: "ac41", subagent_type: "Explore" }),
        ],
        {},
      ),
      getSession(S.id, 2.5),
    ];
    const cloud = (st: Store) =>
      JSON.stringify(
        st.rows.filter((r) => r.source === "modelUsage" || r.source === "get_session-residual"),
      );
    const plain = ingest(empty as never, { calls: results as never });
    const both = ingest(empty as never, { calls: withEvents as never });
    expect(both.rows.some((r) => r.source === "assistant-events")).toBe(true);
    expect(cloud(both as never)).toBe(cloud(plain as never));
    expect(both.sessions).toEqual(plain.sessions);
  });

  it("reads the same rows and events in either order of harvests", () => {
    const h1 = [
      eventsCall(S.id, [
        serverEvent("m1", OPUS, 4, { agent_id: "ac41", subagent_type: "Explore" }),
        serverEvent("m2", HAIKU, 9, { agent_id: "ac42", subagent_type: "Plan" }),
      ]),
    ];
    const h2 = [
      eventsCall(S.id, [
        serverEvent("m1", OPUS, 50, { agent_id: "ac41", subagent_type: "Explore" }),
        serverEvent("m3", OPUS, 2, { agent_id: "ac41", subagent_type: "Explore" }),
      ]),
    ];
    const ab = harvest(h2, harvest(h1));
    const ba = harvest(h1, harvest(h2));
    expect(ab.rows).toEqual(ba.rows);
    expect(ab.events).toEqual(ba.events);
    expect(
      ab.rows
        .filter((r) => r.agent_id === "agent-ac41" && r.model === OPUS)
        .map((r) => [r.requests, r.output_tokens]),
    ).toEqual([[2, 52]]);
  });
});

// The agent rows of a store, as [agent, type, model, requests], sorted.
const agentRows = (st: Store) =>
  st.rows
    .filter((r) => r.source === "assistant-events")
    .map((r) => [r.agent_id, r.agent_type, r.model, r.requests])
    .sort((a, b) => (String(a) < String(b) ? -1 : 1));
const permutationsOf = <X>(xs: X[]): X[][] =>
  xs.length <= 1
    ? [xs]
    : xs.flatMap((x, i) =>
        permutationsOf([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]),
      );

describe("ingest: a parent_tool_use_id is named by whichever harvest holds its agent", () => {
  const m1 = serverEvent("m1", OPUS, 4, { parent_tool_use_id: "toolu_1" }, [], T(1));
  const m2 = serverEvent(
    "m2",
    OPUS,
    6,
    { agent_id: "a1", subagent_type: "Explore", parent_tool_use_id: "toolu_1" },
    [],
    T(2),
  );

  it("gives agent-a1 with 2 requests in either order of harvests", () => {
    const ab = harvest([eventsCall(S.id, [m1, m2])], harvest([eventsCall(S.id, [m1])]));
    const ba = harvest([eventsCall(S.id, [m1])], harvest([eventsCall(S.id, [m1, m2])]));
    expect(agentRows(ab)).toEqual([["agent-a1", "Explore", OPUS, 2]]);
    expect(agentRows(ba)).toEqual([["agent-a1", "Explore", OPUS, 2]]);
    expect(ab.events).toEqual(ba.events);
  });

  it("heals a parent-only message that is never read again, when a later harvest names its agent", () => {
    const st = harvest([eventsCall(S.id, [m2])], harvest([eventsCall(S.id, [m1])]));
    expect(agentRows(st)).toEqual([["agent-a1", "Explore", OPUS, 2]]);
  });
});

describe("ingest: a parent_tool_use_id is named within its own session", () => {
  it("leaves another session's parent-only message to its own tool call", () => {
    const other = "session_test0002";
    const st = harvest([
      eventsCall(S.id, [
        serverEvent(
          "m1",
          OPUS,
          4,
          { agent_id: "a1", subagent_type: "Explore", parent_tool_use_id: "toolu_1" },
          [],
          T(1),
        ),
      ]),
      eventsCall(other, [serverEvent("m2", OPUS, 6, { parent_tool_use_id: "toolu_1" }, [], T(2))]),
    ]);
    expect(
      st.rows
        .filter((r) => r.source === "assistant-events")
        .map((r) => [r.session_id, r.agent_id, r.agent_type, r.requests])
        .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)),
    ).toEqual([
      [S.id, "agent-a1", "Explore", 1],
      [other, "toolu_1", "(unknown)", 1],
    ]);
  });
});

describe("ingest: an agent's type", () => {
  it("is its first known type within one harvest; only an agent with no typed event is (unknown)", () => {
    const st = harvest([
      eventsCall(S.id, [
        serverEvent("m1", OPUS, 1, { agent_id: "a1", subagent_type: "Explore" }, [], T(1)),
        serverEvent("m2", OPUS, 1, { agent_id: "a1" }, [], T(2)),
        serverEvent("m3", OPUS, 1, { agent_id: "a2" }, [], T(3)),
      ]),
    ]);
    expect(agentRows(st)).toEqual([
      ["agent-a1", "Explore", OPUS, 2],
      ["agent-a2", "(unknown)", OPUS, 1],
    ]);
  });

  it("is the first type an agent's events name, when a later event names another", () => {
    const st = harvest([
      eventsCall(S.id, [
        serverEvent("m1", OPUS, 1, { agent_id: "a1", subagent_type: "Explore" }, [], T(1)),
        serverEvent("m2", OPUS, 1, { agent_id: "a1", subagent_type: "Plan" }, [], T(2)),
      ]),
    ]);
    expect(agentRows(st)).toEqual([["agent-a1", "Explore", OPUS, 2]]);
  });

  it("is not erased by a later harvest's event for the agent that has no type, in either order", () => {
    // The untyped event is the earlier one, so a row named by its first event would say (unknown).
    const bare = serverEvent("m1", OPUS, 1, { agent_id: "a1" }, [], T(1));
    const typed = serverEvent(
      "m2",
      OPUS,
      1,
      { agent_id: "a1", subagent_type: "Explore" },
      [],
      T(2),
    );
    const want = [["agent-a1", "Explore", OPUS, 2]];
    expect(
      agentRows(harvest([eventsCall(S.id, [bare])], harvest([eventsCall(S.id, [typed])]))),
    ).toEqual(want);
    expect(
      agentRows(harvest([eventsCall(S.id, [typed])], harvest([eventsCall(S.id, [bare])]))),
    ).toEqual(want);
  });
});

describe("ingest: harvest order", () => {
  const sets: { name: string; pages: object[][] }[] = [
    {
      name: "a parent-only message, then its agent",
      pages: [
        [serverEvent("m1", OPUS, 4, { parent_tool_use_id: "toolu_1" }, [], T(1))],
        [
          serverEvent("m1", OPUS, 4, { parent_tool_use_id: "toolu_1" }, [], T(1)),
          serverEvent(
            "m2",
            OPUS,
            6,
            { agent_id: "a1", subagent_type: "Explore", parent_tool_use_id: "toolu_1" },
            [],
            T(2),
          ),
        ],
      ],
    },
    {
      name: "types, repeats with larger output, and a main-thread message",
      pages: [
        [
          serverEvent("m5", OPUS, 3, { agent_id: "a2", subagent_type: "Plan" }, [], T(3)),
          serverEvent("m6", HAIKU, 2, {}, [], T(4)),
        ],
        [
          serverEvent("m5", OPUS, 30, { agent_id: "a2" }, [], T(3)),
          serverEvent("m7", OPUS, 1, { parent_tool_use_id: "toolu_2" }, [], T(4)),
        ],
        [
          serverEvent("m8", OPUS, 4, { parent_tool_use_id: "toolu_2" }, [], T(5)),
          serverEvent("m5", OPUS, 30, { agent_id: "a2", subagent_type: "Plan" }, [], T(3)),
        ],
      ],
    },
    {
      name: "equal output at two times, and a time that is the same instant as text",
      pages: [
        [serverEvent("m9", OPUS, 5, { agent_id: "b1", subagent_type: "Explore" }, [], T(1))],
        [serverEvent("m9", OPUS, 5, { agent_id: "b1", subagent_type: "Explore" }, [], T(6))],
        [
          serverEvent("m9", OPUS, 2, {}, [], T(2)),
          serverEvent("m10", OPUS, 1, { agent_id: "b2" }, [], T(2)),
        ],
      ],
    },
  ];
  for (const { name, pages } of sets)
    it(`gives byte-identical events and ledger rows in every order of pages: ${name}`, () => {
      const outs = permutationsOf(pages.map((p) => eventsCall(S.id, p))).map((calls) => {
        const st = calls.reduce<Store>((stored, call) => harvest([call], stored), empty);
        return JSON.stringify(st.events) + toCsv(st.rows as never, COLUMNS);
      });
      expect(new Set(outs).size).toBe(1);
      expect(outs[0]).toContain("agent-");
    });
});

// One harvest's transcript root: each page is a list_events result, as the harness writes it.
function harvestRoot(pages: object[][]) {
  const root = mkdtempSync(join(tmpdir(), "usage-ledger-cli-"));
  mkdirSync(join(root, "-proj"), { recursive: true });
  writeFileSync(
    join(root, "-proj", "sess.jsonl"),
    pages
      .map((data, i) => {
        const id = `toolu_${i}`;
        const use = {
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id,
                name: "mcp__claude-code-remote__list_events",
                input: { session_id: S.id, kinds: ["assistant", "result"], limit: 100 },
              },
            ],
          },
        };
        const res = {
          type: "user",
          timestamp: T(9),
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: id,
                content: JSON.stringify({ ccr: { data, has_more: false } }),
              },
            ],
          },
        };
        return `${JSON.stringify(use)}\n${JSON.stringify(res)}`;
      })
      .join("\n") + "\n",
  );
  return root;
}

const CLI = fileURLToPath(new URL("../../scripts/model-bakeoff/usage-ledger.mjs", import.meta.url));
const OUTPUTS = ["results.jsonl", "events.jsonl", "messages.jsonl", "sessions.csv", "ledger.csv"];

// Runs `mcp` once per harvest into one store, and returns the bytes of every output file.
function storeAfter(harvests: object[][][]) {
  const out = mkdtempSync(join(tmpdir(), "usage-ledger-out-"));
  for (const pages of harvests) {
    const r = spawnSync(
      process.execPath,
      [CLI, "mcp", "--root", harvestRoot(pages), "--out", out],
      {
        encoding: "utf8",
      },
    );
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  }
  return Object.fromEntries(
    OUTPUTS.map((f) => [f, existsSync(join(out, f)) ? readFileSync(join(out, f), "utf8") : null]),
  );
}

describe("usage-ledger CLI: a page harvested again writes the same bytes", () => {
  const P = [
    serverEvent("m1", OPUS, 8, { agent_id: "ac41", subagent_type: "Explore" }, [], T(1)),
    serverEvent("m2", HAIKU, 3, {}, [], T(2)),
  ];
  const Q = [
    serverEvent("m1", OPUS, 50, { agent_id: "ac41", subagent_type: "Explore" }, [], T(1)),
    serverEvent("m3", OPUS, 2, { agent_id: "ac42", subagent_type: "Plan" }, [], T(3)),
  ];

  it("harvesting the same page twice gives the bytes of one harvest", () => {
    expect(storeAfter([[P], [P]])).toEqual(storeAfter([[P]]));
  });

  it("after a reverse-order harvest, a repeated page changes no byte, and either order agrees", () => {
    const once = storeAfter([[Q], [P]]);
    expect(storeAfter([[Q], [P], [P]])).toEqual(once);
    expect(storeAfter([[P], [Q]])).toEqual(once);
  });
});
