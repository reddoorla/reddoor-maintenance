import { describe, it, expect } from "vitest";
import {
  PRICES,
  formatCost,
  formatTable,
  mergeRecords,
  priceRequest,
  splitLines,
  summarise,
  usageRecords,
} from "../../scripts/model-bakeoff/lib/ledger.mjs";

type U = Partial<{
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
  cache_creation: { ephemeral_5m_input_tokens: number; ephemeral_1h_input_tokens: number };
}>;

const line = (id: string, model: string, usage: U, effort = "low", text = "") =>
  JSON.stringify({
    effort,
    timestamp: "2026-10-19T00:00:00Z",
    message: { id, model, role: "assistant", content: [{ type: "text", text }], usage },
  });

describe("usageRecords", () => {
  it("counts a message once however many lines repeat its usage, keeping the last", () => {
    const lines = [
      line("m1", "claude-opus-5-5", { input_tokens: 10, output_tokens: 5 }),
      line("m1", "claude-opus-5-5", { input_tokens: 10, output_tokens: 50 }),
      line("m1", "claude-opus-5-5", { input_tokens: 10, output_tokens: 500 }),
      line("m2", "claude-opus-5-5", { input_tokens: 1, output_tokens: 1 }),
    ];
    const { records, diag } = usageRecords(lines);
    expect(records).toHaveLength(2);
    expect(diag.repeats).toBe(2);
    const s = summarise(records);
    expect(s.total.requests).toBe(2);
    expect(s.total.output).toBe(501);
    expect(s.total.input).toBe(11);
  });

  it("ignores user lines and lines without usage", () => {
    const user = JSON.stringify({ message: { role: "user", content: 'has "usage" in it' } });
    expect(usageRecords([user, 'not json "usage"']).records).toHaveLength(0);
  });
});

