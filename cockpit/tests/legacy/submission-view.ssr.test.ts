import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { renderSubmissionRow } from "./render.js";
import { isVisibleInStrip } from "../../../src/dashboard/submission-rules.js";

/** The row's stylesheet, which the string renderer held as SUBMISSION_STYLES. */
const SUBMISSION_STYLES = readFileSync(
  new URL("../../src/lib/submission/submission.css", import.meta.url),
  "utf8",
);
import type { SubmissionRow } from "../../../src/reports/submission-row.js";

function row(overrides: Partial<SubmissionRow> = {}): SubmissionRow {
  return {
    id: "sub_1",
    submissionId: 7,
    siteId: "recSite",
    formType: "contact",
    name: "Ada Lovelace",
    email: "ada@example.com",
    phone: "555-1234",
    message: "Hello <there>",
    extraFields: null,
    sourceUrl: "https://example.com/contact",
    utm: null,
    submittedAt: "2026-06-20T10:00:00.000Z",
    status: "new",
    notifyStatus: "sent",
    resendMessageId: null,
    ...overrides,
  };
}

describe("renderSubmissionRow", () => {
  it("renders the form type, submitter, status pill, and triage buttons", () => {
    const html = renderSubmissionRow(row());
    expect(html).toContain("contact");
    expect(html).toContain("Ada Lovelace");
    expect(html).toContain("ada@example.com");
    expect(html).toContain("pill subm-new");
    expect(html).toContain('data-status="read"');
    expect(html).toContain('data-status="archived"');
    expect(html).toContain('data-status="spam"');
    expect(html).toContain("/api/submissions/sub_1/status");
  });
  it("escapes hostile content in the message", () => {
    const html = renderSubmissionRow(row({ message: "<img src=x onerror=alert(1)>" }));
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img");
  });
});

describe("isVisibleInStrip", () => {
  it("hides auto-filtered spam from the per-site strip", () => {
    expect(isVisibleInStrip(row({ status: "spam_auto" }))).toBe(false);
  });
  it("keeps every other status in the strip", () => {
    for (const s of ["new", "read", "archived", "spam"] as const) {
      expect(isVisibleInStrip(row({ status: s }))).toBe(true);
    }
  });
});

describe("renderSubmissionRow — auto-spam provenance + recovery", () => {
  it("shows a provenance badge with score and reasons when scored", () => {
    const html = renderSubmissionRow(
      row({ status: "spam_auto", spamScore: 130, spamReason: "turnstile-fail,links:2" }),
    );
    expect(html).toContain("subm-provenance");
    expect(html).toContain("130");
    expect(html).toContain("turnstile-fail,links:2");
  });
  it("omits the provenance badge when there is no score", () => {
    const html = renderSubmissionRow(row({ status: "new", spamScore: null }));
    expect(html).not.toContain("subm-provenance");
  });
  it("offers a 'Not spam → new' recovery button only on auto-spam rows", () => {
    const auto = renderSubmissionRow(row({ status: "spam_auto", spamScore: 120 }));
    expect(auto).toContain("Not spam → new");
    expect(auto).toContain('data-status="new"');
    const clean = renderSubmissionRow(row({ status: "new" }));
    expect(clean).not.toContain("Not spam → new");
  });
  it("escapes hostile spamReason content in the badge title", () => {
    const html = renderSubmissionRow(
      row({ status: "spam_auto", spamScore: 100, spamReason: '"><img src=x>' }),
    );
    expect(html).not.toContain("<img src=x");
  });
});

