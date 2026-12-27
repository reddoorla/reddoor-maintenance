import { describe, it, expect } from "vitest";
import {
  setSiteDetail,
  normalizeFieldValue,
  EDITABLE_SITE_FIELDS,
  WATCH_CONDITION_OPTIONS,
  CLEAR_SECRET,
  type SiteDetailDeps,
} from "../../src/dashboard/site-details.js";
import { makeWebsiteRow } from "../_helpers/website-row.js";
import { makeSubmissionRow } from "../_helpers/submission-row.js";
import { forwardFormToWebhook, forwardNewsletterToWebhook } from "../../src/forms/webhook.js";
import type { CellValue } from "../../src/fleet/site-fields.js";

function harness(over: Partial<SiteDetailDeps> = {}) {
  const writes: Array<{ id: string; column: string; value: CellValue }> = [];
  const deps: SiteDetailDeps = {
    getSite: async () => makeWebsiteRow({ id: "recA", name: "Acme" }),
    updateField: async (id, column, value) => {
      writes.push({ id, column, value });
    },
    ...over,
  };
  return { deps, writes };
}

describe("setSiteDetail", () => {
  it("rejects an unknown field BEFORE any read (bad-field)", async () => {
    let read = false;
    const r = await setSiteDetail(
      {
        getSite: async () => {
          read = true;
          return makeWebsiteRow({ id: "r", name: "X" });
        },
        updateField: async () => {},
      },
      "acme",
      "DNS password",
      "hax",
    );
    expect(r.status).toBe("bad-field");
    expect(read).toBe(false);
  });

  describe("the site's own url", () => {
    // A site's url is the target every deployed audit drives — function-health,
    // lighthouse, browser, form-e2e all read it as `deployedUrl`
    // (src/inventory/select.ts). It was writable ONLY at creation
    // (`ensure-site`), so a site that moved — a rename, a staging host, a custom
    // domain at launch — could not be corrected anywhere. Found on
    // vida-legacy-foundation, whose row pointed at a hostname that 404s.

    it("writes to the `url` column", async () => {
      const { deps, writes } = harness();
      const r = await setSiteDetail(
        deps,
        "acme",
        "url",
        "https://vida-legacy-foundation-rd.netlify.app",
      );
      expect(r.status).toBe("updated");
      expect(writes).toEqual([
        { id: "recA", column: "url", value: "https://vida-legacy-foundation-rd.netlify.app" },
      ]);
    });

    it("refuses a non-http(s) url without writing", async () => {
      // The same scheme allowlist the deployed-audit target uses: this value is
      // handed to Chrome/lhci and fetched server-side, so a file:// or
      // javascript: cell is a local-file read or an injection sink, not a typo.
      for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "gopher://x", "notaurl"]) {
        const { deps, writes } = harness();
        const r = await setSiteDetail(deps, "acme", "url", bad);
        expect(r.status, bad).toBe("invalid");
        expect(writes, bad).toEqual([]);
      }
    });

    it("is declared as a url field, so the allowlist above is what validates it", () => {
      expect(EDITABLE_SITE_FIELDS["url"]).toEqual({ column: "url", kind: "url" });
    });
  });

  it("writes an enum field to its exact column", async () => {
    const { deps, writes } = harness();
    const r = await setSiteDetail(deps, "acme", "status", "hosted-only");
    expect(r.status).toBe("updated");
    expect(writes).toEqual([{ id: "recA", column: "Status", value: "hosted-only" }]);
  });

  it("rejects an enum value not in the options (invalid, no write)", async () => {
    const { deps, writes } = harness();
    const r = await setSiteDetail(deps, "acme", "maintenanceFreq", "Weekly");
    expect(r.status).toBe("invalid");
    expect(writes).toEqual([]);
  });

  it("writes maintenanceFreq to the misspelled legacy column", async () => {
    const { deps, writes } = harness();
    await setSiteDetail(deps, "acme", "maintenanceFreq", "Monthly");
    expect(writes[0]!.column).toBe("maintenence freq");
  });

  it("validates an email field and rejects a malformed address", async () => {
    const { deps, writes } = harness();
    expect((await setSiteDetail(deps, "acme", "pointOfContact", "not-an-email")).status).toBe(
      "invalid",
    );
    expect(writes).toEqual([]);
    expect((await setSiteDetail(deps, "acme", "pointOfContact", "a@b.com")).status).toBe("updated");
  });

  it("normalizes an emails list (split, trim, rejoin) and rejects a bad member", async () => {
    const { deps, writes } = harness();
    await setSiteDetail(deps, "acme", "reportRecipientsTo", "a@b.com,\n c@d.com ");
    expect(writes[0]).toEqual({
      id: "recA",
      column: "Report recipients (To)",
      value: "a@b.com, c@d.com",
    });
    expect((await setSiteDetail(deps, "acme", "reportRecipientsTo", "a@b.com, nope")).status).toBe(
      "invalid",
    );
  });

  it("validates a git repo shape (owner/repo)", async () => {
    const { deps } = harness();
    expect((await setSiteDetail(deps, "acme", "gitRepo", "not a repo")).status).toBe("invalid");
    expect((await setSiteDetail(deps, "acme", "gitRepo", "reddoorla/acme")).status).toBe("updated");
  });

  it("rejects a traversal segment in a git repo (#724 — one validator, util/git's)", async () => {
    // `.` is a legal repo character, so a bare two-segment regex ACCEPTS
    // `owner/..` — and that value is interpolated into `gh` API paths and a
    // derived clone URL downstream. `isOwnerRepo` in src/util/git.ts carries
    // the explicit `..` reject; the dashboard had its own REPO_RE that did not.
    const { deps, writes } = harness();
    expect((await setSiteDetail(deps, "acme", "gitRepo", "owner/..")).status).toBe("invalid");
    expect((await setSiteDetail(deps, "acme", "gitRepo", "../evil")).status).toBe("invalid");
    expect(writes).toEqual([]);
  });

  it("allows clearing a text/email field to empty", async () => {
    const { deps, writes } = harness();
    expect((await setSiteDetail(deps, "acme", "searchQuery", "  ")).status).toBe("updated");
    expect(writes[0]!.value).toBe("");
  });

  it("returns not-found when the slug resolves to no site", async () => {
    const r = await setSiteDetail(
      { getSite: async () => null, updateField: async () => {} },
      "ghost",
      "status",
      "hosted-only",
    );
    expect(r.status).toBe("not-found");
  });

  it("EDITABLE_SITE_FIELDS column strings match the site mapRow columns", () => {
    expect(EDITABLE_SITE_FIELDS.status!.column).toBe("Status");
    expect(EDITABLE_SITE_FIELDS.pointOfContact!.column).toBe("point of contact");
    expect(EDITABLE_SITE_FIELDS.copyIntro!.column).toBe("Copy — Intro");
  });
});

