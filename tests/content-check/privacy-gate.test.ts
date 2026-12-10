// The privacy placeholder gate (decision 2026-12-10-1959, answer 3(a)): a site
// whose /privacy page would print "[client legal name]", "[privacy contact
// email]" or "[effective date]" cannot be merged into `main`. The page reads
// those from `src/lib/site-config.json` `privacy`; empty, it prints the
// bracketed placeholder (Roalson's live page, 10-28 to 12-10).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runContentCheckCommand } from "../../src/cli/commands/content-check.js";
import { privacyGate } from "../../src/content-check/privacy.js";

const temps: string[] = [];
afterEach(() => {
  for (const t of temps.splice(0)) rmSync(t, { recursive: true, force: true });
});

const FILLED = {
  legalName: "Example Holdings, LLC",
  contactEmail: "privacy@example.com",
  effectiveDate: "2026-12-10",
};
const ROUTE = "src/routes/privacy/+page.svelte";
const PAGE = "<h1>Privacy Policy</h1>\n";

function site(opts: { route?: string | null; privacy?: unknown; config?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "privacy-gate-"));
  temps.push(dir);
  const files: Record<string, string> = { "src/routes/+page.svelte": "<p>{data.x}</p>\n" };
  const route = opts.route === undefined ? ROUTE : opts.route;
  if (route) files[route] = PAGE;
  if (opts.config !== false) {
    const config: Record<string, unknown> = { nav: { items: [] } };
    if (opts.privacy !== undefined) config.privacy = opts.privacy;
    files["src/lib/site-config.json"] = `${JSON.stringify(config, null, 2)}\n`;
  }
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return dir;
}

const intoMain = { GITHUB_ACTIONS: "true", GITHUB_BASE_REF: "main" };
const run = (cwd: string, env: NodeJS.ProcessEnv) =>
  runContentCheckCommand({ cwd, env, version: "0.118.0" });
const errors = (output: string) => output.split("\n").filter((l) => l.startsWith("::error "));

describe("a pull request into main", () => {
  it("fails when the privacy page's legal name is empty, naming the field", async () => {
    const dir = site({ privacy: { ...FILLED, legalName: "" } });
    const r = await run(dir, intoMain);
    expect(r.code).toBe(1);
    expect(errors(r.output)).toHaveLength(1);
    expect(errors(r.output)[0]).toContain("file=src/lib/site-config.json");
    expect(r.output).toContain("privacy.legalName");
    expect(r.output).toContain("[client legal name]");
    expect(r.output).not.toContain("privacy.contactEmail");
  });

  it("fails on each of the three fields, and on all three at once", async () => {
    const all = await run(
      site({ privacy: { legalName: "", contactEmail: "", effectiveDate: "" } }),
      intoMain,
    );
    expect(all.code).toBe(1);
    for (const f of ["legalName", "contactEmail", "effectiveDate"]) {
      expect(all.output).toContain(`privacy.${f}`);
      const one = await run(site({ privacy: { ...FILLED, [f]: "" } }), intoMain);
      expect(one.code, f).toBe(1);
    }
  });

  it("treats whitespace as empty, as the page does (it trims)", async () => {
    const r = await run(site({ privacy: { ...FILLED, contactEmail: "   " } }), intoMain);
    expect(r.code).toBe(1);
  });

  it("fails on an effective date the page cannot format, which it also prints as a placeholder", async () => {
    for (const bad of ["12/10/2026", "2026-13-01", "2026-02-30"]) {
      const r = await run(site({ privacy: { ...FILLED, effectiveDate: bad } }), intoMain);
      expect(r.code, bad).toBe(1);
      expect(r.output).toContain("[effective date]");
    }
  });

  it("fails when site-config.json has no privacy values at all", async () => {
    const r = await run(site({ privacy: undefined }), intoMain);
    expect(r.code).toBe(1);
  });

  it("passes when all three values are real", async () => {
    const r = await run(site({ privacy: FILLED }), intoMain);
    expect(r.code).toBe(0);
    expect(errors(r.output)).toEqual([]);
    expect(r.output).not.toContain("privacy.");
  });

  it("passes a site without a /privacy page, whatever its values", async () => {
    const r = await run(site({ route: null, privacy: { legalName: "" } }), intoMain);
    expect(r.code).toBe(0);
    expect(r.output).not.toContain("privacy.");
  });

  it("finds the page under a route group and the preview parameter, as sites write it", async () => {
    const route = "src/routes/[[preview=preview]]/(legal)/privacy/+page.svelte";
    const r = await run(site({ route, privacy: { ...FILLED, legalName: "" } }), intoMain);
    expect(r.code).toBe(1);
  });

  it("finds a page that resets its layout (+page@.svelte)", async () => {
    const route = "src/routes/privacy/+page@.svelte";
    const r = await run(site({ route, privacy: { ...FILLED, legalName: "" } }), intoMain);
    expect(r.code).toBe(1);
  });

  it("names the date rule only when the date is what is missing", async () => {
    const name = await run(site({ privacy: { ...FILLED, legalName: "" } }), intoMain);
    expect(name.output).not.toContain("YYYY-MM-DD");
    expect(name.output).toContain("privacy.legalName is empty.");
    const date = await run(site({ privacy: { ...FILLED, effectiveDate: "soon" } }), intoMain);
    expect(date.output).toContain("YYYY-MM-DD");
  });

  it("fails a warn-mode site: the gate is not a hard-coded literal, so mode does not soften it", async () => {
    // No content-check.json: mode is warn.
    const r = await run(site({ privacy: { ...FILLED, legalName: "" } }), intoMain);
    expect(r.output).toContain("mode warn");
    expect(r.code).toBe(1);
  });
});