describe("renderSubmissionRow — visible spam reasons (requireTurnstile canary)", () => {
  it("shows the reasons as visible chip text next to the badge, not only in the tooltip", () => {
    const html = renderSubmissionRow(
      row({
        status: "spam_auto",
        spamScore: 130,
        spamReason: "turnstile-required-absent,links:2",
      }),
    );
    // A text node, not an attribute value — tooltips never render on iPad/phone.
    expect(html).toContain('<span class="subm-reasons">turnstile-required-absent · links:2</span>');
    // The existing tooltip stays.
    expect(html).toContain('title="turnstile-required-absent,links:2"');
  });
  it("truncates a long reason list in the chip but keeps the full list in the detail row", () => {
    const html = renderSubmissionRow(
      row({ status: "spam_auto", spamScore: 200, spamReason: "a,b,c,d,e" }),
    );
    expect(html).toContain('<span class="subm-reasons">a · b · c +2 more</span>');
    expect(html).toContain('<span class="k">Spam</span> score 200 — a, b, c, d, e');
  });
  it("adds a Spam row (score + full reasons) to the expanded detail block", () => {
    const html = renderSubmissionRow(
      row({
        status: "spam_auto",
        spamScore: 130,
        spamReason: "turnstile-required-absent,duplicate-body",
      }),
    );
    expect(html).toContain(
      '<span class="k">Spam</span> score 130 — turnstile-required-absent, duplicate-body',
    );
  });
  it("shows the Spam detail row on a scored-but-delivered row (no auto-spam badge)", () => {
    const html = renderSubmissionRow(row({ status: "new", spamScore: 20, spamReason: "links:1" }));
    expect(html).toContain('<span class="k">Spam</span> score 20 — links:1');
    expect(html).not.toContain("subm-provenance");
  });
  it("omits the Spam detail row and chip on an unscored row", () => {
    const html = renderSubmissionRow(row({ status: "new" }));
    expect(html).not.toContain('<span class="k">Spam</span>');
    expect(html).not.toContain("subm-reasons");
  });
  it("escapes hostile spamReason content in the chip and detail row", () => {
    const html = renderSubmissionRow(
      row({ status: "spam_auto", spamScore: 100, spamReason: "<img src=x onerror=alert(1)>" }),
    );
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img");
  });
});

describe("renderSubmissionRow — bounced notification marker", () => {
  it("shows a visible bounce chip on the summary line when the notification bounced", () => {
    const html = renderSubmissionRow(row({ notifyStatus: "bounced", resendMessageId: "msg_x" }));
    // Visible text, not only the Notify detail row — the row otherwise looks healthy
    // while the lead silently never reached the client (the Espada failure mode).
    expect(html).toContain('<span class="subm-bounce"');
    expect(html).toContain("notify bounced");
  });
  it("shows 'bounced' in the Notify detail row too", () => {
    const html = renderSubmissionRow(row({ notifyStatus: "bounced" }));
    expect(html).toContain('<span class="k">Notify</span> bounced');
  });
  it("omits the chip when the notification sent, or was never due", () => {
    for (const s of ["sent", "skipped"] as const) {
      expect(renderSubmissionRow(row({ notifyStatus: s }))).not.toContain("subm-bounce");
    }
  });
});

/**
 * #783. The chip said "notify bounced" and its tooltip said the address "may be
 * dead" — for Espada that was wrong, and there was nothing on the row to say
 * otherwise. The classification Resend sent is now on the row.
 */
