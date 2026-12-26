import { describe, it, expect } from "vitest";
import { readFile } from "node:fs/promises";
import {
  LAUNCH_CHECK_STEPS,
  blockingLines,
  formatLaunchCheck,
  hasSweepTokenLine,
  launchCheck,
  parseAllowMissing,
  type FetchedPage,
  type LaunchCheckDeps,
  type LaunchCheckLine,
  type LaunchCheckStep,
} from "../../src/recipes/launch-check.js";
import { runLaunchCheckCommand } from "../../src/cli/commands/launch-check.js";
import type { WebsiteRow } from "../../src/fleet/site-row.js";
import { websiteRowsFrom } from "../_helpers/raw-rows.js";
import { workflowPath } from "../build/_helpers/workflow-source.js";

const STREAM = "G-ABCDEFGHIJ";
const OTHER = "G-ZZZZZZZZZZ";
const URL_ = "https://www.example.com/";
const HOME = `<html><body><footer><a href="/privacy">Privacy</a></footer></body></html>`;

function row(fields: Record<string, unknown> = {}): WebsiteRow {
  return websiteRowsFrom([
    {
      id: "rec_site",
      fields: {
        Name: "Example Co",
        url: URL_,
        Status: "building",
        "point of contact": "owner@example.com",
        "maintenence freq": "Quarterly",
        "maintenance day": "2026-10-14",
        "GA4 property ID": "123456789",
        "Search Console property": "sc-domain:example.com",
        "Header image": [{ url: "", filename: "exampleHeader.jpg", type: "image/jpeg" }],
        "Git repo": "reddoorla/example-co",
        "Netlify ID": "nf-example",
        ...fields,
      },
    },
  ])[0]!;
}

/** The two Williamson rows as Turso held them on 2026-10-14. */
function williamson(): WebsiteRow {
  return websiteRowsFrom([
    {
      id: "recsAHrgOL2A6By0k",
      fields: {
        Name: "Williamson Construction Co",
        url: "http://www.williamson-construction.com/",
        Status: "building",
      },
    },
  ])[0]!;
}

/** A page served by Netlify unless it says otherwise, as every fleet site is. */
type Page = Omit<FetchedPage, "netlify"> & { netlify?: boolean };

function pages(map: Record<string, Page | Error>): LaunchCheckDeps["fetchPage"] {
  return async (url) => {
    const hit = map[url];
    if (hit instanceof Error) throw hit;
    if (hit) return { netlify: true, ...hit };
    return { status: 404, url, body: "<h1>404</h1>", netlify: true };
  };
}

/** Every dependency answering as a fully launched site's would. */
function goodDeps(over: Partial<LaunchCheckDeps> = {}): LaunchCheckDeps {
  return {
    subjects: () => ["reports@reddoorla.com", "backup@reddoorla.com"],
    readProperty: async () => ({ ok: true, users: 12 }),
    readStreams: async () => ({ ok: true, measurementIds: [STREAM] }),
    probeTag: async () => ({ loadedIds: [STREAM], failed: [] }),
    fetchPage: pages({
      [URL_]: { status: 200, url: URL_, body: HOME },
      "https://www.example.com/privacy": { status: 200, url: "", body: "<h1>Privacy</h1>" },
    }),
    readNetlifyDomains: async () => ["www.example.com", "example-co.netlify.app"],
    now: () => new Date("2026-10-14T12:00:00Z"),
    readSearch: async (r) => ({
      ok: true,
      propertyFound: true,
      property: r.searchConsoleProperty,
    }),
    readPrismicRepository: async () => "acme",
    readSweepWorkflow: async () =>
      "        PRISMIC_TOKEN_ACME: ${{ secrets.PRISMIC_TOKEN_ACME }}\n",
    ...over,
  };
}

function stateOf(lines: LaunchCheckLine[], step: LaunchCheckStep): string {
  return lines.find((l) => l.step === step)!.state;
}

function detailOf(lines: LaunchCheckLine[], step: LaunchCheckStep): string {
  return lines.find((l) => l.step === step)!.detail;
}