describe("splitLines", () => {
  it("splits on LF only, so U+2028 and U+2029 inside a JSON string keep the record whole", () => {
    const text = [
      line("a", "claude-opus-5-5", { output_tokens: 1 }, "low", "x y"),
      line("b", "claude-opus-5-5", { output_tokens: 1 }, "low", "p q\rr"),
    ].join("\n");
    const lines = [...splitLines(text)];
    expect(lines).toHaveLength(2);
    expect(usageRecords(lines).records.map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("yields a final line with no trailing newline, and no empty tail", () => {
    expect([...splitLines("a\nb")]).toEqual(["a", "b"]);
    expect([...splitLines("a\nb\n")]).toEqual(["a", "b"]);
  });
});

describe("priceRequest", () => {
  const u = (o: Partial<Record<"in" | "out" | "cr" | "cw5m" | "cw1h", number>>) => {
    const v = { in: 0, out: 0, cr: 0, cw5m: 0, cw1h: 0, ...o };
    return { ...v, cw: v.cw5m + v.cw1h, ttlUnknown: false };
  };

  it("prices Haiku on its long-prompt card only above 100K prompt tokens", () => {
    const at = priceRequest("claude-haiku-5-5", u({ in: 1, cr: 99_999, out: 1_000_000 }));
    expect(at.longPrompt).toBe(false);
    expect(at.cost).toBeCloseTo((1 * 0.1 + 99_999 * 0.01 + 1_000_000 * 0.5) / 1e6, 10);
    const over = priceRequest("claude-haiku-5-5", u({ in: 1, cr: 100_000, out: 1_000_000 }));
    expect(over.longPrompt).toBe(true);
    expect(over.cost).toBeCloseTo((1 * 0.5 + 100_000 * 0.05 + 1_000_000 * 2.5) / 1e6, 10);
  });

  it("counts cache writes toward the 100K threshold", () => {
    expect(priceRequest("claude-haiku-5-5", u({ cw1h: 100_001 })).longPrompt).toBe(true);
  });

  it("has no long-prompt card for Opus or Sonnet", () => {
    expect(priceRequest("claude-opus-5-5", u({ cr: 500_000 })).longPrompt).toBe(false);
    expect(PRICES["claude-sonnet-5-5"]?.long).toBeUndefined();
  });

  it("prices 1-hour cache writes at 2x input and 5-minute ones at 1.25x", () => {
    expect(priceRequest("claude-opus-5-5", u({ cw1h: 1e6 })).cost).toBeCloseTo(8, 10);
    expect(priceRequest("claude-opus-5-5", u({ cw5m: 1e6 })).cost).toBeCloseTo(5, 10);
  });

  it("prices Sonnet 5.5 cache reads at 0.05x input, as the server bills them (P1-83e)", () => {
    // The P1-83e control agent: 129,127 cache reads, billed $0.10/M, not the usual 0.1x's $0.20/M.
    expect(priceRequest("claude-sonnet-5-5", u({ cr: 129_127 })).cost).toBeCloseTo(0.0129127, 10);
    expect(priceRequest("claude-opus-5-5", u({ cr: 1e6 })).cost).toBeCloseTo(0.2, 10);
  });

  // Every model a session, an agent file or a rule names today. Add a model here when it starts
  // to be used: one with no card prices at $0 in the usage ledger (O04-03).
  it.each([
    "claude-opus-5-5",
    "claude-opus-5-6",
    "claude-sonnet-5-5",
    "claude-sonnet-5-6",
    "claude-haiku-5-5",
    "claude-fable-5-1",
    "claude-fable-5-2",
  ])("prices every token class of %s above $0", (model) => {
    for (const k of ["in", "out", "cr", "cw5m", "cw1h"] as const)
      expect(priceRequest(model, u({ [k]: 1000 })).cost, k).toBeGreaterThan(0);
  });

  it("prices Fable 5.2, Opus 5.6 and Sonnet 5.6 at their published rates", () => {
    const card = (m: string) =>
      (["in", "out", "cr", "cw5m", "cw1h"] as const).map(
        (k) => priceRequest(m, u({ [k]: 1e6 })).cost,
      );
    expect(card("claude-fable-5-2")).toEqual([8, 40, 0.2, 10, 16]);
    expect(card("claude-opus-5-6")).toEqual([4, 20, 0.2, 5, 8]);
    expect(card("claude-sonnet-5-6")).toEqual([2, 10, 0.1, 2.5, 4]);
    // The models of the 30 days before October 2026 (reddoor-workspace#2).
    expect(card("claude-opus-5")).toEqual([5, 25, 0.5, 6.25, 10]);
    expect(card("claude-opus-4-5-20251101")).toEqual([5, 25, 0.5, 6.25, 10]);
    expect(card("claude-sonnet-5")).toEqual([2, 10, 0.2, 2.5, 4]);
    expect(card("claude-haiku-4-5-20251001")).toEqual([1, 5, 0.1, 1.25, 2]);
  });

  it("reports an unknown model as unpriced rather than guessing", () => {
    expect(priceRequest("claude-opus-0", u({ in: 1 })).cost).toBeNull();
  });
});

describe("summarise", () => {
  it("reports by message.model and effort, and splits cache writes by TTL", () => {
    const { records } = usageRecords([
      line("a", "claude-haiku-5-5", { output_tokens: 1 }, "low"),
      line("b", "claude-haiku-5-5", { output_tokens: 1 }, "medium"),
      line(
        "c",
        "claude-haiku-5-5",
        {
          cache_creation_input_tokens: 30,
          cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 },
        },
        "low",
      ),
      line("d", "claude-opus-0", { output_tokens: 1 }, "xhigh"),
    ]);
    const s = summarise(records);
    const key = (r: { model: string; effort: string }) => `${r.model}@${r.effort}`;
    expect(s.rows.map(key).sort()).toEqual([
      "claude-haiku-5-5@low",
      "claude-haiku-5-5@medium",
      "claude-opus-0@xhigh",
    ]);
    const low = s.rows.find((r) => key(r) === "claude-haiku-5-5@low")!;
    expect([low.requests, low.cacheWrite5m, low.cacheWrite1h]).toEqual([2, 10, 20]);
    expect(s.rows.find((r) => r.model === "claude-opus-0")!.priced).toBe(false);
    expect(s.total.priced).toBe(false);
  });

  it("prices cache writes with no TTL split at the 5-minute rate and counts them", () => {
    const { records } = usageRecords([
      line("a", "claude-opus-5-5", { cache_creation_input_tokens: 1e6 }),
    ]);
    const s = summarise(records);
    expect(s.total.cost).toBeCloseTo(5, 10);
    expect(s.total.ttlUnknown).toBe(1);
  });

  it("prices an incomplete TTL split's remainder at the 5-minute rate and flags it", () => {
    const { records } = usageRecords([
      line("a", "claude-opus-5-5", {
        cache_creation_input_tokens: 2e6,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1e6 },
      }),
    ]);
    const s = summarise(records);
    expect(s.total.cost).toBeCloseTo(8 + 5, 10);
    expect(s.total.ttlUnknown).toBe(1);
  });
});

// #1435: Claude Code writes a non-final request's usage from the start of its stream
// (`stop_reason: null`, output_tokens of 4 to 16), and never a final update for it.
describe("unfinished requests", () => {
  const ended = (id: string, out: number, stop_reason: string | null, effort = "low") =>
    JSON.stringify({
      effort,
      message: {
        id,
        model: "claude-opus-5-5",
        role: "assistant",
        content: [],
        usage: { output_tokens: out },
        stop_reason,
      },
    });

  it("marks a request unfinished when its last line has no stop_reason, and counts it", () => {
    const { records } = usageRecords([
      ended("m1", 8, null),
      ended("m2", 4, null),
      ended("m2", 900, "tool_use"),
      line("m3", "claude-opus-5-5", { output_tokens: 1 }),
    ]);
    expect(records.map((r) => [r.id, r.unfinished])).toEqual([
      ["m1", true],
      ["m2", false],
      ["m3", true],
    ]);
    expect(summarise(records).total.unfinished).toBe(2);
  });

  it("prints a cost that counts an unfinished request as a lower bound, with the count", () => {
    const { records } = usageRecords([
      ended("a", 1e6, "end_turn", "low"),
      ended("b", 1e6, "end_turn", "high"),
      ended("c", 1e6, null, "high"),
    ]);
    const table = formatTable(summarise(records));
    const row = (effort: string) => table.split("\n").find((l) => l.includes(`| ${effort} |`))!;
    expect(row("low")).toMatch(/\| \$20\.00 \|$/);
    expect(row("high")).toMatch(/\| ≥\$40\.00 \(1 of 2 unfinished\) \|$/);
    expect(table.split("\n").at(-1)).toMatch(/\| ≥\$60\.00 \(1 of 3 unfinished\) \|$/);
  });

  it("keeps a request's finished record over a stream-start copy, in a file and across files", () => {
    const [start, done] = [ended("m1", 8, null), ended("m1", 6864, "tool_use")];
    expect(usageRecords([start, done, start]).records[0]).toMatchObject({
      unfinished: false,
      usage: { out: 6864 },
    });
    const a = usageRecords([start, done]).records;
    const b = usageRecords([start]).records;
    for (const order of [
      [a, b],
      [b, a],
    ]) {
      expect(mergeRecords(order).records[0]).toMatchObject({
        unfinished: false,
        usage: { out: 6864 },
      });
    }
  });

  it("counts only priced rows' unfinished requests in a total that prices only those", () => {
    const { records } = usageRecords([
      ended("a", 1e6, "end_turn"),
      JSON.stringify({
        message: {
          id: "b",
          model: "claude-opus-0",
          role: "assistant",
          usage: { output_tokens: 1 },
        },
      }),
    ]);
    expect(formatTable(summarise(records)).split("\n").at(-1)).toMatch(
      /\| \$20\.00 \(priced rows only\) \|$/,
    );
  });

  it("formats a cost as unpriced, exact, or a lower bound", () => {
    expect(formatCost(null, 3, 5)).toBe("unpriced");
    expect(formatCost(1.234, 0, 5)).toBe("$1.23");
    expect(formatCost(1.23456, 2, 5, 4)).toBe("≥$1.2346 (2 of 5 unfinished)");
    // A record collected before #1435 carries no count: printed as it was.
    expect(formatCost(1.5, undefined, 5)).toBe("$1.50");
  });
});

describe("mergeRecords", () => {
  it("counts a message.id once across files, keeping the later file's record", () => {
    const a = usageRecords([line("m1", "claude-opus-5-5", { output_tokens: 5 })]).records;
    const b = usageRecords([
      line("m1", "claude-opus-5-5", { output_tokens: 9 }),
      line("m2", "claude-opus-5-5", { output_tokens: 1 }),
    ]).records;
    const { records, crossFileRepeats } = mergeRecords([a, b]);
    expect(crossFileRepeats).toBe(1);
    expect(summarise(records).total).toMatchObject({ requests: 2, output: 10 });
  });
});