/**
 * #539 Phase 4: the fields the design lists as "the eight nothing renders
 * today". The column types drive what a valid value even is
 * (`maintenance day`/`testing day` are `date`, `Notify Routing` is
 * `multilineText`, the rest `singleLineText`).
 *
 * `Mailchimp API Key` is the ninth and is deliberately NOT here: it is a live
 * credential, and every field in this map is rendered back into the page with
 * its stored value. It needs a write-only kind first.
 */
describe("setSiteDetail — Phase 4 field coverage", () => {
  it("writes each newly-covered field to its exact column", async () => {
    const cases: Array<[field: string, value: string, column: string]> = [
      ["netlifyId", "nlf-abc123", "Netlify ID"],
      ["searchConsoleProperty", "sc-domain:acme.com", "Search Console property"],
      ["mailchimpAudienceId", "aud123", "Mailchimp Audience ID"],
      ["newsletterWebhook", "https://hooks.example.com/x", "Newsletter Webhook"],
      ["maintenanceDay", "2026-08-25", "maintenance day"],
      ["testingDay", "2026-08-25", "testing day"],
    ];
    for (const [field, value, column] of cases) {
      const { deps, writes } = harness();
      const r = await setSiteDetail(deps, "acme", field, value);
      expect(r.status, `${field} should be writable`).toBe("updated");
      expect(writes[0]).toMatchObject({ column, value });
    }
  });

  it("url: accepts http(s) and REFUSES any other scheme", async () => {
    // Pinned on the site's own `url`, the field still of kind `url`. The two
    // webhooks moved to `webhookUrl` (#1971), which refuses http too; their
    // test is in "the webhook URLs are checked at save" below.
    const { deps } = harness();
    const ok = async (v: string) => (await setSiteDetail(deps, "acme", "url", v)).status;
    expect(await ok("https://hooks.example.com/abc")).toBe("updated");
    expect(await ok("http://hooks.example.com/abc")).toBe("updated");
    // The same scheme allowlist the deployed-audit target uses: a `file://` or
    // `javascript:` value is a local-file read or an injection sink.
    expect(await ok("file:///etc/passwd")).toBe("invalid");
    expect(await ok("javascript:alert(1)")).toBe("invalid");
    expect(await ok("ftp://example.com")).toBe("invalid");
    expect(await ok("not a url")).toBe("invalid");
  });

  it("date: accepts YYYY-MM-DD only, and rejects a non-date that Date.parse would accept", async () => {
    const { deps } = harness();
    const ok = async (v: string) => (await setSiteDetail(deps, "acme", "maintenanceDay", v)).status;
    expect(await ok("2026-08-25")).toBe("updated");
    expect(await ok("25/08/2026")).toBe("invalid");
    expect(await ok("2026-8-5")).toBe("invalid");
    // Shape-valid but not a real day — `new Date()` would happily roll this over
    // into September, silently rescheduling the site.
    expect(await ok("2026-02-31")).toBe("invalid");
    expect(await ok("2026-13-01")).toBe("invalid");
  });

  it("notifyRouting: accepts only what the PRODUCTION reader would accept", async () => {
    // Validated with parseNotifyRouting itself, so the editor cannot store a
    // value the reader silently drops to null — which would look like "routing
    // saved" while every form notification kept going to the old target.
    const { deps, writes } = harness();
    const ok = async (v: string) => (await setSiteDetail(deps, "acme", "notifyRouting", v)).status;
    expect(await ok('{"field":"Department","routes":{"Sales":"sales@acme.com"}}')).toBe("updated");
    expect(writes.at(-1)!.column).toBe("Notify Routing");
    expect(await ok("{not json")).toBe("invalid");
    expect(await ok('["an","array"]')).toBe("invalid");
    expect(await ok('{"routes":{"Sales":"s@acme.com"}}')).toBe("invalid"); // no `field`
    // `routes` is required too — a routing with only a `field` selects nothing,
    // and the reader drops it. Writing the schema out here from memory got this
    // wrong on the first pass; the production parser is what caught it, which is
    // the whole reason this kind validates through `parseNotifyRouting`.
    expect(await ok('{"field":"Department"}')).toBe("invalid");
  });

  it("searchConsoleProperty: accepts only the two shapes Search Console names a property by", async () => {
    const { deps, writes } = harness();
    const put = async (v: string) =>
      (await setSiteDetail(deps, "acme", "searchConsoleProperty", v)).status;
    expect(await put("sc-domain:acme.com")).toBe("updated");
    expect(await put("https://www.acme.com/")).toBe("updated");
    expect(await put("https://www.acme.com")).toBe("updated");
    expect(writes.map((w) => w.value)).toEqual([
      "sc-domain:acme.com",
      "https://www.acme.com/",
      "https://www.acme.com/",
    ]);
    for (const bad of [
      "acme.com",
      "none",
      "sc-domain:",
      "sc-domain:https://acme.com",
      "ftp://acme.com/",
      "https://acme.com/?q=1",
    ]) {
      expect(await put(bad), bad).toBe("invalid");
    }
  });

  it("every newly-covered field can be CLEARED to empty", async () => {
    // Every one of these is optional in production; a field that can be set but
    // not unset traps an operator in whatever they first typed.
    for (const field of [
      "netlifyId",
      "searchConsoleProperty",
      "mailchimpAudienceId",
      "newsletterWebhook",
      "maintenanceDay",
      "testingDay",
      "notifyRouting",
    ]) {
      const { deps, writes } = harness();
      const r = await setSiteDetail(deps, "acme", field, "   ");
      expect(r.status, `${field} should be clearable`).toBe("updated");
      expect(writes[0]!.value).toBe("");
    }
  });

  it("exposes the Mailchimp API key ONLY as a write-only secret", () => {
    // This assertion used to be `toBeUndefined()` — the field was kept off the
    // allowlist entirely because every entry is rendered back with its stored
    // value. The `secret` kind is what changed that, so the guard is re-pointed
    // rather than dropped: the credential may be listed, but ONLY as a kind the
    // renderer refuses to emit a value for. Downgrading it to any other kind
    // (`text`, say) fails here, and the render test fails alongside it.
    expect(EDITABLE_SITE_FIELDS.mailchimpApiKey?.kind).toBe("secret");
  });
});