describe("launchCheck", () => {
  it("passes every step on a fully launched site, one line per step in order", async () => {
    const lines = await launchCheck(row(), goodDeps());
    expect(lines.map((l) => l.step)).toEqual([...LAUNCH_CHECK_STEPS]);
    expect(lines.filter((l) => l.state !== "ok")).toEqual([]);
  });

  it("does not hold a launch for a missing Reddoor contact: that only warns at approve (P1-127)", async () => {
    const lines = await launchCheck(row({ "Reddoor contact": undefined }), goodDeps());
    expect(lines.find((l) => l.step === "contact")?.state).toBe("ok");
  });

  it("fails Williamson on every step it was missing on 2026-10-14", async () => {
    const lines = await launchCheck(williamson(), goodDeps());
    expect(Object.fromEntries(lines.map((l) => [l.step, l.state]))).toEqual({
      url: "missing",
      contact: "missing",
      schedule: "missing",
      "header-image": "missing",
      "ga-property": "missing",
      "ga-tag": "missing",
      canonical: "unverified",
      privacy: "unverified",
      "search-console": "missing",
      // The fixture carries no Git repo, so the fleet sweeps cannot clone it.
      "prismic-token": "missing",
    });
    expect(detailOf(lines, "url")).toContain("is not https://");
    expect(detailOf(lines, "contact")).toContain("recipients-missing");
  });

  describe("schedule", () => {
    it("is missing when the frequency is set but maintenance_day is blank", async () => {
      const lines = await launchCheck(row({ "maintenance day": undefined }), goodDeps());
      expect(stateOf(lines, "schedule")).toBe("missing");
      expect(detailOf(lines, "schedule")).toContain("maintenance_day is blank");
    });

    it("accepts an explicit None with no day", async () => {
      const lines = await launchCheck(
        row({ "maintenence freq": "None", "maintenance day": undefined }),
        goodDeps(),
      );
      expect(stateOf(lines, "schedule")).toBe("ok");
    });

    it("is missing when testing_freq is set but testing_day is blank", async () => {
      const lines = await launchCheck(row({ "testing freq": "Yearly" }), goodDeps());
      expect(stateOf(lines, "schedule")).toBe("missing");
      expect(detailOf(lines, "schedule")).toContain("testing_day");
    });

    it("is missing when maintenance_day is more than a year ahead", async () => {
      const lines = await launchCheck(row({ "maintenance day": "2062-10-14" }), goodDeps());
      expect(stateOf(lines, "schedule")).toBe("missing");
    });

    // #1375 item 3: the bound is on the first report the anchor schedules (anchor
    // plus one cycle), not on the anchor, at preLaunch's staleness line of 396
    // days (the operator, 2026-10-26). Checked on 2026-10-14, so the last
    // allowed first due date is 2027-11-14.
    it("bounds the first due date, not the anchor, at 396 days ahead", async () => {
      const yearly = (day: string) => row({ "maintenence freq": "Yearly", "maintenance day": day });
      const inside = await launchCheck(yearly("2026-11-14"), goodDeps());
      expect(stateOf(inside, "schedule")).toBe("ok");
      const past = await launchCheck(yearly("2026-11-15"), goodDeps());
      expect(stateOf(past, "schedule")).toBe("missing");
      expect(detailOf(past, "schedule")).toContain("2027-11-15");
      expect(detailOf(past, "schedule")).toContain("more than 13 months ahead");
      // A Monthly anchor 12 months ahead was inside the old anchor line, but its
      // first report falls due 2027-11-15.
      const monthly = (day: string) =>
        row({ "maintenence freq": "Monthly", "maintenance day": day });
      const monthlyInside = await launchCheck(monthly("2027-10-14"), goodDeps());
      expect(stateOf(monthlyInside, "schedule")).toBe("ok");
      const monthlyPast = await launchCheck(monthly("2027-10-15"), goodDeps());
      expect(stateOf(monthlyPast, "schedule")).toBe("missing");
      expect(detailOf(monthlyPast, "schedule")).toContain("more than 13 months ahead");
    });

    // The round-1 review's case: a Yearly site anchored on a launch day three
    // weeks out. Its first report is 386 days away, inside the line.
    it("accepts a launching Yearly anchor a few weeks ahead", async () => {
      const lines = await launchCheck(
        row({ Status: "launching", "maintenence freq": "Yearly", "maintenance day": "2026-11-16" }),
        goodDeps({ now: () => new Date("2026-10-26T12:00:00Z") }),
      );
      expect(stateOf(lines, "schedule")).toBe("ok");
    });

    it("bounds a live row's first due date too", async () => {
      const day = { "maintenence freq": "Yearly", Status: "maintained" };
      const inside = await launchCheck(
        row({ ...day, "maintenance day": "2026-11-14" }),
        goodDeps(),
      );
      expect(stateOf(inside, "schedule")).toBe("ok");
      const past = await launchCheck(row({ ...day, "maintenance day": "2026-11-15" }), goodDeps());
      expect(stateOf(past, "schedule")).toBe("missing");
      expect(detailOf(past, "schedule")).toContain("more than 13 months ahead");
      // Date.parse reads "275760" as the last year Date can hold; one more cycle
      // overflows, which is ahead, not a crash.
      const edge = await launchCheck(row({ ...day, "maintenance day": "275760" }), goodDeps());
      expect(stateOf(edge, "schedule")).toBe("missing");
      expect(detailOf(edge, "schedule")).toContain("more than 13 months ahead");
    });

    // Round-1 nit: a Monthly cycle on "275760" stays in Date's range, and
    // toISOString writes a six-digit year as "+275760-02-01".
    it("names a first report past year 9999 without a garbled date", async () => {
      const lines = await launchCheck(
        row({ Status: "maintained", "maintenence freq": "Monthly", "maintenance day": "275760" }),
        goodDeps(),
      );
      expect(stateOf(lines, "schedule")).toBe("missing");
      expect(detailOf(lines, "schedule")).toContain("past the year 9999");
      expect(detailOf(lines, "schedule")).not.toContain("+275760");
    });

    it("parses testing_day too", async () => {
      const lines = await launchCheck(
        row({ "testing freq": "Monthly", "testing day": "banana" }),
        goodDeps(),
      );
      expect(stateOf(lines, "schedule")).toBe("missing");
      expect(detailOf(lines, "schedule")).toContain("testing_day");
    });

    it("is missing when maintenance_day is not a date", async () => {
      const lines = await launchCheck(row({ "maintenance day": "next week" }), goodDeps());
      expect(stateOf(lines, "schedule")).toBe("missing");
    });

    it("is missing when maintenance_day is more than 13 months old", async () => {
      const lines = await launchCheck(row({ "maintenance day": "2025-08-01" }), goodDeps());
      expect(stateOf(lines, "schedule")).toBe("missing");
      const recent = await launchCheck(row({ "maintenance day": "2026-09-01" }), goodDeps());
      expect(stateOf(recent, "schedule")).toBe("ok");
    });

    it("is missing for a frequency the code does not know", async () => {
      const lines = await launchCheck(row({ "maintenence freq": "Quaterly" }), goodDeps());
      expect(stateOf(lines, "schedule")).toBe("missing");
    });

    // #1375 item 1: the anchor is judged by the first report it schedules, not
    // by its own age. Checked on 2026-10-14.
    it("is missing when the first due date has already passed, however young the anchor", async () => {
      const monthly = await launchCheck(
        row({ "maintenence freq": "Monthly", "maintenance day": "2025-11-20" }),
        goodDeps(),
      );
      expect(stateOf(monthly, "schedule")).toBe("missing");
      expect(detailOf(monthly, "schedule")).toContain("2025-12-20");
      const quarterly = await launchCheck(row({ "maintenance day": "2026-07-13" }), goodDeps());
      expect(stateOf(quarterly, "schedule")).toBe("missing");
      expect(detailOf(quarterly, "schedule")).toContain("2026-10-13");
    });

    it("accepts an anchor whose first report falls due today or later", async () => {
      const today = await launchCheck(row({ "maintenance day": "2026-07-14" }), goodDeps());
      expect(stateOf(today, "schedule")).toBe("ok");
      // Yearly from 13 months back is still ahead of the old 396-day line but due
      // a month ago; Yearly from 11 months back is due next month.
      const yearly = await launchCheck(
        row({ "maintenence freq": "Yearly", "maintenance day": "2025-11-14" }),
        goodDeps(),
      );
      expect(stateOf(yearly, "schedule")).toBe("ok");
    });

    it("judges testing_day by its own frequency's first due date", async () => {
      const lines = await launchCheck(
        row({ "testing freq": "Monthly", "testing day": "2026-09-01" }),
        goodDeps(),
      );
      expect(stateOf(lines, "schedule")).toBe("missing");
      expect(detailOf(lines, "schedule")).toContain("testing_day");
      const yearly = await launchCheck(
        row({ "testing freq": "Yearly", "testing day": "2026-09-01" }),
        goodDeps(),
      );
      expect(stateOf(yearly, "schedule")).toBe("ok");
    });

    it("is missing for a testing frequency the code does not know", async () => {
      const lines = await launchCheck(
        row({ "testing freq": "Quaterly", "testing day": "2026-10-14" }),
        goodDeps(),
      );
      expect(stateOf(lines, "schedule")).toBe("missing");
      expect(detailOf(lines, "schedule")).toContain("testing_freq");
    });

    // The first-due rule is about the FIRST report of a site being launched. A
    // live row's anchor is history: its next report counts from its last send,
    // so it keeps the old age line (Data Dynamiq, Quarterly from 2026-07-05,
    // sent 2026-10-09, must stay ok).
    it("keeps the anchor-age rule on a maintained row and applies the first due date before launch", async () => {
      const fields = { "maintenance day": "2026-07-05" };
      const live = await launchCheck(row({ ...fields, Status: "maintained" }), goodDeps());
      expect(stateOf(live, "schedule")).toBe("ok");
      const hosted = await launchCheck(row({ ...fields, Status: "hosted-only" }), goodDeps());
      expect(stateOf(hosted, "schedule")).toBe("ok");
      const building = await launchCheck(row({ ...fields, Status: "building" }), goodDeps());
      expect(stateOf(building, "schedule")).toBe("missing");
      const launching = await launchCheck(row({ ...fields, Status: "launching" }), goodDeps());
      expect(stateOf(launching, "schedule")).toBe("missing");
      const stale = await launchCheck(
        row({ "maintenance day": "2025-08-01", Status: "maintained" }),
        goodDeps(),
      );
      expect(stateOf(stale, "schedule")).toBe("missing");
      expect(detailOf(stale, "schedule")).toContain("more than 13 months old");
    });

    // #1450: the scheduler drafts a null-status row like a live one, so its
    // first report is judged as before launch (the operator's answer, 2026-10-20).
    it("judges a row with no status by the pre-launch rules", async () => {
      const passed = await launchCheck(
        row({ "maintenance day": "2026-03-01", Status: null }),
        goodDeps(),
      );
      expect(stateOf(passed, "schedule")).toBe("missing");
      expect(detailOf(passed, "schedule")).toContain("2026-06-01");
      const ahead = await launchCheck(
        row({ "maintenance day": "2026-07-14", Status: null }),
        goodDeps(),
      );
      expect(stateOf(ahead, "schedule")).toBe("ok");
      const loose = await launchCheck(
        row({ "maintenance day": "Oct 5 2026", Status: null }),
        goodDeps(),
      );
      expect(stateOf(loose, "schedule")).toBe("missing");
    });

    // The other two pre-launch-only rules (#1449): the strict YYYY-MM-DD form
    // and the unknown testing_freq. A maintained row keeps main's looser rule
    // for both; the building row beside each shows the rule is live.
    it("applies the strict calendar-date form only before launch", async () => {
      const fields = { "maintenance day": "Oct 5 2026" };
      const live = await launchCheck(row({ ...fields, Status: "maintained" }), goodDeps());
      expect(stateOf(live, "schedule")).toBe("ok");
      const building = await launchCheck(row({ ...fields, Status: "building" }), goodDeps());
      expect(stateOf(building, "schedule")).toBe("missing");
      expect(detailOf(building, "schedule")).toContain("is not a date");
    });

    it("refuses an unknown testing_freq only before launch", async () => {
      const fields = { "testing freq": "Quaterly", "testing day": "2026-10-14" };
      const live = await launchCheck(row({ ...fields, Status: "maintained" }), goodDeps());
      expect(stateOf(live, "schedule")).toBe("ok");
      const building = await launchCheck(row({ ...fields, Status: "building" }), goodDeps());
      expect(stateOf(building, "schedule")).toBe("missing");
      expect(detailOf(building, "schedule")).toContain("testing_freq");
    });

    it("clamps a month-end anchor as nextDueDate does", async () => {
      const day = { "maintenence freq": "Monthly", "maintenance day": "2026-01-31" };
      const at = (iso: string) => goodDeps({ now: () => new Date(iso) });
      const feb28 = await launchCheck(row(day), at("2026-02-28T12:00:00Z"));
      expect(stateOf(feb28, "schedule")).toBe("ok");
      const mar1 = await launchCheck(row(day), at("2026-03-01T12:00:00Z"));
      expect(stateOf(mar1, "schedule")).toBe("missing");
      expect(detailOf(mar1, "schedule")).toContain("2026-02-28");
    });

    // #1375 item 2: the dashboard stores YYYY-MM-DD, so anything else is refused,
    // including what Date.parse would read as a date.
    it.each(["2026-13-01", "2026-02-30", "Oct 5", "Monthly 2026", "2026-10-14T00:00:00Z"])(
      "is missing when maintenance_day is %j, which is not a YYYY-MM-DD calendar date",
      async (day) => {
        const lines = await launchCheck(row({ "maintenance day": day }), goodDeps());
        expect(stateOf(lines, "schedule")).toBe("missing");
        expect(detailOf(lines, "schedule")).toContain("is not a date");
      },
    );
  });

  it("is missing a contact when the only To is the operator's own address", async () => {
    const lines = await launchCheck(
      row({ "point of contact": "tucker@reddoorla.com" }),
      goodDeps(),
    );
    expect(stateOf(lines, "contact")).toBe("missing");
    expect(detailOf(lines, "contact")).toContain("recipient-operator-address");
  });

  describe("ga-property", () => {
    it("is unverified, not ok, with no credentials here", async () => {
      const lines = await launchCheck(row(), goodDeps({ subjects: () => null }));
      expect(stateOf(lines, "ga-property")).toBe("unverified");
      expect(stateOf(lines, "ga-tag")).toBe("unverified");
      expect(stateOf(lines, "search-console")).toBe("unverified");
    });

    it("reads as EVERY subject, so a backup subject with no access is missing", async () => {
      const seen: string[] = [];
      const lines = await launchCheck(
        row(),
        goodDeps({
          readProperty: async (_id, subject) => {
            seen.push(subject);
            return subject === "backup@reddoorla.com"
              ? { ok: false, kind: "denied", error: "The caller does not have permission" }
              : { ok: true, users: 3 };
          },
        }),
      );
      expect(seen).toEqual(["reports@reddoorla.com", "backup@reddoorla.com"]);
      expect(stateOf(lines, "ga-property")).toBe("missing");
      expect(detailOf(lines, "ga-property")).toContain("backup@reddoorla.com");
    });

    it("is unverified when the API is unavailable", async () => {
      const lines = await launchCheck(
        row(),
        goodDeps({ readProperty: async () => ({ ok: false, kind: "unavailable", error: "503" }) }),
      );
      expect(stateOf(lines, "ga-property")).toBe("unverified");
    });

    it("is missing for a G- measurement ID on the row", async () => {
      const lines = await launchCheck(row({ "GA4 property ID": STREAM }), goodDeps());
      expect(stateOf(lines, "ga-property")).toBe("missing");
      expect(detailOf(lines, "ga-property")).toContain("measurement ID");
    });

    it("filters the read to the row's own hostnames", async () => {
      let hosts: string[] = [];
      await launchCheck(
        row(),
        goodDeps({
          readProperty: async (_id, _s, h) => {
            hosts = h;
            return { ok: true, users: 1 };
          },
        }),
      );
      expect(hosts).toEqual(["example.com", "www.example.com"]);
    });
  });

  describe("ga-tag", () => {
    it("is missing when the page loads some other property's tag", async () => {
      const lines = await launchCheck(
        row(),
        goodDeps({ probeTag: async () => ({ loadedIds: [OTHER], failed: [] }) }),
      );
      expect(stateOf(lines, "ga-tag")).toBe("missing");
      expect(detailOf(lines, "ga-tag")).toContain(OTHER);
    });

    it("is missing, naming CSP, when the loader is refused", async () => {
      const lines = await launchCheck(
        row(),
        goodDeps({
          probeTag: async () => ({
            loadedIds: [],
            failed: [{ id: STREAM, reason: "net::ERR_BLOCKED_BY_CSP" }],
          }),
        }),
      );
      expect(stateOf(lines, "ga-tag")).toBe("missing");
      expect(detailOf(lines, "ga-tag")).toContain("ERR_BLOCKED_BY_CSP");
    });

    it("is missing when the probe saw no loader and the HTML names none", async () => {
      const lines = await launchCheck(
        row(),
        goodDeps({ probeTag: async () => ({ loadedIds: [], failed: [] }) }),
      );
      expect(stateOf(lines, "ga-tag")).toBe("missing");
    });

    it("is only unverified when the HTML names the stream but no browser ran", async () => {
      const html = `${HOME}<script async src="https://www.googletagmanager.com/gtag/js?id=${STREAM}"></script>`;
      const lines = await launchCheck(
        row(),
        goodDeps({
          probeTag: null,
          fetchPage: pages({
            [URL_]: { status: 200, url: URL_, body: html },
            "https://www.example.com/privacy": { status: 200, url: "", body: "" },
          }),
        }),
      );
      expect(stateOf(lines, "ga-tag")).toBe("unverified");
    });

    it("is unverified when the probe throws", async () => {
      const lines = await launchCheck(
        row(),
        goodDeps({
          probeTag: async () => {
            throw new Error("chromium did not launch");
          },
        }),
      );
      expect(stateOf(lines, "ga-tag")).toBe("unverified");
      expect(detailOf(lines, "ga-tag")).toContain("chromium did not launch");
    });

    it("is missing when the property has no web stream", async () => {
      const lines = await launchCheck(
        row(),
        goodDeps({ readStreams: async () => ({ ok: true, measurementIds: [] }) }),
      );
      expect(stateOf(lines, "ga-tag")).toBe("missing");
    });

    it("is missing when the Admin API refuses the property, unverified when it is down", async () => {
      const denied = await launchCheck(
        row(),
        goodDeps({ readStreams: async () => ({ ok: false, kind: "denied", error: "403" }) }),
      );
      expect(stateOf(denied, "ga-tag")).toBe("missing");
      const down = await launchCheck(
        row(),
        goodDeps({ readStreams: async () => ({ ok: false, kind: "unavailable", error: "503" }) }),
      );
      expect(stateOf(down, "ga-tag")).toBe("unverified");
    });
  });

  it("passes both GA steps for a row that accepts `no analytics`", async () => {
    const lines = await launchCheck(
      row({ "GA4 property ID": undefined, "Accepted Watch Conditions": ["no analytics"] }),
      goodDeps({ subjects: () => null }),
    );
    expect(stateOf(lines, "ga-property")).toBe("ok");
    expect(stateOf(lines, "ga-tag")).toBe("ok");
  });

  describe("privacy", () => {
    it("is missing when /privacy 404s", async () => {
      const lines = await launchCheck(
        row(),
        goodDeps({ fetchPage: pages({ [URL_]: { status: 200, url: URL_, body: HOME } }) }),
      );
      expect(stateOf(lines, "privacy")).toBe("missing");
    });

    it("is missing when the home page does not link to it", async () => {
      const lines = await launchCheck(
        row(),
        goodDeps({
          fetchPage: pages({
            [URL_]: { status: 200, url: URL_, body: "<footer>no link</footer>" },
            "https://www.example.com/privacy": { status: 200, url: "", body: "" },
          }),
        }),
      );
      expect(stateOf(lines, "privacy")).toBe("missing");
      expect(detailOf(lines, "privacy")).toContain("does not link");
    });
  });

  it("does not count a link to another site's /privacy", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        fetchPage: pages({
          [URL_]: {
            status: 200,
            url: URL_,
            body: '<a href="https://policies.google.com/privacy">Google</a>',
          },
          "https://www.example.com/privacy": { status: 200, url: "", body: "" },
        }),
      }),
    );
    expect(stateOf(lines, "privacy")).toBe("missing");
  });

  it("does not count a data-href attribute as a link", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        fetchPage: pages({
          [URL_]: { status: 200, url: URL_, body: '<div data-href="/privacy"></div>' },
          "https://www.example.com/privacy": { status: 200, url: "", body: "" },
        }),
      }),
    );
    expect(stateOf(lines, "privacy")).toBe("missing");
  });

  // #1373: a minifier that strips attribute quotes still links to /privacy.
  it.each(["<a href=/privacy>Privacy</a>", "<a class=x href=/privacy/ id=p>Privacy</a>"])(
    "counts an unquoted href: %s",
    async (body) => {
      const lines = await launchCheck(
        row(),
        goodDeps({
          fetchPage: pages({
            [URL_]: { status: 200, url: URL_, body },
            "https://www.example.com/privacy": { status: 200, url: "", body: "" },
          }),
        }),
      );
      expect(stateOf(lines, "privacy")).toBe("ok");
    },
  );

  // #1374: a relative href resolves against the page the browser shows, which is
  // where the home page landed, and against its <base href> when it has one.
  function privacyFor(home: Page) {
    return launchCheck(
      row(),
      goodDeps({
        fetchPage: pages({
          [URL_]: home,
          "https://www.example.com/privacy": { status: 200, url: "", body: "" },
        }),
      }),
    );
  }

  it("resolves a relative href against the page the home page landed on", async () => {
    const en = "https://www.example.com/en/";
    const relative = await privacyFor({ status: 200, url: en, body: '<a href="privacy">P</a>' });
    expect(stateOf(relative, "privacy")).toBe("missing");
    const up = await privacyFor({ status: 200, url: en, body: '<a href="../privacy">P</a>' });
    expect(stateOf(up, "privacy")).toBe("ok");
  });

  it("resolves a relative href against the home page's <base href>", async () => {
    const based = await privacyFor({
      status: 200,
      url: URL_,
      body: '<head><base href="/en/"></head><a href="privacy">P</a>',
    });
    expect(stateOf(based, "privacy")).toBe("missing");
    const root = await privacyFor({
      status: 200,
      url: "https://www.example.com/en/",
      body: "<head><base href=/></head><a href=privacy>P</a>",
    });
    expect(stateOf(root, "privacy")).toBe("ok");
  });

  it("resolves a relative <base href> against the page the home page landed on", async () => {
    const en = "https://www.example.com/en/";
    const nested = await privacyFor({
      status: 200,
      url: en,
      body: '<base href="legal/"><a href="../privacy">P</a>',
    });
    // en/ + legal/ = /en/legal/, and ../privacy from there is /en/privacy.
    expect(stateOf(nested, "privacy")).toBe("missing");
    const up = await privacyFor({
      status: 200,
      url: en,
      body: '<base href="../"><a href="privacy">P</a>',
    });
    expect(stateOf(up, "privacy")).toBe("ok");
  });

  it("counts an absolute link to the site's own /privacy", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        fetchPage: pages({
          [URL_]: {
            status: 200,
            url: URL_,
            body: '<a href="https://example.com/privacy/">Privacy</a>',
          },
          "https://www.example.com/privacy": { status: 200, url: "", body: "" },
        }),
      }),
    );
    expect(stateOf(lines, "privacy")).toBe("ok");
  });

  it("is missing a url when the home page answers 503", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({ fetchPage: pages({ [URL_]: { status: 503, url: URL_, body: "" } }) }),
    );
    expect(stateOf(lines, "url")).toBe("missing");
  });

  describe("url: who serves the domain (C04-08)", () => {
    const home = (over: Partial<FetchedPage>) =>
      goodDeps({ fetchPage: pages({ [URL_]: { status: 200, url: URL_, body: HOME, ...over } }) });

    it("is missing when another host answers on the domain", async () => {
      const lines = await launchCheck(row(), home({ netlify: false }));
      expect(stateOf(lines, "url")).toBe("missing");
      expect(detailOf(lines, "url")).toContain("not served by Netlify");
    });

    const mirror = "https://example-co.netlify.app/";
    const onMirror = goodDeps({
      fetchPage: pages({ [mirror]: { status: 200, url: mirror, body: HOME } }),
    });

    it("is missing on a *.netlify.app url: no domain has been cut over", async () => {
      const lines = await launchCheck(row({ url: mirror }), onMirror);
      expect(stateOf(lines, "url")).toBe("missing");
      expect(detailOf(lines, "url")).toContain("no custom domain");
    });

    it("accepts a *.netlify.app url on a row that accepts `no custom domain`", async () => {
      const accepted = row({ url: mirror, "Accepted Watch Conditions": ["no custom domain"] });
      expect(stateOf(await launchCheck(accepted, onMirror), "url")).toBe("ok");
    });

    // #2455: the headers prove Netlify answered, not that this site's project did.
    it("is missing when another Netlify project answers on the domain", async () => {
      const seen: string[] = [];
      const lines = await launchCheck(
        row(),
        goodDeps({
          readNetlifyDomains: async (id) => {
            seen.push(id);
            return ["old-example.netlify.app", "notexample.com", "shop.www.example.com"];
          },
        }),
      );
      expect(seen).toEqual(["nf-example"]);
      expect(stateOf(lines, "url")).toBe("missing");
      expect(detailOf(lines, "url")).toContain("another Netlify project");
      expect(detailOf(lines, "url")).toContain("old-example.netlify.app, notexample.com");
    });

    it.each([
      ["its domain, however it is written", [" WWW.Example.com. "]],
      ["an alias", ["other.example", "www.example.com"]],
    ])("is ok when the project answers for %s", async (_name, domains) => {
      const lines = await launchCheck(row(), goodDeps({ readNetlifyDomains: async () => domains }));
      expect(stateOf(lines, "url")).toBe("ok");
    });

    // A project redirects the twin of a domain it serves, so one that answers is not its.
    it("is missing when the project has only the www twin of the row's host", async () => {
      const deps = goodDeps({ readNetlifyDomains: async () => ["example.com"] });
      expect(stateOf(await launchCheck(row(), deps), "url")).toBe("missing");
    });

    it.each([
      ["there is no Netlify token", {}, { readNetlifyDomains: null }, "no Netlify token"],
      ["the row has no netlify_id", { "Netlify ID": " " }, {}, "no netlify_id"],
      [
        "Netlify does not answer",
        {},
        {
          readNetlifyDomains: async () => {
            throw new Error("Netlify answered 503");
          },
        },
        "answered 503",
      ],
    ])("is unverified, not ok, when %s", async (_name, fields, over, why) => {
      const lines = await launchCheck(row(fields), goodDeps(over));
      expect(stateOf(lines, "url")).toBe("unverified");
      expect(detailOf(lines, "url")).toContain(why);
    });
  });

  describe("canonical (F09-02)", () => {
    const withHead = (head: string, over: Partial<FetchedPage> = {}) =>
      goodDeps({
        fetchPage: pages({
          [URL_]: { status: 200, url: URL_, body: `<head>${head}</head>${HOME}`, ...over },
        }),
      });

    it("is missing when the canonical names the netlify.app mirror", async () => {
      const lines = await launchCheck(
        row(),
        withHead(`<link rel="canonical" href="https://example-co.netlify.app/"/>`),
      );
      expect(stateOf(lines, "canonical")).toBe("missing");
      expect(detailOf(lines, "canonical")).toContain("https://example-co.netlify.app/");
      expect(detailOf(lines, "canonical")).toMatch(/certificate is issued.*production deploy/);
    });

    it("is missing when only og:url names the mirror", async () => {
      const lines = await launchCheck(
        row(),
        withHead(
          `<link rel="canonical" href="${URL_}"><meta property="og:url" content="https://example-co.netlify.app/">`,
        ),
      );
      expect(stateOf(lines, "canonical")).toBe("missing");
    });

    it.each([
      ["the apex twin of a www row", "https://example.com/"],
      ["plain http", "http://www.example.com/"],
      ["an unparseable href", "https://"],
      ["a blank href", ""],
      ["the mirror with no scheme", "example-co.netlify.app"],
      ["the row's own host with no scheme, a path to a browser", "www.example.com/about"],
    ])("is missing for %s", async (_name, href) => {
      const lines = await launchCheck(row(), withHead(`<link rel="canonical" href="${href}">`));
      expect(stateOf(lines, "canonical")).toBe("missing");
    });

    it.each([
      [
        "a wrong canonical beside a right og:url",
        "https://example-co.netlify.app/",
        "property",
        URL_,
      ],
      ["og:url given as a name", URL_, "name", "https://example-co.netlify.app/"],
    ])("is missing for %s", async (_name, canonical, key, og) => {
      const head = `<link rel="canonical" href="${canonical}"><meta ${key}="og:url" content="${og}">`;
      expect(stateOf(await launchCheck(row(), withHead(head)), "canonical")).toBe("missing");
    });

    it.each([
      ["absolute", `<link rel="canonical" href="${URL_}">`],
      ["unquoted, no trailing slash", `<link href=https://www.example.com rel=canonical>`],
      ["relative", `<link rel="canonical" href="/">`],
      ["a file name", `<link rel="canonical" href="index.html">`],
      ["one of several rel tokens", `<link rel="alternate Canonical" href="${URL_}">`],
    ])("is ok for the row's own host, %s", async (_name, head) => {
      expect(stateOf(await launchCheck(row(), withHead(head)), "canonical")).toBe("ok");
    });

    it("reads canonical among several rel tokens", async () => {
      const head = `<link rel="alternate Canonical" href="https://example-co.netlify.app/">`;
      expect(stateOf(await launchCheck(row(), withHead(head)), "canonical")).toBe("missing");
    });

    it("resolves a relative canonical against <base href>, as a browser does (#2455)", async () => {
      const head = `<base href="https://example-co.netlify.app/"><link rel="canonical" href="/">`;
      expect(stateOf(await launchCheck(row(), withHead(head)), "canonical")).toBe("missing");
    });

    const MIRROR_BASE = `<base href="https://example-co.netlify.app/">`;
    it.each([
      ["a comment", `<!-- ${MIRROR_BASE} -->`, "ok"],
      ["a template", `<template>${MIRROR_BASE}</template>`, "ok"],
      ["a custom element", MIRROR_BASE.replace("base", "base-nav"), "ok"],
      ["a data: url, which browsers ignore", `<base href="data:text/html,x">`, "ok"],
      ["the tag after a commented decoy", `<!-- <base href="/"> -->${MIRROR_BASE}`, "missing"],
      ["an entity-encoded tag", MIRROR_BASE.replace("//", "&#47;&#47;"), "missing"],
    ])("reads <base> from the parsed page: %s", async (_name, base, state) => {
      const head = `${base}<link rel="canonical" href="/">`;
      expect(stateOf(await launchCheck(row(), withHead(head)), "canonical")).toBe(state);
    });

    it.each(["index.php", "home.shtml", "page.xhtml", "default.aspx", "index.jsp"])(
      "reads %s as a file, not a host",
      async (file) => {
        const head = `<link rel="canonical" href="${file}">`;
        expect(stateOf(await launchCheck(row(), withHead(head)), "canonical")).toBe("ok");
      },
    );

    it("reads a host with spaces round it as a host", async () => {
      const head = `<link rel="canonical" href=" ex.netlify.app ">`;
      expect(stateOf(await launchCheck(row(), withHead(head)), "canonical")).toBe("missing");
    });

    it("is ok, and says so, when the page names no canonical at all", async () => {
      const lines = await launchCheck(row(), withHead(""));
      expect(stateOf(lines, "canonical")).toBe("ok");
      expect(detailOf(lines, "canonical")).toContain("names no canonical");
    });

    it("is unverified, not ok, when the home page did not answer 2xx", async () => {
      const lines = await launchCheck(row(), withHead("", { status: 503 }));
      expect(stateOf(lines, "canonical")).toBe("unverified");
    });
  });

  describe("privacy: a draft is not a policy (C04-08)", () => {
    const withPolicy = (body: string) =>
      goodDeps({
        fetchPage: pages({
          [URL_]: { status: 200, url: URL_, body: HOME },
          "https://www.example.com/privacy": { status: 200, url: "", body },
        }),
      });

    // Julia Johnson's live page on 2026-12-16 opened with the first two.
    it.each([
      [
        "a DRAFT banner",
        "<p>DRAFT: this policy has not yet been reviewed by a lawyer and is not final.</p>",
      ],
      ["a bracketed placeholder", "<p>Effective [effective date]</p>"],
      ["a placeholder in capitals", "<p>Effective [DATE]</p>"],
      ["a placeholder after a hidden address", "<p>[email&#160;protected], [legal name]</p>"],
      ["a placeholder split by markup", "<p>Contact [<em>legal name</em>]</p>"],
      ["an entity-encoded placeholder", "<p>Contact &#91;legal name&#93;</p>"],
      ["a lower-case draft heading", "<h1>Privacy policy (draft)</h1>"],
      // #2455
      ["a template variable", "<p>{{company}} collects email.</p>"],
      ["a blank to fill in", "<p>Effective [____]</p>"],
      ["TBD", "<p>Effective date: TBD</p>"],
      ["a placeholder that wraps", "<p>Contact [legal<br>name]</p>"],
      ["a linked placeholder", `<p>Write to <a href="mailto:">[email address]</a></p>`],
      ["a linked placeholder in pieces", "<a href=mailto:><i>[</i>email address<i>]</i></a>"],
      ["a placeholder that links somewhere", `<p>Kept by <a href="/about">[legal name]</a></p>`],
      ["a placeholder after an unclosed anchor", "<a name=top><i>[</i>legal name<i>]</i>"],
      ["a draft inside a page-wide form", "<form><p>Effective [effective date]</p></form>"],
      ["a placeholder after [sic]", "<p>Informations [sic] kept by [legal name]</p>"],
    ])("is missing on %s", async (_name, body) => {
      const lines = await launchCheck(row(), withPolicy(body));
      expect(stateOf(lines, "privacy")).toBe("missing");
      expect(detailOf(lines, "privacy")).toContain("draft text");
    });

    it.each([
      ["markup and comments", `<!--[--><p class="[&>a]:mt-4 text-[14px]">We collect email.</p>`],
      ["script and style", `<script>const draft = "[name]"</script><style>[data-x]{}</style>`],
      ["Cloudflare's hidden email", "<p>Write to <a>[email&#160;protected]</a></p>"],
      [
        "MSOT's bracket-styled button",
        "<a href=/contact><div>[</div><div>Contact Us</div><div>]</div></a>",
      ],
      ["[sic]", "<p>We keep informations [sic] for a year.</p>"],
      [
        "a form's prompts",
        "<form><label>[your message]</label></form><textarea>[your message]</textarea>" +
          "<select><option>[choose one]</option></select>",
      ],
      ["a bracket-styled <button>", "<button><i>[</i>Contact Us<i>]</i></button>"],
      ["[ sic ]", "<p>We keep informations [ sic ] for a year.</p>"],
      ["letters inside a longer word", "<p>See hotbdeals and T<br>BD.</p>"],
      [
        "brackets drawn as blocks outside any link",
        "<div><div>[</div><div>Contact Us</div><div>]</div></div>",
      ],
      [
        "a bracket button drawn with inline spans",
        "<a href=/contact><span>[</span><span>Contact Us</span><span>]</span></a>",
      ],
      [
        "text no visitor sees",
        "<template><p>[legal name]</p></template><noscript>[legal name]</noscript>",
      ],
      ["a numeric citation and a longer word", "<p>See note [1]. Drafting is not a draftsman.</p>"],
    ])("does not read %s as draft text", async (_name, body) => {
      expect(stateOf(await launchCheck(row(), withPolicy(body)), "privacy")).toBe("ok");
    });
  });

  describe("search-console", () => {
    it("is missing when the recorded property is for another host", async () => {
      const lines = await launchCheck(
        row({ "Search Console property": "sc-domain:elsewhere.com" }),
        goodDeps(),
      );
      expect(stateOf(lines, "search-console")).toBe("missing");
    });

    it("is missing a URL-prefix property for another scheme, host or path", async () => {
      for (const p of [
        "https://example.com/",
        "http://www.example.com/",
        "https://www.example.com/blog/",
      ]) {
        const lines = await launchCheck(row({ "Search Console property": p }), goodDeps());
        expect(stateOf(lines, "search-console"), p).toBe("missing");
      }
      const exact = await launchCheck(
        row({ "Search Console property": "https://www.example.com/" }),
        goodDeps(),
      );
      expect(stateOf(exact, "search-console")).toBe("ok");
    });

    it("lets a Domain property cover a subdomain", async () => {
      const lines = await launchCheck(
        row({
          url: "https://shop.example.com/",
          "Search Console property": "sc-domain:example.com",
        }),
        goodDeps({
          fetchPage: pages({
            "https://shop.example.com/": { status: 200, url: "", body: HOME },
            "https://shop.example.com/privacy": { status: 200, url: "", body: "" },
          }),
        }),
      );
      expect(stateOf(lines, "search-console")).toBe("ok");
      const notSub = await launchCheck(
        row({ "Search Console property": "sc-domain:ample.com" }),
        goodDeps(),
      );
      expect(stateOf(notSub, "search-console")).toBe("missing");
    });

    it("is missing when the lookup finds no property", async () => {
      const lines = await launchCheck(
        row(),
        goodDeps({ readSearch: async () => ({ ok: true, propertyFound: false, property: null }) }),
      );
      expect(stateOf(lines, "search-console")).toBe("missing");
    });

    it("is missing when a subject is refused, unverified when the API is down", async () => {
      const denied = await launchCheck(
        row(),
        goodDeps({
          readSearch: async (_r, s) =>
            s === "backup@reddoorla.com"
              ? { ok: false, kind: "denied", error: "User does not have sufficient permission" }
              : { ok: true, propertyFound: true, property: "sc-domain:example.com" },
        }),
      );
      expect(stateOf(denied, "search-console")).toBe("missing");
      const down = await launchCheck(
        row(),
        goodDeps({ readSearch: async () => ({ ok: false, kind: "unavailable", error: "503" }) }),
      );
      expect(stateOf(down, "search-console")).toBe("unverified");
    });

    it("passes a row that accepts `no search console`", async () => {
      const lines = await launchCheck(
        row({
          "Search Console property": undefined,
          "Accepted Watch Conditions": ["no search console"],
        }),
        goodDeps(),
      );
      expect(stateOf(lines, "search-console")).toBe("ok");
    });
  });
});

