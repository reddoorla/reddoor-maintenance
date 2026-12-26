import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createClient, type Client, type InStatement, type ResultSet } from "@libsql/client";
import { batchingReadClient, kyselyOverClient, openDb, type Db } from "../../../src/db/client.js";
import { runMigrations } from "../../../src/db/migrate.js";
import {
  loadCockpitSnapshot,
  SNAPSHOT_FIELD_MAX,
  SNAPSHOT_FREE_TEXT,
  SNAPSHOT_TEXT_BUDGET,
  TEXT_PAST_BUDGET,
} from "../../../src/dashboard/snapshot.js";
import { createRequire } from "node:module";
import { loadSubmissionsPage } from "../../../src/dashboard/page-data.js";
import { isCountedLead } from "../../../src/reports/lead-periods.js";
import { isProductionSource, isTestSender } from "../../../src/reports/lead-source.js";
import {
  SnapshotGap,
  auditsFromSnapshot,
  cockpitModelFromSnapshot,
  siteDashboardFromSnapshot,
  submissionsPageFromSnapshot,
} from "../../../src/dashboard/snapshot-views.js";
import { isHttpError, type RequestEvent } from "@sveltejs/kit";
import { load as homeLoad } from "../../src/routes/triage/+page.js";
import { handle } from "../../src/hooks.server.js";
import { runLayout, runPage } from "../_helpers/snapshot-load.js";
import { overviewFromSnapshot, UNREADABLE } from "../../src/lib/overview/view.js";

/**
 * The snapshot itself (home base `briefs/2026-10-21-cockpit-one-snapshot.md`, PR 1):
 * one batched Turso call, none of the three blob columns, the defensive reads still
 * degrading one at a time, and the layout load that carries it.
 */

/** A client method, bound to the real client: they read private fields off `this`. */
function bound(target: object, prop: string | symbol, receiver: unknown): unknown {
  const value: unknown = Reflect.get(target, prop, receiver);
  return typeof value === "function" ? (value as () => unknown).bind(target) : value;
}

// Every client `openDb` builds records the size of each batch it sends.
const lib = vi.hoisted(() => ({ batches: [] as number[] }));
vi.mock("@libsql/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@libsql/client")>();
  return {
    ...actual,
    createClient: (cfg: Parameters<typeof actual.createClient>[0]) => {
      const real = actual.createClient(cfg);
      return new Proxy(real, {
        get(t, p, r) {
          if (p === "batch") {
            return (stmts: InStatement[], mode: "read") => {
              lib.batches.push(stmts.length);
              return t.batch(stmts, mode);
            };
          }
          return bound(t, p, r);
        },
      });
    },
  };
});

const NOW = new Date("2026-10-20T12:00:00.000Z");
const ORIGINAL_ENV = { ...process.env };
let dir: string;
let url: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "snapshot-"));
  url = `file:${join(dir, "db.sqlite")}`;
  const db = await openDb({ url });
  await db
    .insertInto("sites")
    .values({ id: "recA", slug: "acme", name: "Acme", url: "https://a.example" } as never)
    .execute();
  await db.destroy();
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** A real migrated libSQL client, with every batch and lone execute recorded. */
async function countingClient(failSql?: (sql: string) => boolean) {
  const real = createClient({ url });
  await runMigrations(real);
  const batches: string[][] = [];
  const executes: string[] = [];
  const results: ResultSet[] = [];
  let inFlight = 0;
  let overlap = 0;
  const text = (s: InStatement) => (typeof s === "string" ? s : s.sql);
  const client = new Proxy(real, {
    get(target, prop, receiver) {
      if (prop === "batch") {
        return async (stmts: InStatement[], mode: "read") => {
          batches.push(stmts.map(text));
          if (failSql && stmts.some((s) => failSql(text(s)))) throw new Error("injected");
          inFlight++;
          overlap = Math.max(overlap, inFlight);
          try {
            // A beat, so batches sent together would be seen in flight together.
            await new Promise((r) => setTimeout(r, 2));
            const out = await target.batch(stmts, mode);
            results.push(...out);
            return out;
          } finally {
            inFlight--;
          }
        };
      }
      if (prop === "execute") {
        return async (stmt: InStatement) => {
          executes.push(text(stmt));
          if (failSql?.(text(stmt))) throw new Error("injected Turso blip");
          return target.execute(stmt);
        };
      }
      return bound(target, prop, receiver);
    },
  }) as Client;
  return { client, batches, executes, results, overlap: () => overlap };
}

