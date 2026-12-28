import { describe, it, expect, vi, afterEach } from "vitest";
import {
  buildPocNotification,
  buildAutoresponder,
  notifySubmission,
  makeNotify,
  resolveRecipients,
  formsFromAddress,
  isVerifiedSenderAddress,
} from "../../src/forms/notify.js";
import type { NotifyRouting } from "../../src/fleet/site-row.js";
import { openDb } from "../../src/db/client.js";
import { getSiteBySlug, mirrorSiteInsert } from "../../src/db/fleet-state.js";
import { makeWebsiteRow } from "../_helpers/website-row.js";
import { makeSubmissionRow } from "../_helpers/submission-row.js";

describe("buildPocNotification", () => {
  it("addresses the POC, sets Reply-To to the submitter, names the site in From", () => {
    const site = makeWebsiteRow({ name: "Acme Co", pointOfContact: "owner@acme.com" });
    const sub = makeSubmissionRow({ email: "lead@x.com", formType: "inquiry" });
    const input = buildPocNotification(site, sub)!;
    expect(input.to).toEqual(["owner@acme.com"]);
    expect(input.replyTo).toBe("lead@x.com");
    expect(input.from).toContain("Acme Co Forms <forms@reddoorla.com>");
    expect(input.subject).toBe("New inquiry from Acme Co");
  });

  it("falls back to reportRecipientsTo, and returns null with no contact", () => {
    const withCc = makeWebsiteRow({ pointOfContact: null, reportRecipientsTo: "to@acme.com" });
    expect(buildPocNotification(withCc, makeSubmissionRow())!.to).toEqual(["to@acme.com"]);
    const none = makeWebsiteRow({ pointOfContact: null, reportRecipientsTo: null });
    expect(buildPocNotification(none, makeSubmissionRow())).toBeNull();
  });

  it("renders extraFields (the artwork an inquiry is about) into the email, dropping empty values", () => {
    const site = makeWebsiteRow({ pointOfContact: "owner@acme.com" });
    const sub = makeSubmissionRow({
      formType: "inquiry",
      email: "lead@x.com",
      extraFields: JSON.stringify({
        piece: "Untitled (2025)",
        artist: "Jane Doe",
        appointment_date: "", // empty → dropped
      }),
    });
    const input = buildPocNotification(site, sub)!;
    expect(input.html).toContain("Piece");
    expect(input.html).toContain("Untitled (2025)");
    expect(input.html).toContain("Artist");
    expect(input.html).toContain("Jane Doe");
    expect(input.html).not.toContain("Appointment date");
  });

  it("never renders reserved underscore keys into the table", () => {
    const site = makeWebsiteRow({ pointOfContact: "owner@acme.com" });
    const sub = makeSubmissionRow({
      formType: "rsvp",
      email: "guest@x.com",
      extraFields: JSON.stringify({
        event: "Euphorbia",
        _reply: { subject: "You're on the list for Euphorbia" },
      }),
    });
    const input = buildPocNotification(site, sub)!;
    expect(input.html).toContain("Euphorbia");
    expect(input.html).not.toContain("Reply");
    expect(input.html).not.toContain("You&#39;re on the list");
  });

  it("leaves composedMessage and visitorText out of a site-composed row's table", () => {
    const site = makeWebsiteRow({ pointOfContact: "owner@acme.com" });
    const sub = makeSubmissionRow({
      formType: "inquiry",
      email: "lead@x.com",
      message: "Site template text",
      extraFields: JSON.stringify({
        piece: "Untitled (2025)",
        composedMessage: true,
        visitorText: "a pitch the visitor typed",
      }),
    });
    const input = buildPocNotification(site, sub)!;
    expect(input.html).toContain("Untitled (2025)");
    expect(input.html).not.toContain("ComposedMessage");
    expect(input.html).not.toContain("VisitorText");
    expect(input.html).not.toContain("a pitch the visitor typed");
  });

  it("renders composedMessage and visitorText as ordinary fields unless the flag is exactly true", () => {
    const site = makeWebsiteRow({ pointOfContact: "owner@acme.com" });
    const sub = makeSubmissionRow({
      formType: "inquiry",
      email: "lead@x.com",
      extraFields: JSON.stringify({
        composedMessage: "true",
        visitorText: "a pitch the visitor typed",
      }),
    });
    const input = buildPocNotification(site, sub)!;
    expect(input.html).toContain("ComposedMessage");
    expect(input.html).toContain("VisitorText");
    expect(input.html).toContain("a pitch the visitor typed");
  });

  it("escapes HTML in extraFields and tolerates malformed JSON without throwing", () => {
    const site = makeWebsiteRow({ pointOfContact: "owner@acme.com" });
    const evil = buildPocNotification(
      site,
      makeSubmissionRow({ extraFields: JSON.stringify({ note: "<img src=x onerror=alert(1)>" }) }),
    )!;
    expect(evil.html).toContain("&lt;img src=x");
    expect(evil.html).not.toContain("<img src=x");
    const bad = buildPocNotification(site, makeSubmissionRow({ extraFields: "{not json" }))!;
    expect(bad.html).toContain("New contact submission"); // malformed JSON → still renders, no extra rows
  });

  it("escapes HTML in the body and strips quotes/newlines from the From display name", () => {
    const site = makeWebsiteRow({ name: 'Acme "Co"\r\n<x>', pointOfContact: "owner@acme.com" });
    const input = buildPocNotification(
      site,
      makeSubmissionRow({ message: "<script>alert(1)</script>" }),
    )!;
    expect(input.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(input.html).not.toContain("<script>");
    expect(input.from).not.toContain('"');
    expect(input.from).not.toMatch(/[\r\n]/);
  });
});

describe("buildAutoresponder", () => {
  it("uses per-site copy when present and replies to the POC", () => {
    const site = makeWebsiteRow({
      name: "Acme",
      pointOfContact: "owner@acme.com",
      copyIntro: "Hi from Acme!",
    });
    const input = buildAutoresponder(site, makeSubmissionRow({ email: "lead@x.com" }))!;
    expect(input.to).toEqual(["lead@x.com"]);
    expect(input.replyTo).toBe("owner@acme.com");
    expect(input.html).toContain("Hi from Acme!");
  });

  it("returns null when the submitter has no email", () => {
    expect(buildAutoresponder(makeWebsiteRow(), makeSubmissionRow({ email: "" }))).toBeNull();
  });

  it("prefers the envelope's subject, body and signature", () => {
    const site = makeWebsiteRow({
      name: "Gallery Sonder",
      url: "https://gallerysonder.com",
      pointOfContact: "info@gallerysonder.com",
      copyIntro: "generic intro",
      copyFooter: "generic footer",
    });
    const sub = makeSubmissionRow({
      formType: "rsvp",
      email: "guest@example.com",
      extraFields: JSON.stringify({
        event: "Euphorbia",
        _reply: {
          subject: "You are on the list for Euphorbia",
          body: [
            { type: "paragraph", text: "Thanks for RSVPing." },
            { type: "paragraph", text: "Doors at 6." },
          ],
          signature: "Gallery Sonder, Corona del Mar",
        },
      }),
    });
    const input = buildAutoresponder(site, sub)!;
    expect(input.subject).toBe("You are on the list for Euphorbia");
    expect(input.html).toContain("<p>Thanks for RSVPing.</p>");
    expect(input.html).toContain("<p>Doors at 6.</p>");
    expect(input.html).toContain("Gallery Sonder, Corona del Mar");
    expect(input.html).not.toContain("generic intro");
    expect(input.html).not.toContain("generic footer");
  });

  it("names the event in the subject when only the event is known", () => {
    const site = makeWebsiteRow({ url: "https://gallerysonder.com", pointOfContact: "info@x.com" });
    const sub = makeSubmissionRow({
      formType: "rsvp",
      email: "guest@example.com",
      extraFields: JSON.stringify({ event: "Euphorbia" }),
    });
    expect(buildAutoresponder(site, sub)!.subject).toBe("You're on the list for Euphorbia");
  });

  it("keeps today's subject and body when there is no envelope and no event", () => {
    const site = makeWebsiteRow({
      name: "Acme Co",
      pointOfContact: "owner@acme.com",
      copyIntro: "generic intro",
      copyContact: "generic contact",
      copyFooter: "generic footer",
    });
    const input = buildAutoresponder(site, makeSubmissionRow({ email: "lead@x.com" }))!;
    expect(input.subject).toBe("We got your message");
    expect(input.html).toContain("generic intro");
    expect(input.html).toContain("generic contact");
    expect(input.html).toContain("generic footer");
  });

  it("escapes envelope copy", () => {
    const site = makeWebsiteRow({ pointOfContact: "owner@acme.com" });
    const sub = makeSubmissionRow({
      email: "lead@x.com",
      extraFields: JSON.stringify({
        _reply: { body: [{ type: "paragraph", text: "<img src=x onerror=alert(1)>" }] },
      }),
    });
    const input = buildAutoresponder(site, sub)!;
    expect(input.html).toContain("&lt;img");
    expect(input.html).not.toContain("<img src=x");
  });

  it("attaches an .ics and links Google Calendar when the envelope carries an event", () => {
    const site = makeWebsiteRow({
      url: "https://gallerysonder.com",
      pointOfContact: "info@gallerysonder.com",
    });
    const sub = makeSubmissionRow({
      formType: "rsvp",
      email: "guest@example.com",
      extraFields: JSON.stringify({
        event: "Euphorbia",
        _reply: {
          body: [{ type: "paragraph", text: "Thanks for RSVPing." }],
          calendar: {
            title: "Euphorbia — Opening Reception",
            start: "2026-09-12T18:00:00-07:00",
            end: "2026-09-12T21:00:00-07:00",
            location: "3435 E Coast Highway, Corona del Mar, CA 92625",
          },
        },
      }),
    });
    const input = buildAutoresponder(site, sub)!;
    expect(input.html).toContain("https://calendar.google.com/calendar/render");
    const att = input.attachments![0]!;
    expect(att.filename).toBe("event.ics");
    expect(att.contentType).toBe("text/calendar");
    expect(Buffer.from(att.content, "base64").toString("utf8")).toContain("BEGIN:VEVENT");
  });

  it("attaches nothing when the envelope has no calendar", () => {
    const site = makeWebsiteRow({ url: "https://gallerysonder.com", pointOfContact: "info@x.com" });
    const sub = makeSubmissionRow({
      email: "guest@example.com",
      extraFields: JSON.stringify({ _reply: { subject: "hi" } }),
    });
    expect(buildAutoresponder(site, sub)!.attachments).toBeUndefined();
  });

  it("renders formatted body copy — bold, links and lists — into the email", () => {
    const site = makeWebsiteRow({ url: "https://gallerysonder.com", pointOfContact: "info@x.com" });
    const sub = makeSubmissionRow({
      formType: "rsvp",
      email: "guest@example.com",
      extraFields: JSON.stringify({
        _reply: {
          body: [
            {
              type: "paragraph",
              text: "Doors at 6. See the show first.",
              spans: [
                { start: 0, end: 11, type: "strong" },
                { start: 12, end: 24, type: "link", url: "https://gallerysonder.com/exhibitions" },
              ],
            },
            { type: "list-item", text: "Free parking on Marguerite" },
            { type: "list-item", text: "Bring a friend" },
          ],
        },
      }),
    });
    const html = buildAutoresponder(site, sub)!.html;
    expect(html).toContain("<strong>Doors at 6.</strong>");
    expect(html).toContain('<a href="https://gallerysonder.com/exhibitions">See the show</a>');
    expect(html).toContain("<ul><li>Free parking on Marguerite</li><li>Bring a friend</li></ul>");
  });

  it("still suppresses for spam and same-domain backscatter, envelope or not", () => {
    const site = makeWebsiteRow({ url: "https://acme.com", pointOfContact: "owner@acme.com" });
    const envelope = JSON.stringify({ _reply: { subject: "hi" } });
    expect(
      buildAutoresponder(
        site,
        makeSubmissionRow({ email: "a@b.com", status: "spam", extraFields: envelope }),
      ),
    ).toBeNull();
    expect(
      buildAutoresponder(
        site,
        makeSubmissionRow({ email: "info@acme.com", extraFields: envelope }),
      ),
    ).toBeNull();
  });
});

describe("spam suppression", () => {
  it("returns null from BOTH builders for an auto-spam submission", () => {
    const site = makeWebsiteRow({ pointOfContact: "owner@acme.com" });
    const sub = makeSubmissionRow({ email: "lead@x.com", status: "spam_auto" });
    expect(buildPocNotification(site, sub)).toBeNull();
    expect(buildAutoresponder(site, sub)).toBeNull();
  });

  it("also suppresses BOTH builders for operator-marked spam", () => {
    const site = makeWebsiteRow({ pointOfContact: "owner@acme.com" });
    const sub = makeSubmissionRow({ email: "lead@x.com", status: "spam" });
    expect(buildPocNotification(site, sub)).toBeNull();
    expect(buildAutoresponder(site, sub)).toBeNull();
  });
});

describe("same-domain spoof suppression", () => {
  // Bots spoof the site's own address as the submitter email; the autoresponder
  // then backscatters "We got your message" into the client's inbox (MSOT,
  // 2026-08-08). The POC notification must still send — only the autoresponder
  // is suppressed.
  it("suppresses the autoresponder when the submitter email is on the site's own domain", () => {
    const site = makeWebsiteRow({
      url: "https://acme.example.com",
      pointOfContact: "owner@acme.example.com",
    });
    const sub = makeSubmissionRow({ email: "info@acme.example.com" });
    expect(buildAutoresponder(site, sub)).toBeNull();
    expect(buildPocNotification(site, sub)).not.toBeNull();
  });

  it("matches subdomains of the site host, either direction", () => {
    const site = makeWebsiteRow({ url: "https://acme.example.com" });
    expect(
      buildAutoresponder(site, makeSubmissionRow({ email: "bob@mail.acme.example.com" })),
    ).toBeNull();
    const wwwSite = makeWebsiteRow({ url: "https://www.acme.com" });
    expect(buildAutoresponder(wwwSite, makeSubmissionRow({ email: "info@acme.com" }))).toBeNull();
  });

  it("is case-insensitive", () => {
    const site = makeWebsiteRow({ url: "https://acme.example.com" });
    expect(
      buildAutoresponder(site, makeSubmissionRow({ email: "Info@ACME.Example.COM" })),
    ).toBeNull();
  });

  it("still autoresponds to genuine outside leads", () => {
    const site = makeWebsiteRow({ url: "https://acme.example.com" });
    expect(buildAutoresponder(site, makeSubmissionRow({ email: "lead@gmail.com" }))).toMatchObject({
      to: ["lead@gmail.com"],
      subject: "We got your message",
    });
  });

  it("does not match a lookalike domain that merely ends with the site host", () => {
    const site = makeWebsiteRow({ url: "https://acme.example.com" });
    expect(
      buildAutoresponder(site, makeSubmissionRow({ email: "x@notacme.example.com.evil.net" })),
    ).toMatchObject({ to: ["x@notacme.example.com.evil.net"], subject: "We got your message" });
    const apex = makeWebsiteRow({ url: "https://solutionsoftx.com" });
    expect(
      buildAutoresponder(apex, makeSubmissionRow({ email: "x@medicalsolutionsoftx.com" })),
    ).toMatchObject({ to: ["x@medicalsolutionsoftx.com"], subject: "We got your message" });
  });

  it("fails open when the site url is empty or unparseable", () => {
    const empty = makeWebsiteRow({ url: "" });
    expect(
      buildAutoresponder(empty, makeSubmissionRow({ email: "info@acme.example.com" })),
    ).toMatchObject({ to: ["info@acme.example.com"], subject: "We got your message" });
    const junk = makeWebsiteRow({ url: "not a url" });
    expect(
      buildAutoresponder(junk, makeSubmissionRow({ email: "info@acme.example.com" })),
    ).toMatchObject({ to: ["info@acme.example.com"], subject: "We got your message" });
  });
});

describe("notifySubmission", () => {
  it("returns sent + message id and also fires the autoresponder", async () => {
    const send = vi.fn().mockResolvedValue({ messageId: "msg_1" });
    const site = makeWebsiteRow({ pointOfContact: "owner@acme.com" });
    const out = await notifySubmission({ send }, site, makeSubmissionRow({ email: "l@x.com" }));
    expect(out).toEqual({ status: "sent", messageId: "msg_1" });
    expect(send).toHaveBeenCalledTimes(2); // POC + autoresponder
  });

  it("returns failed when the POC send throws, without throwing", async () => {
    const send = vi.fn().mockRejectedValue(new Error("resend down"));
    const site = makeWebsiteRow({ pointOfContact: "owner@acme.com" });
    const out = await notifySubmission({ send }, site, makeSubmissionRow({ email: "l@x.com" }));
    expect(out.status).toBe("failed");
  });

  it("returns failed when the site has nobody to email: nobody was told (#1626)", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const send = vi.fn().mockResolvedValue({ messageId: "x" });
    const site = makeWebsiteRow({ pointOfContact: null, reportRecipientsTo: null });
    const out = await notifySubmission({ send }, site, makeSubmissionRow({ email: "l@x.com" }));
    expect(out).toEqual({ status: "failed", messageId: null });
    expect(send).toHaveBeenCalledTimes(1); // autoresponder only
    expect(log.mock.calls.flat().join(" ")).toMatch(/Acme Co has no recipient/);
    log.mockRestore();
  });

  it.each(["spam", "spam_auto"] as const)("returns skipped for a %s row", async (status) => {
    const send = vi.fn();
    for (const pointOfContact of ["owner@acme.com", null]) {
      const out = await notifySubmission(
        { send },
        makeWebsiteRow({ pointOfContact }),
        makeSubmissionRow({ email: "l@x.com", status }),
      );
      expect(out).toEqual({ status: "skipped", messageId: null });
    }
    expect(send).not.toHaveBeenCalled();
  });
});