describe("hasSweepTokenLine", () => {
  it("is true for the exact mapping", () => {
    expect(
      hasSweepTokenLine(
        "  PRISMIC_TOKEN_ACME: ${{ secrets.PRISMIC_TOKEN_ACME }}\n",
        "PRISMIC_TOKEN_ACME",
      ),
    ).toBe(true);
  });

  it("is false for another site's secret", () => {
    expect(
      hasSweepTokenLine(
        "PRISMIC_TOKEN_ACME: ${{ secrets.PRISMIC_TOKEN_OTHER }}",
        "PRISMIC_TOKEN_ACME",
      ),
    ).toBe(false);
  });

  it("is false for a commented-out line", () => {
    expect(
      hasSweepTokenLine(
        "# PRISMIC_TOKEN_ACME: ${{ secrets.PRISMIC_TOKEN_ACME }}",
        "PRISMIC_TOKEN_ACME",
      ),
    ).toBe(false);
  });

  it("is false for a longer name that ends in the same text", () => {
    expect(
      hasSweepTokenLine(
        "PRISMIC_TOKEN_ACME_2: ${{ secrets.PRISMIC_TOKEN_ACME_2 }}",
        "PRISMIC_TOKEN_ACME",
      ),
    ).toBe(false);
  });

  it("is false for a longer name that starts with the same text", () => {
    expect(
      hasSweepTokenLine(
        "X_PRISMIC_TOKEN_ACME: ${{ secrets.X_PRISMIC_TOKEN_ACME }}",
        "PRISMIC_TOKEN_ACME",
      ),
    ).toBe(false);
  });

  it("is false when text trails the secret on the line", () => {
    expect(
      hasSweepTokenLine(
        "PRISMIC_TOKEN_ACME: ${{ secrets.PRISMIC_TOKEN_ACME }}-junk",
        "PRISMIC_TOKEN_ACME",
      ),
    ).toBe(false);
  });
});