async function batchedDb(client: Client): Promise<Db> {
  return kyselyOverClient(batchingReadClient(client), { concurrentReads: true });
}

describe("loadCockpitSnapshot on a batchReads Db", () => {
  it("is one batch to the store, holding every read", async () => {
    const c = await countingClient();
    const s = await loadCockpitSnapshot(await batchedDb(c.client), NOW, "https://dash.example");
    expect(s.sites?.map((w) => w.name)).toEqual(["Acme"]);
    expect(s.gaps).toEqual([]);
    expect(c.batches).toHaveLength(1);
    expect(c.batches[0]?.length).toBeGreaterThanOrEqual(11);
    expect(c.executes).toEqual([]);
  });

  it("brings back none of the three blob columns, however a read is written", async () => {
    // Every table that holds one has a row with the blob set, so a read that
    // selected it (`select *`, `select "sites".*`, or by name) would return it as
    // a column of its result.
    const db = await openDb({ url });
    await db
      .updateTable("sites")
      .set({ header_image: new Uint8Array([1, 2, 3]) } as never)
      .execute();
    await db
      .insertInto("reports")
      .values({ id: "rep1", site_id: "recA", report_id: "r1", rendered_html: "<p>x</p>" } as never)
      .execute();
    await db
      .insertInto("prospect_audits")
      .values({
        id: "pa1",
        token: "t",
        url: "https://p.example/",
        created_at: NOW.toISOString(),
        status: "complete",
        result_json: '{"big":"blob"}',
      } as never)
      .execute();
    await db.destroy();
    const c = await countingClient();
    const s = await loadCockpitSnapshot(await batchedDb(c.client), NOW, "https://dash.example");
    // Positive control: each of those tables was read, and its row came back.
    expect(s.reports?.map((r) => r.id)).toEqual(["rep1"]);
    expect(s.audits?.map((a) => a.id)).toEqual(["pa1"]);
    const columns = c.results.flatMap((r) => r.columns);
    expect(columns).toContain("header_image_filename");
    expect(
      columns.filter((col) => ["header_image", "result_json", "rendered_html"].includes(col)),
    ).toEqual([]);
    expect(JSON.stringify([...c.results.flatMap((r) => r.rows)])).not.toContain("big");
  });

  it("a failing read fails only itself: the batch is retried statement by statement", async () => {
    const c = await countingClient((sql) => sql.includes('from "fleet_events"'));
    const s = await loadCockpitSnapshot(await batchedDb(c.client), NOW, "https://dash.example");
    // The batch, then each statement as a read batch of its own.
    expect(c.batches[0]?.length).toBeGreaterThanOrEqual(11);
    expect(c.batches.slice(1).every((b) => b.length === 1)).toBe(true);
    // Run one at a time in issue order, the version first: never newer than the
    // rows read after it.
    expect(c.overlap()).toBe(1);
    expect(c.batches[1]?.[0]).toContain('from "cockpit_version"');
    expect(c.batches[0]?.[0]).toContain('from "cockpit_version"');
    expect(c.batches.slice(1).length).toBe(c.batches[0]?.length);
    expect(c.executes).toEqual([]);
    expect(s.recentEvents).toEqual([]);
    // P1-87 PR 4: the Lately feed's read is a second read of the same table, so it fails too.
    expect(s.feedEvents).toEqual([]);
    expect(s.gaps).toEqual(["events", "feed events"]);
    expect(s.sites).toHaveLength(1);
    expect(s.submissions).toEqual([]);
  });

  it("a failing site read leaves no sites, never '0 sites', and only /audits renders", async () => {
    const c = await countingClient((sql) => sql.includes('from "sites" left join'));
    const s = await loadCockpitSnapshot(await batchedDb(c.client), NOW, "https://dash.example");
    expect(s.sites).toBeNull();
    expect(s.gaps).toEqual(["sites"]);
    expect(() => cockpitModelFromSnapshot(s, NOW)).toThrow(SnapshotGap);
    expect(() => siteDashboardFromSnapshot(s, "acme", NOW)).toThrow(SnapshotGap);
    expect(() => submissionsPageFromSnapshot(s, new URLSearchParams())).toThrow(SnapshotGap);
    expect(auditsFromSnapshot(s)).toEqual([]);
  });

  it("a failing slug read with the sites read fine still leaves no sites (both or neither)", async () => {
    const c = await countingClient((sql) => sql.startsWith('select "id", "slug" from "sites"'));
    const s = await loadCockpitSnapshot(await batchedDb(c.client), NOW, "https://dash.example");
    expect(c.batches.slice(1).some((b) => b[0]?.startsWith('select "id", "slug"'))).toBe(true);
    expect(s.sites).toBeNull();
    expect(s.gaps).toEqual(["sites"]);
  });

  it("refuses anything but a read, before it is queued", async () => {
    const c = await countingClient();
    const client = batchingReadClient(c.client);
    for (const write of [
      "delete from sites",
      "insert into sites select * from sites",
      "WITH z AS (SELECT 1) DELETE FROM sites",
      "with z as (select 1) update sites set name = 'x'",
      " select 1; drop table sites",
    ]) {
      await expect(client.execute(write), write).rejects.toThrow(/only reads/);
    }
    await expect(client.execute({ sql: " SELECT 1", args: [] })).resolves.toBeDefined();
    expect(c.batches).toEqual([[" SELECT 1"]]);
  });

  it("cuts every free-text field a visitor oversized, and leaves a real-sized lead whole", async () => {
    const db = await openDb({ url });
    const huge = "x".repeat(1_000_000);
    // The longest real message on 2026-10-21 was 7,924 characters; a real one in
    // another script, or with many lines, costs more to serialise but is not cut.
    const real = "y".repeat(7_924) + "é".repeat(6_000) + "\n".repeat(4_000);
    const column: Record<string, string> = {
      name: "name",
      email: "email",
      phone: "phone",
      message: "message",
      extraFields: "extra_fields",
      sourceUrl: "source_url",
      utm: "utm",
      spamReason: "spam_reason",
      bounceMessage: "bounce_message",
    };
    expect(Object.keys(column).sort()).toEqual([...SNAPSHOT_FREE_TEXT].sort());
    const row = (id: string, text: string, at: string) =>
      db
        .insertInto("submissions")
        .values({
          id,
          site_id: "recA",
          form_type: "contact",
          status: "spam_auto",
          notify_status: "skipped",
          submitted_at: at,
          ...Object.fromEntries(Object.values(column).map((c) => [c, text])),
        } as never)
        .execute();
    await row("big", huge, "2026-10-19T10:00:00.000Z");
    await row("real", real, "2026-10-19T11:00:00.000Z");
    const s = await loadCockpitSnapshot(db, NOW, "https://dash.example");
    await db.destroy();
    const byId = new Map((s.submissions ?? []).map((r) => [r.id, r]));
    for (const field of SNAPSHOT_FREE_TEXT) {
      const get = (id: string) => (byId.get(id) as Record<string, unknown> | undefined)?.[field];
      expect(get("real"), field).toBe(real);
      const big = String(get("big"));
      // The lead rule reads the page's host (#2296): a page with no scheme keeps the marker.
      if (field === "sourceUrl") {
        expect(big).toBe(TEXT_PAST_BUDGET);
        continue;
      }
      expect(big.length, field).toBeLessThan(SNAPSHOT_FIELD_MAX + 200);
      expect(big.startsWith("x".repeat(SNAPSHOT_FIELD_MAX)), field).toBe(true);
      expect(big, field).toContain("980000 more characters cut by the cockpit");
    }
  });

  it("keeps what the lead rule reads when it cuts an oversized email or page (#2296)", async () => {
    // Inside the budget, a field over the cap used to be cut mid-text: the `@` or
    // the host went, and the snapshot's verdict left Turso's.
    const db = await openDb({ url });
    const rows: Record<string, { email: string; source_url: string }> = {
      // A test sender behind a long local part: not counted on either side.
      longtest: {
        email: `${"x".repeat(20_500)}@example.com`,
        source_url: "https://a.example/contact",
      },
      // A real sender on the site's page behind a long userinfo: counted on both.
      longpage: {
        email: "bob@gmail.com",
        source_url: `https://${"u".repeat(20_500)}@a.example/contact`,
      },
    };
    for (const [id, over] of Object.entries(rows)) {
      await db
        .insertInto("submissions")
        .values({
          id,
          site_id: "recA",
          form_type: "contact",
          status: "new",
          notify_status: "sent",
          submitted_at: "2026-10-19T10:00:00.000Z",
          name: "Long",
          ...over,
        } as never)
        .execute();
    }
    const s = await loadCockpitSnapshot(db, NOW, "https://dash.example");
    await db.destroy();
    const kept = (id: string) => s.submissions?.find((r) => r.id === id);
    // The local part keeps 20,000 characters and its note; the domain is what the verdict reads.
    expect(kept("longtest")?.email).toBe(
      `${"x".repeat(20_000)} … [500 more characters cut by the cockpit; the whole lead is in Turso]@example.com`,
    );
    expect(kept("longpage")?.sourceUrl).toBe("https://a.example");
    for (const [id, over] of Object.entries(rows)) {
      const row = kept(id)!;
      const full = { ...row, email: over.email, sourceUrl: over.source_url };
      expect(isCountedLead(row, "https://a.example"), id).toBe(
        isCountedLead(full, "https://a.example"),
      );
    }
    expect(isCountedLead(kept("longtest")!, "https://a.example")).toBe(false);
    expect(isCountedLead(kept("longpage")!, "https://a.example")).toBe(true);
  });

  it("keeps a needle that sits inside an oversized email's first 20,000 characters", async () => {
    // Past the old 80-character prefix, so a search by a word in the address missed it.
    const db = await openDb({ url });
    await db
      .insertInto("submissions")
      .values({
        id: "needle",
        site_id: "recA",
        form_type: "contact",
        status: "new",
        notify_status: "sent",
        submitted_at: "2026-10-19T10:00:00.000Z",
        name: "Needle",
        email: `${"x".repeat(100)}needle${"x".repeat(20_000)}@gmail.com`,
      } as never)
      .execute();
    const s = await loadCockpitSnapshot(db, NOW, "https://dash.example");
    await db.destroy();
    const row = s.submissions?.find((r) => r.id === "needle");
    expect(row?.email).toContain("needle");
    expect(row?.email.endsWith("@gmail.com")).toBe(true);
    const q = submissionsPageFromSnapshot(s, new URLSearchParams("q=needle"));
    expect(q.kind === "ok" && q.model.total).toBe(1);
  });

  it("keeps a page's path and note when its cut lands in the path", async () => {
    const db = await openDb({ url });
    const page = `https://example.com/path/${"p".repeat(20_500)}`;
    await db
      .insertInto("submissions")
      .values({
        id: "pagepath",
        site_id: "recA",
        form_type: "contact",
        status: "new",
        notify_status: "sent",
        submitted_at: "2026-10-19T10:00:00.000Z",
        name: "Path",
        email: "c@gmail.com",
        source_url: page,
      } as never)
      .execute();
    const s = await loadCockpitSnapshot(db, NOW, "https://dash.example");
    await db.destroy();
    const kept = s.submissions?.find((r) => r.id === "pagepath")?.sourceUrl ?? "";
    expect(kept.startsWith("https://example.com/path/")).toBe(true);
    expect(kept).toContain(
      `${page.length - SNAPSHOT_FIELD_MAX} more characters cut by the cockpit`,
    );
  });

  it("keeps the origin when the cut lands in a page's userinfo, and the host verdict holds", async () => {
    const db = await openDb({ url });
    const page = `https://user:${"p".repeat(20_500)}@example.com/`;
    await db
      .insertInto("submissions")
      .values({
        id: "userinfo",
        site_id: "recA",
        form_type: "contact",
        status: "new",
        notify_status: "sent",
        submitted_at: "2026-10-19T10:00:00.000Z",
        name: "Userinfo",
        email: "c@gmail.com",
        source_url: page,
      } as never)
      .execute();
    const s = await loadCockpitSnapshot(db, NOW, "https://dash.example");
    await db.destroy();
    const kept = s.submissions?.find((r) => r.id === "userinfo")?.sourceUrl;
    expect(kept).toBe("https://example.com");
    expect(isProductionSource(kept ?? null, "https://example.com")).toBe(
      isProductionSource(page, "https://example.com"),
    );
  });

  it("gives the same lead verdicts for hostile addresses and pages as the whole values", async () => {
    // Each value is over the cap, so it is cut in budget; the verdicts must match the whole.
    const long = "a".repeat(20_500);
    const hostile: Array<{ email: string; source_url: string }> = [
      { email: `${long}@example.com`, source_url: `https://acme.example.com/${long}` },
      { email: `${long}@reddoorla.com`, source_url: `http://acme.example.com/${long}` },
      { email: `${long}@${long}.gmail.com`, source_url: `https://${long}.com/` },
      { email: `x@${"<".repeat(20_500)}`, source_url: `https://user:${long}@acme.example.com/` },
      { email: `${long}@`, source_url: `foo://acme.example.com/${long}` },
      { email: `${long}@@@ops.example`, source_url: `https://${long}@evil.example/` },
      { email: `${long}@mailinator.com`, source_url: `https://acme.example.com.${long}.io/` },
    ];
    const db = await openDb({ url });
    for (const [i, over] of hostile.entries()) {
      await db
        .insertInto("submissions")
        .values({
          id: `h${i}`,
          site_id: "recA",
          form_type: "contact",
          status: "new",
          notify_status: "sent",
          submitted_at: "2026-10-19T10:00:00.000Z",
          name: "Hostile",
          ...over,
        } as never)
        .execute();
    }
    const s = await loadCockpitSnapshot(db, NOW, "https://dash.example");
    await db.destroy();
    for (const [i, over] of hostile.entries()) {
      const row = s.submissions?.find((r) => r.id === `h${i}`);
      expect(row, `h${i}`).toBeDefined();
      const whole = { email: over.email, sourceUrl: over.source_url };
      expect(isTestSender(row!.email), `h${i} test sender`).toBe(isTestSender(whole.email));
      expect(
        isProductionSource(row!.sourceUrl, "https://acme.example.com"),
        `h${i} production source`,
      ).toBe(isProductionSource(whole.sourceUrl, "https://acme.example.com"));
    }
  });

  it("charges the kept email against the budget, so an oversized address cannot evade it", async () => {
    // Each email is 30,000 `<` characters (six bytes each once serialised), so one
    // kept address costs about 120,000 bytes. The budget of 1.5 MB fits about 13 of them.
    const db = await openDb({ url });
    for (let i = 0; i < 40; i++) {
      await db
        .insertInto("submissions")
        .values({
          id: `mail${String(i).padStart(2, "0")}`,
          site_id: "recA",
          form_type: "contact",
          status: "new",
          notify_status: "sent",
          submitted_at: new Date(NOW.getTime() - i * 60_000).toISOString(),
          name: "Mail",
          email: `${"<".repeat(30_000)}@x.example`,
        } as never)
        .execute();
    }
    const s = await loadCockpitSnapshot(db, NOW, "https://dash.example");
    await db.destroy();
    const inBudget = (s.submissions ?? []).filter((r) => r.email.length > 1_000);
    expect(inBudget.length).toBeGreaterThanOrEqual(12);
    expect(inBudget.length).toBeLessThanOrEqual(14);
  });

  it("bounds the whole snapshot however many crafted leads arrive", async () => {
    // The shape round 2 of the review found: every free-text field full of `<`,
    // which the serialiser writes as six bytes, each field distinct so nothing is
    // deduplicated, on many rows. Behind them, two real leads from before.
    const db = await openDb({ url });
    const lead = (id: string, at: Date, over: Record<string, unknown>) =>
      db
        .insertInto("submissions")
        .values({
          id,
          site_id: "recA",
          form_type: "contact",
          status: "spam_auto",
          notify_status: "skipped",
          submitted_at: at.toISOString(),
          name: "",
          email: "",
          ...over,
        } as never)
        .execute();
    await lead("alice", new Date(NOW.getTime() - 86_400_000), {
      name: "Alice Real",
      email: "alice@example.com",
      message: "Please quote the kitchen remodel",
      source_url: "https://acme.example.com/contact?utm_source=" + "x".repeat(200),
      spam_reason: "honeypot",
    });
    await lead("longmail", new Date(NOW.getTime() - 2 * 86_400_000), {
      name: "Long Mail",
      email: `${"q".repeat(90)}@reddoorla.com`,
    });
    // The `@` before character 80, and a long test domain after it.
    await lead("longdomain", new Date(NOW.getTime() - 3 * 86_400_000), {
      name: "Long Domain",
      email: `a@${"b".repeat(90)}.example.com`,
    });
    // A test domain that is no plain host, and a crafted source host.
    await lead("oddmail", new Date(NOW.getTime() - 4 * 86_400_000), {
      name: "Odd Mail",
      email: `a@${"<".repeat(300)}.reddoorla.com`,
      source_url: `https://${"x".repeat(300)}.com/contact`,
    });
    // A real sender whose domain is no plain host: an empty domain, still counted.
    await lead("realodd", new Date(NOW.getTime() - 5 * 86_400_000), {
      name: "Real Odd",
      email: `a@${"<".repeat(10)}.gmail.com`,
      source_url: "foo://acme.example.com/contact",
    });
    // An http page: Turso counts it, so its host is kept too.
    await lead("httppage", new Date(NOW.getTime() - 5 * 86_400_000 - 1), {
      name: "Http Page",
      email: "c@gmail.com",
      source_url: "http://acme.example.com/contact",
    });
    // A local part holding an `@`, and a domain that is no plain host.
    await lead("twoat", new Date(NOW.getTime() - 6 * 86_400_000), {
      name: "Two At",
      email: "x@reddoorla.com@<<",
      source_url: "https://my_site.example.com/contact",
    });
    for (let i = 0; i < 60; i++) {
      const junk = (tag: string) => `${i}${tag}${"<".repeat(30_000)}`;
      await lead(`atk${i}`, new Date(NOW.getTime() - i * 60_000), {
        name: junk("n"),
        email: `${junk("e")}@x.example`,
        phone: junk("p"),
        message: junk("m"),
        extra_fields: junk("x"),
        source_url: junk("s"),
        utm: junk("u"),
        spam_reason: "links",
      });
    }
    const s = await loadCockpitSnapshot(db, NOW, "https://dash.example");
    const devalue = (await import(
      createRequire(createRequire(import.meta.url).resolve("@sveltejs/kit/package.json")).resolve(
        "devalue",
      )
    )) as { stringify(v: unknown): string };
    // The budget is checked before each row, so the row that crosses it keeps all of its
    // fields: up to seven at 20,000 characters of six bytes each past the budget. The
    // email is kept at that length now, so the total can reach that overshoot.
    expect(Buffer.byteLength(devalue.stringify(s))).toBeLessThan(SNAPSHOT_TEXT_BUDGET + 1_000_000);
    // Every row is still there; the oldest crafted ones and the real lead behind
    // them carry the marker for their message.
    expect(s.submissions).toHaveLength(67);
    expect(s.submissions?.find((r) => r.id === "alice")?.message).toBe(TEXT_PAST_BUDGET);
    // What the lead rule reads survives the budget, so the snapshot counts the
    // same leads as Turso (#2296): the source page as `https://<host>`, and a long address's
    // domain behind its 80-character prefix.
    expect(s.submissions?.find((r) => r.id === "alice")?.sourceUrl).toBe(
      "https://acme.example.com",
    );
    expect(s.submissions?.find((r) => r.id === "longmail")?.email).toBe(
      `${"q".repeat(80)}…@reddoorla.com`,
    );
    expect(s.submissions?.find((r) => r.id === "longdomain")?.email).toBe(
      `a@${"b".repeat(90)}.example.com`,
    );
    // No plain host: a stand-in with the same verdict, bounded either way.
    expect(s.submissions?.find((r) => r.id === "oddmail")?.email).toBe("a@invalid");
    expect(s.submissions?.find((r) => r.id === "oddmail")?.sourceUrl).toBe(TEXT_PAST_BUDGET);
    // A real sender keeps an empty domain, so it is still no test sender; a page
    // that is not http(s) keeps the marker, as Turso counts no such page.
    expect(s.submissions?.find((r) => r.id === "realodd")?.email).toBe("a@");
    expect(s.submissions?.find((r) => r.id === "realodd")?.sourceUrl).toBe(TEXT_PAST_BUDGET);
    expect(s.submissions?.find((r) => r.id === "httppage")?.sourceUrl).toBe(
      "https://acme.example.com",
    );
    // The `@` stays, so the local part's own `@reddoorla.com` is never read as the domain.
    expect(s.submissions?.find((r) => r.id === "twoat")?.email).toBe("x@reddoorla.com@");
    expect(s.submissions?.find((r) => r.id === "twoat")?.sourceUrl).toBe(
      "https://my_site.example.com",
    );
    // What still holds: every count, status and reason, and a search by sender.
    for (const q of [
      "status=spam_auto",
      "status=spam_auto&reason=honeypot",
      "status=spam_auto&reason=links",
      "q=alice",
      "q=alice%40example.com",
    ]) {
      const loaded = await loadSubmissionsPage(db, new URLSearchParams(q));
      const derived = submissionsPageFromSnapshot(s, new URLSearchParams(q));
      if (loaded.kind !== "ok" || derived.kind !== "ok") throw new Error(q);
      expect(derived.model.total, q).toBe(loaded.model.total);
      expect(
        derived.model.rows.map((r) => r.id),
        q,
      ).toEqual(loaded.model.rows.map((r) => r.id));
      expect([...derived.model.facetReasons].sort(), q).toEqual(
        [...loaded.model.facetReasons].sort(),
      );
    }
    // The one thing that does not: a search for words in that older lead's
    // message, while the budget is spent (operator decision, see the PR).
    const words = new URLSearchParams("q=kitchen");
    const loaded = await loadSubmissionsPage(db, words);
    const derived = submissionsPageFromSnapshot(s, words);
    await db.destroy();
    expect(loaded.kind === "ok" && loaded.model.total).toBe(1);
    expect(derived.kind === "ok" && derived.model.total).toBe(0);
  });

  it("refuses a transaction, so no write can ride the read batch", async () => {
    const c = await countingClient();
    const db = await batchedDb(c.client);
    await expect(db.transaction().execute(async () => 1)).rejects.toThrow(/no transaction/);
  });

  // #1755 (from #1738 r2): Kysely's startTransaction() reaches the client the same way as
  // transaction(), through the dialect's beginTransaction → client.transaction(), so the
  // one trap refuses both. Pinned here so a dialect that took another route would show.
  it("refuses startTransaction too, before any statement reaches the store", async () => {
    const c = await countingClient();
    const db = await batchedDb(c.client);
    await expect(db.startTransaction().execute()).rejects.toThrow(/no transaction/);
    expect(c.executes).toEqual([]);
    expect(c.batches).toEqual([]);
  });
});

