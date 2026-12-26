import { describe, it, expect, vi, beforeEach } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const runReport = vi.fn();
vi.mock("@google-analytics/data", () => ({
  // Constructable mock — `new BetaAnalyticsDataClient(...)`. Arrow fns can't be `new`ed.
  BetaAnalyticsDataClient: vi.fn().mockImplementation(function () {
    return { runReport };
  }),
}));
const adminRequest = vi.fn();
vi.mock("google-auth-library", () => ({
  JWT: vi.fn().mockImplementation(function (opts: unknown) {
    return { __opts: opts, request: adminRequest };
  }),
}));

import {
  fetchDailyEngaged,
  fetchPeriodUsers,
  fetchReportVisits,
  measuredHostnames,
  nightlyDateHours,
  reportWindows,
  REPORT_WINDOW_DAYS,
} from "../../../src/reports/ga/client.js";
import { JWT } from "google-auth-library";

// Real temp key file (JWT is mocked, so contents need only be valid JSON).
const keyPath = join(tmpdir(), `ga-key-${process.pid}.json`);
writeFileSync(
  keyPath,
  JSON.stringify({ client_email: "sa@proj.iam.gserviceaccount.com", private_key: "PEM" }),
);

function resp(value: number) {
  return [{ rows: [{ metricValues: [{ value: String(value) }] }] }];
}

beforeEach(() => {
  runReport.mockReset();
  adminRequest.mockReset();
  vi.mocked(JWT).mockClear();
});

describe("fetchPeriodUsers", () => {
  const start = new Date("2026-05-03T00:00:00Z");
  const end = new Date("2026-06-02T00:00:00Z");

  it("queries the current window then the equal-length previous window", async () => {
    runReport.mockResolvedValueOnce(resp(666)).mockResolvedValueOnce(resp(540));

    const out = await fetchPeriodUsers(
      { propertyId: "471880366", subjects: ["tucker@reddoorla.com"], keyPath, hostnames: [] },
      start,
      end,
    );

    expect(out).toEqual({ current: 666, previous: 540 });

    // Current window = the report period, verbatim.
    expect(runReport.mock.calls[0]![0].dateRanges[0]).toEqual({
      startDate: "2026-05-03",
      endDate: "2026-06-02",
    });
    // Previous window = same length (30d span), ending the day before periodStart.
    expect(runReport.mock.calls[1]![0].dateRanges[0]).toEqual({
      startDate: "2026-04-02",
      endDate: "2026-05-02",
    });
    // Property + metric.
    expect(runReport.mock.calls[0]![0].property).toBe("properties/471880366");
    expect(runReport.mock.calls[0]![0].metrics).toEqual([{ name: "activeUsers" }]);
  });

  it("trims the property id into the resource name, as the analytics audit does", async () => {
    runReport.mockResolvedValue(resp(1));
    await fetchPeriodUsers(
      { propertyId: " 471880366\n", subjects: ["s@x"], keyPath, hostnames: [] },
      start,
      end,
    );
    expect(runReport.mock.calls[0]![0].property).toBe("properties/471880366");
  });

  it("builds a JWT with the impersonation subject + analytics.readonly scope", async () => {
    runReport.mockResolvedValue(resp(1));
    await fetchPeriodUsers(
      { propertyId: "1", subjects: ["imp@reddoorla.com"], keyPath, hostnames: [] },
      start,
      end,
    );

    const opts = vi.mocked(JWT).mock.calls[0]![0] as {
      subject: string;
      scopes: string[];
      email: string;
    };
    expect(opts.subject).toBe("imp@reddoorla.com");
    expect(opts.scopes).toContain("https://www.googleapis.com/auth/analytics.readonly");
    expect(opts.email).toBe("sa@proj.iam.gserviceaccount.com");
  });

  it("defaults to 0 when a window has no rows", async () => {
    runReport.mockResolvedValue([{ rows: [] }]);
    const out = await fetchPeriodUsers(
      { propertyId: "1", subjects: ["s@x.com"], keyPath, hostnames: [] },
      start,
      end,
    );
    expect(out).toEqual({ current: 0, previous: 0 });
  });

  it("fails over to the next subject on an auth error and warns", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    runReport
      .mockRejectedValueOnce(Object.assign(new Error("7 PERMISSION_DENIED"), { code: 7 }))
      .mockResolvedValueOnce(resp(10))
      .mockResolvedValueOnce(resp(8));

    const out = await fetchPeriodUsers(
      {
        propertyId: "1",
        subjects: ["dead@reddoorla.com", "reports@reddoorla.com"],
        keyPath,
        hostnames: [],
      },
      start,
      end,
    );

    expect(out).toEqual({ current: 10, previous: 8 });
    // One JWT per attempted subject, in configured order.
    const subjectsTried = vi
      .mocked(JWT)
      .mock.calls.map((c) => (c[0] as { subject: string }).subject);
    expect(subjectsTried).toEqual(["dead@reddoorla.com", "reports@reddoorla.com"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("GA subject failover"));
    warn.mockRestore();
  });

  it("throws the last error when every subject fails auth (caller soft-fails)", async () => {
    runReport
      .mockRejectedValueOnce(Object.assign(new Error("first"), { code: 7 }))
      .mockRejectedValueOnce(Object.assign(new Error("last"), { code: 7 }));
    await expect(
      fetchPeriodUsers(
        { propertyId: "1", subjects: ["a@x.com", "b@x.com"], keyPath, hostnames: [] },
        start,
        end,
      ),
    ).rejects.toThrow("last");
  });

  it("does NOT fail over on a non-auth error", async () => {
    runReport.mockRejectedValue(new Error("socket hang up"));
    await expect(
      fetchPeriodUsers(
        { propertyId: "1", subjects: ["a@x.com", "b@x.com"], keyPath, hostnames: [] },
        start,
        end,
      ),
    ).rejects.toThrow("socket hang up");
    expect(vi.mocked(JWT)).toHaveBeenCalledTimes(1);
  });
});