describe("prismic-token", () => {
  const SWEEPS = {
    drift: ".github/workflows/fleet-prismic-drift.yml",
    sync: ".github/workflows/fleet-prismic-sync.yml",
  };
  const line = (name: string) => `        ${name}: \${{ secrets.${name} }}\n`;

  it("is ok when both workflows carry the line", async () => {
    const lines = await launchCheck(row(), goodDeps());
    expect(stateOf(lines, "prismic-token")).toBe("ok");
  });

  it("is missing when neither workflow carries the line, and names both files and the env", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({ readSweepWorkflow: async () => "jobs: {}\n" }),
    );
    expect(stateOf(lines, "prismic-token")).toBe("missing");
    const detail = detailOf(lines, "prismic-token");
    expect(detail).toContain("fleet-prismic-drift.yml");
    expect(detail).toContain("fleet-prismic-sync.yml");
    expect(detail).toContain("PRISMIC_TOKEN_ACME");
  });

  it("is missing when only the sync workflow lacks the line", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        readSweepWorkflow: async (path) =>
          path === SWEEPS.drift ? line("PRISMIC_TOKEN_ACME") : "",
      }),
    );
    expect(stateOf(lines, "prismic-token")).toBe("missing");
    const detail = detailOf(lines, "prismic-token");
    expect(detail).toContain("fleet-prismic-sync.yml");
    expect(detail).not.toContain("fleet-prismic-drift.yml");
  });

  it("is missing when the line maps to another site's secret", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        readSweepWorkflow: async () =>
          "        PRISMIC_TOKEN_ACME: ${{ secrets.PRISMIC_TOKEN_OTHER }}\n",
      }),
    );
    expect(stateOf(lines, "prismic-token")).toBe("missing");
  });

  it("is missing when the line is commented out", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        readSweepWorkflow: async () =>
          "        # PRISMIC_TOKEN_ACME: ${{ secrets.PRISMIC_TOKEN_ACME }}\n",
      }),
    );
    expect(stateOf(lines, "prismic-token")).toBe("missing");
  });

  it("is ok, and reads no workflow, when the repo has no Prismic repository", async () => {
    let read = 0;
    const lines = await launchCheck(
      row(),
      goodDeps({
        readPrismicRepository: async () => null,
        readSweepWorkflow: async () => {
          read++;
          return "";
        },
      }),
    );
    expect(stateOf(lines, "prismic-token")).toBe("ok");
    expect(read).toBe(0);
  });

  it("is unverified when the Prismic config cannot be read", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        readPrismicRepository: async () => {
          throw new Error("404");
        },
      }),
    );
    expect(stateOf(lines, "prismic-token")).toBe("unverified");
  });

  it("is unverified when a sweep workflow cannot be read", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        readSweepWorkflow: async () => {
          throw new Error("503");
        },
      }),
    );
    expect(stateOf(lines, "prismic-token")).toBe("unverified");
  });

  it("is missing when the row has no Git repo, since the sweeps cannot clone it", async () => {
    const lines = await launchCheck(row({ "Git repo": undefined }), goodDeps());
    expect(stateOf(lines, "prismic-token")).toBe("missing");
  });

  // The trim is the row reader's (#2364), so the sweeps and this step read one value.
  it("reads the Git repo trimmed, once", async () => {
    const seen: string[] = [];
    const lines = await launchCheck(
      row({ "Git repo": "  reddoorla/example-co  " }),
      goodDeps({
        readPrismicRepository: async (gitRepo) => {
          seen.push(gitRepo);
          return "acme";
        },
      }),
    );
    expect(seen).toEqual(["reddoorla/example-co"]);
    expect(stateOf(lines, "prismic-token")).toBe("ok");
  });

  it("is unverified, and launchCheck still resolves, when the Prismic name has no token name", async () => {
    const lines = await launchCheck(row(), goodDeps({ readPrismicRepository: async () => "---" }));
    expect(stateOf(lines, "prismic-token")).toBe("unverified");
    expect(detailOf(lines, "prismic-token")).toContain("gives no token name");
  });

  it("follows the Prismic repository name, not the Git repo name", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        readPrismicRepository: async () => "48bb12d1",
        readSweepWorkflow: async () => line("PRISMIC_TOKEN_48BB12D1"),
      }),
    );
    expect(stateOf(lines, "prismic-token")).toBe("ok");
  });

  // Every Prismic repository the fleet's sweeps carry, read from the REAL workflow
  // files on disk. mantis-landscaping is the site whose missing line this step
  // exists for (#2361): its line is the one that was missing on 2026-12-09.
  it.each([
    "mantis-landscaping",
    "msot",
    "48bb12d1",
    "vida-legacy",
    "williamson-construction",
    "roalson-interests",
  ])("reads ok against the live sweep workflows for %s", async (repoName) => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        readPrismicRepository: async () => repoName,
        readSweepWorkflow: async (path) =>
          readFile(workflowPath(path.slice(path.lastIndexOf("/") + 1)), "utf-8"),
      }),
    );
    expect(stateOf(lines, "prismic-token"), detailOf(lines, "prismic-token")).toBe("ok");
  });
});

