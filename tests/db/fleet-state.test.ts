/** The reader-equivalence instrument for Phase 2 (#539): for the same raw
 *  record, the Turso read layer must produce EXACTLY the WebsiteRow that
 *  site-fields' mapRow produces — proven by deep-equal over the whole row,
 *  so every one of the 76 fields is pinned and a NEW WebsiteRow field fails
 *  here until fleet-state.ts carries it. Three fixtures: rich (every kind of
 *  field populated), sparse (Name only — every default exercised), and weird
 *  (unknown enum values, padded strings, malformed JSON — the coercion edges).
 *
 *  headerImage is asserted separately: per design D5 its source is Turso (the
 *  record's attachment is deliberately not imported), so equivalence with
 *  mapRow is not the contract — "null until the Phase 3 writer lands" is.
 */
import { storeHeaderImage } from "../../src/db/header-images.js";
import { describe, it, expect } from "vitest";
import { openDb } from "../../src/db/client.js";
import type { RawRecord } from "../../src/db/field-map.js";
import {
  mirrorSiteInsert,
  getSiteBySlug,
  getSiteById,
  listSites,
  mirrorSiteField,
  mirrorHealthFields,
  mirrorScheduleFields,
  mirrorReportPatch,
  mirrorReportInsert,
  storeRenderedHtml,
  stampReportSent,
  storeChecklistEvidence,
  storeLighthouseScores,
  storeGaVisits,
  storeLeadCounts,
  getReportById,
  getReportHtml,
  getReportPreview,
  listAllReports,
} from "../../src/db/fleet-state.js";
import { openCapturingDb } from "./query-plan-harness.js";
import { EDITABLE_SITE_FIELDS, setSiteDetail } from "../../src/dashboard/site-details.js";
import {
  analyticsOptedOut,
  onboardingStatus,
  searchConsoleOptedOut,
} from "../../src/dashboard/onboarding.js";
import type { CellValue } from "../../src/fleet/site-fields.js";
import {
  SITE_FIELDS,
  HEALTH_FIELDS,
  HEALTH_BOOLEAN,
  SCHEDULE_FIELDS,
  healthColumnFor,
} from "../../src/db/field-map.js";
import { mapRow, siteSlug } from "../../src/fleet/site-fields.js";

const NOW = new Date("2026-08-24T12:00:00.000Z");

const RICH: RawRecord = {
  id: "recRICH",
  fields: {
    Name: "Acme Gallery",
    url: "https://acme.example.com",
    Status: "maintained",
    "point of contact": "owner@acme.example.com",
    "maintenence freq": "Monthly",
    "testing freq": "Quarterly",
    "maintenance day": "first-monday",
    "testing day": "mid-month",
    "GA4 property ID": "123456789",
    "Search query": "acme gallery la",
    "Search Console property": "sc-domain:acme.example.com",
    "Analytics soft-fail at": "2026-08-01T00:00:00.000Z",
    "Git repo": "reddoorla/acme",
    "Netlify ID": "nlf-acme-1",
    "Report recipients (To)": "owner@acme.example.com",
    "Report recipients (CC)": "studio@reddoorla.com",
    "Reddoor contact": "tim@reddoorla.com",
    "Forms From": "forms@roalson.com",
    "Copy — Intro": "Here's your monthly report.",
    "Copy — Contact": "Reply any time.",
    "Copy — Footer": "— the reddoor team",
    "Newsletter Webhook": "https://acme.example.com/api/newsletter",
    "Form Webhook": "https://hooks.zapier.com/hooks/catch/1/acme",
    "Form Webhook Types": ["inquiry", "rsvp"],
    "Plan name": "Plan A",
    "Plan add-ons": ["scorecard", "extra hours"],
    "Plan period": "Quarterly",
    "Billing state": "Paid up",
    "Mailchimp API Key": "mc-key-1",
    "Mailchimp Audience ID": "aud-1",
    "Notify Routing": JSON.stringify({
      field: "interest",
      routes: { classes: "classes@acme.example.com" },
      default: "owner@acme.example.com",
      cc: ["studio@reddoorla.com"],
    }),
    "Require Turnstile": true,
    "Accepted Watch Conditions": ["cert-warning", "prismic"],
    "Prismic Ack Until": "2026-08-30T00:00:00.000Z",
    "Prismic Ack Drift": "slice hero: field subtitle added",
    "Launched at": "2025-11-01",
    pScore: 98,
    rScore: 100,
    bpScore: 96,
    seoScore: 92,
    "Last lighthouse audit at": "2026-08-23T04:00:00.000Z",
    "Lighthouse failing audits": "best-practices/deprecations:w5:3/3",
    "A11y Violations": 0,
    "A11y Routes Scanned": 1,
    "A11y Routes Total": 2,
    "A11y Routes Skipped": JSON.stringify([
      {
        route: "animate-in demo",
        reason: "fixture not in this site's source",
        path: "/dev/animate-in",
      },
    ]),
    "A11y Checked At": "2026-04-02T06:00:00.000Z",
    "Deps Drifted": 2,
    "Deps Major Behind": 1,
    "Deps Outdated": 3,
    "Deps Major Outdated": 0,
    "Deps Behind Packages": '["vite@5"]',
    "Deps Behind Packages At": "2026-10-26T06:30:00.000Z",
    "Deps Held Packages": '["typescript@6"]',
    "Security Vulns Critical": 0,
    "Security Vulns High": 0,
    "Security Vulns Moderate": 1,
    "Security Vulns Low": 2,
    "Security Auto-Fix Attempts": 1,
    "Last security audit at": "2026-08-23T05:00:00.000Z",
    "Security advisories": JSON.stringify([
      { id: "GHSA-xxxx", severity: "moderate", package: "left-pad" },
    ]),
    "Security lockfile audit": JSON.stringify({
      counts: { critical: 0, high: 0, moderate: 1, low: 2 },
      advisories: [{ module: "left-pad", severity: "moderate", title: "t", cves: [] }],
    }),
    "Cert days remaining": 61,
    "Domain checked at": "2026-08-23T06:00:00.000Z",
    "Deploy status": "ready",
    "Last deploy at": "2026-08-22T20:00:00.000Z",
    "Deploy log URL": "https://app.netlify.com/deploys/abc",
    "Deploy checked at": "2026-08-23T06:10:00.000Z",
    "Function health": "pass",
    "CMS Reachable": "pass",
    "Turnstile widget": "fail",
    "Function health checked at": "2026-08-23T06:20:00.000Z",
    "Crossbrowser OK": true,
    "Mobile OK": false,
    "Links OK": true,
    "Broken links": 0,
    "Browser checked at": "2026-08-23T06:30:00.000Z",
    "Uptime Reachable": "pass",
    "Uptime Unreachable": "https://acme.example/old → 404",
    "Titles & Meta OK": "pass",
    "Smoke OK": "pass",
    "Last Smoke At": "2026-08-23T07:00:00.000Z",
    "Form E2E OK": "pass",
    "Form E2E checked at": "2026-08-23T07:10:00.000Z",
    "Renovate Failing CIs": 0,
    "Default Branch CI": "success",
    "Last Commit At": "2026-08-21T12:00:00.000Z",
    "GitHub Signals At": "2026-08-23T07:20:00.000Z",
    "Prismic Models": "pass",
    "Prismic Models Checked At": "2026-08-23T05:23:00.000Z",
    "Prismic Models Drift": "- old_slice",
    "URL Resolves": "fail",
    "URL Status": "404 netlify-site-not-found",
    "URL Checked At": "2026-08-23T07:30:00.000Z",
    "Search Console Outcome": "resolved",
    "Search Console Resolved": "sc-domain:rich.example.com",
    "Search Console Checked At": "2026-08-23T07:40:00.000Z",
    "Registration Domain": "rich.example.com",
    "Registration Expires At": "2027-02-18T05:00:00.000Z",
    "Registration Checked At": "2026-08-23T07:45:00.000Z",
    "Next maintenance at": "2026-09-01",
    "Next testing at": "2026-11-01",
  },
};