describe("the root layout's load", () => {
  beforeEach(() => {
    process.env.TURSO_DATABASE_URL = url;
    delete process.env.TURSO_AUTH_TOKEN;
  });

  it("depends on cockpit:snapshot and marks the response private, no-store", async () => {
    const run = await runLayout();
    expect(run.depends).toEqual(["cockpit:snapshot"]);
    expect(run.headers).toEqual({ "cache-control": "private, no-store" });
    expect(run.data.email).toBe("op@example.com");
    expect(run.data.snapshot.sites?.map((w) => w.id)).toEqual(["recA"]);
  });

  it("off every route (the error page for an unknown path) reads nothing", async () => {
    lib.batches.length = 0;
    const run = await runLayout("op@example.com", null);
    expect(run.data.snapshot).toBeNull();
    expect(run.headers).toEqual({ "cache-control": "private, no-store" });
    expect(lib.batches).toEqual([]);
  });

  it("a store failure is the page's own 500/502, answered inside the layout", async () => {
    delete process.env.TURSO_DATABASE_URL;
    const run = await runLayout();
    expect(run.data.snapshot).toBeNull();
    expect(run.data.failure).toEqual({ status: 500, message: "Turso env missing" });
    try {
      await runPage(homeLoad, "/", {}, run);
      throw new Error("load returned");
    } catch (thrown) {
      expect(isHttpError(thrown) && thrown.status).toBe(500);
    }
  });

  it("goes to Turso as one batch", async () => {
    lib.batches.length = 0;
    await runLayout();
    // The migration check may run its own statements first; the snapshot is
    // exactly one multi-statement batch.
    expect(lib.batches.filter((n) => n > 1)).toHaveLength(1);
  });
});