describe("an error inside a step is unverified, never ok", () => {
  const boom = async (): Promise<never> => {
    throw new Error("boom");
  };

  it("ga-property, when the Data API read throws", async () => {
    const lines = await launchCheck(row(), goodDeps({ readProperty: boom }));
    expect(stateOf(lines, "ga-property")).toBe("unverified");
  });

  it("ga-tag, when the Admin API read throws", async () => {
    const lines = await launchCheck(row(), goodDeps({ readStreams: boom }));
    expect(stateOf(lines, "ga-tag")).toBe("unverified");
  });

  it("search-console, when the lookup throws", async () => {
    const lines = await launchCheck(row(), goodDeps({ readSearch: boom }));
    expect(stateOf(lines, "search-console")).toBe("unverified");
  });

  it("url and privacy, when the home page does not answer at all", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        fetchPage: pages({
          [URL_]: new Error("ECONNRESET"),
          "https://www.example.com/privacy": { status: 200, url: "", body: "" },
        }),
      }),
    );
    expect(stateOf(lines, "url")).toBe("unverified");
    expect(stateOf(lines, "privacy")).toBe("unverified");
  });

  it("privacy, when GET /privacy throws", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        fetchPage: pages({
          [URL_]: { status: 200, url: URL_, body: HOME },
          "https://www.example.com/privacy": new Error("ETIMEDOUT"),
        }),
      }),
    );
    expect(stateOf(lines, "privacy")).toBe("unverified");
  });
});