/**
 * The two editor fields that are not strings: `Require Turnstile` is a checkbox
 * and `Accepted Watch Conditions` a multipleSelects. They travel
 * as a boolean and a string[] rather than being stringified here and coerced
 * back later (#539 Phase 4).
 */
describe("setSiteDetail — the non-text fields", () => {
  it("writes Require Turnstile as a real boolean, never the string 'true'", async () => {
    const { deps, writes } = harness();
    expect((await setSiteDetail(deps, "acme", "requireTurnstile", "true")).status).toBe("updated");
    expect(writes[0]).toMatchObject({ column: "Require Turnstile", value: true });
    expect((await setSiteDetail(deps, "acme", "requireTurnstile", "false")).status).toBe("updated");
    expect(writes[1]!.value).toBe(false);
  });

  it("Require Turnstile accepts only the two checkbox states", async () => {
    // Not a free-text field: anything else is a malformed request, not a value
    // to guess at. `""` is NOT treated as "clear" here — a checkbox has no empty.
    const { deps } = harness();
    for (const bad of ["", "yes", "1", "on", "TRUE "]) {
      expect((await setSiteDetail(deps, "acme", "requireTurnstile", bad)).status).toBe("invalid");
    }
  });

  it("writes Accepted Watch Conditions as an ARRAY of existing options", async () => {
    const { deps, writes } = harness();
    const r = await setSiteDetail(deps, "acme", "acceptedWatchConditions", "Performance, SEO");
    expect(r.status).toBe("updated");
    expect(writes[0]).toMatchObject({
      column: "Accepted Watch Conditions",
      value: ["Performance", "SEO"],
    });
  });

  it("REFUSES a watch condition that is not an option in the field", async () => {
    // Writing an unknown value must fail here rather than mint a junk option.
    const { deps, writes } = harness();
    expect(
      (await setSiteDetail(deps, "acme", "acceptedWatchConditions", "Performance, Nonsense"))
        .status,
    ).toBe("invalid");
    expect(writes).toEqual([]);
  });

  it("clears Accepted Watch Conditions to an EMPTY ARRAY, not an empty string", async () => {
    const { deps, writes } = harness();
    expect((await setSiteDetail(deps, "acme", "acceptedWatchConditions", "  ")).status).toBe(
      "updated",
    );
    expect(writes[0]!.value).toEqual([]);
  });

  it("offers exactly the accepted watch-condition options", () => {
    expect([...WATCH_CONDITION_OPTIONS]).toEqual([
      "Performance",
      "Accessibility",
      "Best Practices",
      "SEO",
      "stale repo",
      "no custom domain",
      "no analytics",
      "no search console",
      "no git repo",
      "no netlify id",
      "url not deployed",
    ]);
  });
});