describe("renderSubmissionRow — bounce classification (#783)", () => {
  const bounced = (over: Partial<SubmissionRow> = {}) =>
    row({ notifyStatus: "bounced", resendMessageId: "msg_x", ...over });

  it("names the sub-type on the chip so the two failure modes read differently", () => {
    const html = renderSubmissionRow(
      bounced({ bounceType: "Transient", bounceSubType: "ContentRejected" }),
    );
    const summary = html.slice(0, html.indexOf("</summary>"));
    expect(summary).toContain("ContentRejected");
  });

  it("says the client's mail filter refused it, NOT that the address is dead", () => {
    const html = renderSubmissionRow(
      bounced({ bounceType: "Transient", bounceSubType: "ContentRejected" }),
    );
    expect(html).toContain("mail filter");
    expect(html).not.toContain("address may be dead");
  });

  it("still says the address may be dead for a PERMANENT bounce", () => {
    // The grant side — the original wording has to survive where it was right.
    const html = renderSubmissionRow(
      bounced({ bounceType: "Permanent", bounceSubType: "Suppressed" }),
    );
    expect(html).toContain("address may be dead");
    expect(html).not.toContain("mail filter");
  });

  it("keeps the old unqualified chip for an unclassified bounce", () => {
    // Every row written before migration 0018. Nothing is claimed about it.
    const html = renderSubmissionRow(bounced());
    expect(html).toContain("notify bounced");
    expect(html).not.toContain("mail filter");
  });

  it("shows the receiving server's own message in the detail block, escaped", () => {
    const html = renderSubmissionRow(
      bounced({
        bounceType: "Transient",
        bounceSubType: "ContentRejected",
        bounceMessage: '552 rejected <as> "spam"',
      }),
    );
    expect(html).toContain("552 rejected &lt;as>");
    expect(html).not.toContain("<as>");
  });

  it("offers the acknowledge control on an unacknowledged bounce", () => {
    const html = renderSubmissionRow(bounced({ bounceType: "Transient" }));
    expect(html).toContain('data-ack="notify-bounce"');
    expect(html).toContain('data-url="/api/submissions/sub_1/status"');
  });

  it("shows the acknowledgement instead of the button once acked", () => {
    const html = renderSubmissionRow(
      bounced({ bounceType: "Transient", bounceAckAt: "2026-09-14T10:00:00.000Z" }),
    );
    expect(html).toContain("acknowledged");
    expect(html).not.toContain('data-ack="notify-bounce"');
  });

  it("marks a notification that never sent, and offers to acknowledge it", () => {
    const html = renderSubmissionRow(row({ notifyStatus: "failed" }));
    expect(html).toContain("notify failed");
    expect(html).toContain("failed, so nobody may know");
    expect(html).toContain("Seen — acknowledge");
    expect(html).not.toMatch(/bounced|address may be dead/);
    expect(html).toContain('data-ack="notify-bounce"');
    const acked = renderSubmissionRow(
      row({ notifyStatus: "failed", bounceAckAt: "2026-12-24T10:00:00.000Z" }),
    );
    expect(acked).toContain("notify failed · acknowledged");
    expect(acked).toContain("Failed send acknowledged");
    expect(acked).not.toContain("data-ack=");
  });

  it("never offers the acknowledge control on a row that needs none", () => {
    // The control must not become a general-purpose way to quiet a row.
    for (const s of ["sent", "skipped"] as const) {
      expect(renderSubmissionRow(row({ notifyStatus: s }))).not.toContain("data-ack=");
    }
  });
});

describe("SUBMISSION_STYLES", () => {
  it("styles the spam_auto pill so a new status is not unstyled", () => {
    expect(SUBMISSION_STYLES).toContain(".pill.subm-spam_auto");
  });
  it("styles the bounce chip so the marker is not unstyled", () => {
    expect(SUBMISSION_STYLES).toContain(".subm-bounce");
  });
});

// Fan-out provenance (2026-07-31). A newsletter signup that never reached the
// Mailchimp audience used to look identical to one that did — same status pill,
// same notify=sent. The failure has to be visible on the COLLAPSED line (same rule
// as the bounce chip: an operator who has to expand every row to find it won't).
describe("renderSubmissionRow — newsletter fan-out", () => {
  const signup = (fanoutStatus: string | null) =>
    row({ formType: "newsletter", message: null, fanoutStatus });

  it("shows the fan-out detail row when something was attempted", () => {
    const html = renderSubmissionRow(signup("webhook:ok,mailchimp:ok"));
    expect(html).toContain("Fan-out");
    expect(html).toContain("webhook:ok,mailchimp:ok");
  });

  it("adds no fan-out row when nothing was attempted", () => {
    expect(renderSubmissionRow(signup(null))).not.toContain("Fan-out");
    expect(renderSubmissionRow(row())).not.toContain("Fan-out");
  });

  it("flags a failed destination on the collapsed summary line", () => {
    const html = renderSubmissionRow(signup("webhook:ok,mailchimp:401"));
    const summary = html.slice(0, html.indexOf("</summary>"));
    expect(summary).toContain("subm-fanout-fail");
    expect(summary).toContain("mailchimp:401");
    // The destination that worked is not noise on the summary line.
    expect(summary).not.toContain("webhook:ok");
  });

  it("flags a thrown destination and an unapplied tag too", () => {
    for (const bad of ["mailchimp:threw", "mailchimp:ok,mailchimp-tags:failed", "webhook:0"]) {
      expect(renderSubmissionRow(signup(bad))).toContain("subm-fanout-fail");
    }
  });

  it("stays quiet when every destination succeeded", () => {
    expect(renderSubmissionRow(signup("webhook:ok,mailchimp:ok"))).not.toContain(
      "subm-fanout-fail",
    );
  });

  it("escapes a hostile stored value", () => {
    const html = renderSubmissionRow(signup('mailchimp:<img src=x onerror=alert(1)>"'));
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img");
  });

  it("ships a style rule for the failure chip", () => {
    expect(SUBMISSION_STYLES).toContain(".subm-fanout-fail");
  });
});