describe("buildPocNotification — status-aware recipient", () => {
  afterEach(() => {
    delete process.env.OPERATOR_EMAIL;
  });

  const sub = makeSubmissionRow({ formType: "contact", name: "A", email: "lead@x.co" });

  it("routes a non-maintenance (launch period) site to the operator fallback", () => {
    const out = buildPocNotification(makeWebsiteRow({ status: "launching" }), sub);
    expect(out?.to).toEqual(["tucker@reddoorla.com"]);
  });

  it("routes a null-status site to the operator fallback", () => {
    const out = buildPocNotification(
      makeWebsiteRow({ name: "X", status: null }),
      makeSubmissionRow({ formType: "contact", email: "lead@x.co" }),
    );
    expect(out?.to).toEqual(["tucker@reddoorla.com"]);
  });

  it("honors OPERATOR_EMAIL for a non-maintenance site", () => {
    process.env.OPERATOR_EMAIL = "ops@reddoorla.com";
    const out = buildPocNotification(makeWebsiteRow({ status: "hosted-only" }), sub);
    expect(out?.to).toEqual(["ops@reddoorla.com"]);
  });

  it("routes a maintenance site to its POC", () => {
    const out = buildPocNotification(
      makeWebsiteRow({ status: "maintained", pointOfContact: "client@site.com" }),
      sub,
    );
    expect(out?.to).toEqual(["client@site.com"]);
  });

  it("skips (null) a maintenance site with no POC", () => {
    const out = buildPocNotification(
      makeWebsiteRow({ status: "maintained", pointOfContact: null, reportRecipientsTo: null }),
      sub,
    );
    expect(out).toBeNull();
  });
});