describe("anything other than a pull request into main", () => {
  it("does not fail a pull request into staging, but warns", async () => {
    const r = await run(site({ privacy: { ...FILLED, legalName: "" } }), {
      GITHUB_ACTIONS: "true",
      GITHUB_BASE_REF: "staging",
    });
    expect(r.code).toBe(0);
    expect(errors(r.output)).toEqual([]);
    expect(
      r.output
        .split("\n")
        .some((l) => l.startsWith("::warning ") && l.includes("privacy.legalName")),
    ).toBe(true);
  });

  // Decision 2026-12-10-2056, answer 3(c): Renovate sends dependency and
  // security updates straight into main; they do not touch the page.
  it("does not fail Renovate's pull request into main, but warns and says why", async () => {
    const r = await run(site({ privacy: { ...FILLED, legalName: "" } }), {
      ...intoMain,
      GITHUB_HEAD_REF: "renovate/lock-file-maintenance",
    });
    expect(r.code).toBe(0);
    expect(errors(r.output)).toEqual([]);
    const warning = r.output
      .split("\n")
      .find((l) => l.startsWith("::warning ") && l.includes("privacy.legalName"));
    expect(warning).toContain(
      "Renovate's pull requests are not held on it; a promotion or feature pull request into main fails until it is filled.",
    );

    const several = await run(site({ privacy: { ...FILLED, legalName: "", contactEmail: "" } }), {
      ...intoMain,
      GITHUB_HEAD_REF: "renovate/main-all-minor-patch",
    });
    expect(several.code).toBe(0);
    expect(several.output).toContain(
      "Renovate's pull requests are not held on them; a promotion or feature pull request into main fails until they are filled.",
    );
  });

  it("gives Renovate's pull request into staging the plain warning, not the Renovate one", async () => {
    const r = await run(site({ privacy: { ...FILLED, legalName: "" } }), {
      GITHUB_ACTIONS: "true",
      GITHUB_BASE_REF: "staging",
      GITHUB_HEAD_REF: "renovate/staging-lock-file-maintenance",
    });
    expect(r.code).toBe(0);
    expect(r.output).toContain("A pull request into main fails until it is filled.");
    expect(r.output).not.toContain("Renovate");
  });

  it("still fails a promotion and a feature branch into main, and a branch only named like Renovate's", async () => {
    const dir = site({ privacy: { ...FILLED, legalName: "" } });
    for (const head of ["staging", "claude/some-feature", "fix/renovate/x", "renovate-config"]) {
      const r = await run(dir, { ...intoMain, GITHUB_HEAD_REF: head });
      expect(r.code, head).toBe(1);
    }
  });

  it("does not fail a push or a local run", async () => {
    const dir = site({ privacy: { ...FILLED, legalName: "" } });
    expect((await run(dir, { GITHUB_ACTIONS: "true", GITHUB_BASE_REF: "" })).code).toBe(0);
    expect((await run(dir, {})).code).toBe(0);
  });
});