describe("the snapshot is never served without the gate", () => {
  it("a signed-out data request is redirected to sign-in before any load runs", async () => {
    process.env = {
      ...ORIGINAL_ENV,
      DASHBOARD_SESSION_SECRET: "test-session-secret-0123456789abcdef",
      DASHBOARD_ALLOWED_EMAILS: "op@example.com",
      GOOGLE_OAUTH_CLIENT_ID: "id",
      GOOGLE_OAUTH_CLIENT_SECRET: "secret",
    };
    const resolve = vi.fn(async () => new Response("snapshot"));
    const event = {
      request: new Request("https://cockpit.example/__data.json?x-sveltekit-invalidated=1"),
      url: new URL("https://cockpit.example/"),
      route: { id: "/" },
      locals: {} as App.Locals,
    } as unknown as RequestEvent;
    const res = await handle({ event, resolve });
    expect(resolve).not.toHaveBeenCalled();
    expect([302, 303, 401]).toContain(res.status);
    expect(await res.text()).not.toContain("snapshot");
  });
});

describe("no page reads the store on its own", () => {
  // A page's server load would be fetched (`__data.json`) on every navigation to
  // it; the pages derive from the layout's snapshot in a universal `+page.ts`.
  const ROUTES = join(import.meta.dirname, "../../src/routes");
  const files = (d: string): string[] =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(join(d, e.name)) : [join(d, e.name)],
    );

  it("only the root layout has a server load", () => {
    const serverLoads = files(ROUTES)
      .filter((f) => /\+(page|layout)\.server\.ts$/.test(f))
      .filter((f) =>
        /export const load\b|export (async )?function load\b|\bload\b[^;]*\}\s*from|as load\b/.test(
          readFileSync(f, "utf8"),
        ),
      )
      .map((f) => relative(ROUTES, f));
    expect(serverLoads).toEqual(["+layout.server.ts"]);
  });

  it("the root layout's server load reads nothing a navigation changes", () => {
    const src = readFileSync(join(ROUTES, "+layout.server.ts"), "utf8");
    // `route.id` is read once, untracked, to skip the snapshot off every route.
    const body = src
      .slice(src.indexOf("export const load"))
      .replace("untrack(() => route.id)", "")
      .replace(/\{[^}]*\broute, untrack \}/, "");
    // Reading any of these makes SvelteKit re-run the load (a server round trip)
    // whenever it changes.
    expect(body).not.toMatch(/\b(url|params|route|parent)\b/);
  });

  it("every page has a universal load", () => {
    const pages = files(ROUTES).filter((f) => f.endsWith("+page.svelte"));
    for (const p of pages) {
      const universal = p.replace("+page.svelte", "+page.ts");
      expect(files(ROUTES), relative(ROUTES, p)).toContain(universal);
      expect(readFileSync(universal, "utf8"), relative(ROUTES, universal)).toMatch(
        /export const load\b/,
      );
    }
  });
});