/**
 * `Mailchimp API Key` — the last of the design's eight, and the only one that is
 * a live credential. Every other editable field is rendered back into the page
 * carrying its stored value; this one must never be, which makes it a different
 * KIND rather than another entry in the list (#539 Phase 4).
 */
describe("setSiteDetail — the write-only secret", () => {
  it("writes a new key through to its column", async () => {
    const { deps, writes } = harness();
    const r = await setSiteDetail(deps, "acme", "mailchimpApiKey", "  abc123-us21  ");
    expect(r.status).toBe("updated");
    expect(writes[0]).toMatchObject({ column: "Mailchimp API Key", value: "abc123-us21" });
  });

  it("treats an EMPTY submission as 'leave unchanged', never as 'clear'", async () => {
    // The difference that matters. Every other kind clears on empty, but this
    // field renders no value — so the box is blank on every page load, and
    // clearing-on-empty would mean any unrelated save silently destroyed a
    // working API key. Nothing is written at all.
    const { deps, writes } = harness();
    const r = await setSiteDetail(deps, "acme", "mailchimpApiKey", "   ");
    expect(r.status).toBe("unchanged");
    expect(writes).toEqual([]);
  });

  it("is never READ back — the result names the field but not the value", async () => {
    const { deps } = harness();
    const r = await setSiteDetail(deps, "acme", "mailchimpApiKey", "super-secret");
    expect(JSON.stringify(r)).not.toContain("super-secret");
  });
});