describe("makeNotify", () => {
  it("marks the notification failed without sending when the Resend client is unavailable", async () => {
    const notify = makeNotify(null);
    const out = await notify(
      makeWebsiteRow({ pointOfContact: "owner@acme.com" }),
      makeSubmissionRow({ email: "l@x.com" }),
    );
    expect(out).toEqual({ status: "failed", messageId: null });
  });

  it("delegates to notifySubmission when a send fn is provided", async () => {
    const send = vi.fn().mockResolvedValue({ messageId: "msg_9" });
    const notify = makeNotify(send);
    const out = await notify(
      makeWebsiteRow({ pointOfContact: "owner@acme.com" }),
      makeSubmissionRow({ email: "l@x.com" }),
    );
    expect(out).toEqual({ status: "sent", messageId: "msg_9" });
    expect(send).toHaveBeenCalled();
  });
});

describe("resolveRecipients — field-based routing", () => {
  afterEach(() => {
    delete process.env.OPERATOR_EMAIL;
  });

  const routing: NotifyRouting = {
    field: "interest",
    routes: {
      Leasing: "lease@erp.com",
      "Investor Relations": "invest@erp.com",
      Both: ["a@erp.com", "b@erp.com"],
    },
    default: "fallback@erp.com",
    cc: ["tucker@reddoorla.com"],
  };
  const routed = (over: Partial<Parameters<typeof makeWebsiteRow>[0]> = {}) =>
    makeWebsiteRow({ status: "maintained", notifyRouting: routing, ...over });
  const withInterest = (interest: string) =>
    makeSubmissionRow({
      formType: "contact",
      email: "lead@x.co",
      extraFields: JSON.stringify({ interest }),
    });

  it("routes by the interest field value and applies CC", () => {
    expect(resolveRecipients(routed(), withInterest("Leasing"))).toEqual({
      to: ["lease@erp.com"],
      cc: ["tucker@reddoorla.com"],
    });
  });

  it("uses the default recipient when the value matches no route", () => {
    expect(resolveRecipients(routed(), withInterest("Nope"))).toEqual({
      to: ["fallback@erp.com"],
      cc: ["tucker@reddoorla.com"],
    });
  });

  it("supports an array route (multiple recipients)", () => {
    expect(resolveRecipients(routed(), withInterest("Both"))).toEqual({
      to: ["a@erp.com", "b@erp.com"],
      cc: ["tucker@reddoorla.com"],
    });
  });

  it("ignores routing for a pre-launch site (operator only, no CC)", () => {
    expect(resolveRecipients(routed({ status: "launching" }), withInterest("Leasing"))).toEqual({
      to: ["tucker@reddoorla.com"],
      cc: [],
    });
  });

  it("falls through to the POC when routing yields nothing and no default is set", () => {
    const noDefault: NotifyRouting = { field: "interest", routes: { Leasing: "lease@erp.com" } };
    const out = resolveRecipients(
      makeWebsiteRow({
        status: "maintained",
        notifyRouting: noDefault,
        pointOfContact: "poc@erp.com",
      }),
      withInterest("Unknown"),
    );
    expect(out).toEqual({ to: ["poc@erp.com"], cc: [] });
  });

  it("keeps single-POC behavior when no routing is configured", () => {
    expect(
      resolveRecipients(
        makeWebsiteRow({ status: "maintained", pointOfContact: "poc@erp.com" }),
        makeSubmissionRow({ extraFields: null }),
      ),
    ).toEqual({ to: ["poc@erp.com"], cc: [] });
  });

  it("degrades a whitespace-only or non-string route value to the POC", () => {
    const blankRoute: NotifyRouting = { field: "interest", routes: { Leasing: "   " } };
    expect(
      resolveRecipients(
        makeWebsiteRow({
          status: "maintained",
          notifyRouting: blankRoute,
          pointOfContact: "poc@erp.com",
        }),
        withInterest("Leasing"),
      ),
    ).toEqual({ to: ["poc@erp.com"], cc: [] });

    // A non-string route value (operator JSON typo) must not become a recipient.
    const badType = { field: "interest", routes: { Leasing: 42 } } as unknown as NotifyRouting;
    expect(
      resolveRecipients(
        makeWebsiteRow({
          status: "maintained",
          notifyRouting: badType,
          pointOfContact: "poc@erp.com",
        }),
        withInterest("Leasing"),
      ),
    ).toEqual({ to: ["poc@erp.com"], cc: [] });
  });

  it("de-dupes repeated recipients in routes and cc", () => {
    const dupes: NotifyRouting = {
      field: "interest",
      routes: { Both: ["a@erp.com", "a@erp.com", "b@erp.com"] },
      cc: ["tucker@reddoorla.com", "tucker@reddoorla.com"],
    };
    expect(
      resolveRecipients(
        makeWebsiteRow({ status: "maintained", notifyRouting: dupes }),
        withInterest("Both"),
      ),
    ).toEqual({ to: ["a@erp.com", "b@erp.com"], cc: ["tucker@reddoorla.com"] });
  });

  it("buildPocNotification emits CC only when present and addresses the routed recipient", () => {
    const out = buildPocNotification(routed(), withInterest("Investor Relations"))!;
    expect(out.to).toEqual(["invest@erp.com"]);
    expect(out.cc).toEqual(["tucker@reddoorla.com"]);
    expect(out.replyTo).toBe("lead@x.co");

    const plain = buildPocNotification(
      makeWebsiteRow({ status: "maintained", pointOfContact: "poc@x.com" }),
      makeSubmissionRow({ email: "lead@x.co" }),
    )!;
    expect(plain.cc).toBeUndefined();
  });
});