describe("the overview's fleet_daily nights through the real loader (P1-78g, review round 5, R5-8)", () => {
  const put = async (night: string, counts: object) => {
    const db = await openDb({ url });
    await db
      .insertInto("fleet_daily")
      .values({ night, counts: JSON.stringify(counts), written_at: `${night}T07:00:00.000Z` })
      .execute();
    await db.destroy();
  };
  const steps = { "fleet-security.yml": { outcome: "completed", runId: 1, conclusion: "success" } };

  it("reads the nights newest first, each with its counts, and the overview shows them", async () => {
    await put("2026-10-18", { steps, prsMerged: { value: 600 } });
    await put("2026-10-19", { steps, prsMerged: { value: 610 } });
    const c = await countingClient();
    const s = await loadCockpitSnapshot(await batchedDb(c.client), NOW, "https://dash.example");
    expect(s.gaps).toEqual([]);
    expect(s.nights?.map((n) => n.night)).toEqual(["2026-10-19", "2026-10-18"]);
    expect(s.nights?.[0]?.counts.prsMerged).toEqual({ value: 610 });
    // Through to the page's model: a figure, not "not yet collected".
    // Oct 19's night counts from 6am Pacific (13:00Z); NOW is 5am, when it still waits (#2066).
    const v = overviewFromSnapshot(s, new Date("2026-10-20T13:00:00.000Z"));
    expect(v.nightly.reliability).toBe(
      "2 of 2 nightly steps ran to the end over the last 2 nights",
    );
    expect(overviewFromSnapshot(s, NOW).nightly.reliability).toBe(
      "1 of 1 nightly step ran to the end on the 1 night counted so far",
    );
  });

  it("a failing fleet_daily read is 'not readable' (null), never 'not yet collected' ([])", async () => {
    await put("2026-10-19", { steps });
    const c = await countingClient((sql) => sql.includes('from "fleet_daily"'));
    const s = await loadCockpitSnapshot(await batchedDb(c.client), NOW, "https://dash.example");
    expect(s.nights).toBeNull();
    expect(s.gaps).toContain("fleet-daily");
    expect(overviewFromSnapshot(s, NOW).nightly.reliability).toBe(UNREADABLE);
  });
});