describe("measuredHostnames", () => {
  it("returns the apex and its www twin, whichever the site row carries", () => {
    expect(measuredHostnames("https://reddoorla.com/")).toEqual([
      "reddoorla.com",
      "www.reddoorla.com",
    ]);
    expect(measuredHostnames("https://www.beachfrontdentistry.com/")).toEqual([
      "beachfrontdentistry.com",
      "www.beachfrontdentistry.com",
    ]);
  });

  it("treats a subdomain as its own host, so staging is never the production apex", () => {
    expect(measuredHostnames("https://staging.reddoorla.com/")).toEqual([
      "staging.reddoorla.com",
      "www.staging.reddoorla.com",
    ]);
  });

  it("returns nothing for a value that is not an http(s) URL, leaving the query unfiltered", () => {
    // Unfiltered is the deliberate fallback: a filter matching nothing would
    // report zero users, which is a worse lie than reporting noise.
    for (const bad of ["", "not a url", "file:///etc/passwd", "reddoorla.com"]) {
      expect(measuredHostnames(bad)).toEqual([]);
    }
  });
});

describe("fetchPeriodUsers host filtering", () => {
  const start = new Date("2026-05-03T00:00:00Z");
  const end = new Date("2026-06-02T00:00:00Z");

  it("asks GA4 for the site's own hosts only, in both windows", async () => {
    runReport.mockResolvedValueOnce(resp(87)).mockResolvedValueOnce(resp(176));

    await fetchPeriodUsers(
      {
        propertyId: "1",
        subjects: ["s@x.com"],
        keyPath,
        hostnames: ["reddoorla.com", "www.reddoorla.com"],
      },
      start,
      end,
    );

    expect(runReport.mock.calls).toHaveLength(2);
    for (const call of runReport.mock.calls) {
      expect(call[0]!.dimensionFilter).toEqual({
        filter: {
          fieldName: "hostName",
          inListFilter: { values: ["reddoorla.com", "www.reddoorla.com"] },
        },
      });
    }
  });

  it("sends no filter at all when there is no usable hostname", async () => {
    runReport.mockResolvedValue(resp(1));
    await fetchPeriodUsers(
      { propertyId: "1", subjects: ["s@x.com"], keyPath, hostnames: [] },
      start,
      end,
    );
    expect(runReport.mock.calls[0]![0]).not.toHaveProperty("dimensionFilter");
  });
});

/** Whole days in an inclusive YYYY-MM-DD range. */
function inclusiveDays(r: { startDate: string; endDate: string }): number {
  return (Date.parse(r.endDate) - Date.parse(r.startDate)) / 86_400_000 + 1;
}