const SPARSE: RawRecord = { id: "recSPARSE", fields: { Name: "Bare Site" } };

const WEIRD: RawRecord = {
  id: "recWEIRD",
  fields: {
    Name: "Weird Site",
    Status: "wat", // unknown status value — must round-trip verbatim, not vanish
    "maintenence freq": "Fortnightly", // unrecognized → "None" on BOTH sides
    "Netlify ID": "  padded-id  ", // trimToNull applies on BOTH sides
    "Git repo": "  reddoorla/weird  ", // the same (#2364): the sweeps refuse a padded value
    "Copy — Intro": "   ", // whitespace-only → null on both sides
    "Notify Routing": "{not json", // malformed → null on both sides
    "Security advisories": "also not json", // malformed → null on both sides
    "Security lockfile audit": "{not json", // malformed → null on both sides
    "Accepted Watch Conditions": "cert-warning,  , prismic\nsmoke", // delimited string + empty entry
    "Function health": "maybe", // not pass/fail → null
    "Prismic Models": "unknown", // the third state must SURVIVE (never null)
    "URL Resolves": "maybe", // not pass/fail → null on both sides
    "Search Console Outcome": "pass", // not one of the three outcomes → null on both sides
    "Crossbrowser OK": true,
    "Broken links": 7,
  },
};

async function seeded(records: RawRecord[]) {
  const db = await openDb({ url: ":memory:" });
  for (const rec of records) await mirrorSiteInsert(db, rec, NOW.toISOString());
  return db;
}

/** Deep-equal against mapRow with headerImage split out (D5 — see header). */
async function expectEquivalent(rec: RawRecord) {
  const db = await seeded([rec]);
  const got = await getSiteBySlug(db, siteSlug(String(rec.fields.Name)));
  expect(got).not.toBeNull();
  const expected = mapRow(rec);
  const { headerImage: _e, ...expectedRest } = expected;
  const { headerImage: gotHeader, ...gotRest } = got!;
  expect(gotRest).toEqual(expectedRest);
  expect(gotHeader).toBeNull();
}

describe("fleet-state read layer ≡ mapRow (the Phase 2 equivalence instrument)", () => {
  it("RICH sets every SITE_FIELDS column (fixture completeness)", () => {
    // The equivalence below compares only what RICH sets: a site column left
    // out of it is compared as null against null and pinned by nothing. The
    // form webhook columns were, until #1972.
    for (const field of Object.keys(SITE_FIELDS)) {
      expect(RICH.fields, `RICH fixture missing site field '${field}'`).toHaveProperty(field);
    }
  });

  it("rich record: every populated field round-trips identically", async () => {
    await expectEquivalent(RICH);
  });

  it("sparse record: every default matches (nulls, empty url, freq None, requireTurnstile false)", async () => {
    await expectEquivalent(SPARSE);
  });

  it("weird record: coercion edges match (unknown enums, padded strings, bad JSON, the third Prismic state)", async () => {
    await expectEquivalent(WEIRD);
    const db = await seeded([WEIRD]);
    expect((await getSiteBySlug(db, "weird-site"))?.gitRepo).toBe("reddoorla/weird");
  });

  it("reads the stored held list, for the site page and the next write-back (#1953)", async () => {
    const db = await seeded([RICH]);
    expect((await getSiteBySlug(db, "acme-gallery"))?.depsHeldPackages).toEqual(["typescript@6"]);
    const bare = await seeded([SPARSE]);
    expect((await getSiteBySlug(bare, "bare-site"))?.depsHeldPackages).toBeNull();
  });

  it("getSiteBySlug returns null for an unknown slug", async () => {
    const db = await seeded([RICH]);
    expect(await getSiteBySlug(db, "nope")).toBeNull();
  });

  it("getSiteById finds by rec id and returns null for unknown", async () => {
    const db = await seeded([RICH]);
    expect((await getSiteById(db, "recRICH"))?.name).toBe("Acme Gallery");
    expect(await getSiteById(db, "recNOPE")).toBeNull();
  });

  it("listSites returns every site, name-ordered", async () => {
    const db = await seeded([RICH, SPARSE, WEIRD]);
    const names = (await listSites(db)).map((s) => s.name);
    expect(names).toEqual(["Acme Gallery", "Bare Site", "Weird Site"]);
  });

  it("a site row without health/schedule rows still reads (LEFT JOIN, not INNER)", async () => {
    const db = await seeded([RICH]);
    await db.deleteFrom("site_health").execute();
    await db.deleteFrom("site_schedule").execute();
    const row = await getSiteBySlug(db, "acme-gallery");
    expect(row).not.toBeNull();
    expect(row!.pScore).toBeNull();
    expect(row!.name).toBe("Acme Gallery");
  });
});