describe("redirects are judged where they land", () => {
  it("is missing a url that redirects off the site's hosts", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        fetchPage: pages({
          [URL_]: { status: 200, url: "https://parked.example.net/", body: HOME },
          "https://www.example.com/privacy": { status: 200, url: "", body: "" },
        }),
      }),
    );
    expect(stateOf(lines, "url")).toBe("missing");
    expect(detailOf(lines, "url")).toContain("parked.example.net");
  });

  it("is missing a url that redirects down to http", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        fetchPage: pages({
          [URL_]: { status: 200, url: "http://www.example.com/", body: HOME },
          "https://www.example.com/privacy": { status: 200, url: "", body: "" },
        }),
      }),
    );
    expect(stateOf(lines, "url")).toBe("missing");
  });

  it("is missing a url whose site lands on the other host of the pair", async () => {
    const lines = await launchCheck(
      row({ url: "https://example.com/", "Search Console property": "https://example.com/" }),
      goodDeps({
        fetchPage: pages({
          "https://example.com/": { status: 200, url: "https://www.example.com/", body: HOME },
          "https://example.com/privacy": { status: 200, url: "", body: "" },
        }),
      }),
    );
    expect(stateOf(lines, "url")).toBe("missing");
    expect(detailOf(lines, "url")).toContain("https://www.example.com/");
  });

  it("accepts a /privacy that lands on the apex/www twin", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        fetchPage: pages({
          [URL_]: { status: 200, url: URL_, body: HOME },
          "https://www.example.com/privacy": {
            status: 200,
            url: "https://example.com/privacy/",
            body: "",
          },
        }),
      }),
    );
    expect(stateOf(lines, "url")).toBe("ok");
    expect(stateOf(lines, "privacy")).toBe("ok");
  });

  it("is missing a /privacy that redirects to the home page", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        fetchPage: pages({
          [URL_]: { status: 200, url: URL_, body: HOME },
          "https://www.example.com/privacy": { status: 200, url: URL_, body: HOME },
        }),
      }),
    );
    expect(stateOf(lines, "privacy")).toBe("missing");
  });

  it("is missing a /privacy served from another host", async () => {
    const lines = await launchCheck(
      row(),
      goodDeps({
        fetchPage: pages({
          [URL_]: { status: 200, url: URL_, body: HOME },
          "https://www.example.com/privacy": {
            status: 200,
            url: "https://other.example.net/privacy",
            body: "",
          },
        }),
      }),
    );
    expect(stateOf(lines, "privacy")).toBe("missing");
  });
});