describe("reportWindows (P1-73)", () => {
  const LA = "America/Los_Angeles";

  it("is the 30 days that ended the day before yesterday in the property's timezone, then the 30 before (#1724)", () => {
    expect(REPORT_WINDOW_DAYS).toBe(30);
    // 2026-10-26T15:06Z is 8:06am PT on 10-26: the day before yesterday is 10-24.
    expect(reportWindows(new Date("2026-10-26T15:06:00Z"), LA)).toEqual({
      current: { startDate: "2026-09-25", endDate: "2026-10-24" },
      previous: { startDate: "2026-08-26", endDate: "2026-09-24" },
    });
  });

  it("never includes the day still in progress, nor the one GA may still be counting: 07:16Z is 12:16am PT", () => {
    // The 12:16am PT 10-25 draft queried endDate 2026-10-25, a 16-minute-old day.
    const w = reportWindows(new Date("2026-10-25T07:16:00Z"), LA);
    expect(w.current.endDate).toBe("2026-10-23");
    expect(w.current.startDate).toBe("2026-09-24");
  });

  it("cuts the day in the property's timezone, not UTC: 10:30pm PT 10-25 is already 10-26 in UTC", () => {
    const w = reportWindows(new Date("2026-10-26T05:30:00Z"), LA);
    expect(w.current.endDate).toBe("2026-10-23");
    // A property east of UTC is already a day ahead at the same instant.
    expect(reportWindows(new Date("2026-10-26T05:30:00Z"), "Asia/Tokyo").current.endDate).toBe(
      "2026-10-24",
    );
  });

  it("spans exactly 30 inclusive days in each window, back to back, across a DST change", () => {
    // 2026-11-01 is the PT fall-back; 2026-03-08 the spring-forward.
    for (const now of ["2026-11-15T20:00:00Z", "2026-03-20T20:00:00Z", "2026-01-01T07:59:00Z"]) {
      const w = reportWindows(new Date(now), LA);
      expect(inclusiveDays(w.current)).toBe(30);
      expect(inclusiveDays(w.previous)).toBe(30);
      expect(Date.parse(w.current.startDate) - Date.parse(w.previous.endDate)).toBe(86_400_000);
    }
  });

  it("refuses a timezone it cannot read rather than falling back to UTC", () => {
    expect(() => reportWindows(new Date("2026-10-26T15:06:00Z"), "")).toThrow(/timezone/i);
    expect(() => reportWindows(new Date("2026-10-26T15:06:00Z"), "Not/AZone")).toThrow();
  });
});

describe("fetchReportVisits (P1-73)", () => {
  const query = {
    propertyId: "471880366",
    subjects: ["s@x.com"],
    keyPath,
    hostnames: ["erpfunds.com", "www.erpfunds.com"],
  };

  it("reads the property's timezone, then counts engaged sessions on the site's hosts in both windows", async () => {
    adminRequest.mockResolvedValue({ data: { timeZone: "America/Los_Angeles" } });
    runReport.mockResolvedValueOnce(resp(217)).mockResolvedValueOnce(resp(215));

    const out = await fetchReportVisits(query, new Date("2026-10-25T07:16:00Z"));

    expect(out).toEqual({ current: 217, previous: 215 });
    expect(adminRequest.mock.calls[0]![0].url).toBe(
      "https://analyticsadmin.googleapis.com/v1beta/properties/471880366",
    );
    expect(runReport.mock.calls).toHaveLength(2);
    expect(runReport.mock.calls[0]![0].dateRanges).toEqual([
      { startDate: "2026-09-24", endDate: "2026-10-23" },
    ]);
    expect(runReport.mock.calls[1]![0].dateRanges).toEqual([
      { startDate: "2026-08-25", endDate: "2026-09-23" },
    ]);
    for (const call of runReport.mock.calls) {
      expect(call[0]!.property).toBe("properties/471880366");
      expect(call[0]!.metrics).toEqual([{ name: "engagedSessions" }]);
      const [range] = call[0]!.dateRanges;
      const inList = (fieldName: string, values: string[]) => ({
        filter: { fieldName, inListFilter: { values } },
      });
      expect(call[0]!.dimensionFilter).toEqual({
        andGroup: {
          expressions: [
            inList("hostName", ["erpfunds.com", "www.erpfunds.com"]),
            {
              notExpression: {
                andGroup: {
                  expressions: [
                    inList("screenResolution", ["800x600", "412x915", "390x844"]),
                    inList("dateHour", nightlyDateHours(range, "America/Los_Angeles")),
                    inList("sessionDefaultChannelGroup", ["Direct"]),
                  ],
                },
              },
            },
          ],
        },
      });
    }
  });

  it("throws when the property reports no timezone, so the caller soft-fails instead of guessing UTC", async () => {
    adminRequest.mockResolvedValue({ data: {} });
    await expect(fetchReportVisits(query, new Date("2026-10-26T15:06:00Z"))).rejects.toThrow(
      /timezone/i,
    );
    expect(runReport).not.toHaveBeenCalled();
  });

  it("fails over to the next subject when the timezone read is refused", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    adminRequest
      .mockRejectedValueOnce(Object.assign(new Error("unauthorized_client"), { code: 401 }))
      .mockResolvedValueOnce({ data: { timeZone: "America/Los_Angeles" } });
    runReport.mockResolvedValue(resp(3));
    const out = await fetchReportVisits(
      { ...query, subjects: ["dead@x.com", "live@x.com"] },
      new Date("2026-10-26T15:06:00Z"),
    );
    expect(out).toEqual({ current: 3, previous: 3 });
    expect(vi.mocked(JWT).mock.calls.map((c) => (c[0] as { subject: string }).subject)).toEqual([
      "dead@x.com",
      "live@x.com",
    ]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("GA subject failover"));
    warn.mockRestore();
  });

  it("does not fail over when the timezone read fails for a reason that is not auth", async () => {
    adminRequest.mockRejectedValue(
      Object.assign(new Error("backend error"), { response: { status: 500 } }),
    );
    await expect(
      fetchReportVisits(
        { ...query, subjects: ["a@x.com", "b@x.com"] },
        new Date("2026-10-26T15:06:00Z"),
      ),
    ).rejects.toThrow("backend error");
    expect(adminRequest).toHaveBeenCalledTimes(1);
    expect(runReport).not.toHaveBeenCalled();
  });
});