describe("sites the gate cannot read, by evidence", () => {
  it("skips a site with no site-config.json, saying so (MSOT keeps its values in Prismic and code)", async () => {
    const r = await run(site({ config: false }), intoMain);
    expect(r.code).toBe(0);
    expect(r.output).toContain("note: privacy gate skipped");
    // Shown on the pull request, not only in the log.
    expect(
      r.output
        .split("\n")
        .some((l) => l.startsWith("::notice ") && l.includes("privacy gate skipped")),
    ).toBe(true);
  });

  it("skips the starter templates themselves, whose empty values are the template", async () => {
    const dir = site({ privacy: { legalName: "", contactEmail: "", effectiveDate: "" } });
    const r = await run(dir, { ...intoMain, GITHUB_REPOSITORY: "reddoorla/reddoor-starter" });
    expect(r.code).toBe(0);
    expect(r.output).toContain("note: privacy gate skipped");
    // A site made from the starter has its own name, and is gated.
    const made = await run(dir, { ...intoMain, GITHUB_REPOSITORY: "reddoorla/new-client" });
    expect(made.code).toBe(1);
  });

  it("fails with exit code 2 on a site-config.json it cannot parse, instead of guessing", async () => {
    const dir = site();
    writeFileSync(join(dir, "src/lib/site-config.json"), "{ not json");
    await expect(run(dir, intoMain)).rejects.toMatchObject({ exitCode: 2 });
  });
});

describe("privacyGate", () => {
  it("reports the page it found and the fields that would print a placeholder", async () => {
    const dir = site({ privacy: { ...FILLED, effectiveDate: "" } });
    expect(await privacyGate(dir, {})).toEqual({
      status: "missing",
      page: ROUTE,
      missing: [{ field: "effectiveDate", placeholder: "[effective date]" }],
    });
  });
});

describe("review round 1, tests lens: how the gate reports itself", () => {
  const empty = { ...FILLED, legalName: "" };

  it("never runs under --all, which never fails", async () => {
    const r = await runContentCheckCommand({
      cwd: site({ privacy: empty }),
      env: intoMain,
      version: "0.118.0",
      all: true,
    });
    expect(r.code).toBe(0);
    expect(r.output).not.toContain("privacy.");
  });

  it("logs a plain error line on main, ending in what to do before main", async () => {
    const r = await run(site({ privacy: empty }), intoMain);
    const line = r.output
      .split("\n")
      .find((l) => l.startsWith("error ") && l.includes("privacy.legalName"));
    expect(line).toBeDefined();
    expect(line).toContain("Fill it before this reaches main.");
  });

  it("logs a plain warning line on a local run or a push, with no annotation outside Actions", async () => {
    for (const env of [{}, { GITHUB_BASE_REF: "" }]) {
      const r = await run(site({ privacy: empty }), env);
      const line = r.output
        .split("\n")
        .find((l) => l.startsWith("warning ") && l.includes("privacy.legalName"));
      expect(line).toContain("A pull request into main fails until it is filled.");
      expect(r.output).not.toMatch(/^::/m);
    }
  });

  it("puts the skip notice on the page's file", async () => {
    const r = await run(site({ config: false }), intoMain);
    expect(r.output).toContain("::notice file=src/routes/privacy/+page.svelte,");
  });

  it("gates a repo whose name only starts like the starter's", async () => {
    const dir = site({ privacy: empty });
    for (const repo of ["reddoorla/reddoor-starter-blux", "reddoorla/reddoor-starter-client"]) {
      expect((await run(dir, { ...intoMain, GITHUB_REPOSITORY: repo })).code, repo).toBe(1);
    }
  });

  it("trims a padded date as the page does, and fails a non-text value", async () => {
    expect(
      (await run(site({ privacy: { ...FILLED, effectiveDate: " 2026-12-10 " } }), intoMain)).code,
    ).toBe(0);
    expect((await run(site({ privacy: { ...FILLED, legalName: 123 } }), intoMain)).code).toBe(1);
  });

  it("finds a nested page that resets its layout", async () => {
    const route = "src/routes/[[preview=preview]]/privacy/+page@.svelte";
    expect((await run(site({ route, privacy: empty }), intoMain)).code).toBe(1);
  });
});
