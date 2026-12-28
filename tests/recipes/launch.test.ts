import { describe, it, expect, afterAll, afterEach, beforeAll, beforeEach, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launch, matchingDisposition, UNGUARDED_TWIN_MARKER } from "../../src/recipes/launch.js";
import { lighthouseAudit } from "../../src/audits/lighthouse.js";
import type { SpawnFn } from "../../src/audits/util/spawn.js";
import {
  MATCH_ROUTE_SERVER_TEMPLATE,
  UNGUARDED_TWIN_TELL,
} from "../../src/recipes/match-harness/template.js";
import type { AuditResult, RecipeResult, Site } from "../../src/types.js";
import {
  makeFakeReportWriter,
  type FakeReportWriter,
} from "../reports/_helpers/fake-report-writer.js";
import { reportRowsFrom, websiteRowsFrom, type RawRow } from "../_helpers/raw-rows.js";
import { LAUNCH_CHECK_STEPS, type LaunchCheckLine } from "../../src/recipes/launch-check.js";

const realFetch = global.fetch;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-15T12:00:00.000Z"));
});
afterEach(() => {
  global.fetch = realFetch;
  vi.useRealTimers();
});

/** A real, empty SvelteKit checkout — `src/routes`, no `src/routes/dev/match`.
 *  It has to exist on disk: `matchingDisposition` now requires positive evidence
 *  that the path IS a checkout before it will read "no twin here" as a pass, so
 *  the `/fake/acme` this used to return fails the pre-flight rather than sailing
 *  through it, which is the point of that change. */
let checkoutDir = "";

beforeAll(async () => {
  checkoutDir = await mkdtemp(join(tmpdir(), "launch-checkout-"));
  await mkdir(join(checkoutDir, "src/routes"), { recursive: true });
});

afterAll(async () => {
  await rm(checkoutDir, { recursive: true, force: true });
});

function siteOf(): Site {
  return { path: checkoutDir, name: "Acme Co" };
}

const BC_PLAN = new URL(
  "../../docs/superpowers/plans/2026-09-08-webflow-pipeline-bc-harness.md",
  import.meta.url,
);

/** Plan BC's `ROUTE_SERVER` template, lifted out of the plan rather than
 *  restated here. `matchingDisposition` is a CONTRACT with that template — BC
 *  installs it and the launch pre-flight has to accept it — and a copy of the
 *  guard pasted into this file would let the two drift silently, which is the
 *  failure the plan's own "import the predicate, do not restate the regex" note
 *  is about. Extraction failing loudly is deliberate. */
function bcRouteServerTemplate(): string {
  const md = readFileSync(BC_PLAN, "utf-8");
  const heading = "`ROUTE_SERVER` (`src/routes/dev/match/[uid]/+page.server.ts`):";
  const at = md.indexOf(heading);
  if (at === -1) throw new Error(`ROUTE_SERVER heading missing from ${BC_PLAN.pathname}`);
  const open = md.indexOf("```ts\n", at);
  const close = md.indexOf("\n```", open + 6);
  if (open === -1 || close === -1) throw new Error("ROUTE_SERVER ts fence missing");
  return md.slice(open + 6, close + 1);
}

/** A lighthouse AuditResult with real scores in the LHCI summary shape (floats in
 *  [0,1] under details.summary, keyed by the canonical category ids). */
function lighthouseResult(): AuditResult {
  return {
    audit: "lighthouse",
    site: "Acme Co",
    status: "pass",
    summary: "lighthouse ok",
    details: {
      summary: {
        performance: 0.87,
        accessibility: 0.91,
        "best-practices": 1.0,
        seo: 0.95,
      },
    },
  };
}

type Seed = { Websites: RawRow[]; Reports: RawRow[] };

/** Seed a Websites row whose siteSlug matches the launched site. */
function websitesSeed(): Seed {
  return {
    Websites: [
      {
        id: "rec_site_acme",
        fields: { Name: "Acme Co", url: "https://acme.example.com", Status: "launch period" },
      },
    ],
    Reports: [],
  };
}

/** The Turso report writer the recipe writes through (#646 step 4), exposed at
 *  module scope so a case can read what was written. Seeded by `deps(seed)`. */
let writer: FakeReportWriter;

function deps(seed: Seed) {
  writer = makeFakeReportWriter(reportRowsFrom(seed.Reports));
  return {
    roster: async () => websiteRowsFrom(seed.Websites),
    reportMirror: writer,
    siteMirror: {
      health: async () => {},
      site: async () => {},
    },
    bootstrap: async (): Promise<RecipeResult> => ({
      recipe: "self-updating",
      site: "Acme Co",
      status: "applied",
      commits: ["abc123"],
    }),
    audit: async (): Promise<AuditResult[]> => [lighthouseResult()],
    probe: async (url: string) => {
      if (url.endsWith("/dev/match/home"))
        return { status: 404, body: "<div><h1>404</h1><p>Not found</p></div>" };
      return { status: 200, body: '{"ok":true,"prismic":"ok"}' };
    },
    readiness: async () => READY,
  };
}

/** Every launch-check step `ok`: the readiness a launch that proceeds needs. */
const READY: LaunchCheckLine[] = LAUNCH_CHECK_STEPS.map((step) => ({
  step,
  state: "ok",
  detail: "fake",
}));

