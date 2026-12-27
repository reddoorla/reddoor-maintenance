import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/client.js";
import { createSubmission } from "../../src/db/submissions.js";
import { makeWebsiteRow } from "../_helpers/website-row.js";

/**
 * 2026-12-26 (#2287): the two preview commands hand the renderer a reader of the real
 * store's leads. What the reader does to the email is pinned in draft.test.ts,
 * report-data.test.ts and selftest-email.test.ts; this file pins that each command
 * passes one that works.
 */
const SITE = makeWebsiteRow({ id: "recA", name: "Acme Co", url: "https://a-site.com" });
const seen = vi.hoisted(() => ({ leads: [] as Array<string[] | undefined> }));

type Reader = { leadsForSite?: (site: { id: string; url: string }) => Promise<string[]> };

vi.mock("../../src/fleet/roster.js", () => ({ readFleetRoster: async () => [SITE] }));
vi.mock("../../src/reports/draft.js", () => ({
  draftReportForSite: async (_site: unknown, _type: unknown, deps: Reader) => {
    seen.leads.push(await deps.leadsForSite?.(SITE));
    return { htmlPath: "p.html" };
  },
}));
vi.mock("../../src/recipes/selftest-email.js", () => ({
  selftestEmail: async (deps: Reader) => {
    seen.leads.push(await deps.leadsForSite?.(SITE));
    return { results: [] };
  },
}));

const { runReportCommand } = await import("../../src/cli/commands/report.js");
const { runSelftestCommand } = await import("../../src/cli/commands/selftest.js");

const AT = "2026-07-16T00:00:00.000Z";
let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "rd-preview-leads-"));
  const url = `file:${join(dir, "db.sqlite")}`;
  vi.stubEnv("TURSO_DATABASE_URL", url);
  vi.stubEnv("TURSO_AUTH_TOKEN", "");
  const db = await openDb({ url });
  await createSubmission(db, {
    siteId: "recA",
    formType: "contact",
    name: "Row",
    email: "a@x.com",
    submittedAt: new Date(AT),
    sourceUrl: "https://a-site.com/contact",
  });
  await db.destroy();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => {
  seen.leads = [];
});

describe("the previews read the real store's leads", () => {
  it("report --preview --enrich does, and a plain --preview does not", async () => {
    await runReportCommand("acme-co", { preview: true, enrich: true });
    await runReportCommand("acme-co", { preview: true });
    expect(seen.leads).toEqual([[AT], undefined]);
  });

  it("selftest does for a type that shows leads, and only for one", async () => {
    await runSelftestCommand("email", "acme-co", { type: "maintenance", dryRun: true });
    await runSelftestCommand("email", "acme-co", { type: "launch", dryRun: true });
    expect(seen.leads).toEqual([[AT], undefined]);
  });
});
