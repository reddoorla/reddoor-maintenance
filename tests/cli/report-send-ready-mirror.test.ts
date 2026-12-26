/**
 * #647: the send batch's sent-stamp mirror (`report --send-ready`) hands
 * `stampReportSent`'s row count to `mirrorWrite`, so a stamp for a report row
 * Turso never held is `missed` rather than a green no-op. `mirrorWrite`'s own
 * behaviour on a `false` result is proven in `tests/db/mirror-write.test.ts`;
 * this suite pins only the WIRING — that the closure the CLI builds actually
 * surfaces the count.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import {
  mirrorHealthFields,
  mirrorReportInsert,
  mirrorSiteInsert,
} from "../../src/db/fleet-state.js";
import { storeHeaderImage } from "../../src/db/header-images.js";
import type { OrchestrateOptions } from "../../src/reports/send/orchestrate.js";

let captured: OrchestrateOptions | null = null;
vi.mock("../../src/reports/send/orchestrate.js", () => ({
  sendApprovedReports: vi.fn(async (opts: OrchestrateOptions) => {
    captured = opts;
    return { output: "", code: 0 };
  }),
}));
vi.mock("../../src/db/site-mirror.js", () => ({
  makeSiteMirror: async () => ({
    health: async () => {},
    site: async () => {},
  }),
}));
// The closure opens its own connection; point it at one shared in-memory db.
vi.mock("../../src/db/client.js", async (orig) => {
  const real = await orig<typeof import("../../src/db/client.js")>();
  return { ...real, readDbConfig: () => ({ url: ":memory:" }), openDb: vi.fn() };
});
// Record what the CLI's `run` closure RESOLVES to, before mirrorWrite judges it.
const results: unknown[] = [];
vi.mock("../../src/db/mirror-write.js", async (orig) => {
  const real = await orig<typeof import("../../src/db/mirror-write.js")>();
  return {
    ...real,
    mirrorWrite: vi.fn(async (_label: string, run: () => Promise<unknown>) => {
      results.push(await run());
    }),
  };
});
import { openDb } from "../../src/db/client.js";
const { openDb: realOpenDb } =
  await vi.importActual<typeof import("../../src/db/client.js")>("../../src/db/client.js");
import { runReportCommand } from "../../src/cli/commands/report.js";

let tmp: string;
beforeEach(() => {
  captured = null;
  results.length = 0;
  tmp = mkdtempSync(join(tmpdir(), "send-ready-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("report --send-ready: the sent-stamp mirror surfaces the row count", () => {
  it("resolves true for a row Turso holds and false for one it never did", async () => {
    const db = await realOpenDb({ url: ":memory:" });
    vi.mocked(openDb).mockResolvedValue(db);
    await mirrorReportInsert(db, { id: "recHELD", fields: { "Report ID": "R1" } });

    await runReportCommand(undefined, { sendReady: true });
    expect(captured?.reportSentMirror).toBeTypeOf("function");

    const at = new Date("2026-09-15T00:00:00Z");
    await captured!.reportSentMirror("recHELD", at, "msg_1", new Uint8Array([6, 6]));
    await captured!.reportSentMirror("recGHOST", at, null, null);
    expect(results).toEqual([true, false]);

    const stamped = await db
      .selectFrom("reports")
      .select(["sent_at", "resend_message_id", "preview_header"])
      .where("id", "=", "recHELD")
      .executeTakeFirst();
    expect(stamped).toMatchObject({
      sent_at: "2026-09-15T00:00:00.000Z",
      resend_message_id: "msg_1",
    });
    // The header the email carried is the one its preview keeps (#2407).
    expect([...new Uint8Array(stamped!.preview_header!)]).toEqual([6, 6]);
  });

  it("the 409 replay keeps the original message id and its delivery status", async () => {
    const db = await realOpenDb({ url: ":memory:" });
    vi.mocked(openDb).mockResolvedValue(db);
    await mirrorReportInsert(db, {
      id: "recLANDED",
      fields: {
        "Report ID": "R2",
        "Delivery status": "delivered",
        "Resend message ID": "msg_original",
      },
    });

    await runReportCommand(undefined, { sendReady: true });
    await captured!.reportSentMirror("recLANDED", new Date("2026-09-16T00:00:00Z"), null, null);

    const row = await db
      .selectFrom("reports")
      .select(["sent_at", "resend_message_id", "delivery_status"])
      .where("id", "=", "recLANDED")
      .executeTakeFirst();
    expect(row).toEqual({
      sent_at: "2026-09-16T00:00:00.000Z",
      resend_message_id: "msg_original",
      delivery_status: "delivered",
    });
  });
});

describe("report --send-ready: a report sent again", () => {
  it("starts the delivery status again, so the first send's bounce does not stand", async () => {
    const db = await realOpenDb({ url: ":memory:" });
    vi.mocked(openDb).mockResolvedValue(db);
    await mirrorReportInsert(db, {
      id: "recRESENT",
      fields: {
        "Report ID": "R5",
        "Delivery status": "bounced",
        "Resend message ID": "msg_first",
      },
    });

    await runReportCommand(undefined, { sendReady: true });
    await captured!.reportSentMirror(
      "recRESENT",
      new Date("2026-09-16T00:00:00Z"),
      "msg_second",
      null,
    );

    const row = await db
      .selectFrom("reports")
      .select(["resend_message_id", "delivery_status"])
      .where("id", "=", "recRESENT")
      .executeTakeFirst();
    expect(row).toEqual({ resend_message_id: "msg_second", delivery_status: "pending" });
  });
});

describe("report --send-ready: the claim before Resend is the real conditioned write (#1262)", () => {
  it("claims a sendable row and refuses one unapproved since the queue was read", async () => {
    const db = await realOpenDb({ url: ":memory:" });
    vi.spyOn(db, "destroy").mockResolvedValue(undefined);
    vi.mocked(openDb).mockResolvedValue(db);
    await mirrorReportInsert(db, {
      id: "recSENDABLE",
      fields: {
        "Report ID": "R3",
        "Draft ready": true,
        "Approved to send": true,
        "Approved At": "2026-10-08T15:11:12.000Z",
      },
    });
    await mirrorReportInsert(db, {
      id: "recUNAPPROVED",
      fields: { "Report ID": "R4", "Draft ready": true, "Approved to send": false },
    });

    await runReportCommand(undefined, { sendReady: true });
    const at = new Date("2026-10-09T16:07:03Z");
    expect(await captured!.claimForSend("recSENDABLE", "2026-10-08T15:11:12.000Z", at)).toBe(true);
    expect(await captured!.claimForSend("recUNAPPROVED", null, at)).toBe(false);
    await captured!.releaseSendClaim("recUNAPPROVED");

    const rows = await db
      .selectFrom("reports")
      .select(["id", "send_started_at"])
      .where("id", "in", ["recSENDABLE", "recUNAPPROVED"])
      .orderBy("id")
      .execute();
    expect(rows).toEqual([
      { id: "recSENDABLE", send_started_at: "2026-10-09T16:07:03.000Z" },
      { id: "recUNAPPROVED", send_started_at: null },
    ]);
  });
});

describe("report --send-ready: a clean due Maintenance report is approved over Turso (R19)", () => {
  const seed = async (db: Awaited<ReturnType<typeof realOpenDb>>, note: string | null) => {
    await mirrorSiteInsert(
      db,
      {
        id: "recSITE",
        fields: {
          Name: "Acme Co",
          Status: "maintained",
          url: "https://acme.example.com",
          "point of contact": "owner@acme.example.com",
          "maintenence freq": "Quarterly",
        },
      },
      "2026-05-01T00:00:00.000Z",
    );
    await db
      .updateTable("site_health")
      .set({ p_score: 90, r_score: 100, bp_score: 100, seo_score: 100 })
      .where("site_id", "=", "recSITE")
      .execute();
    const row = {
      site_id: "recSITE",
      report_type: "Maintenance",
      draft_ready: 1,
      send_override: 0,
    };
    await db
      .insertInto("reports")
      .values([
        {
          ...row,
          id: "recOLD",
          report_id: "R0",
          approved_to_send: 1,
          sent_at: "2026-10-07T16:07:00.000Z",
        },
        {
          ...row,
          id: "recDUE",
          report_id: "R1",
          approved_to_send: 0,
          due_on: "2027-01-07",
          ga_users_current: 420,
          ga_users_previous: 400,
          commentary: note,
          // The refresh keeps the draft's Google answer: the send step cannot ask again.
          checklist_auto_evidence: JSON.stringify({
            "Maint: Google Indexed": {
              result: "pass",
              checkedAt: "2026-12-31T07:07:00Z",
              note: "",
            },
          }),
        },
      ])
      .execute();
  };
  const approved = async (db: Awaited<ReturnType<typeof realOpenDb>>) =>
    (
      await db
        .selectFrom("reports")
        .select("approved_to_send")
        .where("id", "=", "recDUE")
        .executeTakeFirstOrThrow()
    ).approved_to_send;

  it("refreshes, approves and queues a clean one", async () => {
    // A file, not ":memory:": the refresh stores in a transaction, and libsql gives an
    // in-memory database a new, empty connection after one.
    const db = await realOpenDb({ url: `file:${join(tmp, "fleet.db")}` });
    vi.spyOn(db, "destroy").mockResolvedValue(undefined);
    vi.mocked(openDb).mockResolvedValue(db);
    await seed(db, null);
    const fresh = new Date().toISOString();
    await mirrorHealthFields(db, "recSITE", {
      "Deploy status": "ready",
      "Deploy checked at": fresh,
      "Function health": "pass",
      "Function health checked at": fresh,
      "CMS Reachable": "pass",
      "Domain checked at": fresh,
      "Cert days remaining": 80,
      "Security Vulns Critical": 0,
      "Security Vulns High": 0,
      "Last security audit at": fresh,
      "Uptime Reachable": "pass",
      "Browser checked at": fresh,
    });
    const plate = await sharp({
      create: { width: 1200, height: 900, channels: 3, background: "#888888" },
    })
      .png()
      .toBuffer();
    await storeHeaderImage(db, "recSITE", {
      bytes: new Uint8Array(plate),
      filename: "h.png",
      contentType: "image/png",
      generatedAt: null,
    });
    await runReportCommand(undefined, { sendReady: true });
    const result = await captured!.approveUnattended!(new Date("2027-01-07T16:07:00Z"));
    expect(result).toEqual({
      lines: ["• clean on its due date, sending without a click: R1"],
      failed: false,
    });
    expect((await captured!.sendable()).map((r) => r.id)).toEqual(["recDUE"]);
  });

  it("decides from the store: a note waits, and a site with no header plate waits", async () => {
    for (const [note, why] of [
      ["a note", "has a note"],
      [null, "no-header"],
    ] as const) {
      const db = await realOpenDb({ url: ":memory:" });
      vi.spyOn(db, "destroy").mockResolvedValue(undefined);
      vi.mocked(openDb).mockResolvedValue(db);
      await seed(db, note);
      await runReportCommand(undefined, { sendReady: true });
      const result = await captured!.approveUnattended!(new Date("2027-01-07T16:07:00Z"));
      expect(result.lines).toEqual([expect.stringContaining(why)]);
      expect(await approved(db)).toBe(0);
    }
  });
});