/**
 * #612: the console could REPLACE a secret but never CLEAR one — empty means
 * "leave unchanged", deliberately, so an unrelated save cannot destroy a key
 * that is blank on every page load.
 *
 * A typed sentinel rather than a new control: the secret input is the one field
 * whose save listener already fires on any keystroke, so this needs no change to
 * the inline dashboard script — the part of the page no test executes, and the
 * part that shipped broken in #591.
 */
describe("clearing a secret", () => {
  const site = makeWebsiteRow({ id: "recA", name: "Acme Co", mailchimpApiKey: "mc-live-key" });

  const deps = () => {
    const writes: Array<{ column: string; value: unknown }> = [];
    return {
      writes,
      dep: {
        getSite: async () => site,
        updateField: async (_id: string, column: string, value: unknown) => {
          writes.push({ column, value });
        },
      },
    };
  };

  it("the sentinel erases the cell and reports `cleared`", async () => {
    const { writes, dep } = deps();
    const res = await setSiteDetail(dep, "acme-co", "mailchimpApiKey", CLEAR_SECRET);
    expect(res.status).toBe("cleared");
    // Written as empty, which the importer's own coercion stores as NULL — so
    // the mirror and the import agree, and parity stays raw-to-raw.
    expect(writes).toEqual([{ column: "Mailchimp API Key", value: "" }]);
  });

  it("an empty submission is STILL `unchanged` — clearing stays explicit", async () => {
    const { writes, dep } = deps();
    const res = await setSiteDetail(dep, "acme-co", "mailchimpApiKey", "");
    expect(res.status).toBe("unchanged");
    expect(writes).toEqual([]);
  });

  it("a real key that merely looks unusual is stored, not treated as a clear", async () => {
    const { writes, dep } = deps();
    const res = await setSiteDetail(dep, "acme-co", "mailchimpApiKey", "__clear__extra");
    expect(res.status).toBe("updated");
    expect(writes).toEqual([{ column: "Mailchimp API Key", value: "__clear__extra" }]);
  });

  it("the sentinel is NOT special on a non-secret field", async () => {
    // Only `secret` renders blank on every load, so only `secret` needs the
    // gesture. Anywhere else the operator can just select the text and delete it.
    const { writes, dep } = deps();
    const res = await setSiteDetail(dep, "acme-co", "searchQuery", CLEAR_SECRET);
    expect(res.status).toBe("updated");
    expect(writes).toEqual([{ column: "Search query", value: CLEAR_SECRET }]);
  });
});

