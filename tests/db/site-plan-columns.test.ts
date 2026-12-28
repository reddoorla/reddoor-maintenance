/**
 * Roadmap R6 (B01-01, B03-04): the plan and billing columns on `sites`. They are
 * added beside the columns already there, start empty on every site, and are filled
 * by the operator through Site details, the same write the dashboard makes.
 */
import { createClient } from "@libsql/client";
import { describe, it, expect } from "vitest";
import { openDb } from "../../src/db/client.js";
import { getSiteBySlug, mirrorSiteField, mirrorSiteInsert } from "../../src/db/fleet-state.js";
import { runMigrations } from "../../src/db/migrate.js";
import { MIGRATIONS } from "../../src/db/migrations.js";
import { setSiteDetail } from "../../src/dashboard/site-details.js";

const PLAN_COLUMNS = ["plan_name", "plan_addons", "plan_period", "billing_state"];
const FIRST = MIGRATIONS.findIndex((m) => m.id === "0070_sites_plan_name");

describe("the plan columns' migrations", () => {
  it("add four empty text columns after the ones already on sites, and change nothing else", async () => {
    const client = createClient({ url: ":memory:" });
    const columns = async () =>
      (await client.execute("PRAGMA table_info(sites)")).rows.map((r) => ({
        name: r.name,
        type: r.type,
        notnull: r.notnull,
        dflt: r.dflt_value,
        pk: r.pk,
      }));
    // The database as it stood before them, with a site in it.
    await client.execute(
      "CREATE TABLE _migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
    );
    for (const m of MIGRATIONS.slice(0, FIRST)) {
      await client.executeMultiple(m.sql);
      await client.execute({ sql: "INSERT INTO _migrations VALUES (?, 'x')", args: [m.id] });
    }
    // Whatever comes after them is another change's to check.
    for (const m of MIGRATIONS.slice(FIRST + PLAN_COLUMNS.length))
      await client.execute({ sql: "INSERT INTO _migrations VALUES (?, 'x')", args: [m.id] });
    await client.execute(
      "INSERT INTO sites (id, slug, name, maintenance_freq) VALUES ('rec1', 'acme', 'Acme', 'Monthly')",
    );
    const before = await columns();
    const [rowBefore] = (await client.execute("SELECT * FROM sites")).rows;
    expect(before).toHaveLength(38);

    await runMigrations(client);

    const after = await columns();
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length)).toEqual(
      PLAN_COLUMNS.map((name) => ({ name, type: "TEXT", notnull: 0, dflt: null, pk: 0 })),
    );
    const [rowAfter] = (await client.execute("SELECT * FROM sites")).rows;
    expect({ ...rowAfter }).toEqual({
      ...rowBefore,
      ...Object.fromEntries(PLAN_COLUMNS.map((c) => [c, null])),
    });
  });
});

describe("filling a site's plan from Site details", () => {
  async function setup() {
    const db = await openDb({ url: ":memory:" });
    await mirrorSiteInsert(
      db,
      { id: "recACME", fields: { Name: "Acme Co" } },
      "2026-12-24T12:00:00.000Z",
    );
    const set = (field: string, value: string) =>
      setSiteDetail(
        {
          getSite: (s) => getSiteBySlug(db, s),
          updateField: async (id, col, val) => {
            await mirrorSiteField(db, id, col, val);
          },
        },
        "acme-co",
        field,
        value,
      );
    const plan = async () => {
      const s = (await getSiteBySlug(db, "acme-co"))!;
      return [s.planName, s.planAddons, s.planPeriod, s.billingState];
    };
    return { db, set, plan };
  }

  it("reads as unset until someone fills it", async () => {
    const { plan } = await setup();
    expect(await plan()).toEqual([null, [], null, null]);
  });

  it("stores what the operator types and reads it back", async () => {
    const { db, set, plan } = await setup();
    for (const [field, value] of [
      ["planName", " Plan A "],
      ["planAddons", "scorecard, extra hours,, scorecard"],
      ["planPeriod", "Quarterly"],
      ["billingState", "On hold"],
    ] as const)
      expect((await set(field, value)).status).toBe("updated");
    expect(await plan()).toEqual(["Plan A", ["scorecard", "extra hours"], "Quarterly", "On hold"]);
    const raw = await db.selectFrom("sites").select("plan_addons").executeTakeFirstOrThrow();
    expect(raw.plan_addons).toBe('["scorecard","extra hours"]');
  });

  it("clears a name and the add-ons with an empty box", async () => {
    const { set, plan } = await setup();
    await set("planName", "Plan A");
    await set("planAddons", "scorecard");
    await set("planName", "");
    await set("planAddons", " , ");
    expect(await plan()).toEqual([null, [], null, null]);
  });

  it("an empty period or billing state clears to NULL, the unset state", async () => {
    const { db, set, plan } = await setup();
    await set("planPeriod", "Quarterly");
    await set("billingState", "On hold");
    expect((await set("planPeriod", "")).status).toBe("updated");
    expect((await set("billingState", "")).status).toBe("updated");
    expect(await plan()).toEqual([null, [], null, null]);
    const raw = await db
      .selectFrom("sites")
      .select(["plan_period", "billing_state"])
      .executeTakeFirstOrThrow();
    expect(raw).toEqual({ plan_period: null, billing_state: null });
  });

  it("refuses a period or a billing state that is not one of the options", async () => {
    const { set, plan } = await setup();
    expect((await set("planPeriod", "Weekly")).status).toBe("invalid");
    expect((await set("billingState", "on hold")).status).toBe("invalid");
    expect(await plan()).toEqual([null, [], null, null]);
  });
});
