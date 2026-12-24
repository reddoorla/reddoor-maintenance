import { afterEach, describe, it, expect, vi } from "vitest";

vi.mock("../../src/audits/analytics.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/audits/analytics.js")>()),
  defaultTagProbe: async () => null, // the real one opens a browser
}));
vi.mock("../../src/reports/ga/config.js", () => ({
  readGaConfig: () => ({ keyPath: "/none.json", subjects: ["person@reddoorla.com"] }),
}));
import {
  defaultLaunchCheckDeps,
  githubRawReads,
  servedByNetlify,
  withReportsAccount,
} from "../../src/recipes/launch-check-io.js";

/** A fetch that answers from a map of raw.githubusercontent.com paths, 404 for the rest. */
function rawFetch(files: Record<string, string | number>, seen: string[] = []): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    const key = url.replace("https://raw.githubusercontent.com/", "");
    const hit = files[key];
    if (hit === undefined) return new Response("404: Not Found", { status: 404 });
    if (typeof hit === "number") return new Response("err", { status: hit });
    return new Response(hit, { status: 200 });
  }) as typeof fetch;
}

const SM = "reddoorla/acme/HEAD/slicemachine.config.json";

describe("githubRawReads — readPrismicRepository", () => {
  it("reads the Prismic repository name from the site's own config at HEAD", async () => {
    const r = githubRawReads(rawFetch({ [SM]: JSON.stringify({ repositoryName: "acme-cms" }) }));
    expect(await r.readPrismicRepository("reddoorla/acme")).toBe("acme-cms");
  });

  it("falls back to prismic.config.json, as the sweep's own reader does", async () => {
    const r = githubRawReads(
      rawFetch({
        "reddoorla/acme/HEAD/prismic.config.json": JSON.stringify({ repositoryName: "acme-cms" }),
      }),
    );
    expect(await r.readPrismicRepository("reddoorla/acme")).toBe("acme-cms");
  });

  it("returns null (no Prismic) only when the repo itself answers", async () => {
    const r = githubRawReads(rawFetch({ "reddoorla/acme/HEAD/package.json": "{}" }));
    expect(await r.readPrismicRepository("reddoorla/acme")).toBeNull();
  });

  // A private, renamed or deleted repo 404s on every path, exactly like an absent
  // file. Reading that as "no Prismic here" would pass a site we cannot see.
  it("throws when nothing in the repo answers, rather than calling it non-Prismic", async () => {
    const r = githubRawReads(rawFetch({}));
    await expect(r.readPrismicRepository("reddoorla/acme")).rejects.toThrow(/could not be read/);
  });

  it("throws on a non-404 failure", async () => {
    const r = githubRawReads(rawFetch({ [SM]: 503 }));
    await expect(r.readPrismicRepository("reddoorla/acme")).rejects.toThrow(/503/);
  });

  it("throws on a malformed config, as readPrismicConfig does", async () => {
    const r = githubRawReads(rawFetch({ [SM]: "{not json" }));
    await expect(r.readPrismicRepository("reddoorla/acme")).rejects.toThrow(/invalid JSON/);
  });

  it("refuses a Git repo value that is not owner/repo before fetching anything", async () => {
    const seen: string[] = [];
    const r = githubRawReads(rawFetch({}, seen));
    await expect(r.readPrismicRepository("https://github.com/reddoorla/acme")).rejects.toThrow(
      /owner\/repo/,
    );
    expect(seen).toEqual([]);
  });

  it("refuses a traversal segment as owner/repo before fetching anything", async () => {
    const seen: string[] = [];
    const r = githubRawReads(rawFetch({}, seen));
    await expect(r.readPrismicRepository("reddoorla/..")).rejects.toThrow(/owner\/repo/);
    expect(seen).toEqual([]);
  });

  // A package.json that answers 200 but is not a JSON object is not the repo
  // either: "no Prismic" needs a real package.json, not whatever a proxy served.
  it("throws when package.json answers 200 with HTML, not JSON", async () => {
    const r = githubRawReads(rawFetch({ "reddoorla/acme/HEAD/package.json": "<html>" }));
    await expect(r.readPrismicRepository("reddoorla/acme")).rejects.toThrow(/is not JSON/);
  });

  it("throws when package.json parses to an array, not an object", async () => {
    const r = githubRawReads(rawFetch({ "reddoorla/acme/HEAD/package.json": "[]" }));
    await expect(r.readPrismicRepository("reddoorla/acme")).rejects.toThrow(/is not JSON/);
  });
});