// #1971: the forwarders refuse every URL that is not public https, so a webhook
// the editor saved with `http://` failed every forward quietly (`webhook:0`).
describe("the webhook URLs are checked at save, with the forwarders' rule", () => {
  const WEBHOOK_FIELDS = {
    newsletterWebhook: forwardNewsletterToWebhook,
    formWebhook: forwardFormToWebhook,
  } as const;
  const CANDIDATES = [
    "https://hooks.zapier.com/hooks/catch/1/abc",
    "https://script.google.com/macros/s/AKfy/exec",
    "http://hooks.zapier.com/hooks/catch/1/abc",
    "https://127.0.0.1/x",
    "https://10.0.0.1/x",
    "https://169.254.169.254/latest/meta-data",
    "https://localhost/x",
    "https://[::1]/x",
    "ftp://hooks.example.com/x",
    "javascript:alert(1)",
    "not a url",
  ];

  for (const [field, forward] of Object.entries(WEBHOOK_FIELDS)) {
    it(`${field}: refuses http:// and private hosts, keeps public https`, async () => {
      const status = async (v: string) => {
        const { deps, writes } = harness();
        const r = await setSiteDetail(deps, "acme", field, v);
        return { status: r.status, wrote: writes.length };
      };
      expect(await status("http://hooks.zapier.com/hooks/catch/1/abc")).toEqual({
        status: "invalid",
        wrote: 0,
      });
      expect(await status("https://10.0.0.1/x")).toEqual({ status: "invalid", wrote: 0 });
      expect(await status("https://hooks.zapier.com/hooks/catch/1/abc")).toEqual({
        status: "updated",
        wrote: 1,
      });
      expect(await status("  ")).toEqual({ status: "updated", wrote: 1 });
    });

    it(`${field}: saves exactly the URLs its forwarder will POST to`, async () => {
      for (const url of CANDIDATES) {
        const { deps } = harness();
        const saved = (await setSiteDetail(deps, "acme", field, url)).status === "updated";
        let posted = false;
        const fetchImpl = (async () => {
          posted = true;
          return new Response(null, { status: 200 });
        }) as unknown as typeof fetch;
        await forward(url, makeSubmissionRow(), makeWebsiteRow(), fetchImpl);
        expect(saved, url).toBe(posted);
      }
    });
  }
});

describe("formsFrom is checked at save, with the send path's rule", () => {
  // The same predicate the forms code applies before using the address
  // (forms/sender.ts isVerifiedSenderAddress), so an address that saves is one
  // the next submission will actually send from.
  const status = async (v: string) => {
    const { deps, writes } = harness();
    const r = await setSiteDetail(deps, "acme", "formsFrom", v);
    return { status: r.status, writes };
  };

  it("writes a verified-domain address to the Forms From column", async () => {
    const r = await status("  forms@roalson.com ");
    expect(r.status).toBe("updated");
    expect(r.writes).toEqual([{ id: "recA", column: "Forms From", value: "forms@roalson.com" }]);
  });

  it("refuses an address on an unverified domain, and writes nothing", async () => {
    expect(await status("forms@unverified.example")).toEqual({ status: "invalid", writes: [] });
    expect(await status("forms@mail.roalson.com")).toEqual({ status: "invalid", writes: [] });
    expect(await status("not an address")).toEqual({ status: "invalid", writes: [] });
  });

  it("clears with an empty value, which sends from forms@reddoorla.com again", async () => {
    const r = await status("   ");
    expect(r.status).toBe("updated");
    expect(r.writes).toEqual([{ id: "recA", column: "Forms From", value: "" }]);
  });
});

describe("optional enum fields: an empty value is a clear", () => {
  const field = (name: string) => EDITABLE_SITE_FIELDS[name]!;

  it("takes an empty value for planPeriod and billingState, which store NULL", () => {
    expect(normalizeFieldValue(field("planPeriod"), "")).toBe("");
    expect(normalizeFieldValue(field("billingState"), "   ")).toBe("");
  });

  it("still refuses an empty value for the other enums", () => {
    expect(normalizeFieldValue(field("status"), "")).toBeNull();
    expect(normalizeFieldValue(field("maintenanceFreq"), "")).toBeNull();
    expect(normalizeFieldValue(field("testingFreq"), "")).toBeNull();
  });

  it("still takes an option, and refuses a value that is not one", () => {
    expect(normalizeFieldValue(field("billingState"), "On hold")).toBe("On hold");
    expect(normalizeFieldValue(field("planPeriod"), "Weekly")).toBeNull();
    expect(normalizeFieldValue(field("billingState"), "on hold")).toBeNull();
  });
});