describe("mirrorSiteField (the site-detail editor's Turso write-through)", () => {
  it("every editor-editable column has an importer-claimed sites column (lockstep)", () => {
    // A field added to the editor without an importer mapping would silently
    // leave Turso stale until the next sync — this makes it a build failure.
    for (const f of Object.values(EDITABLE_SITE_FIELDS)) {
      expect(
        SITE_FIELDS[f.column],
        `editor column '${f.column}' unmapped in SITE_FIELDS`,
      ).toBeDefined();
    }
  });

  it("mirrors an edit into sites immediately, storing the cell VERBATIM", async () => {
    const db = await seeded([RICH]);
    await mirrorSiteField(db, "recRICH", "Status", "archived");
    const mirrored = await getSiteBySlug(db, "acme-gallery");
    // Stored raw, canonicalized on read, as mapRow does.
    //
    // This used to mirror "legacy" and assert it read back as "archived", which
    // demonstrated the seam by making the two halves DIFFER. Stage 3 deleted the
    // alias map, so canonicalization is the identity and no input can make them
    // differ any more. What is still worth pinning, and all that is claimed here,
    // is the write-through itself: an editor save reaches `sites` immediately
    // rather than waiting for the next hourly import, and it lands byte-for-byte.
    expect(mirrored?.statusRaw).toBe("archived");
    expect(mirrored?.status).toBe("archived");
  });

  it("editor 'no analytics' and 'no search console' opt-outs land in Turso and satisfy both setup checks", async () => {
    const db = await seeded([RICH]);
    const deps = {
      getSite: (slug: string) => getSiteBySlug(db, slug),
      updateField: (id: string, col: string, val: CellValue) => mirrorSiteField(db, id, col, val),
    };
    expect(
      (
        await setSiteDetail(
          deps,
          "acme-gallery",
          "acceptedWatchConditions",
          "no analytics, no search console",
        )
      ).status,
    ).toBe("updated");
    const after = (await getSiteBySlug(db, "acme-gallery"))!;
    expect(after.acceptedWatchConditions).toEqual(["no analytics", "no search console"]);
    expect(analyticsOptedOut(after)).toBe(true);
    expect(searchConsoleOptedOut(after)).toBe(true);
    const checks = onboardingStatus({
      ...after,
      ga4PropertyId: null,
      searchConsoleProperty: null,
    }).checks;
    expect(checks.analytics).toBe(true);
    expect(checks.searchConsole).toBe(true);
  });

  it("mirrors a value the code does NOT recognize, rather than normalizing it away", async () => {
    // The half of the retired test that still bites. The write-through must not
    // filter or coerce what it is given — a stale or hand-entered cell has to
    // land verbatim so the cockpit can flag it, exactly as mapRow does.
    // `legacy` is the realistic instance: a retired option name that no
    // longer exists in the field and must now read as an anomaly, not as archived.
    const db = await seeded([RICH]);
    await mirrorSiteField(db, "recRICH", "Status", "legacy");
    const mirrored = await getSiteBySlug(db, "acme-gallery");
    expect(mirrored?.statusRaw).toBe("legacy");
    expect(mirrored?.status).toBe("legacy");
  });

  it("an emptied value clears to null — the importer's empty-clears semantics", async () => {
    const db = await seeded([RICH]);
    await mirrorSiteField(db, "recRICH", "GA4 property ID", "  ");
    expect((await getSiteBySlug(db, "acme-gallery"))?.ga4PropertyId).toBeNull();
  });

  it("throws on a column the importer does not claim", async () => {
    const db = await seeded([RICH]);
    await expect(mirrorSiteField(db, "recRICH", "No Such Column", "x")).rejects.toThrow(
      "importer claims no sites column",
    );
  });
});

