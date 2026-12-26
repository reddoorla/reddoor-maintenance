import { describe, it, expect } from "vitest";
import { buildSiteView } from "../../src/lib/site/view.js";
import { siteDashboardFromSnapshot } from "../../../src/dashboard/snapshot-views.js";
import { makeSubmissionRow } from "../../../tests/_helpers/submission-row.js";
import { healthy, snapshot } from "../overview/fixtures.js";
import { input } from "./fixtures.js";

// The alarm for a failed lead email has no age limit and says to acknowledge the
// lead on the site page, so the page must hold that lead however many came after it.

const NOW = new Date("2026-12-24T18:00:00.000Z");
const rows = (n: number, over: Parameters<typeof makeSubmissionRow>[0]) => [
  ...Array.from({ length: n }, (_, i) =>
    makeSubmissionRow({
      id: `new${i}`,
      siteId: "recA",
      submittedAt: new Date(Date.parse("2026-12-20T00:00:00.000Z") - i * 60_000).toISOString(),
    }),
  ),
  makeSubmissionRow({
    id: "old",
    siteId: "recA",
    submittedAt: "2026-11-10T21:47:05.419Z",
    notifyStatus: "failed",
    ...over,
  }),
];
const ACKED = { bounceAckAt: "2026-12-24T10:00:00.000Z" };

describe("an old lead whose email failed", () => {
  it.each([
    ["unacknowledged", {}, true],
    ["acknowledged", ACKED, false],
    ["spam", { status: "spam" }, false],
    ["sent", { notifyStatus: "sent" }, false],
  ] as const)("behind 25 newer leads, %s", (_name, over, listed) => {
    const i = input({ submissions: rows(25, over), now: NOW });
    const v = buildSiteView(i.site, i.reports, i.submissions, i.spam, i.now, i.alarm, null);
    const shown = v.submissions!.shown.map((s) => s.id);
    expect(shown).toHaveLength(listed ? 26 : 25);
    expect(shown.includes("old")).toBe(listed);
  });

  it.each([
    ["unacknowledged", {}, true],
    ["acknowledged", ACKED, false],
  ] as const)("behind 200 newer leads in the snapshot, %s", (_name, over, listed) => {
    const s = snapshot({
      sites: [healthy({ id: "recA", name: "Acme" })],
      slugById: new Map([["recA", "acme"]]),
      submissions: rows(200, over),
    });
    const d = siteDashboardFromSnapshot(s, "acme", NOW)!;
    expect(d.submissions.some((r) => r.id === "old")).toBe(listed);
    expect(d.submissions).toHaveLength(listed ? 201 : 200);
  });
});