describe("githubRawReads — readSweepWorkflow", () => {
  it("reads the workflow from reddoor-maintenance main", async () => {
    const seen: string[] = [];
    const body = "PRISMIC_TOKEN_ACME: ${{ secrets.PRISMIC_TOKEN_ACME }}";
    const r = githubRawReads(
      rawFetch(
        {
          "reddoorla/reddoor-maintenance/main/.github/workflows/fleet-prismic-sync.yml": body,
        },
        seen,
      ),
    );
    expect(await r.readSweepWorkflow(".github/workflows/fleet-prismic-sync.yml")).toBe(body);
    expect(seen).toEqual([
      "https://raw.githubusercontent.com/reddoorla/reddoor-maintenance/main/.github/workflows/fleet-prismic-sync.yml",
    ]);
  });

  it("throws when the workflow is absent, never reading it as empty", async () => {
    const r = githubRawReads(rawFetch({}));
    await expect(r.readSweepWorkflow(".github/workflows/fleet-prismic-sync.yml")).rejects.toThrow(
      /is not on reddoorla\/reddoor-maintenance main/,
    );
  });

  it("throws on a 200 with an empty body, not reading it as a sweep with no line", async () => {
    const r = githubRawReads(
      rawFetch({
        "reddoorla/reddoor-maintenance/main/.github/workflows/fleet-prismic-sync.yml": "",
      }),
    );
    await expect(r.readSweepWorkflow(".github/workflows/fleet-prismic-sync.yml")).rejects.toThrow(
      /without any PRISMIC_TOKEN_ line/,
    );
  });

  it("throws on a 200 that is an HTML page, not the workflow", async () => {
    const r = githubRawReads(
      rawFetch({
        "reddoorla/reddoor-maintenance/main/.github/workflows/fleet-prismic-sync.yml":
          "<html>Not Found</html>",
      }),
    );
    await expect(r.readSweepWorkflow(".github/workflows/fleet-prismic-sync.yml")).rejects.toThrow(
      /without any PRISMIC_TOKEN_ line/,
    );
  });
});

describe("servedByNetlify", () => {
  it.each([
    [{ server: "Netlify", "x-nf-request-id": "01M" }, true],
    [{ server: "cloudflare", "x-nf-request-id": "01M" }, true],
    [{ server: "Netlify" }, true],
    [{ server: "nginx" }, false],
    [{ server: "cloudflare" }, false],
    [{}, false],
  ])("%j reads %s", (headers, want) => {
    expect(servedByNetlify(new Headers(headers as Record<string, string>))).toBe(want);
  });
});

describe("withReportsAccount", () => {
  // The cloud container's GA_SUBJECT names one person, so `ok` there proved only that the
  // person can read the property, never that the account the reports run as can (C04-08).
  it("adds the reports account when GA_SUBJECT names only a person", () => {
    expect(withReportsAccount(["person@reddoorla.com"])).toEqual([
      "reports@reddoorla.com",
      "person@reddoorla.com",
    ]);
  });

  it("does not ask twice when GA_SUBJECT already names it, whatever its case", () => {
    expect(withReportsAccount(["Reports@reddoorla.com", "p@reddoorla.com"])).toEqual([
      "Reports@reddoorla.com",
      "p@reddoorla.com",
    ]);
  });
});

describe("defaultLaunchCheckDeps", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks as the reports account too", async () => {
    expect((await defaultLaunchCheckDeps()).subjects()).toEqual([
      "reports@reddoorla.com",
      "person@reddoorla.com",
    ]);
  });

  it.each([
    ["nginx", 503, false],
    ["Netlify", 200, true],
  ])("a page served by %s with a %i reads netlify=%s", async (server, status, netlify) => {
    vi.stubGlobal("fetch", async () => {
      const res = new Response("<p>hi</p>", { status, headers: { server } });
      return Object.defineProperty(res, "url", { value: "https://landed.example/" });
    });
    const page = await (await defaultLaunchCheckDeps()).fetchPage("https://www.example.com/");
    expect(page).toEqual({ status, url: "https://landed.example/", body: "<p>hi</p>", netlify });
  });
});