describe("mirrorHealthFields / mirrorScheduleFields (the Phase 3 writer mirrors)", () => {
  const allHealthFields = [...Object.keys(HEALTH_FIELDS), ...Object.keys(HEALTH_BOOLEAN)];

  it("RICH exercises every claimed health + schedule field (fixture completeness)", () => {
    // The lockstep below is only total if the fixture carries every field —
    // a new HEALTH_FIELDS entry missing from RICH must fail HERE, not silently
    // shrink the equivalence.
    for (const field of [...allHealthFields, ...Object.keys(SCHEDULE_FIELDS)]) {
      expect(RICH.fields, `RICH fixture missing health field '${field}'`).toHaveProperty(field);
    }
  });

  it("stores exactly what the importer stores, for every claimed health field (lockstep)", async () => {
    // Mirror all of RICH's health cells onto the SPARSE site's (all-null) row:
    // it must converge to byte-equality with the row the importer built from
    // the same cells. One coercion diverging fails on that column.
    const db = await seeded([RICH, SPARSE]);
    const healthFields = Object.fromEntries(
      Object.entries(RICH.fields).filter(([k]) => healthColumnFor(k) !== null),
    );
    await mirrorHealthFields(db, "recSPARSE", healthFields);
    const imported = await db
      .selectFrom("site_health")
      .selectAll()
      .where("site_id", "=", "recRICH")
      .executeTakeFirstOrThrow();
    const mirrored = await db
      .selectFrom("site_health")
      .selectAll()
      .where("site_id", "=", "recSPARSE")
      .executeTakeFirstOrThrow();
    expect({ ...mirrored, site_id: "same" }).toEqual({ ...imported, site_id: "same" });
  });

  it("is partial: absent fields stay untouched (updateGitHubSignals' null-lastCommitAt contract)", async () => {
    const db = await seeded([RICH]);
    const before = await db
      .selectFrom("site_health")
      .selectAll()
      .where("site_id", "=", "recRICH")
      .executeTakeFirstOrThrow();
    await mirrorHealthFields(db, "recRICH", { "Smoke OK": "fail" });
    const after = await db
      .selectFrom("site_health")
      .selectAll()
      .where("site_id", "=", "recRICH")
      .executeTakeFirstOrThrow();
    expect(after.smoke_ok).toBe("fail");
    expect({ ...after, smoke_ok: "x" }).toEqual({ ...before, smoke_ok: "x" });
  });

  it("throws on a field no site_health column claims — and writes nothing for it", async () => {
    const db = await seeded([RICH]);
    await expect(mirrorHealthFields(db, "recRICH", { "No Such Column": 1 })).rejects.toThrow(
      "importer claims no site_health column",
    );
  });

  it("an empty FieldSet executes no SQL at all — and reports true (nothing to mirror is not a miss)", async () => {
    const h = await openCapturingDb();
    await expect(mirrorHealthFields(h.db, "recA", {})).resolves.toBe(true);
    await expect(mirrorScheduleFields(h.db, "recA", {}, NOW.toISOString())).resolves.toBe(true);
    expect(h.captured).toHaveLength(0);
  });

  it("reports whether a site_health row matched: true on a known-good site, false on one the hourly sync hasn't imported", async () => {
    const db = await seeded([RICH]);
    // Instrument proof first: the known-good path must return true before the
    // false branch below may be read as a finding (a check that has only ever
    // failed is an untested assertion).
    await expect(mirrorHealthFields(db, "recRICH", { "Smoke OK": "pass" })).resolves.toBe(true);
    // A site with no site_health row: the UPDATE matches 0 rows and the caller
    // must be told, not count it as "mirrored".
    await expect(mirrorHealthFields(db, "recGHOST", { "Smoke OK": "pass" })).resolves.toBe(false);
  });

  it("schedule mirror reports the same matched/missed distinction", async () => {
    const db = await seeded([RICH]);
    await expect(
      mirrorScheduleFields(db, "recRICH", { "Next testing at": "2026-12-01" }, NOW.toISOString()),
    ).resolves.toBe(true);
    await expect(
      mirrorScheduleFields(db, "recGHOST", { "Next testing at": "2026-12-01" }, NOW.toISOString()),
    ).resolves.toBe(false);
  });

  it("schedule lockstep: mirrored next-due dates equal the importer's schedule row", async () => {
    const db = await seeded([RICH, SPARSE]);
    const scheduleFields = Object.fromEntries(
      Object.entries(RICH.fields).filter(([k]) => k in SCHEDULE_FIELDS),
    );
    // seeded stamps computed_at with NOW — pass the same stamp so the whole
    // row (not all-but-one column) must match.
    await mirrorScheduleFields(db, "recSPARSE", scheduleFields, NOW.toISOString());
    const imported = await db
      .selectFrom("site_schedule")
      .selectAll()
      .where("site_id", "=", "recRICH")
      .executeTakeFirstOrThrow();
    const mirrored = await db
      .selectFrom("site_schedule")
      .selectAll()
      .where("site_id", "=", "recSPARSE")
      .executeTakeFirstOrThrow();
    expect({ ...mirrored, site_id: "same" }).toEqual({ ...imported, site_id: "same" });
  });

  it("schedule mirror clears a date to null, stamps computed_at, rejects unclaimed fields", async () => {
    const db = await seeded([RICH]);
    // A stamp DISTINCT from the import's NOW, so a mirror that forgets to
    // write computed_at cannot hide behind the import's identical value.
    const later = "2026-08-25T03:00:00.000Z";
    await mirrorScheduleFields(
      db,
      "recRICH",
      { "Next maintenance at": null, "Next testing at": "2026-12-01" },
      later,
    );
    const row = await db
      .selectFrom("site_schedule")
      .selectAll()
      .where("site_id", "=", "recRICH")
      .executeTakeFirstOrThrow();
    expect(row.next_maintenance_at).toBeNull();
    expect(row.next_testing_at).toBe("2026-12-01");
    expect(row.computed_at).toBe(later);
    await expect(
      mirrorScheduleFields(db, "recRICH", { Nope: "x" }, NOW.toISOString()),
    ).rejects.toThrow("importer claims no site_schedule column");
  });
});

