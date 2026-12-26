import { afterEach, describe, it, expect, vi } from "vitest";

vi.mock("../../src/audits/analytics.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/audits/analytics.js")>()),
  defaultTagProbe: async () => null, // the real one opens a browser
}));
vi.mock("../../src/reports/ga/config.js", () => ({
  readGaConfig: () => ({ keyPath: "/none.json", subjects: ["person@reddoorla.com"] }),
}));
const google = vi.hoisted(() => ({ ga: [] as unknown[], search: [] as unknown[] }));
vi.mock("../../src/reports/ga/client.js", () => ({
  fetchPeriodUsers: async (q: unknown) => {
    google.ga.push(q);
    return { current: 7 };
  },
}));
vi.mock("../../src/reports/search/client.js", () => ({
  fetchSearchPresence: async (q: unknown) => {
    google.search.push(q);
    return { propertyFound: true, property: "sc-domain:example.com" };
  },
}));
import {
  defaultLaunchCheckDeps,
  netlifyDomainsRead,
  githubRawReads,
  servedByNetlify,
  withReportsAccount,
} from "../../src/recipes/launch-check-io.js";

import type { WebsiteRow } from "../../src/fleet/site-row.js";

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

describe("netlifyDomainsRead (#2455)", () => {
  const answering = (body: unknown, status = 200, seen: unknown[] = []): typeof fetch =>
    (async (url: string, init: RequestInit) => {
      seen.push([url, new Headers(init.headers).get("authorization")]);
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;

  it("is null with no token, so the step reads unverified", () => {
    expect(netlifyDomainsRead(undefined, answering({}))).toBeNull();
    expect(netlifyDomainsRead("", answering({}))).toBeNull();
  });

  it("lists the custom domain, the netlify.app address and the aliases", async () => {
    const seen: unknown[] = [];
    const body = {
      custom_domain: "www.example.com",
      default_domain: "example-co.netlify.app",
      domain_aliases: ["example.net", null],
    };
    const read = netlifyDomainsRead("t0k", answering(body, 200, seen))!;
    expect(await read("nf/1")).toEqual([
      "www.example.com",
      "example-co.netlify.app",
      "example.net",
    ]);
    expect(seen).toEqual([["https://api.netlify.com/api/v1/sites/nf%2F1", "Bearer t0k"]]);
  });

  it.each([
    ["a refusal", {}, 401, /answered 401/],
    ["an answer that names no domain", { custom_domain: null }, 200, /named no domain/],
  ])("throws on %s, never reading it as no domains", async (_name, body, status, why) => {
    await expect(netlifyDomainsRead("t", answering(body, status))!("nf")).rejects.toThrow(why);
  });
});

describe("defaultLaunchCheckDeps", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("reads Netlify with this environment's NETLIFY_PAT, and only with one", async () => {
    vi.stubEnv("NETLIFY_PAT", "");
    expect((await defaultLaunchCheckDeps()).readNetlifyDomains).toBeNull();
    vi.stubEnv("NETLIFY_PAT", "t0k");
    expect((await defaultLaunchCheckDeps()).readNetlifyDomains).toBeTypeOf("function");
  });

  // A list with a second subject would answer by failover, and hide that the first cannot read.
  it("asks Google as the one subject it was given, with no failover", async () => {
    const deps = await defaultLaunchCheckDeps();
    await deps.readProperty("123", "one@reddoorla.com", ["example.com"]);
    expect(google.ga).toEqual([
      expect.objectContaining({ propertyId: "123", subjects: ["one@reddoorla.com"] }),
    ]);
    const site = { name: "Example Co", url: "https://example.com/" } as WebsiteRow;
    await deps.readSearch(site, "two@reddoorla.com");
    expect(google.search).toEqual([expect.objectContaining({ subjects: ["two@reddoorla.com"] })]);
  });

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