describe("blockingLines", () => {
  const lines: LaunchCheckLine[] = [
    { step: "url", state: "ok", detail: "" },
    { step: "ga-tag", state: "unverified", detail: "" },
    { step: "privacy", state: "missing", detail: "" },
  ];

  it("blocks on unverified as well as missing", () => {
    expect(blockingLines(lines, new Set()).map((l) => l.step)).toEqual(["ga-tag", "privacy"]);
  });

  it("lets through only the steps named", () => {
    expect(blockingLines(lines, new Set(["privacy"])).map((l) => l.step)).toEqual(["ga-tag"]);
  });
});

describe("parseAllowMissing", () => {
  it("takes repeated and comma-separated steps", () => {
    const r = parseAllowMissing(["privacy,ga-tag", "schedule"]);
    expect(r.ok && [...r.steps]).toEqual(["privacy", "ga-tag", "schedule"]);
  });

  it("refuses an unknown step rather than ignoring it", () => {
    const r = parseAllowMissing("privcy");
    expect(r.ok).toBe(false);
  });

  it("allows nothing when absent", () => {
    const r = parseAllowMissing(undefined);
    expect(r.ok && r.steps.size).toBe(0);
  });
});

describe("formatLaunchCheck", () => {
  it("prints one line per step and a summary line", () => {
    const out = formatLaunchCheck("example", [
      { step: "url", state: "ok", detail: "answers 200" },
      { step: "privacy", state: "missing", detail: "404" },
    ]);
    expect(out.split("\n")).toEqual([
      "[example] launch-check — NOT READY",
      "url             ok         answers 200",
      "privacy         missing    404",
      "LAUNCH_CHECK_SUMMARY site=example ready=false ok=1 missing=1 unverified=0",
    ]);
  });
});

describe("runLaunchCheckCommand", () => {
  it("exits 0 for a ready site and 1 for Williamson", async () => {
    const roster = async () => [row(), williamson()];
    const good = await runLaunchCheckCommand("example-co", { roster, check: goodDeps() });
    expect(good.code).toBe(0);
    const bad = await runLaunchCheckCommand("williamson-construction-co", {
      roster,
      check: goodDeps(),
    });
    expect(bad.code).toBe(1);
    expect(bad.output).toContain("ready=false");
  });

  it("exits 1 for a site with no row", async () => {
    const r = await runLaunchCheckCommand("nope", { roster: async () => [], check: goodDeps() });
    expect(r.code).toBe(1);
  });
});