describe("fetchDailyEngaged once its caller has given up (#2097)", () => {
  it("does not try the next subject", async () => {
    const late = new AbortController();
    runReport.mockImplementationOnce(async () => {
      late.abort(new Error("read timed out after 30 s"));
      throw Object.assign(new Error("7 PERMISSION_DENIED"), { code: 7 });
    });
    const query = {
      propertyId: "1",
      subjects: ["a@x.com", "b@x.com"],
      keyPath,
      hostnames: ["x.com"],
    };
    const range = { startDate: "2026-11-01", endDate: "2026-11-02" };
    await expect(fetchDailyEngaged(query, range, late.signal)).rejects.toThrow("timed out");
    expect(runReport).toHaveBeenCalledTimes(1);
  });
});

describe("fetchDailyEngaged", () => {
  const range = { startDate: "2026-11-01", endDate: "2026-11-02" };
  const query = {
    propertyId: "471880366",
    subjects: ["tucker@reddoorla.com"],
    keyPath,
    hostnames: measuredHostnames("https://reddoorla.com/"),
  };

  it("runs one daily engagedSessions report over the range, on the site's own hosts", async () => {
    runReport.mockResolvedValueOnce([{ rows: [] }]);
    await fetchDailyEngaged(query, range);

    expect(runReport).toHaveBeenCalledTimes(1);
    const req = runReport.mock.calls[0]![0];
    expect(req.property).toBe("properties/471880366");
    expect(req.dateRanges).toEqual([range]);
    expect(req.dimensions).toEqual([{ name: "date" }]);
    expect(req.metrics).toEqual([{ name: "engagedSessions" }]);
    expect(req.dimensionFilter.filter.fieldName).toBe("hostName");
    expect(req.dimensionFilter.filter.inListFilter.values).toEqual(
      expect.arrayContaining(["reddoorla.com"]),
    );
  });

  it("maps GA's YYYYMMDD dates to YYYY-MM-DD counts", async () => {
    runReport.mockResolvedValueOnce([
      {
        rows: [
          { dimensionValues: [{ value: "20261101" }], metricValues: [{ value: "12" }] },
          { dimensionValues: [{ value: "20261102" }], metricValues: [{ value: "7" }] },
        ],
      },
    ]);
    const out = await fetchDailyEngaged(query, range);
    expect(out).toEqual(
      new Map([
        ["2026-11-01", 12],
        ["2026-11-02", 7],
      ]),
    );
  });

  it("throws, rather than returning an empty map, when runReport rejects", async () => {
    runReport.mockRejectedValueOnce(new Error("quota blew up"));
    await expect(fetchDailyEngaged(query, range)).rejects.toThrow("quota blew up");
  });

  // Review round 1, Group E: the metric must be a whole number, or the read fails.
  it("throws, rather than reading 0, when a day's metric is not a whole number", async () => {
    runReport.mockResolvedValueOnce([
      { rows: [{ dimensionValues: [{ value: "20261101" }], metricValues: [{ value: "abc" }] }] },
    ]);
    await expect(fetchDailyEngaged(query, range)).rejects.toThrow(/non-numeric/);
  });

  // Review round 2, Group B (X18): a decimal or a suffixed number is a failed read too.
  it.each(["1.5", "3x"])(
    "throws, rather than reading a number, when a metric is %s",
    async (bad) => {
      runReport.mockResolvedValueOnce([
        { rows: [{ dimensionValues: [{ value: "20261101" }], metricValues: [{ value: bad }] }] },
      ]);
      await expect(fetchDailyEngaged(query, range)).rejects.toThrow(/non-numeric/);
    },
  );

  it("throws when a row's date is not YYYYMMDD", async () => {
    runReport.mockResolvedValueOnce([
      { rows: [{ dimensionValues: [{ value: "2026-11-01" }], metricValues: [{ value: "3" }] }] },
    ]);
    await expect(fetchDailyEngaged(query, range)).rejects.toThrow(/non-date row/);
  });

  // Review round 1, Group E: one subject's auth failure falls through to the next.
  it("fails over to the next subject on an auth error, and reads the second subject's rows", async () => {
    runReport
      .mockRejectedValueOnce(Object.assign(new Error("PERMISSION_DENIED"), { code: 7 }))
      .mockResolvedValueOnce([
        { rows: [{ dimensionValues: [{ value: "20261101" }], metricValues: [{ value: "9" }] }] },
      ]);
    const out = await fetchDailyEngaged(
      { ...query, subjects: ["first@reddoorla.com", "second@reddoorla.com"] },
      range,
    );
    expect(out).toEqual(new Map([["2026-11-01", 9]]));
    expect(runReport).toHaveBeenCalledTimes(2);
    expect(vi.mocked(JWT).mock.calls[0]![0]).toMatchObject({ subject: "first@reddoorla.com" });
    expect(vi.mocked(JWT).mock.calls[1]![0]).toMatchObject({ subject: "second@reddoorla.com" });
  });

  // Group C: a stalled GA call must not hold the job open after its row is written.
  it("passes a 30 s timeout as the call options of runReport", async () => {
    runReport.mockResolvedValueOnce([{ rows: [] }]);
    await fetchDailyEngaged(query, range);
    expect(runReport.mock.calls[0]![1]).toEqual({ timeout: 30_000 });
  });
});

