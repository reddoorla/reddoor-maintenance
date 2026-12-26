/**
 * P1-87 PR 6, review round 1 (Group D): the wiring between the script and the traffic
 * block is tested. The script keeps only the IO; `trafficReaders`, `trafficSites` and
 * `trafficNight` are pure, with the two client functions and the key file's existence
 * injected, so no test reaches Google or the disk.
 */
import { describe, it, expect, vi } from "vitest";
import {
  trafficNight,
  trafficReaders,
  trafficSites,
  type TrafficWiringDeps,
} from "../../src/fleet-daily/traffic-wiring.js";
import type { GaConfig } from "../../src/reports/ga/config.js";

const cfg: GaConfig = { subjects: ["reports@reddoorla.com"], keyPath: "/run/ga-key.json" };

function deps(over: Partial<TrafficWiringDeps> = {}): TrafficWiringDeps & {
  visits: ReturnType<typeof vi.fn>;
  search: ReturnType<typeof vi.fn>;
} {
  const visits = vi.fn(async () => new Map<string, number>());
  const search = vi.fn(async () => new Map<string, { clicks: number; impressions: number }>());
  return {
    fetchDailyEngaged: visits as unknown as TrafficWiringDeps["fetchDailyEngaged"],
    fetchSearchDaily: search as unknown as TrafficWiringDeps["fetchSearchDaily"],
    existsSync: vi.fn(() => true),
    ...over,
    visits,
    search,
  };
}

const acme = {
  id: "acme",
  url: "https://www.acme.com/",
  ga4PropertyId: "471880366",
  searchConsoleProperty: "sc-domain:acme.com",
};
const signal = new AbortController().signal;
const range = { startDate: "2026-10-18", endDate: "2026-11-16" };

describe("trafficReaders", () => {
  it("is null when GA is not configured", () => {
    expect(trafficReaders(null, deps())).toBeNull();
  });

  it("checks the key file at the config's keyPath, exactly", () => {
    const existsSync = vi.fn(() => true);
    trafficReaders(cfg, deps({ existsSync }));
    expect(existsSync).toHaveBeenCalledWith("/run/ga-key.json");
    expect(existsSync).toHaveBeenCalledWith(cfg.keyPath);
  });

  it("is null when the key file is not there, so the block reads 'GA not configured'", () => {
    expect(trafficReaders(cfg, deps({ existsSync: () => false }))).toBeNull();
  });

  it("the visits reader calls fetchDailyEngaged with the site's own hosts, key, subjects and property", async () => {
    const d = deps();
    const readers = trafficReaders(cfg, d)!;
    await readers.visits(acme, range, signal);
    expect(d.visits).toHaveBeenCalledWith(
      {
        propertyId: "471880366",
        subjects: ["reports@reddoorla.com"],
        keyPath: "/run/ga-key.json",
        hostnames: ["acme.com", "www.acme.com"],
      },
      range,
      signal,
    );
  });

  it("the search reader calls fetchSearchDaily with the host from the URL and the recorded property", async () => {
    const d = deps();
    const readers = trafficReaders(cfg, d)!;
    await readers.search(acme, range, signal);
    expect(d.search).toHaveBeenCalledWith(
      {
        keyPath: "/run/ga-key.json",
        subjects: ["reports@reddoorla.com"],
        property: "sc-domain:acme.com",
        host: "www.acme.com",
      },
      range,
      signal,
    );
  });
});

describe("trafficSites", () => {
  it("keeps only the maintained sites, in the order given", () => {
    const rows = [
      { ...acme, status: "maintained" },
      { ...acme, id: "launch", status: "launching" },
      { ...acme, id: "old", status: "archived" },
      { ...acme, id: "two", status: "maintained" },
    ];
    expect(trafficSites(rows).map((s) => s.id)).toEqual(["acme", "two"]);
  });

  it("carries the four fields the reads need, and no others", () => {
    const [site] = trafficSites([{ ...acme, status: "maintained", name: "Acme" }]);
    expect(site).toEqual({
      id: "acme",
      url: "https://www.acme.com/",
      ga4PropertyId: "471880366",
      searchConsoleProperty: "sc-domain:acme.com",
    });
  });
});

describe("trafficNight", () => {
  it("is the night of the run's creation time, not the clock", () => {
    expect(trafficNight({ RUN_CREATED_AT: "2026-11-17T06:07:00Z" })).toBe("2026-11-16");
  });

  // #2099: a late start, and both sides of the cutover on the two DST change days. A night is
  // the Pacific date of the start less 6 elapsed hours, so on a change day the cutover is 7am
  // or 5am on the clock, not 6am.
  it.each([
    ["2026-11-17T22:00:00Z", "2026-11-17", "2pm PST the same day"],
    ["2026-03-08T07:07:00Z", "2026-03-07", "11:07pm PST, the night clocks go forward"],
    ["2026-03-08T13:59:00Z", "2026-03-07", "6:59am PDT, hours after they did"],
    ["2026-03-08T14:00:00Z", "2026-03-08", "7am PDT"],
    ["2026-03-09T06:07:00Z", "2026-03-08", "11:07pm PDT, the next night"],
    ["2026-11-01T06:07:00Z", "2026-10-31", "11:07pm PDT, the night clocks go back"],
    ["2026-11-01T12:59:00Z", "2026-10-31", "4:59am PST, hours after they did"],
    ["2026-11-01T13:00:00Z", "2026-11-01", "5am PST"],
    ["2026-11-02T07:07:00Z", "2026-11-01", "11:07pm PST, the next night"],
  ])("a run created at %s is the night of %s (%s)", (at, night) => {
    expect(trafficNight({ RUN_CREATED_AT: at })).toBe(night);
  });

  it("throws when the run's creation time is not set", () => {
    expect(() => trafficNight({})).toThrow(/RUN_CREATED_AT/);
  });
});