describe("recipes/launch", () => {
  it("runs bootstrap + audit + draft and reports complete=true", async () => {
    const seed = websitesSeed();
    const result = await launch(siteOf(), deps(seed));

    expect(result.complete).toBe(true);
    expect(result.steps.map((s) => s.name)).toEqual([
      "matching-disposition",
      "readiness",
      "self-updating",
      "dev-guard",
      "audit",
      "draft",
    ]);
  });

  it("creates a Launch draft carrying the audited Lighthouse scores", async () => {
    const seed = websitesSeed();
    await launch(siteOf(), deps(seed));

    // Written to TURSO since #646 step 4 — same field vocabulary, different store.
    expect(writer.inserts).toHaveLength(1);
    const fields = writer.inserts[0]!.fields;
    expect(fields["Report type"]).toBe("Launch");
    expect(fields["Lighthouse — Performance"]).toBe(87);
    expect(fields["Lighthouse — Accessibility"]).toBe(91);
    expect(fields["Lighthouse — Best Practices"]).toBe(100);
    expect(fields["Lighthouse — SEO"]).toBe(95);
  });

  it("mirrors the FIRST audit write-back onto the site row (#539 Phase 5)", async () => {
    // Launch is the one path that writes a brand-new site's health. The FLEET
    // sweep has mirrored since Phase 3; this single-site write never did, so the
    // new site's row read empty in the console until the next hourly sync.
    const seed = websitesSeed();
    const mirrored: Array<{ id: string; fields: Record<string, unknown> }> = [];

    await launch(siteOf(), {
      ...deps(seed),
      siteMirror: {
        health: async (id: string, fields: Record<string, unknown>) => {
          mirrored.push({ id, fields });
        },
        site: async () => {},
      },
    });

    expect(mirrored).toHaveLength(1);
    expect(mirrored[0]!.id).toBe("rec_site_acme");
    // The audited Lighthouse scores.
    expect(mirrored[0]!.fields).toMatchObject({ pScore: 87, seoScore: 95 });
  });

  it("hands the created row to deps.reportMirror (#539 Phase 5 create-side dual-write)", async () => {
    const seed = websitesSeed();
    await launch(siteOf(), deps(seed));

    expect(writer.inserts).toHaveLength(1);
    expect(writer.inserts[0]!.id).toMatch(/^report_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(writer.inserts[0]!.fields["Report type"]).toBe("Launch");
  });

  it("flips Draft ready=true so the launch draft enters the approve queue (BLOCKER)", async () => {
    const seed = websitesSeed();
    await launch(siteOf(), deps(seed));

    // The queue flag lands in Turso.
    expect(writer.patches).toEqual([{ id: writer.inserts[0]!.id, patch: { draft_ready: 1 } }]);
  });

  it("reuses an existing Launch row on a re-run instead of creating a second", async () => {
    const today = new Date();
    const period = today.toISOString().slice(0, 7);
    const seed: Seed = {
      Websites: websitesSeed().Websites,
      Reports: [
        {
          id: "rec_existing_launch",
          fields: {
            "Report ID": "Acme Co — Launch — existing",
            Site: ["rec_site_acme"],
            "Report type": "Launch",
            Period: period,
          },
        },
      ],
    };

    const result = await launch(siteOf(), deps(seed));

    expect(result.complete).toBe(true);
    // No second Reports row created — the existing one is reused.
    expect(writer.inserts).toHaveLength(0);
    // It is still made Draft-ready (idempotent re-flip).
    expect(writer.patches).toContainEqual({
      id: "rec_existing_launch",
      patch: { draft_ready: 1 },
    });
  });

  it("refreshes the reused Launch row's Lighthouse scores with the fresh audit (no stale email)", async () => {
    const today = new Date();
    const period = today.toISOString().slice(0, 7);
    // Seed an existing Launch row carrying STALE scores from a prior run.
    const seed: Seed = {
      Websites: websitesSeed().Websites,
      Reports: [
        {
          id: "rec_existing_launch",
          fields: {
            "Report ID": "Acme Co — Launch — existing",
            Site: ["rec_site_acme"],
            "Report type": "Launch",
            Period: period,
            "Lighthouse — Performance": 10,
            "Lighthouse — Accessibility": 20,
            "Lighthouse — Best Practices": 30,
            "Lighthouse — SEO": 40,
          },
        },
      ],
    };
    await launch(siteOf(), deps(seed));

    // The reuse path patches the existing row's Lighthouse cells to the fresh audit
    // (lighthouseResult: 87/91/100/95) — NOT a second create.
    expect(writer.inserts).toHaveLength(0);
    const scores = writer.patches.find((p) => p.patch.lighthouse_performance !== undefined);
    expect(scores).toMatchObject({
      id: "rec_existing_launch",
      patch: {
        lighthouse_performance: 87,
        lighthouse_accessibility: 91,
        lighthouse_best_practices: 100,
        lighthouse_seo: 95,
        // Completed on is refreshed too (today, YYYY-MM-DD).
        completed_on: today.toISOString().slice(0, 10),
      },
    });
  });

  it("stores the reused Launch row's rendered body in Turso", async () => {
    const period = new Date().toISOString().slice(0, 7);
    const seed: Seed = {
      Websites: websitesSeed().Websites,
      Reports: [
        {
          id: "rec_existing_launch",
          fields: {
            "Report ID": "Acme Co — Launch — existing",
            Site: ["rec_site_acme"],
            "Report type": "Launch",
            Period: period,
          },
        },
      ],
    };
    const result = await launch(siteOf(), deps(seed));
    expect(result.complete).toBe(true);
    expect(writer.bodies).toHaveLength(1);
    expect(writer.bodies[0]!.id).toBe("rec_existing_launch");
    expect(writer.bodies[0]!.html).toContain("Acme Co");
  });

  it("stores the Launch header the send will attach beside the body (2026-12-16)", async () => {
    const period = new Date().toISOString().slice(0, 7);
    const seed: Seed = {
      Websites: websitesSeed().Websites,
      Reports: [
        {
          id: "rec_existing_launch",
          fields: {
            "Report ID": "Acme Co — Launch — existing",
            Site: ["rec_site_acme"],
            "Report type": "Launch",
            Period: period,
          },
        },
      ],
    };
    await launch(siteOf(), deps(seed));
    expect(writer.previewHeaderCalls).toEqual([{ siteId: "rec_site_acme", reportType: "Launch" }]);
    expect(Buffer.from(writer.bodyHeaders[0]!).toString()).toBe("rec_site_acme:Launch");
  });

  it("a failed Turso score refresh fails the draft step", async () => {
    const period = new Date().toISOString().slice(0, 7);
    const seed: Seed = {
      Websites: websitesSeed().Websites,
      Reports: [
        {
          id: "rec_existing_launch",
          fields: {
            "Report ID": "Acme Co — Launch — existing",
            Site: ["rec_site_acme"],
            "Report type": "Launch",
            Period: period,
          },
        },
      ],
    };
    const d = deps(seed);
    const result = await launch(siteOf(), {
      ...d,
      reportMirror: {
        ...writer,
        patch: async () => {
          throw new Error("turso unavailable");
        },
      },
    });
    expect(result.complete).toBe(false);
    expect(result.steps.at(-1)).toEqual({
      name: "draft",
      result: { kind: "error", message: "turso unavailable" },
    });
    expect(writer.bodies).toHaveLength(0);
  });

  it("still completes (and flips Draft ready) when the preview upload fails", async () => {
    // A preview-upload hiccup must not fail the launch — it's wrapped in try/catch.
    const seed = websitesSeed();
    const d = deps(seed);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await launch(siteOf(), {
      ...d,
      reportMirror: {
        ...writer,
        body: async () => {
          throw new Error("turso body write failed");
        },
      },
    });
    const warned = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();

    expect(result.complete).toBe(true);
    expect(warned).toContainEqual(expect.stringMatching(/preview upload skipped/));
    expect(writer.patches).toEqual([{ id: writer.inserts[0]!.id, patch: { draft_ready: 1 } }]);
  });

  it("audits the row's live url, not the checkout (#1056)", async () => {
    const seed = websitesSeed();
    const audited: Site[] = [];
    const result = await launch(siteOf(), {
      ...deps(seed),
      audit: async (s: Site): Promise<AuditResult[]> => {
        audited.push(s);
        return [lighthouseResult()];
      },
    });
    expect(result.complete).toBe(true);
    expect(audited).toHaveLength(1);
    expect(audited[0]!.deployedUrl).toBe("https://acme.example.com");
    expect(audited[0]!.path).toBe(checkoutDir);
  });

  it("runs the real lighthouse audit in deployed mode against the row's url, never a dev server (#1056)", async () => {
    const seed = websitesSeed();
    const calls: Array<{ cwd: string | undefined; collect: Record<string, unknown> }> = [];
    const spawn: SpawnFn = async (_cmd, args, opts = {}) => {
      const configArg = args.find((a) => a.startsWith("--config="))!;
      const config = JSON.parse(readFileSync(configArg.slice("--config=".length), "utf-8")) as {
        ci: { collect: Record<string, unknown> };
      };
      calls.push({ cwd: opts.cwd, collect: config.ci.collect });
      const resultsDir = join(opts.cwd!, ".lighthouseci");
      await mkdir(resultsDir, { recursive: true });
      await writeFile(
        join(resultsDir, "lhr-1.json"),
        JSON.stringify({
          requestedUrl: (config.ci.collect.url as string[])[0],
          categories: {
            performance: { score: 0.85 },
            accessibility: { score: 1 },
            "best-practices": { score: 1 },
            seo: { score: 1 },
          },
        }),
      );
      return { code: 0, stdout: "", stderr: "" };
    };

    const result = await launch(siteOf(), {
      ...deps(seed),
      audit: async (s: Site) => [await lighthouseAudit({ site: s, spawn })],
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.collect.url).toEqual(["https://acme.example.com"]);
    expect(calls[0]!.collect).not.toHaveProperty("startServerCommand");
    expect(calls[0]!.cwd).not.toBe(checkoutDir);
    expect(result.complete).toBe(true);
    expect(writer.inserts[0]!.fields["Lighthouse — Performance"]).toBe(85);
  });

  it("hands the audit the row's url over any url the resolved site already carried (#1056)", async () => {
    const seed = websitesSeed();
    seed.Websites[0]!.fields.url = "https://acme.example.com/en/";
    const audited: Site[] = [];
    await launch(
      { ...siteOf(), deployedUrl: "https://stale.example.com" },
      {
        ...deps(seed),
        audit: async (s: Site): Promise<AuditResult[]> => {
          audited.push(s);
          return [lighthouseResult()];
        },
        probe: async (url: string) =>
          url.includes("/dev/match/")
            ? { status: 404, body: "<h1>404</h1>" }
            : { status: 200, body: "{}" },
      },
    );
    expect(audited.map((s) => s.deployedUrl)).toEqual(["https://acme.example.com/en/"]);
  });

  it("stops before writing anything when a category was not measured, never storing it as 0 (#1662)", async () => {
    const unmeasured = lighthouseResult();
    delete (unmeasured.details as { summary: Record<string, number> }).summary.performance;
    const result = await launch(siteOf(), {
      ...deps(websitesSeed()),
      audit: async () => [unmeasured],
    });
    expect(result.complete).toBe(false);
    expect(result.steps.at(-1)).toMatchObject({
      name: "audit",
      result: { kind: "error", message: expect.stringContaining("did not measure performance") },
    });
    expect(writer.inserts).toHaveLength(0);
    expect(writer.patches).toHaveLength(0);
  });

  for (const failure of ["throws", "returns no real scores"] as const) {
    it(`never falls back to the checkout when the live audit ${failure} (#1056)`, async () => {
      const seed = websitesSeed();
      const audited: Site[] = [];
      const result = await launch(siteOf(), {
        ...deps(seed),
        audit: async (s: Site): Promise<AuditResult[]> => {
          audited.push(s);
          if (!s.deployedUrl) return [lighthouseResult()];
          if (failure === "throws") throw new Error("lhci exploded");
          return [{ audit: "lighthouse", site: "Acme Co", status: "fail", summary: "no lhr" }];
        },
      });
      expect(result.complete).toBe(false);
      expect(audited).toHaveLength(1);
      expect(audited[0]!.deployedUrl).toBe("https://acme.example.com");
      expect(result.steps.at(-1)).toMatchObject({ name: "audit", result: { kind: "error" } });
      expect(writer.inserts).toHaveLength(0);
    });
  }

  it("does not audit at all when the live url does not answer (#1056)", async () => {
    const seed = websitesSeed();
    let audited = false;
    const result = await launch(siteOf(), {
      ...deps(seed),
      audit: async (): Promise<AuditResult[]> => {
        audited = true;
        return [lighthouseResult()];
      },
      probe: async () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(result.complete).toBe(false);
    expect(audited).toBe(false);
    expect(result.steps.map((s) => s.name)).toEqual([
      "matching-disposition",
      "readiness",
      "self-updating",
      "dev-guard",
    ]);
    expect(writer.inserts).toHaveLength(0);
  });

  it("does not audit when the live url's /health does not answer 200 (#1056)", async () => {
    const seed = websitesSeed();
    let audited = false;
    const result = await launch(siteOf(), {
      ...deps(seed),
      audit: async (): Promise<AuditResult[]> => {
        audited = true;
        return [lighthouseResult()];
      },
      probe: async (url: string) =>
        url.endsWith("/health") ? { status: 502, body: "" } : { status: 404, body: "<h1>404</h1>" },
    });
    expect(result.complete).toBe(false);
    expect(audited).toBe(false);
  });

  for (const url of ["file:///etc/passwd", "acme.example.com", ""]) {
    it(`refuses a row whose url is ${JSON.stringify(url)} before auditing anything (#1056)`, async () => {
      const seed = websitesSeed();
      seed.Websites[0]!.fields.url = url;
      let audited = false;
      const probed: string[] = [];
      const result = await launch(siteOf(), {
        ...deps(seed),
        audit: async (): Promise<AuditResult[]> => {
          audited = true;
          return [lighthouseResult()];
        },
        probe: async (url: string) => {
          probed.push(url);
          return { status: 200, body: "" };
        },
      });
      expect(result.complete).toBe(false);
      expect(audited).toBe(false);
      expect(probed).toEqual([]);
      const guard = result.steps.find((s) => s.name === "dev-guard");
      expect((guard?.result as { message: string }).message).toMatch(/not an http\(s\) url/);
    });
  }

  it("stops at dev-guard when the matching twin still answers 200 in production", async () => {
    const seed = websitesSeed();
    const result = await launch(siteOf(), {
      ...deps(seed),
      probe: async () => ({ status: 200, body: "<h1>Home</h1>" }),
    });
    expect(result.complete).toBe(false);
    const guard = result.steps.find((s) => s.name === "dev-guard");
    expect(guard?.result).toMatchObject({ kind: "error" });
    expect((guard?.result as { message: string }).message).toMatch(/live in production/);
  });

  it("stops at dev-guard when the 404 is not this site's own error page", async () => {
    // A parked domain, a CDN 404 and a deleted route all answer 404. Only the
    // site's own +error.svelte renders <h1>404</h1>. Without the marker the guard
    // would pass on a site that is simply gone.
    const seed = websitesSeed();
    const result = await launch(siteOf(), {
      ...deps(seed),
      probe: async (url: string) =>
        url.endsWith("/dev/match/home")
          ? { status: 404, body: "<html><body>Page not found · Netlify</body></html>" }
          : { status: 200, body: "<h1>Fixtures</h1>" },
    });
    expect(result.complete).toBe(false);
    const guard = result.steps.find((s) => s.name === "dev-guard");
    expect((guard?.result as { message: string }).message).toMatch(/own error page/);
  });

  it("stops at dev-guard when the liveness control does not answer 200", async () => {
    const seed = websitesSeed();
    const result = await launch(siteOf(), {
      ...deps(seed),
      probe: async (url: string) =>
        url.endsWith("/health") ? { status: 503, body: "" } : { status: 404, body: "<h1>404</h1>" },
    });
    expect(result.complete).toBe(false);
    const guard = result.steps.find((s) => s.name === "dev-guard");
    expect((guard?.result as { message: string }).message).toMatch(/proves nothing/);
    expect((guard?.result as { message: string }).message).toMatch(
      /https:\/\/acme\.example\.com\/health answered 503/,
    );
  });

  it("uses /health as the liveness control, never a /dev route", async () => {
    // The control has to be a route production is ALLOWED to serve. Probing
    // /dev/a11y-fixtures made the gate require an unguarded dev page to be
    // publicly reachable — so the class-fix for "dev routes ship in production"
    // (one src/routes/dev/+layout.server.ts doing `if (!dev) error(404)`) would
    // take the control down with it and fail every correctly-guarded site.
    // Verified across the fleet: 23 of 23 starter-derived repos ship
    // src/routes/health/+server.ts, every one declaring `prerender = false`, so
    // a 200 from it still proves the render/function path is alive.
    const seed = websitesSeed();
    const probed: string[] = [];
    const result = await launch(siteOf(), {
      ...deps(seed),
      probe: async (url: string) => {
        probed.push(url);
        if (url.endsWith("/dev/match/home"))
          return { status: 404, body: "<div><h1>404</h1><p>Not found</p></div>" };
        return { status: 200, body: '{"ok":true,"prismic":"ok"}' };
      },
    });

    expect(result.complete).toBe(true);
    expect(probed).toContain("https://acme.example.com/health");
    expect(probed.some((u) => u.includes("/dev/a11y-fixtures"))).toBe(false);
    const guard = result.steps.find((s) => s.name === "dev-guard");
    expect((guard?.result as { message: string }).message).toContain("/health 200");
  });

  it('stops at dev-guard when the twin\'s 404 is its OWN "no matching assembly" refusal', async () => {
    // The UNGUARDED twin (verified on disk: beachfront-dentistry's
    // src/routes/dev/match/[uid]/+page.server.ts imports $app/environment zero
    // times) answers `error(404, { message: 'no matching assembly for "..."' })`
    // for any uid absent from its assembly map — rendered through the very same
    // +error.svelte the guard's 404 uses, so it carries <h1>404</h1> too. On a
    // site whose uid set lacks "home" the grant condition could never fail,
    // guarded or not. The route's own message is the tell, and it is a DENY.
    const seed = websitesSeed();
    const result = await launch(siteOf(), {
      ...deps(seed),
      probe: async (url: string) =>
        url.endsWith("/dev/match/home")
          ? {
              status: 404,
              body: '<h1>404</h1><p>no matching assembly for "home" (have: about, services)</p>',
            }
          : { status: 200, body: '{"ok":true}' },
    });
    expect(result.complete).toBe(false);
    const guard = result.steps.find((s) => s.name === "dev-guard");
    expect(guard?.result).toMatchObject({ kind: "error" });
    expect((guard?.result as { message: string }).message).toMatch(/no matching assembly/i);
    expect((guard?.result as { message: string }).message).toMatch(/not evidence of a dev guard/i);
    // And nothing downstream ran: no draft.
    expect(result.steps.map((s) => s.name)).toEqual([
      "matching-disposition",
      "readiness",
      "self-updating",
      "dev-guard",
    ]);
  });

  it("denies on the twin's MACHINE tell, so the human wording can change without the guard failing open", async () => {
    // #719: the deny clause matched a human-readable message. Reword it in the
    // site template — "no document for", "unknown uid" — and the guard silently
    // stops denying: the launch proceeds and a site ships its fixtures public.
    // The durable contract is a machine tell the installed route emits ahead
    // of its message, and the marker is BUILT from that exported constant.
    expect(UNGUARDED_TWIN_TELL).toMatch(/^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/);
    // The template the harness installs carries the tell in its 404 message.
    expect(MATCH_ROUTE_SERVER_TEMPLATE).toContain(`message: \`${UNGUARDED_TWIN_TELL}`);
    // The template string itself trips the marker...
    expect(UNGUARDED_TWIN_MARKER.test(MATCH_ROUTE_SERVER_TEMPLATE)).toBe(true);
    // ...and still does with every human wording gone: the tell alone carries it.
    const reworded = MATCH_ROUTE_SERVER_TEMPLATE.replace(
      /no (matching )?assembly for/gi,
      "no document for",
    );
    expect(reworded).not.toMatch(/assembly for/i);
    expect(UNGUARDED_TWIN_MARKER.test(reworded)).toBe(true);

    // End to end: a 404 whose only tell is the machine one is refused.
    const seed = websitesSeed();
    const result = await launch(siteOf(), {
      ...deps(seed),
      probe: async (url: string) =>
        url.endsWith("/dev/match/home")
          ? {
              status: 404,
              body: `<h1>404</h1><p>${UNGUARDED_TWIN_TELL}: no document for "home" (have: about)</p>`,
            }
          : { status: 200, body: '{"ok":true}' },
    });
    expect(result.complete).toBe(false);
    const guard = result.steps.find((s) => s.name === "dev-guard");
    expect(guard?.result).toMatchObject({ kind: "error" });
    expect((guard?.result as { message: string }).message).toMatch(/not evidence of a dev guard/i);
  });

  it('also denies the harness template\'s wording ("no assembly for")', async () => {
    // Two wordings exist. beachfront-dentistry's on-disk twin says "no matching
    // assembly for"; the ROUTE_PAGE template this same plan will install via
    // `match-harness` says "no assembly for". A deny clause that only knew the
    // first would go blind the moment the harness recipe ships.
    const seed = websitesSeed();
    const result = await launch(siteOf(), {
      ...deps(seed),
      probe: async (url: string) =>
        url.endsWith("/dev/match/home")
          ? {
              status: 404,
              body: '<h1>404</h1><p>no assembly for "home" (have: about, contact)</p>',
            }
          : { status: 200, body: '{"ok":true}' },
    });
    expect(result.complete).toBe(false);
    const guard = result.steps.find((s) => s.name === "dev-guard");
    expect((guard?.result as { message: string }).message).toMatch(/not evidence of a dev guard/i);
  });

  it("refuses when the probe REJECTS — a network blip is never a pass", async () => {
    // Every other test injects a resolving probe, so "a rejection reads as a
    // refusal" was a claim from reading the code, not a pinned behaviour. It is
    // also the shape the 15s AbortSignal produces on a stalled origin.
    const seed = websitesSeed();
    const result = await launch(siteOf(), {
      ...deps(seed),
      probe: async () => {
        throw new TypeError("fetch failed");
      },
    });
    expect(result.complete).toBe(false);
    const guard = result.steps.find((s) => s.name === "dev-guard");
    expect(guard?.result).toMatchObject({ kind: "error", message: "fetch failed" });
    // The chain stopped there: nothing was drafted.
    expect(result.steps.map((s) => s.name)).toEqual([
      "matching-disposition",
      "readiness",
      "self-updating",
      "dev-guard",
    ]);
    expect(writer.inserts).toHaveLength(0);
  });

  it("time-boxes the default probe so a trickling origin cannot stall the chain", async () => {
    // The real defaultProbe, not an injected one. Undici's defaults are 300s
    // headers + 300s body, and the body timeout is an INACTIVITY timer — so a
    // trickling origin could hold the launch chain for ~10 minutes AFTER the
    // GitHub writes had already run. Every other
    // outbound fetch in this repo is timeboxed (audits/function-health.ts,
    // audits/netlify-deploy.ts, ~15 call sites in prospect/).
    const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
    global.fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      seen.push({ url, init });
      if (url.endsWith("/dev/match/home"))
        return {
          ok: false,
          status: 404,
          statusText: "Not Found",
          text: async () => "<div><h1>404</h1><p>Not found</p></div>",
        };
      return { ok: true, status: 200, statusText: "OK", text: async () => '{"ok":true}' };
    }) as unknown as typeof global.fetch;

    const seed = websitesSeed();
    const d = deps(seed);
    // NOTE: deps.probe deliberately omitted — this exercises defaultProbe.
    const result = await launch(siteOf(), {
      bootstrap: d.bootstrap,
      audit: d.audit,
      roster: d.roster,
      reportMirror: d.reportMirror,
      siteMirror: d.siteMirror,
      readiness: d.readiness,
    });
    expect(result.complete).toBe(true);

    for (const path of ["/dev/match/home", "/health"]) {
      const call = seen.find((c) => c.url.endsWith(path));
      expect(call, `expected defaultProbe to fetch ${path}`).toBeDefined();
      expect(call!.init?.signal).toBeInstanceOf(AbortSignal);
      expect(call!.init?.redirect).toBe("follow");
    }
  });

  it("stops before bootstrap when the checkout serves an unguarded /dev/match twin", async () => {
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(
      join(dir, "src/routes/dev/match/[uid]/+page.server.ts"),
      "export const prerender = false;\nexport async function load({ params }) {\n  return { uid: params.uid };\n}\n",
    );
    const seed = websitesSeed();
    let bootstrapped = false;
    const result = await launch(
      { path: dir, name: "Acme Co" },
      {
        ...deps(seed),
        bootstrap: async (): Promise<RecipeResult> => {
          bootstrapped = true;
          return { recipe: "self-updating", site: "Acme Co", status: "applied", commits: [] };
        },
      },
    );
    expect(result.complete).toBe(false);
    expect(result.steps.map((s) => s.name)).toEqual(["matching-disposition"]);
    expect(bootstrapped).toBe(false);
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses a COMMENTED-OUT dev guard (the likeliest real-world state)", async () => {
    // Import left in place, guard commented out. Pre-hardening this PASSED:
    // `includes("$app/environment")` matched the live import and the `if (!dev)`
    // regex happily matched inside the comment.
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-commented-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(
      join(dir, "src/routes/dev/match/[uid]/+page.server.ts"),
      [
        'import { dev } from "$app/environment";',
        'import { error } from "@sveltejs/kit";',
        "export const prerender = false;",
        "export async function load({ params }) {",
        "  // temporarily disabled for the matching gates:",
        '  // if (!dev) error(404, { message: "Not found" });',
        "  return { uid: params.uid };",
        "}",
      ].join("\n"),
    );
    const seed = websitesSeed();
    const result = await launch({ path: dir, name: "Acme Co" }, deps(seed));
    expect(result.complete).toBe(false);
    expect(result.steps.map((s) => s.name)).toEqual(["matching-disposition"]);
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses a guard that does not actually refuse", async () => {
    // `if (!dev) console.warn(...)` satisfied the old regex pair and shipped the
    // twin anyway. A refusal (`error(404` or a `throw`) must co-occur.
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-nowarn-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(
      join(dir, "src/routes/dev/match/[uid]/+page.server.ts"),
      [
        'import { dev } from "$app/environment";',
        "export const prerender = false;",
        "export async function load({ params }) {",
        '  if (!dev) console.warn("matching twin reached in production");',
        "  return { uid: params.uid };",
        "}",
      ].join("\n"),
    );
    const seed = websitesSeed();
    const result = await launch({ path: dir, name: "Acme Co" }, deps(seed));
    expect(result.complete).toBe(false);
    expect(result.steps.map((s) => s.name)).toEqual(["matching-disposition"]);
    await rm(dir, { recursive: true, force: true });
  });

  it("accepts a LAYOUT-level guard covering every child of /dev/match", async () => {
    // A guard on src/routes/dev/match/+layout.server.ts covers the whole subtree
    // and is the BETTER placement — yet the page-file-only check reported it as
    // "would ship", penalising the correct fix.
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-layout-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(
      join(dir, "src/routes/dev/match/+layout.server.ts"),
      [
        'import { dev } from "$app/environment";',
        'import { error } from "@sveltejs/kit";',
        "export const prerender = false;",
        "export function load() {",
        '  if (!dev) error(404, { message: "Not found" });',
        "}",
      ].join("\n"),
    );
    // The page itself is the UNGUARDED beachfront-shaped twin.
    await writeFile(
      join(dir, "src/routes/dev/match/[uid]/+page.server.ts"),
      [
        'import { error } from "@sveltejs/kit";',
        "export const prerender = false;",
        "export async function load({ params }) {",
        '  if (!assemblies[params.uid]) error(404, { message: "no matching assembly" });',
        "  return { uid: params.uid };",
        "}",
      ].join("\n"),
    );
    const seed = websitesSeed();
    const result = await launch({ path: dir, name: "Acme Co" }, deps(seed));
    expect(result.complete).toBe(true);
    expect(result.steps[0]!.result).toMatchObject({
      kind: "probe",
      message: expect.stringContaining("+layout.server.ts"),
    });
    await rm(dir, { recursive: true, force: true });
  });

  it("passes the pre-flight once the twin route carries the dev guard", async () => {
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-ok-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(
      join(dir, "src/routes/dev/match/[uid]/+page.server.ts"),
      'import { dev } from "$app/environment";\nimport { error } from "@sveltejs/kit";\nexport const prerender = false;\nexport async function load({ params }) {\n  if (!dev) error(404, { message: "Not found" });\n  return { uid: params.uid };\n}\n',
    );
    const seed = websitesSeed();
    const result = await launch({ path: dir, name: "Acme Co" }, deps(seed));
    expect(result.complete).toBe(true);
    expect(result.steps[0]!.result).toMatchObject({
      kind: "probe",
      message: expect.stringContaining("dev guard"),
    });
    await rm(dir, { recursive: true, force: true });
  });

  it("accepts a SvelteKit 3 guard, whose `dev` comes from $app/env", async () => {
    // Kit 3 re-exports $app/environment from $app/env, and svelte-check on kit 3
    // cannot resolve the old name, so the kit 3 migration (P1-53, and the held
    // four of 2026-10-20) moved every `dev` import to $app/env. A predicate that
    // looks only for "$app/environment" reports such a site's working guard as
    // "the matching twin would ship" (williamson-homes, williamson-construction-co).
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-kit3-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(
      join(dir, "src/routes/dev/match/[uid]/+page.server.ts"),
      'import { dev } from "$app/env";\nimport { error } from "@sveltejs/kit";\nexport const prerender = false;\nexport async function load({ params }) {\n  if (!dev) error(404, "Not found");\n  return { uid: params.uid };\n}\n',
    );
    const seed = websitesSeed();
    const result = await launch({ path: dir, name: "Acme Co" }, deps(seed));
    expect(result.complete).toBe(true);
    expect(result.steps[0]!.result).toMatchObject({
      kind: "probe",
      message: expect.stringContaining("dev guard"),
    });
    await rm(dir, { recursive: true, force: true });
  });

  it("does not take $app/env/private for $app/env: a `dev` from elsewhere is no guard", async () => {
    // The kit 3 name is a prefix of the env-variable modules. A file that reads
    // an env variable and tests a `dev` of its own must still be refused.
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-kit3-private-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(
      join(dir, "src/routes/dev/match/[uid]/+page.server.ts"),
      'import * as env from "$app/env/private";\nimport { error } from "@sveltejs/kit";\nconst dev = env.MATCH_TWIN === "on";\nexport const prerender = false;\nexport async function load({ params }) {\n  if (!dev) error(404, "Not found");\n  return { uid: params.uid };\n}\n',
    );
    const seed = websitesSeed();
    const result = await launch({ path: dir, name: "Acme Co" }, deps(seed));
    expect(result.complete).toBe(false);
    expect(result.steps[0]!.result).toMatchObject({
      kind: "error",
      message: expect.stringContaining("not fully guarded"),
    });
    await rm(dir, { recursive: true, force: true });
  });

  it("accepts the guard one level UP, on src/routes/dev/+layout.server.ts (#717)", async () => {
    // The fleet-wide class-fix for "dev routes ship in production" is ONE file:
    // src/routes/dev/+layout.server.ts doing `if (!dev) error(404)`. Its load
    // runs for /dev/match/[uid] as well, so such a site is guarded — and better
    // guarded than one that patched only the twin. The dev-guard half of this
    // feature was deliberately redesigned to survive that fix (the control moved
    // off /dev/a11y-fixtures onto /health for exactly this reason); a filesystem
    // half that reads only inside /dev/match contradicts it and reports the
    // correct fix as "the matching twin would ship".
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-dev-layout-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(
      join(dir, "src/routes/dev/+layout.server.ts"),
      [
        'import { dev } from "$app/environment";',
        'import { error } from "@sveltejs/kit";',
        "export function load() {",
        '  if (!dev) error(404, { message: "Not found" });',
        "}",
      ].join("\n"),
    );
    // The twin itself is the UNGUARDED beachfront-shaped route.
    await writeFile(
      join(dir, "src/routes/dev/match/[uid]/+page.server.ts"),
      [
        'import { error } from "@sveltejs/kit";',
        "export const prerender = false;",
        "export async function load({ params }) {",
        '  if (!assemblies[params.uid]) error(404, { message: "no matching assembly" });',
        "  return { uid: params.uid };",
        "}",
      ].join("\n"),
    );
    await expect(matchingDisposition(dir)).resolves.toMatchObject({
      ok: true,
      message: expect.stringContaining("src/routes/dev/+layout.server.ts"),
    });
    await rm(dir, { recursive: true, force: true });
  });

  it("accepts a guard whose refusal sits in a BLOCK", async () => {
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-block-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(
      join(dir, "src/routes/dev/match/[uid]/+page.server.ts"),
      [
        'import { dev } from "$app/environment";',
        'import { error } from "@sveltejs/kit";',
        "export const prerender = false;",
        "export async function load({ params }) {",
        "  if (!dev) {",
        '    error(404, { message: "Not found" });',
        "  }",
        "  return { uid: params.uid };",
        "}",
      ].join("\n"),
    );
    await expect(matchingDisposition(dir)).resolves.toMatchObject({ ok: true });
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses a warn-only guard even when an unrelated throw follows it", async () => {
    // The three conditions used to be ANDed across the WHOLE file, with nothing
    // tying the refusal to the `if (!dev)`. Any `throw` anywhere in the file —
    // here the route's own missing-document branch, three lines down and with no
    // closing brace in between — granted the refusal the guard never makes. This
    // is the exact half-fix the code comment claimed had already been closed.
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-warn-then-throw-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(
      join(dir, "src/routes/dev/match/[uid]/+page.server.ts"),
      [
        'import { dev } from "$app/environment";',
        "export const prerender = false;",
        "export async function load({ params }) {",
        '  if (!dev) console.warn("matching twin reached in production");',
        "  const doc = assemblies[params.uid];",
        '  if (!doc) throw new Error("no matching assembly");',
        "  return { uid: params.uid, doc };",
        "}",
      ].join("\n"),
    );
    await expect(matchingDisposition(dir)).resolves.toMatchObject({ ok: false });
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses a refusal that exists only inside a string literal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-string-refusal-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(
      join(dir, "src/routes/dev/match/[uid]/+page.server.ts"),
      [
        'import { dev } from "$app/environment";',
        "export const prerender = false;",
        "export async function load({ params }) {",
        '  if (!dev) console.warn("this should throw error(404, ...) and does not");',
        "  return { uid: params.uid };",
        "}",
      ].join("\n"),
    );
    await expect(matchingDisposition(dir)).resolves.toMatchObject({ ok: false });
    await rm(dir, { recursive: true, force: true });
  });

  it("accepts plan BC's ROUTE_SERVER template — the predicate is a contract with it", async () => {
    const source = bcRouteServerTemplate();
    // Fail loudly if the extraction silently grabbed the wrong fence: an empty
    // string would sail through the guard check as a plain `ok: false` and this
    // test would then be measuring nothing.
    expect(source).toContain("if (!dev) error(404");
    expect(source).toContain("no assembly for");
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-bc-template-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(join(dir, "src/routes/dev/match/[uid]/+page.server.ts"), source);
    await expect(matchingDisposition(dir)).resolves.toMatchObject({ ok: true });
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses a path that is not a SvelteKit checkout at all", async () => {
    // `resolveSites` does `localPath(resolve(cwd, site))` with no existence
    // check, so a path never cloned, a stale clone, a typo'd site name and the
    // wrong working directory all produce the same absent src/routes/dev/match —
    // and that absence was being read as positive evidence of a pass. This is
    // the shape the deployed gate closed by requiring /health to answer 200
    // before its 404 could mean anything.
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-not-a-checkout-"));
    await expect(matchingDisposition(dir)).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining("disposition cannot be established"),
    });
    await rm(dir, { recursive: true, force: true });
  });

  it("passes a real checkout that simply carries no matching twin", async () => {
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-no-twin-"));
    await mkdir(join(dir, "src/routes"), { recursive: true });
    await expect(matchingDisposition(dir)).resolves.toMatchObject({ ok: true });
    await rm(dir, { recursive: true, force: true });
  });

  it("accepts a correct guard in a file whose regex literal contains a quote (#726)", async () => {
    // The scanner pair was not regex-aware: the apostrophe inside `/[a-z0-9']+/`
    // opened a string literal that never closed, so `stripComments` under-stripped
    // from there and `maskLiterals` then blanked the rest of the file — taking the
    // live `if (!dev) error(404)` with it. A correctly guarded twin read as
    // unguarded and `launch` stopped at step 0 saying "the matching twin would
    // ship". This is the fixture #726 asks for.
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-regex-quote-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(
      join(dir, "src/routes/dev/match/[uid]/+page.server.ts"),
      [
        'import { dev } from "$app/environment";',
        'import { error } from "@sveltejs/kit";',
        "export const prerender = false;",
        "const SLUG = /[a-z0-9']+/;",
        "export async function load({ params }) {",
        '  if (!dev) error(404, { message: "Not found" });',
        "  return { uid: params.uid, ok: SLUG.test(params.uid) };",
        "}",
      ].join("\n"),
    );
    await expect(matchingDisposition(dir)).resolves.toMatchObject({ ok: true });
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses a refusal that exists only inside a REGEX literal", async () => {
    // The other half of regex-awareness, and the reason the regex body is masked
    // rather than passed through: `maskLiterals` exists so a refusal token that is
    // only ever data cannot grant a pass. A regex is data too — without this, the
    // guard's own consequent `RE = /throw/` matched REFUSAL and granted.
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-regex-refusal-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(
      join(dir, "src/routes/dev/match/[uid]/+page.server.ts"),
      [
        'import { dev } from "$app/environment";',
        "export const prerender = false;",
        "let RE;",
        "export async function load({ params }) {",
        "  if (!dev) RE = /throw/;",
        "  return { uid: params.uid };",
        "}",
      ].join("\n"),
    );
    await expect(matchingDisposition(dir)).resolves.toMatchObject({ ok: false });
    await rm(dir, { recursive: true, force: true });
  });

  it("still refuses a COMMENTED-OUT guard that sits below a regex literal", async () => {
    // Regex-awareness must not widen the grant: the comment stripper still has to
    // reach a commented-out guard on the far side of a regex containing a quote.
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-regex-commented-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(
      join(dir, "src/routes/dev/match/[uid]/+page.server.ts"),
      [
        'import { dev } from "$app/environment";',
        'import { error } from "@sveltejs/kit";',
        "export const prerender = false;",
        "const SLUG = /[a-z0-9']+/;",
        "export async function load({ params }) {",
        '  // if (!dev) error(404, { message: "Not found" });',
        "  return { uid: params.uid, ok: SLUG.test(params.uid) };",
        "}",
      ].join("\n"),
    );
    await expect(matchingDisposition(dir)).resolves.toMatchObject({ ok: false });
    await rm(dir, { recursive: true, force: true });
  });

  /** A guarded twin page, so a fixture exercising ANOTHER gap still clears the
   *  page half of the pre-flight. */
  const GUARDED_TWIN = [
    'import { dev } from "$app/environment";',
    'import { error } from "@sveltejs/kit";',
    "export const prerender = false;",
    "export async function load({ params }) {",
    '  if (!dev) error(404, { message: "Not found" });',
    "  return { uid: params.uid };",
    "}",
  ].join("\n");

  it("refuses a +server.ts under /dev/match that a LAYOUT guard cannot cover (#723)", async () => {
    // SvelteKit layout `load` does not run for `+server.ts` endpoints, so a site
    // whose only guard is the /dev layout satisfies the old fixed-path check
    // while the endpoint is served in production. The deployed gate misses it
    // too: it probes the page path, which 404s correctly.
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-endpoint-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(
      join(dir, "src/routes/dev/+layout.server.ts"),
      [
        'import { dev } from "$app/environment";',
        'import { error } from "@sveltejs/kit";',
        "export function load() {",
        '  if (!dev) error(404, { message: "Not found" });',
        "}",
      ].join("\n"),
    );
    await writeFile(join(dir, "src/routes/dev/match/[uid]/+page.server.ts"), GUARDED_TWIN);
    await writeFile(
      join(dir, "src/routes/dev/match/[uid]/+server.ts"),
      [
        "import { json } from '@sveltejs/kit';",
        "export async function GET({ params }) {",
        "  return json({ uid: params.uid });",
        "}",
      ].join("\n"),
    );
    await expect(matchingDisposition(dir)).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining("+server.ts"),
    });
    await rm(dir, { recursive: true, force: true });
  });

  it("accepts a +server.ts that carries its OWN guard", async () => {
    // The control for the rule above: the endpoint rule must be able to PASS, or
    // the refusal it produces is not evidence of anything.
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-endpoint-ok-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(join(dir, "src/routes/dev/match/[uid]/+page.server.ts"), GUARDED_TWIN);
    await writeFile(
      join(dir, "src/routes/dev/match/[uid]/+server.ts"),
      [
        'import { dev } from "$app/environment";',
        'import { error, json } from "@sveltejs/kit";',
        "export async function GET({ params }) {",
        '  if (!dev) error(404, { message: "Not found" });',
        "  return json({ uid: params.uid });",
        "}",
      ].join("\n"),
    );
    await expect(matchingDisposition(dir)).resolves.toMatchObject({ ok: true });
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses an unguarded SIBLING route under /dev/match (#723)", async () => {
    // The old check inspected three fixed paths and returned on the first guarded
    // one, so a /dev/match/frozen index — a natural thing for a match harness to
    // grow — was inspected by neither gate. The deployed half probes only
    // /dev/match/home and never sees it either.
    const dir = await mkdtemp(join(tmpdir(), "launch-disposition-sibling-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await mkdir(join(dir, "src/routes/dev/match/frozen"), { recursive: true });
    await writeFile(join(dir, "src/routes/dev/match/[uid]/+page.server.ts"), GUARDED_TWIN);
    await writeFile(
      join(dir, "src/routes/dev/match/frozen/+page.server.ts"),
      [
        "export const prerender = false;",
        "export async function load() {",
        "  return { comps: [] };",
        "}",
      ].join("\n"),
    );
    await expect(matchingDisposition(dir)).resolves.toMatchObject({
      ok: false,
      message: expect.stringContaining("frozen"),
    });
    await rm(dir, { recursive: true, force: true });
  });

  it("probes EVERY uid in matching/harness.json, not just home (#723)", async () => {
    // harness.json is the real uid source — it is what the match-harness recipe
    // installs and what the gates read. Probing a hardcoded "home" leaves every
    // sibling uid unprobed, so a LIVE twin on any other uid passed the deployed
    // gate untouched.
    const dir = await mkdtemp(join(tmpdir(), "launch-devguard-uids-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(join(dir, "src/routes/dev/match/[uid]/+page.server.ts"), GUARDED_TWIN);
    await mkdir(join(dir, "matching"), { recursive: true });
    await writeFile(
      join(dir, "matching/harness.json"),
      JSON.stringify({
        pages: {
          home: { uid: "home", cand: "/dev/match/home" },
          services: { uid: "services", cand: "/dev/match/services" },
          legal: { uid: null, cand: "/legal" },
        },
      }),
    );
    const seed = websitesSeed();
    const result = await launch(
      { path: dir, name: "Acme Co" },
      {
        ...deps(seed),
        probe: async (url: string) => {
          // home is correctly guarded; services is the LIVE twin, announcing
          // itself with the machine tell.
          if (url.endsWith("/dev/match/services"))
            return {
              status: 404,
              body: `<h1>404</h1><p>${UNGUARDED_TWIN_TELL}: no assembly for "services"</p>`,
            };
          if (url.includes("/dev/match/")) return { status: 404, body: "<h1>404</h1>" };
          return { status: 200, body: '{"ok":true}' };
        },
      },
    );
    expect(result.complete).toBe(false);
    const devGuard = result.steps.find((s) => s.name === "dev-guard");
    expect(devGuard?.result).toMatchObject({
      kind: "error",
      message: expect.stringContaining("services"),
    });
    await rm(dir, { recursive: true, force: true });
  });

  it("falls back to /dev/match/home when there is no matching/harness.json", async () => {
    // Not every launched site carries the harness. An absent harness.json must
    // keep the previous behaviour rather than becoming a hard failure — and this
    // control is what proves the enumeration did not turn absence into a refusal.
    const dir = await mkdtemp(join(tmpdir(), "launch-devguard-no-harness-"));
    await mkdir(join(dir, "src/routes/dev/match/[uid]"), { recursive: true });
    await writeFile(join(dir, "src/routes/dev/match/[uid]/+page.server.ts"), GUARDED_TWIN);
    const seed = websitesSeed();
    const probed: string[] = [];
    const result = await launch(
      { path: dir, name: "Acme Co" },
      {
        ...deps(seed),
        probe: async (url: string) => {
          probed.push(url);
          if (url.endsWith("/dev/match/home")) return { status: 404, body: "<h1>404</h1>" };
          return { status: 200, body: '{"ok":true}' };
        },
      },
    );
    expect(result.complete).toBe(true);
    expect(probed.some((u) => u.endsWith("/dev/match/home"))).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });
});

describe("recipes/launch readiness gate", () => {
  const notReady = (state: "missing" | "unverified"): LaunchCheckLine[] =>
    READY.map((l) => (l.step === "ga-tag" ? { ...l, state, detail: "no tag" } : l));

  for (const state of ["missing", "unverified"] as const) {
    it(`stops before any GitHub write when a step is ${state}`, async () => {
      const seed = websitesSeed();
      const d = deps(seed);
      let bootstrapped = false;
      const result = await launch(siteOf(), {
        ...d,
        bootstrap: async () => {
          bootstrapped = true;
          return d.bootstrap();
        },
        readiness: async () => notReady(state),
      });
      expect(result.complete).toBe(false);
      expect(result.steps.map((s) => s.name)).toEqual(["matching-disposition", "readiness"]);
      expect(bootstrapped).toBe(false);
      expect(writer.rows).toHaveLength(0);
      const r = result.steps[1]!.result;
      expect(r.kind === "readiness" && r.ready).toBe(false);
    });
  }

  it("proceeds past a step named in allowMissing, and only that step", async () => {
    const seed = websitesSeed();
    const allowed = await launch(siteOf(), {
      ...deps(seed),
      readiness: async () => notReady("missing"),
      allowMissing: new Set(["ga-tag"]),
    });
    expect(allowed.complete).toBe(true);

    const other = await launch(siteOf(), {
      ...deps(websitesSeed()),
      readiness: async () => notReady("missing"),
      allowMissing: new Set(["privacy"]),
    });
    expect(other.complete).toBe(false);
    expect(other.steps.map((s) => s.name)).toEqual(["matching-disposition", "readiness"]);
  });

  it("checks the site's own row", async () => {
    const seed = websitesSeed();
    let checked = "";
    await launch(siteOf(), {
      ...deps(seed),
      readiness: async (row) => {
        checked = row.id;
        return READY;
      },
    });
    expect(checked).toBe("rec_site_acme");
  });

  it("stops, with no GitHub write, when the readiness check throws", async () => {
    let bootstrapped = false;
    const d = deps(websitesSeed());
    const result = await launch(siteOf(), {
      ...d,
      bootstrap: async () => {
        bootstrapped = true;
        return d.bootstrap();
      },
      readiness: async () => {
        throw new Error("Turso unreachable");
      },
    });
    expect(result.complete).toBe(false);
    expect(result.steps.map((s) => s.name)).toEqual(["matching-disposition", "readiness"]);
    expect(bootstrapped).toBe(false);
    const r = result.steps[1]!.result;
    expect(r.kind === "error" && r.message).toBe("Turso unreachable");
  });

  it("treats a step the readiness check left out as not ok", async () => {
    const empty = await launch(siteOf(), { ...deps(websitesSeed()), readiness: async () => [] });
    expect(empty.complete).toBe(false);
    const partial = await launch(siteOf(), {
      ...deps(websitesSeed()),
      readiness: async () => READY.filter((l) => l.step !== "privacy"),
    });
    expect(partial.complete).toBe(false);
    const r = partial.steps[1]!.result;
    expect(r.kind === "readiness" && r.lines.find((l) => l.step === "privacy")?.state).toBe(
      "unverified",
    );
  });

  it("stops at readiness when no row matches the site", async () => {
    const result = await launch(siteOf(), {
      ...deps({ Websites: [], Reports: [] }),
    });
    expect(result.complete).toBe(false);
    expect(result.steps.map((s) => s.name)).toEqual(["matching-disposition", "readiness"]);
    const r = result.steps[1]!.result;
    expect(r.kind === "error" && r.message).toContain("no site row matched");
  });
});