describe("per-site From address (sites.forms_from)", () => {
  // Roalson's acknowledgement and notification go out from forms@roalson.com
  // once its domain is verified in Resend (2026-12-14). A site's address is
  // used only on a domain in VERIFIED_SENDER_DOMAINS; anything else would fail
  // DMARC (or be refused by Resend), so it falls back to forms@reddoorla.com.
  const roalson = (over: Partial<Parameters<typeof makeWebsiteRow>[0]> = {}) =>
    makeWebsiteRow({
      name: "Roalson Interests",
      url: "https://roalson.com",
      pointOfContact: "mhoward@roalson.com",
      ...over,
    });
  const lead = () => makeSubmissionRow({ email: "lead@x.com", formType: "contact" });

  afterEach(() => vi.restoreAllMocks());

  it("unset falls back to forms@reddoorla.com on both emails", () => {
    const site = roalson({ formsFrom: null });
    expect(buildPocNotification(site, lead())!.from).toBe(
      "Roalson Interests Forms <forms@reddoorla.com>",
    );
    expect(buildAutoresponder(site, lead())!.from).toBe("Roalson Interests <forms@reddoorla.com>");
  });

  it("a set address on a verified domain is the From of both emails, display names unchanged", () => {
    const site = roalson({ formsFrom: "forms@roalson.com" });
    expect(buildPocNotification(site, lead())!.from).toBe(
      "Roalson Interests Forms <forms@roalson.com>",
    );
    expect(buildAutoresponder(site, lead())!.from).toBe("Roalson Interests <forms@roalson.com>");
  });

  it("a set address leaves Reply-To exactly as before", () => {
    const set = roalson({ formsFrom: "forms@roalson.com" });
    const unset = roalson({ formsFrom: null });
    expect(buildPocNotification(set, lead())!.replyTo).toBe("lead@x.com");
    expect(buildAutoresponder(set, lead())!.replyTo).toBe("mhoward@roalson.com");
    expect(buildPocNotification(set, lead())!.replyTo).toBe(
      buildPocNotification(unset, lead())!.replyTo,
    );
    expect(buildAutoresponder(set, lead())!.replyTo).toBe(
      buildAutoresponder(unset, lead())!.replyTo,
    );
  });

  it("an address on an unverified domain is refused: both emails fall back, with a warning", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const site = roalson({ formsFrom: "forms@unverified.example" });
    expect(buildPocNotification(site, lead())!.from).toBe(
      "Roalson Interests Forms <forms@reddoorla.com>",
    );
    expect(buildAutoresponder(site, lead())!.from).toBe("Roalson Interests <forms@reddoorla.com>");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("forms@unverified.example"));
  });

  it.each([
    ["a look-alike domain", "forms@roalson.com.evil.example"],
    ["a subdomain of a verified domain", "forms@mail.roalson.com"],
    ["a header-injection attempt", "forms@roalson.com>\r\nBcc: x@evil.example"],
    ["two addresses", "forms@roalson.com, other@roalson.com"],
    ["no address at all", "roalson.com"],
    ["a leading dot in the local part", ".@roalson.com"],
    ["a doubled dot in the local part", "a..b@roalson.com"],
    ["a trailing dot in the local part", "forms.@roalson.com"],
  ])("refuses %s", (_label, formsFrom) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(formsFromAddress(roalson({ formsFrom }))).toBe("forms@reddoorla.com");
  });

  it("the emails actually sent carry the site's address (through makeNotify)", async () => {
    const sent: Array<{ from: string }> = [];
    const notify = makeNotify(async (input) => {
      sent.push(input);
      return { messageId: `m${sent.length}` };
    });
    const outcome = await notify(roalson({ formsFrom: "forms@roalson.com" }), lead());
    expect(outcome.status).toBe("sent");
    expect(sent.map((s) => s.from)).toEqual([
      "Roalson Interests Forms <forms@roalson.com>",
      "Roalson Interests <forms@roalson.com>",
    ]);
  });

  it("a stored sites.forms_from reaches the sent From, row to email (#2378)", async () => {
    const db = await openDb({ url: ":memory:" });
    await mirrorSiteInsert(
      db,
      {
        id: "recROA",
        fields: {
          Name: "Roalson Interests",
          Status: "maintained",
          url: "https://roalson.com",
          "point of contact": "mhoward@roalson.com",
        },
      },
      "2026-12-26T17:00:00.000Z",
    );
    await db
      .updateTable("sites")
      .set({ forms_from: "forms@roalson.com" })
      .where("id", "=", "recROA")
      .execute();
    const site = await getSiteBySlug(db, "roalson-interests");
    const sent: string[] = [];
    await makeNotify(async (input) => {
      sent.push(input.from);
      return { messageId: "m" };
    })(site!, lead());
    expect(sent).toEqual([
      "Roalson Interests Forms <forms@roalson.com>",
      "Roalson Interests <forms@roalson.com>",
    ]);
  });

  it("accepts a verified domain in any letter case, and trims", () => {
    expect(formsFromAddress(roalson({ formsFrom: "  forms@Roalson.COM " }))).toBe(
      "forms@Roalson.COM",
    );
    expect(isVerifiedSenderAddress("forms@roalson.com")).toBe(true);
    expect(isVerifiedSenderAddress("forms@unverified.example")).toBe(false);
  });
});
