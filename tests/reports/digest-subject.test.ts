import { describe, it, expect } from "vitest";
import { digestSubject } from "../../src/reports/digest.js";
import type { AttentionItem, ReadyItem } from "../../src/alerts/attention.js";

const item = (over: Partial<AttentionItem> & { key: string }): AttentionItem => ({
  kind: "vuln",
  siteName: "Acme",
  title: `title of ${over.key}`,
  severity: "warning",
  metric: 1,
  ...over,
});

const ready = (ageDays?: number): ReadyItem => ({
  siteName: "Acme",
  reportType: "Maintenance",
  period: "2026-09",
  dashboardUrl: "https://example.com/s/acme",
  ...(ageDays === undefined ? {} : { ageDays }),
});

const subject = (over: Partial<Parameters<typeof digestSubject>[0]> = {}): string =>
  digestSubject({
    date: "2026-10-07",
    readyForYourYes: [],
    needsAttention: [],
    changes: { added: [], worse: [] },
    lastSentOn: "2026-10-01",
    ...over,
  });

describe("digestSubject", () => {
  it("names a new critical line, its ask, and how many more", () => {
    const needsAttention = [
      item({ key: "w", title: "a warning" }),
      item({ key: "b", siteName: "Beta", severity: "critical", title: "beta down" }),
      item({ key: "c", severity: "critical", title: "vuln exhausted", ask: "merge #12" }),
    ];
    expect(
      subject({
        needsAttention,
        readyForYourYes: [ready(3)],
        changes: { added: ["w", "c"], worse: ["b"] },
      }),
    ).toBe("Your fleet — 2026-10-07: Act: Acme — vuln exhausted: merge #12 (+1 more)");
  });

  it("counts a critical line that got worse, or gained an ask, and drops the ask when absent", () => {
    const needsAttention = [item({ key: "c", severity: "critical", title: "site down" })];
    expect(subject({ needsAttention, changes: { added: [], worse: ["c"] } })).toBe(
      "Your fleet — 2026-10-07: Act: Acme — site down",
    );
    expect(subject({ needsAttention, changes: { added: ["c#new ask"], worse: [] } })).toBe(
      "Your fleet — 2026-10-07: Act: Acme — site down",
    );
  });

  it("ignores a standing critical line", () => {
    const needsAttention = [item({ key: "c", severity: "critical" })];
    expect(subject({ needsAttention, readyForYourYes: [ready()] })).toBe(
      "Your fleet — 2026-10-07: 1 report ready for your yes",
    );
  });

  it("counts reports and names the oldest once it is a day old", () => {
    expect(subject({ readyForYourYes: [ready(0), ready()] })).toBe(
      "Your fleet — 2026-10-07: 2 reports ready for your yes",
    );
    expect(subject({ readyForYourYes: [ready(1), ready(4), ready(0)] })).toBe(
      "Your fleet — 2026-10-07: 3 reports ready for your yes — oldest 4 days",
    );
  });

  it("counts only the reports that need his yes, and says so when none does (R19)", () => {
    const own = { ...ready(6), sendsOnItsOwn: "Thu 01-07, 8:07am PT" };
    expect(subject({ readyForYourYes: [own, ready()] })).toBe(
      "Your fleet — 2026-10-07: 1 report ready for your yes",
    );
    expect(subject({ readyForYourYes: [own] })).toBe(
      "Your fleet — 2026-10-07: 1 report sends without a click",
    );
    const blocked = { ...ready(6), blockedOnly: true as const };
    expect(subject({ readyForYourYes: [blocked, ready()] })).toContain(": 1 report ready");
    expect(subject({ readyForYourYes: [blocked] })).not.toMatch(/ready|click/);
  });

  it("names the first new line in render order when no report waits", () => {
    const needsAttention = [
      item({ key: "a1", siteName: "Acme", title: "old" }),
      item({ key: "b1", siteName: "Beta", title: "beta new" }),
      item({ key: "a2", siteName: "Acme", title: "acme new" }),
    ];
    expect(subject({ needsAttention, changes: { added: ["b1", "a2"], worse: [] } })).toBe(
      "Your fleet — 2026-10-07: 2 new — acme new",
    );
  });

  it("names a non-critical line that got worse instead of saying no change", () => {
    const needsAttention = [
      item({ key: "lh:a", kind: "lighthouse", title: "Lighthouse dropped" }),
      item({ key: "b" }),
    ];
    expect(subject({ needsAttention, changes: { added: [], worse: ["lh:a"] } })).toBe(
      "Your fleet — 2026-10-07: 1 worse — Lighthouse dropped",
    );
  });

  it("matches a key or its ask sub-keys, never a key it is merely a prefix of", () => {
    const needsAttention = [
      item({ key: "vuln:a", severity: "critical", title: "a vuln" }),
      item({ key: "vuln:ab", severity: "critical", title: "ab vuln" }),
    ];
    expect(subject({ needsAttention, changes: { added: ["vuln:ab#x"], worse: [] } })).toBe(
      "Your fleet — 2026-10-07: Act: Acme — ab vuln",
    );
  });

  it("flattens whitespace and caps the suffix", () => {
    const needsAttention = [
      item({ key: "c", severity: "critical", title: "line one\r\nline two", ask: "x".repeat(300) }),
    ];
    const s = subject({ needsAttention, changes: { added: ["c"], worse: [] } });
    expect(s).not.toMatch(/[\r\n]/);
    expect(s.startsWith("Your fleet — 2026-10-07: Act: Acme — line one line two: xxx")).toBe(true);
    expect(s.length).toBe("Your fleet — 2026-10-07: ".length + 150);
    expect(s.endsWith("…")).toBe(true);
  });

  it("never cuts an emoji in half at the cap", () => {
    const needsAttention = [
      item({ key: "c", siteName: "S", severity: "critical", title: "a".repeat(139) + "🔥🔥🔥" }),
    ];
    const s = subject({ needsAttention, changes: { added: ["c"], worse: [] } });
    expect(s).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(() => encodeURIComponent(s)).not.toThrow();
    expect(s.endsWith("a…")).toBe(true);
  });

  it("says no change on a heartbeat, and first digest with nothing behind it", () => {
    const needsAttention = [item({ key: "a" })];
    expect(subject({ needsAttention })).toBe("Your fleet — 2026-10-07: no change since 2026-10-01");
    expect(subject({ needsAttention, lastSentOn: null })).toBe(
      "Your fleet — 2026-10-07: first digest",
    );
  });
});