describe("nightlyDateHours (R21)", () => {
  const LA = "America/Los_Angeles";

  it("is 10pm and 11pm Pacific on each day of the range, and nothing else", () => {
    expect(nightlyDateHours({ startDate: "2026-12-01", endDate: "2026-12-03" }, LA)).toEqual([
      "2026120122",
      "2026120123",
      "2026120222",
      "2026120223",
      "2026120322",
      "2026120323",
    ]);
  });

  it("keeps the same two Pacific hours on both sides of a daylight-saving change", () => {
    // 2026-11-01 is the fall-back, 2026-03-08 the spring-forward.
    expect(nightlyDateHours({ startDate: "2026-10-31", endDate: "2026-11-02" }, LA)).toEqual([
      "2026103122",
      "2026103123",
      "2026110122",
      "2026110123",
      "2026110222",
      "2026110223",
    ]);
    expect(nightlyDateHours({ startDate: "2026-03-07", endDate: "2026-03-08" }, LA)).toEqual([
      "2026030722",
      "2026030723",
      "2026030822",
      "2026030823",
    ]);
  });

  it("names the Pacific window in the property's own clock when that is not Pacific", () => {
    // 10pm PT is 1am ET the next day; the range is the property's days.
    expect(
      nightlyDateHours({ startDate: "2026-12-01", endDate: "2026-12-02" }, "America/New_York"),
    ).toEqual(["2026120101", "2026120102", "2026120201", "2026120202"]);
    // UTC has no daylight saving, so the window moves an hour there on 11-01.
    expect(nightlyDateHours({ startDate: "2026-11-01", endDate: "2026-11-02" }, "UTC")).toEqual([
      "2026110105",
      "2026110106",
      "2026110206",
      "2026110207",
    ]);
  });
});

/** One GA4 session, as far as the report's filter reads it. */
type Session = {
  hostName: string;
  screenResolution: string;
  dateHour: string;
  sessionDefaultChannelGroup: string;
};

