import { describe, it, expect } from "vitest";
import { latelyView } from "../../src/lib/overview/view.js";
import { event, report, snapshot } from "./fixtures.js";

/**
 * #2071: a site's launch (its `site_launched` event) and the Launch report sent for the
 * same site on the same Pacific day are one Lately line, at the later of the two times.
 */

const NOW = new Date("2026-10-27T18:00:00.000Z");
const SITE = () => "Acme";
const LAUNCHED = "Site launched, now in our care";

const launched = (ts: string, siteId = "recA") =>
  event({ id: `l-${ts}`, type: "site_launched", siteId, ts, summary: "x" });

describe("#2071: a launch is one Lately line", () => {
  it("the launch event and the Launch report on the same day, for the same site, are one line", () => {
    const v = latelyView(
      snapshot({
        feedEvents: [launched("2026-10-27T10:00:00.000Z")],
        reports: [
          report({
            id: "rL",
            reportId: "REP-L",
            reportType: "Launch",
            siteId: "recA",
            sentAt: "2026-10-27T17:00:00.000Z",
          }),
        ],
      }),
      SITE,
      NOW,
    );
    expect(v.lines).toHaveLength(1);
    const [line] = v.lines;
    expect(line!.text).toBe(`${LAUNCHED}; launch report sent`);
    expect(line!.site).toBe("Acme");
    // The later of the two: the report's time, 10:00am PT.
    expect(line!.atIso).toBe("2026-10-27T17:00:00.000Z");
    expect(line!.whenTime).toBe("10:00am");
  });

  it("the later time is the event's when the event comes after the report", () => {
    const v = latelyView(
      snapshot({
        feedEvents: [launched("2026-10-27T17:30:00.000Z")],
        reports: [
          report({
            reportId: "REP-L",
            reportType: "Launch",
            siteId: "recA",
            sentAt: "2026-10-27T17:00:00.000Z",
          }),
        ],
      }),
      SITE,
      NOW,
    );
    expect(v.lines.map((l) => l.atIso)).toEqual(["2026-10-27T17:30:00.000Z"]);
  });

  it("a launch and a Launch report on different Pacific days are two lines", () => {
    // 11:30pm PT on Oct 26, and 1am PT on Oct 27: two Pacific days, one UTC day.
    const v = latelyView(
      snapshot({
        feedEvents: [launched("2026-10-27T06:30:00.000Z")],
        reports: [
          report({
            reportId: "REP-L",
            reportType: "Launch",
            siteId: "recA",
            sentAt: "2026-10-27T08:00:00.000Z",
          }),
        ],
      }),
      SITE,
      NOW,
    );
    expect(v.lines.map((l) => l.text)).toEqual(["Launch report sent", LAUNCHED]);
  });

  it("a launch and a Launch report for different sites are two lines", () => {
    const v = latelyView(
      snapshot({
        feedEvents: [launched("2026-10-27T10:00:00.000Z", "recA")],
        reports: [
          report({
            reportId: "REP-L",
            reportType: "Launch",
            siteId: "recR",
            sentAt: "2026-10-27T17:00:00.000Z",
          }),
        ],
      }),
      SITE,
      NOW,
    );
    expect(v.lines.map((l) => l.text).sort()).toEqual(["Launch report sent", LAUNCHED].sort());
  });

  it("a report of another type on the same day stays its own line", () => {
    const v = latelyView(
      snapshot({
        feedEvents: [launched("2026-10-27T10:00:00.000Z")],
        reports: [
          report({
            reportId: "REP-M",
            reportType: "Maintenance",
            siteId: "recA",
            sentAt: "2026-10-27T17:00:00.000Z",
          }),
        ],
      }),
      SITE,
      NOW,
    );
    expect(v.lines.map((l) => l.text)).toEqual(["Maintenance report sent", LAUNCHED]);
  });

  it("a launch report sent with an override, or bounced, says so in the folded line", () => {
    const override = latelyView(
      snapshot({
        feedEvents: [launched("2026-10-27T10:00:00.000Z")],
        reports: [
          report({
            reportId: "REP-L",
            reportType: "Launch",
            siteId: "recA",
            sendOverride: true,
            sentAt: "2026-10-27T17:00:00.000Z",
          }),
        ],
      }),
      SITE,
      NOW,
    );
    expect(override.lines.map((l) => l.text)).toEqual([
      `${LAUNCHED}; launch report sent with an override`,
    ]);
    const bounced = latelyView(
      snapshot({
        feedEvents: [launched("2026-10-27T10:00:00.000Z")],
        reports: [
          report({
            reportId: "REP-L",
            reportType: "Launch",
            siteId: "recA",
            deliveryStatus: "bounced",
            sentAt: "2026-10-27T17:00:00.000Z",
          }),
        ],
      }),
      SITE,
      NOW,
    );
    expect(bounced.lines.map((l) => l.text)).toEqual([
      `${LAUNCHED}; launch report sent, then bounced`,
    ]);
  });

  it("a withdrawn Launch report is not folded and its launch stays one line", () => {
    const v = latelyView(
      snapshot({
        feedEvents: [launched("2026-10-27T10:00:00.000Z")],
        reports: [
          report({
            reportId: "REP-L",
            reportType: "Launch",
            siteId: "recA",
            withdrawnAt: "2026-10-27T11:00:00.000Z",
            sentAt: "2026-10-27T17:00:00.000Z",
          }),
        ],
      }),
      SITE,
      NOW,
    );
    expect(v.lines.map((l) => l.text)).toEqual([LAUNCHED]);
  });

  const sent = (reportId: string, sentAt: string, over = {}) =>
    report({ id: reportId, reportId, reportType: "Launch", siteId: "recA", sentAt, ...over });
  const lines = (feedEvents: ReturnType<typeof event>[], reports: ReturnType<typeof report>[]) =>
    latelyView(snapshot({ feedEvents, reports }), SITE, NOW).lines.map((l) => [l.whenTime, l.text]);

  it("the override's own event is said by the launch's line, whichever event is listed first", () => {
    const launch = launched("2026-10-27T16:00:05.000Z");
    const override = event({
      id: "o",
      type: "report_sent_with_override",
      siteId: "recA",
      ts: "2026-10-27T16:00:01.000Z",
      summary: "x",
      data: { reportId: "REP-L" },
    });
    for (const events of [
      [launch, override],
      [override, launch],
    ])
      expect(lines(events, [sent("REP-L", "2026-10-27T16:00:00.000Z")])).toEqual([
        ["9:00am", `${LAUNCHED}; launch report sent with an override`],
      ]);
  });

  it("an override of another report keeps its own line", () => {
    const override = event({
      id: "o",
      type: "report_sent_with_override",
      siteId: "recA",
      ts: "2026-10-27T15:00:00.000Z",
      summary: "x",
      data: { reportId: "REP-M" },
    });
    expect(
      lines(
        [launched("2026-10-27T16:00:05.000Z"), override],
        [sent("REP-L", "2026-10-27T16:00:00.000Z")],
      ),
    ).toHaveLength(2);
  });

  it("with two Launch reports that day, the launch takes the one sent nearest to it", () => {
    expect(
      lines(
        [launched("2026-10-27T16:00:05.000Z")],
        [sent("REP-2", "2026-10-27T17:30:00.000Z"), sent("REP-1", "2026-10-27T16:00:00.000Z")],
      ),
    ).toEqual([
      ["10:30am", "Launch report sent"],
      ["9:00am", `${LAUNCHED}; launch report sent`],
    ]);
  });

  it("two launches do not both claim one report", () => {
    expect(
      lines(
        [launched("2026-10-27T16:00:00.000Z"), launched("2026-10-27T17:00:00.000Z")],
        [sent("REP-1", "2026-10-27T16:00:00.000Z")],
      ).filter(([, t]) => t!.includes("report")),
    ).toHaveLength(1);
  });

  it("a test send is not the launch's report", () => {
    expect(
      lines(
        [launched("2026-10-27T16:00:00.000Z")],
        [sent("REP-T", "2026-10-27T16:00:00.000Z", { approvedBy: "test send" })],
      ),
    ).toEqual([["9:00am", LAUNCHED]]);
  });
});