describe("site reads never haul the header-image BLOB", () => {
  // Since the 2026-08-24 backfill, header_image holds multi-MB JPEGs. A
  // selectAll would ship them on every ingest lookup and 44× per fleet list —
  // the SQL itself is the contract, so capture and inspect it.
  it("getSiteBySlug selects the metadata columns but NOT header_image — and misses no other sites column", async () => {
    const h = await openCapturingDb();
    await getSiteBySlug(h.db, "nope");
    const sql = h.captured.map((c) => c.sql).join("\n");
    expect(sql).toContain('"header_image_filename"');
    expect(sql).not.toMatch(/"sites"\."header_image"|[^_"]"header_image"/);
    // Schema lockstep: every sites column except the BLOB must be selected —
    // a new migration column silently missing from SITE_COLUMNS fails here.
    const pragma = await h.client.execute("SELECT name FROM pragma_table_info('sites')");
    for (const row of pragma.rows) {
      const col = String(row.name);
      if (col === "header_image") continue;
      expect(sql, `sites column '${col}' missing from the read layer's select`).toContain(
        `"${col}"`,
      );
    }
  });
});

describe("report LIST reads never haul the rendered_html body", () => {
  // The exact hazard SITE_COLUMNS already guards for sites, on the table where it
  // is currently worse: live, all 16 reports carry a body totalling 1.17 MB, and
  // listAllReports is called by the cockpit root — every operator page load — to
  // do nothing with the column but test it for null.
  it("listAllReports selects the metadata columns but NOT rendered_html — and misses no other reports column", async () => {
    const h = await openCapturingDb();
    await listAllReports(h.db);
    const sql = h.captured.map((c) => c.sql).join("\n");
    expect(sql).not.toMatch(/"reports"\."rendered_html"|select\s+\*/i);
    // Nor the preview header (0068), the other per-report blob.
    expect(sql).not.toContain('"preview_header"');
    // The null-ness is still needed (it drives renderedHtmlAttachment), so it must
    // be computed in SQL rather than by shipping the body.
    expect(sql).toMatch(/rendered_html is not null/i);
    // Schema lockstep, same contract as the sites guard: a new reports column that
    // never reaches REPORT_LIST_COLUMNS fails here rather than going silently
    // missing from the cockpit.
    const pragma = await h.client.execute("SELECT name FROM pragma_table_info('reports')");
    for (const row of pragma.rows) {
      const col = String(row.name);
      if (col === "rendered_html" || col === "preview_header") continue;
      expect(sql, `reports column '${col}' missing from the list read's select`).toContain(
        `"${col}"`,
      );
    }
  });

  it("still reports whether a body exists, in both states", async () => {
    // A guard that only ever saw one state would pass while returning a constant.
    const db = await seeded([RICH]);
    await db
      .insertInto("reports")
      .values({
        id: "recRHTML",
        site_id: RICH.id,
        rendered_html: "<html>body</html>",
      } as never)
      .execute();
    await db
      .insertInto("reports")
      .values({ id: "recNOHTML", site_id: RICH.id, rendered_html: null } as never)
      .execute();

    const byId = new Map((await listAllReports(db)).map((r) => [r.id, r]));
    expect(byId.get("recRHTML")?.renderedHtmlAttachment).not.toBeNull();
    expect(byId.get("recNOHTML")?.renderedHtmlAttachment).toBeNull();
  });
});

describe("mirrorReportPatch (approve/webhook write-through)", () => {
  it("an approve patch is visible on the very next read", async () => {
    const db = await seeded([RICH]);
    await db
      .insertInto("reports")
      .values({
        id: "recRPT9",
        site_id: "recRICH",
        report_id: "R9",
        report_type: "Maintenance",
        period: null,
        period_start: "2026-08-01",
        period_end: null,
        completed_on: null,
        lighthouse_performance: null,
        lighthouse_accessibility: null,
        lighthouse_best_practices: null,
        lighthouse_seo: null,
        ga_users_current: null,
        ga_users_previous: null,
        search_found_page1: null,
        search_position: null,
        last_tested_date: null,
        commentary: null,
        subject_override: null,
        draft_ready: 1,
        approved_to_send: 0,
        approved_at: null,
        approved_by: null,
        send_override: 0,
        override_reason: null,
        override_by: null,
        override_at: null,
        sent_at: null,
        delivery_status: "pending",
        resend_message_id: null,
        checklist: null,
        checklist_auto_evidence: null,
        rendered_html: null,
      })
      .execute();
    await mirrorReportPatch(db, "recRPT9", {
      approved_to_send: 1,
      approved_at: "2026-08-24T12:00:00.000Z",
      approved_by: "op",
    });
    const [row] = await listAllReports(db);
    expect(row!.approvedToSend).toBe(true);
    expect(row!.approvedBy).toBe("op");
  });

  it("an explicit-null search patch clears a stored page-1 result (P1-19 announce reuse)", async () => {
    const db = await seeded([RICH]);
    await db
      .insertInto("reports")
      .values({
        id: "recRPT9",
        site_id: "recRICH",
        report_id: "R9",
        report_type: "Maintenance",
        period: null,
        period_start: "2026-08-01",
        period_end: null,
        completed_on: null,
        lighthouse_performance: null,
        lighthouse_accessibility: null,
        lighthouse_best_practices: null,
        lighthouse_seo: null,
        ga_users_current: null,
        ga_users_previous: null,
        search_found_page1: 1,
        search_position: 3,
        last_tested_date: null,
        commentary: null,
        subject_override: null,
        draft_ready: 1,
        approved_to_send: 0,
        approved_at: null,
        approved_by: null,
        send_override: 0,
        override_reason: null,
        override_by: null,
        override_at: null,
        sent_at: null,
        delivery_status: "pending",
        resend_message_id: null,
        checklist: null,
        checklist_auto_evidence: null,
        rendered_html: null,
      })
      .execute();
    await mirrorReportPatch(db, "recRPT9", { search_found_page1: null, search_position: null });
    const [row] = await listAllReports(db);
    expect(row!.searchFoundPage1).toBeNull();
    expect(row!.searchPosition).toBeNull();
  });

  it("an empty patch is a no-op, not invalid SQL", async () => {
    const db = await seeded([RICH]);
    // Nothing to write is not a miss: there is no row it could have failed to
    // match, so it reports matched rather than sending a strict caller to throw.
    await expect(mirrorReportPatch(db, "recX", {})).resolves.toBe(true);
  });

  it("#647: reports whether the UPDATE matched a row, like mirrorSiteFields", async () => {
    // Before #647 the row count was discarded, so a report row that never
    // reached Turso mirrored "successfully" — the one outcome the freeze calls
    // a bug (`mirrored=missed`) was indistinguishable from a landed write.
    const db = await seeded([RICH]);
    await mirrorReportInsert(db, { id: "recRPT1", fields: { "Report ID": "R1" } });
    await expect(mirrorReportPatch(db, "recRPT1", { draft_ready: 0 })).resolves.toBe(true);
    await expect(mirrorReportPatch(db, "recNEVER", { draft_ready: 0 })).resolves.toBe(false);
  });
  it("carries COMMENTARY, so an edit shows on the next render not the next sync", async () => {
    // #539 Phase 4: the console now edits report commentary, and the page
    // re-renders straight after the write. Without commentary in the patch the
    // operator would save, see the OLD text, and reasonably conclude the save
    // had failed — up to an hour, until the sync caught up.
    const db = await seeded([RICH]);
    await db
      .insertInto("reports")
      .values({
        id: "recRPT_C",
        site_id: "recRICH",
        report_id: "RC",
        report_type: "Maintenance",
        commentary: "before",
        draft_ready: 1,
        approved_to_send: 0,
        send_override: 0,
      })
      .execute();

    await mirrorReportPatch(db, "recRPT_C", { commentary: "after" });

    const row = await db
      .selectFrom("reports")
      .select("commentary")
      .where("id", "=", "recRPT_C")
      .executeTakeFirst();
    expect(row?.commentary).toBe("after");
  });
});

/**
 * #539 Phase 4: `Require Turnstile` (checkbox) and `Accepted Watch Conditions`
 * (multipleSelects) are the two editor fields that CANNOT be written as strings.
 * The mirror's whole risk is coercing them differently from the importer.
 */
describe("mirrorSiteField — the non-text editor columns", () => {
  const storedOf = async (db: Awaited<ReturnType<typeof seeded>>) =>
    (await db
      .selectFrom("sites")
      .select(["require_turnstile", "accepted_watch_conditions"])
      .where("id", "=", "recRICH")
      .executeTakeFirst())!;

  it("stores a checkbox as the importer's 1/0, not a string", async () => {
    const db = await seeded([RICH]);
    await mirrorSiteField(db, "recRICH", "Require Turnstile", false);
    expect((await storedOf(db)).require_turnstile).toBe(0);
    await mirrorSiteField(db, "recRICH", "Require Turnstile", true);
    expect((await storedOf(db)).require_turnstile).toBe(1);
  });

  it("stores a multi-select as the importer's trimmed JSON array", async () => {
    const db = await seeded([RICH]);
    await mirrorSiteField(db, "recRICH", "Accepted Watch Conditions", ["Performance", "  SEO  "]);
    expect((await storedOf(db)).accepted_watch_conditions).toBe(
      JSON.stringify(["Performance", "SEO"]),
    );
    // Cleared to nothing selected → null, matching the importer's `awc.length > 0`.
    await mirrorSiteField(db, "recRICH", "Accepted Watch Conditions", []);
    expect((await storedOf(db)).accepted_watch_conditions).toBeNull();
  });

  it("MATCHES the importer byte-for-byte", async () => {
    // The instrument that matters: mirror a value, then insert a record whose
    // cell holds that same value, and require the stored columns to be
    // identical.
    const mirrored = await seeded([RICH]);
    await mirrorSiteField(mirrored, "recRICH", "Require Turnstile", false);
    await mirrorSiteField(mirrored, "recRICH", "Accepted Watch Conditions", ["SEO", "stale repo"]);

    const imported = await seeded([
      {
        ...RICH,
        fields: {
          ...RICH.fields,
          "Require Turnstile": false,
          "Accepted Watch Conditions": ["SEO", "stale repo"],
        },
      },
    ]);

    expect(await storedOf(mirrored)).toEqual(await storedOf(imported));
  });
});

/**
 * The write half of the report-preview refresh (#539 Phase 4). `rendered_html`
 * is deliberately NOT in `ReportMirrorPatch` — that patch is for request-path
 * writers, and a rendered body is produced by a batch job, not a dashboard POST.
 */
describe("storeChecklistEvidence (#890)", () => {
  const insert = async (
    db: Awaited<ReturnType<typeof seeded>>,
    id: string,
    over: { approved_to_send?: number; sent_at?: string | null; withdrawn_at?: string } = {},
  ) =>
    db
      .insertInto("reports")
      .values({
        id,
        site_id: "recRICH",
        report_id: "EV",
        report_type: "Maintenance",
        draft_ready: 1,
        approved_to_send: 0,
        send_override: 0,
        checklist: JSON.stringify({ deploy: false, cms: false }),
        checklist_auto_evidence: JSON.stringify({
          "Maint: CMS Checked": { result: "unknown", checkedAt: null, note: "Not yet measured" },
        }),
        ...over,
      })
      .execute();
  const EVIDENCE = {
    "Maint: CMS Checked": {
      result: "pass" as const,
      checkedAt: "2026-09-27T13:40:57.214Z",
      note: "Prismic reachable (server-side)",
    },
  };

  it("writes evidence and ticks where the reader reads them back", async () => {
    const db = await seeded([RICH]);
    await insert(db, "recEV1");
    const before = (await getReportById(db, "recEV1"))!;
    const checklist = { ...before.checklist, "Maint: CMS Checked": true };
    expect(await storeChecklistEvidence(db, "recEV1", checklist, EVIDENCE)).toBe(true);
    const after = (await getReportById(db, "recEV1"))!;
    expect(after.autoEvidence).toEqual(EVIDENCE);
    expect(after.checklist).toEqual(checklist);
  });

  it("writes the search columns with the evidence, NULL staying NULL, and leaves them when none are given", async () => {
    const db = await seeded([RICH]);
    await insert(db, "recEV4");
    const before = (await getReportById(db, "recEV4"))!;
    await storeChecklistEvidence(db, "recEV4", before.checklist, EVIDENCE, {
      searchFoundPage1: true,
      searchPosition: 2,
    });
    let after = (await getReportById(db, "recEV4"))!;
    expect([after.searchFoundPage1, after.searchPosition]).toEqual([true, 2]);
    await storeChecklistEvidence(db, "recEV4", before.checklist, EVIDENCE);
    after = (await getReportById(db, "recEV4"))!;
    expect([after.searchFoundPage1, after.searchPosition]).toEqual([true, 2]);
    await storeChecklistEvidence(db, "recEV4", before.checklist, EVIDENCE, {
      searchFoundPage1: null,
      searchPosition: null,
    });
    after = (await getReportById(db, "recEV4"))!;
    expect([after.searchFoundPage1, after.searchPosition]).toEqual([null, null]);
  });

  it("refuses an approved, a sent or a withdrawn row, leaving it as it was", async () => {
    const db = await seeded([RICH]);
    await insert(db, "recEV2", { approved_to_send: 1 });
    await insert(db, "recEV3", { sent_at: "2026-09-20T09:23:00.000Z" });
    await insert(db, "recEVW", { withdrawn_at: "2026-09-19T17:00:00.000Z" });
    for (const id of ["recEV2", "recEV3", "recEVW"]) {
      const before = (await getReportById(db, id))!;
      expect(await storeChecklistEvidence(db, id, before.checklist, EVIDENCE)).toBe(false);
      expect((await getReportById(db, id))!.autoEvidence).toEqual(before.autoEvidence);
    }
    expect(await storeChecklistEvidence(db, "recNOPE", {}, EVIDENCE)).toBe(false);
  });
});

describe("storeLighthouseScores (P1-34)", () => {
  const insert = async (
    db: Awaited<ReturnType<typeof seeded>>,
    id: string,
    over: { approved_to_send?: number; sent_at?: string | null; withdrawn_at?: string } = {},
  ) =>
    db
      .insertInto("reports")
      .values({
        id,
        site_id: "recRICH",
        report_id: "LH",
        report_type: "Maintenance",
        draft_ready: 1,
        approved_to_send: 0,
        send_override: 0,
        lighthouse_performance: 93,
        lighthouse_accessibility: 100,
        lighthouse_best_practices: 78,
        lighthouse_seo: 100,
        ...over,
      })
      .execute();
  const LIVE = { performance: 100, accessibility: 99, bestPractices: 100, seo: 92 };

  it("writes all four scores where the reader reads them back", async () => {
    const db = await seeded([RICH]);
    await insert(db, "recLH1");
    expect(await storeLighthouseScores(db, "recLH1", LIVE)).toBe(true);
    expect((await getReportById(db, "recLH1"))!.lighthouse).toEqual(LIVE);
  });

  it("refuses an approved, a sent or a withdrawn row, leaving it as it was", async () => {
    const db = await seeded([RICH]);
    await insert(db, "recLH2", { approved_to_send: 1 });
    await insert(db, "recLH3", { sent_at: "2026-09-20T09:23:00.000Z" });
    await insert(db, "recLHW", { withdrawn_at: "2026-09-19T17:00:00.000Z" });
    for (const id of ["recLH2", "recLH3", "recLHW"]) {
      expect(await storeLighthouseScores(db, id, LIVE)).toBe(false);
      expect((await getReportById(db, id))!.lighthouse).toEqual({
        performance: 93,
        accessibility: 100,
        bestPractices: 78,
        seo: 100,
      });
    }
    expect(await storeLighthouseScores(db, "recNOPE", LIVE)).toBe(false);
  });
});

describe("storeGaVisits (P1-73)", () => {
  const insert = async (
    db: Awaited<ReturnType<typeof seeded>>,
    id: string,
    over: { approved_to_send?: number; sent_at?: string | null; withdrawn_at?: string } = {},
  ) =>
    db
      .insertInto("reports")
      .values({
        id,
        site_id: "recRICH",
        report_id: "GA",
        report_type: "Maintenance",
        draft_ready: 1,
        approved_to_send: 0,
        send_override: 0,
        ga_users_current: 906,
        ga_users_previous: 898,
        ...over,
      })
      .execute();
  const VISITS = { current: 217, previous: 206 };

  it("writes the pair where the reader reads it back", async () => {
    const db = await seeded([RICH]);
    await insert(db, "recGA1");
    expect(await storeGaVisits(db, "recGA1", VISITS)).toBe(true);
    const row = (await getReportById(db, "recGA1"))!;
    expect([row.gaUsersCurrent, row.gaUsersPrevious]).toEqual([217, 206]);
  });

  it("refuses an approved, a sent or a withdrawn row, leaving it as it was", async () => {
    const db = await seeded([RICH]);
    await insert(db, "recGA2", { approved_to_send: 1 });
    await insert(db, "recGA3", { sent_at: "2026-09-20T09:23:00.000Z" });
    await insert(db, "recGAW", { withdrawn_at: "2026-09-19T17:00:00.000Z" });
    for (const id of ["recGA2", "recGA3", "recGAW"]) {
      expect(await storeGaVisits(db, id, VISITS)).toBe(false);
      const row = (await getReportById(db, id))!;
      expect([row.gaUsersCurrent, row.gaUsersPrevious]).toEqual([906, 898]);
    }
    expect(await storeGaVisits(db, "recNOPE", VISITS)).toBe(false);
  });
});

describe("storeLeadCounts (P1-127)", () => {
  const insert = async (
    db: Awaited<ReturnType<typeof seeded>>,
    id: string,
    over: { approved_to_send?: number; sent_at?: string | null; withdrawn_at?: string } = {},
  ) =>
    db
      .insertInto("reports")
      .values({
        id,
        site_id: "recRICH",
        report_id: "LEADS",
        report_type: "Maintenance",
        draft_ready: 1,
        approved_to_send: 0,
        send_override: 0,
        leads_current: 3,
        leads_previous: 1,
        ...over,
      })
      .execute();
  const LEADS = { current: 7, previous: 4 };

  it("writes the pair where the reader reads it back", async () => {
    const db = await seeded([RICH]);
    await insert(db, "recL1");
    expect(await storeLeadCounts(db, "recL1", LEADS)).toBe(true);
    const row = (await getReportById(db, "recL1"))!;
    expect([row.leadsCurrent, row.leadsPrevious]).toEqual([7, 4]);
  });

  it("refuses an approved, a sent or a withdrawn row, leaving it as it was", async () => {
    const db = await seeded([RICH]);
    await insert(db, "recL2", { approved_to_send: 1 });
    await insert(db, "recL3", { sent_at: "2026-09-20T09:23:00.000Z" });
    await insert(db, "recLW", { withdrawn_at: "2026-09-19T17:00:00.000Z" });
    for (const id of ["recL2", "recL3", "recLW"]) {
      expect(await storeLeadCounts(db, id, LEADS)).toBe(false);
      const row = (await getReportById(db, id))!;
      expect([row.leadsCurrent, row.leadsPrevious]).toEqual([3, 1]);
    }
  });
});

describe("stampReportSent", () => {
  const status = async (current: string, stamped: string | null) => {
    const db = await seeded([RICH]);
    await db
      .insertInto("reports")
      .values({
        id: "recST",
        site_id: "recRICH",
        report_id: "ST",
        report_type: "Maintenance",
        draft_ready: 1,
        approved_to_send: 1,
        send_override: 0,
        resend_message_id: "msg_first",
        delivery_status: current,
      })
      .execute();
    expect(await stampReportSent(db, "recST", "2026-12-26T17:00:00.000Z", stamped)).toBe(true);
    const row = (await getReportById(db, "recST"))!;
    expect(row.sentAt).toBe("2026-12-26T17:00:00.000Z");
    return [row.resendMessageId, row.deliveryStatus];
  };

  it("starts the delivery status again for a new message, so a resend after a bounce can read delivered", async () => {
    expect(await status("bounced", "msg_second")).toEqual(["msg_second", "pending"]);
  });

  it("keeps the webhook's status when the same message is stamped again", async () => {
    expect(await status("bounced", "msg_first")).toEqual(["msg_first", "bounced"]);
    expect(await status("delivered", null)).toEqual(["msg_first", "delivered"]);
  });
});

describe("storeRenderedHtml", () => {
  const insert = async (db: Awaited<ReturnType<typeof seeded>>, id: string) =>
    db
      .insertInto("reports")
      .values({
        id,
        site_id: "recRICH",
        report_id: "RH",
        report_type: "Maintenance",
        draft_ready: 1,
        approved_to_send: 0,
        send_override: 0,
      })
      .execute();

  it("a refresh stores only on the unsent row that still has the due date it rendered with (#2222)", async () => {
    const db = await seeded([RICH]);
    await insert(db, "recRPT_D");
    const store = (html: string, dueOn: string | null) =>
      storeRenderedHtml(db, "recRPT_D", html, null, { dueOn });
    const body = async () => (await getReportPreview(db, "recRPT_D"))?.html;
    const set = (patch: { due_on?: string; sent_at?: string }) =>
      db.updateTable("reports").set(patch).where("id", "=", "recRPT_D").execute();

    expect(await store("undated", null)).toBe(true);
    await set({ due_on: "2026-06-02" });
    expect(await store("stale, no date", null)).toBe(false);
    expect(await store("stale, old date", "2026-06-05")).toBe(false);
    expect(await body()).toBe("undated");
    expect(await store("current", "2026-06-02")).toBe(true);
    await set({ sent_at: "2026-06-02T16:00:00.000Z" });
    expect(await store("after the send", "2026-06-02")).toBe(false);
    expect(await body()).toBe("current");
  });

  it("stores a freshly rendered body where the preview route reads it", async () => {
    const db = await seeded([RICH]);
    await insert(db, "recRPT_H");
    await storeRenderedHtml(db, "recRPT_H", "<html>fresh</html>");
    expect((await getReportHtml(db, "recRPT_H"))?.html).toBe("<html>fresh</html>");
  });

  it("REPLACES a previous body rather than appending or skipping", async () => {
    // A refresh whose whole purpose is showing the newest commentary must
    // overwrite; a when-missing style skip would silently serve the stale one.
    const db = await seeded([RICH]);
    await insert(db, "recRPT_H2");
    await storeRenderedHtml(db, "recRPT_H2", "<html>old</html>");
    await storeRenderedHtml(db, "recRPT_H2", "<html>new</html>");
    expect((await getReportHtml(db, "recRPT_H2"))?.html).toBe("<html>new</html>");
  });

  // 2026-12-16: the header the send attaches, kept beside the body for the
  // dashboard preview.
  it("stores the header beside the body, and the preview read returns both with the site", async () => {
    const db = await seeded([RICH]);
    await insert(db, "recRPT_P");
    await storeRenderedHtml(db, "recRPT_P", "<html>b</html>", {
      bytes: new Uint8Array([7, 7, 7]),
      plateAt: null,
    });
    const p = await getReportPreview(db, "recRPT_P");
    expect(p?.html).toBe("<html>b</html>");
    expect(p?.siteId).toBe("recRICH");
    expect([...(p?.previewHeader ?? [])]).toEqual([7, 7, 7]);
  });

  it("a body stored without a header clears the old one, so no stale image sits beside it", async () => {
    const db = await seeded([RICH]);
    await insert(db, "recRPT_P2");
    await storeRenderedHtml(db, "recRPT_P2", "<html>1</html>", {
      bytes: new Uint8Array([7]),
      plateAt: null,
    });
    await storeRenderedHtml(db, "recRPT_P2", "<html>2</html>");
    expect((await getReportPreview(db, "recRPT_P2"))?.previewHeader).toBeNull();
  });

  it("a header made from a plate the site no longer holds is not stored; the body is (#2407)", async () => {
    const db = await seeded([RICH]);
    await insert(db, "recRPT_P5");
    const plate = (generatedAt: string) =>
      storeHeaderImage(db, "recRICH", {
        bytes: new Uint8Array([1]),
        filename: "h.png",
        contentType: "image/png",
        generatedAt,
      });
    const render = (plateAt: string | null, html: string) =>
      storeRenderedHtml(db, "recRPT_P5", html, { bytes: new Uint8Array([9]), plateAt });
    const P1 = "2026-10-01T00:00:00.000Z";
    const P2 = "2026-10-02T00:00:00.000Z";
    const shown = async () => {
      const p = await getReportPreview(db, "recRPT_P5");
      return [p?.html, p?.previewHeader && [...p.previewHeader]];
    };
    await plate(P1);
    await render(P1, "from P1");
    expect(await shown()).toEqual(["from P1", [9]]);
    await plate(P2);
    await render(P1, "started on P1");
    expect(await shown()).toEqual(["started on P1", null]);
    await render(null, "started with none");
    expect(await shown()).toEqual(["started with none", null]);
    await render(P2, "from P2");
    expect(await shown()).toEqual(["from P2", [9]]);
  });

  it("the preview read is null for a report with no body, and for an unknown id", async () => {
    const db = await seeded([RICH]);
    await insert(db, "recRPT_P3");
    expect(await getReportPreview(db, "recRPT_P3")).toBeNull();
    expect(await getReportPreview(db, "recNOPE")).toBeNull();
  });

  it("a re-mirror of the row keeps the stored header", async () => {
    const db = await seeded([RICH]);
    await insert(db, "recRPT_P4");
    await storeRenderedHtml(db, "recRPT_P4", "<html>b</html>", {
      bytes: new Uint8Array([5]),
      plateAt: null,
    });
    await mirrorReportInsert(db, { id: "recRPT_P4", fields: { "Report ID": "RH" } });
    expect([...((await getReportPreview(db, "recRPT_P4"))?.previewHeader ?? [])]).toEqual([5]);
  });
});

describe("getReportById stays body-free (2026-12-16)", () => {
  it("selects neither the body nor the preview header, and still knows whether a body exists", async () => {
    const h = await openCapturingDb();
    await getReportById(h.db, "recX");
    const sql = h.captured.map((c) => c.sql).join("\n");
    expect(sql).not.toMatch(/"rendered_html"|"preview_header"|select\s+\*/i);
    expect(sql).toMatch(/rendered_html is not null/i);
  });
});