/** GA4's own evaluation of a dimension filter, over one session. */
function passes(f: Record<string, never> | undefined, s: Session): boolean {
  const expr = f as unknown as {
    filter?: { fieldName: keyof Session; inListFilter: { values: string[] } };
    andGroup?: { expressions: never[] };
    orGroup?: { expressions: never[] };
    notExpression?: never;
  };
  if (!expr) return true;
  if (expr.filter) {
    // GA4 refuses a query on a dimension it does not know; undefined here is that.
    const value = s[expr.filter.fieldName];
    if (value === undefined) throw new Error(`no such dimension: ${expr.filter.fieldName}`);
    return expr.filter.inListFilter.values.includes(value);
  }
  if (expr.andGroup) return expr.andGroup.expressions.every((e) => passes(e, s));
  if (expr.orGroup) return expr.orGroup.expressions.some((e) => passes(e, s));
  if (expr.notExpression) return !passes(expr.notExpression, s);
  throw new Error(`unread filter: ${JSON.stringify(f)}`);
}

describe("fetchReportVisits leaves Reddoor's own monitoring out (R21)", () => {
  const MONITOR: Session = {
    hostName: "reddoorla.com",
    screenResolution: "800x600",
    dateHour: "2026121022",
    sessionDefaultChannelGroup: "Direct",
  };

  async function counted(sessions: Session[], timeZone = "America/Los_Angeles") {
    adminRequest.mockResolvedValue({ data: { timeZone } });
    runReport.mockImplementation(async (req) => [
      {
        rows: [
          {
            metricValues: [
              { value: String(sessions.filter((s) => passes(req.dimensionFilter, s)).length) },
            ],
          },
        ],
      },
    ]);
    const { current } = await fetchReportVisits(
      { propertyId: "1", subjects: ["s@x.com"], keyPath, hostnames: ["reddoorla.com"] },
      new Date("2026-12-24T16:00:00Z"),
    );
    return current;
  }

  it.each(["800x600", "412x915", "390x844"])("drops a %s monitor session", async (screen) => {
    expect(await counted([{ ...MONITOR, screenResolution: screen }])).toBe(0);
    expect(await counted([{ ...MONITOR, screenResolution: screen, dateHour: "2026121023" }])).toBe(
      0,
    );
  });

  it("keeps a session on any other screen", async () => {
    expect(await counted([{ ...MONITOR, screenResolution: "1440x900" }])).toBe(1);
  });

  it("keeps a session outside 10pm to midnight Pacific", async () => {
    expect(await counted([{ ...MONITOR, dateHour: "2026121021" }])).toBe(1);
    expect(await counted([{ ...MONITOR, dateHour: "2026121100" }])).toBe(1);
    // 10pm UTC, which is 2pm Pacific on a property that reports in UTC.
    expect(await counted([{ ...MONITOR, dateHour: "2026121022" }], "UTC")).toBe(1);
    expect(await counted([{ ...MONITOR, dateHour: "2026121106" }], "UTC")).toBe(0);
  });

  it("keeps a session that did not arrive Direct", async () => {
    expect(await counted([{ ...MONITOR, sessionDefaultChannelGroup: "Organic Search" }])).toBe(1);
  });

  it("keeps every real visitor who meets one or two of the three conditions", async () => {
    const real: Session[] = [
      { ...MONITOR, screenResolution: "390x844", dateHour: "2026121014" },
      { ...MONITOR, screenResolution: "390x844", sessionDefaultChannelGroup: "Paid Social" },
      { ...MONITOR, screenResolution: "1920x1080" },
      {
        ...MONITOR,
        screenResolution: "1920x1080",
        dateHour: "2026121009",
        sessionDefaultChannelGroup: "Organic Search",
      },
    ];
    expect(await counted([...real, MONITOR])).toBe(real.length);
  });

  it("filters the comparison window by its own dates", async () => {
    adminRequest.mockResolvedValue({ data: { timeZone: "America/Los_Angeles" } });
    runReport.mockResolvedValue(resp(1));
    await fetchReportVisits(
      { propertyId: "1", subjects: ["s@x.com"], keyPath, hostnames: [] },
      new Date("2026-12-24T16:00:00Z"),
    );
    const [current, previous] = runReport.mock.calls.map(
      (c) =>
        c[0].dimensionFilter.notExpression.andGroup.expressions[1].filter.inListFilter
          .values as string[],
    );
    expect([current!.length, current![0], current!.at(-1)]).toEqual([
      60,
      "2026112422",
      "2026122323",
    ]);
    expect([previous!.length, previous![0], previous!.at(-1)]).toEqual([
      60,
      "2026102522",
      "2026112323",
    ]);
  });
});
