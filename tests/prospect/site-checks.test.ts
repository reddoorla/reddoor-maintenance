import { describe, expect, it } from "vitest";
import {
  runSiteChecks,
  tally,
  TIER0_CHECK_KEYS,
  TIER1_CHECK_KEYS,
  TIER2_DNS_CHECK_KEYS,
  TIER3_CHECK_KEYS,
} from "../../src/prospect/site-checks.js";
import type {
  ChecksResult,
  CrawlResult,
  PageCapture,
  PageExtract,
} from "../../src/prospect/types.js";

/**
 * The floor is bare HTML.
 *
 * The fixture below is an ordinary, careful small-business site — not a
 * contrived one. Every check in this battery has to go green on it. A check
 * that needs something stranger than this to pass is measuring fashion rather
 * than care, and it turns the report into an argument.
 *
 * This is the same guard `greenable.test.ts` puts on the goal battery, pointed
 * at the Tier 0 checks, and it is the reason a trivial check is allowed to
 * exist at all: it costs one collapsed row until the day it fails.
 */

const HEADERS: Record<string, string> = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "content-security-policy": "default-src 'self'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), geolocation=()",
  "content-encoding": "br",
  server: "nginx",
};

const SCHEMA = JSON.stringify({
  "@context": "https://schema.org",
  "@type": "LocalBusiness",
  name: "Acme Roofing",
  url: "https://acme.example",
  logo: "https://acme.example/logo.png",
  telephone: "(310) 555-0142",
  address: { "@type": "PostalAddress", addressLocality: "Boise", addressRegion: "ID" },
  openingHours: "Mo-Fr 08:00-17:00",
});

function extract(over: Partial<PageExtract> = {}): PageExtract {
  const merged: PageExtract = {
    title: "Acme Roofing — Commercial Roof Repair in Boise",
    metaDescription:
      "Commercial roof repair and replacement across the Treasure Valley, from a Boise crew.",
    canonical: "https://acme.example/",
    social: {},
    headings: [{ level: 1, text: "Commercial roof repair in Boise" }],
    jsonLd: [SCHEMA],
    images: { total: 3, withAlt: 3 },
    hasViewportMeta: true,
    text: "We repair commercial roofs across the Treasure Valley. Call us on (310) 555-0142.",
    // `target: ""` on every anchor, because the real extractor always sets it.
    // Nothing reads it any more — the one check that did is gone — but the
    // fixture keeps the shape the extractor produces rather than a subset of it.
    anchors: [
      { href: "/services", text: "Services", rel: "", target: "" },
      { href: "/contact", text: "Contact", rel: "", target: "" },
      { href: "tel:+13105550142", text: "Call us", rel: "", target: "" },
      { href: "https://www.facebook.com/acmeroofingboise", text: "Facebook", rel: "", target: "" },
    ],
    anchorCount: 4,
    imageSrcs: [],
    scriptSrcs: ["https://www.googletagmanager.com/gtag/js?id=G-ABC"],
    scriptCount: 1,
    metas: { charset: "utf-8" },
    links: [
      { rel: "icon", href: "/favicon.ico" },
      { rel: "canonical", href: "https://acme.example/" },
    ],
    forms: [
      {
        kind: "enquiry",
        action: "/enquiry",
        method: "post",
        fieldCount: 5,
        hasContactField: true,
        hasSubmit: true,
        fields: [
          { type: "text", name: "name", autocomplete: "name", required: true },
          { type: "email", name: "email", autocomplete: "email", required: true },
          { type: "tel", name: "phone", autocomplete: "tel", required: false },
          { type: "textarea", name: "message", autocomplete: null, required: true },
        ],
      },
    ],
    ...over,
  };
  // The real extractor sets `ariaLabel` on every anchor, empty when there is
  // none. A fixture that omits it is a report stored before we captured it, and
  // `link-text` correctly reads that as unmeasured — so fill it in here and let
  // the one test that wants the old shape ask for it.
  return merged.anchors === undefined
    ? merged
    : { ...merged, anchors: merged.anchors.map((a) => ({ ariaLabel: "", ...a })) };
}

/** A page the browser opened and found nothing wrong with. Separate from the
 *  extract because these are the browser's observations, not the markup's. */
const CLEAN_VITALS = {
  consoleErrors: [],
  scriptErrors: [],
  failedRequests: [],
  overflowAt375: 0,
  tinyText: { count: 0, sample: null },
  oversizedImages: [],
};

function page(
  url: string,
  over: Partial<PageExtract> = {},
  vitals: PageCapture["vitals"] = CLEAN_VITALS,
): PageCapture {
  // Self-canonical unless a test says otherwise. `extract()` carries the home
  // page's canonical, so before this every ad-hoc second page silently claimed
  // to BE the home page — which the checks that fold by declared address now
  // read correctly, and which made two of them skip on fixtures that meant to
  // exercise them.
  const rendered = extract({ canonical: url, ...over });
  return { url, status: 200, raw: null, rendered, error: null, vitals };
}

function exemplary(over: Partial<CrawlResult> = {}): CrawlResult {
  return {
    origin: "https://acme.example",
    robotsTxt: "User-agent: *\nAllow: /\nSitemap: https://acme.example/sitemap.xml",
    agentAccess: [],
    // `truncated: false` — a flat sitemap, read whole, which is what almost
    // every small business publishes and what the exemplary site has.
    sitemap: { present: true, urlCount: 12, truncated: false },
    llmsTxt: { present: true, firstLine: "# Acme Roofing" },
    sidecarErrors: { robots: null, llms: null, sitemap: null },
    homeHeaders: HEADERS,
    pages: [
      page("https://acme.example/"),
      page("https://acme.example/services", {
        title: "Roof repair services — Acme Roofing",
        metaDescription: "What we repair, how long it takes, and what a commercial roof job costs.",
        canonical: "https://acme.example/services",
        headings: [{ level: 1, text: "What we repair" }],
        links: [
          { rel: "icon", href: "/favicon.ico" },
          { rel: "canonical", href: "https://acme.example/services" },
        ],
      }),
    ],
    ...over,
  };
}

const exemplaryChecks = (): ChecksResult =>
  ({
    consistency: {
      phones: [
        {
          normalized: "3105550142",
          seenAs: ["(310) 555-0142"],
          pages: ["https://acme.example/"],
          linked: true,
        },
      ],
      emails: [],
      copyrightYears: [],
      newestCopyrightYear: null,
      pagesOffTemplate: [],
      sharedNavLinks: 2,
      pagesExamined: 2,
    },
  }) as unknown as ChecksResult;

const byKey = (checks: ReturnType<typeof runSiteChecks>, key: string) =>
  checks.find((c) => c.key === key);

describe("an ordinary careful site passes the whole battery", () => {
  const checks = runSiteChecks(exemplary(), exemplaryChecks(), "Acme Roofing");

  it("fails nothing", () => {
    const failed = checks
      .filter((c) => c.status === "fail")
      .map((c) => `${c.key} — ${c.evidence ?? "no evidence"}`);
    expect(failed, "a check an ordinary good site fails is measuring fashion, not care").toEqual(
      [],
    );
  });

  it("reaches a verdict on most of them rather than skipping its way to green", () => {
    // The cheap way to make the assertion above pass is to skip everything.
    // This is the guard on the guard.
    const t = tally(checks);
    expect(t.total).toBeGreaterThanOrEqual(50);
    expect(t.passed).toBe(t.total);
  });

  it("carries a receipt on every check that reached a verdict", () => {
    const verdicts = checks.filter((c) => c.status === "pass" || c.status === "fail");
    // Without this the loop passes vacuously when nothing reaches a verdict.
    expect(verdicts.length).toBeGreaterThan(0);
    for (const c of verdicts) {
      expect(c.evidence, `${c.key} reached a verdict with no receipt`).toBeTruthy();
    }
  });

  it("declares every key it promises", () => {
    for (const key of [
      ...TIER0_CHECK_KEYS,
      ...TIER1_CHECK_KEYS,
      ...TIER3_CHECK_KEYS,
      ...TIER2_DNS_CHECK_KEYS,
    ]) {
      expect(byKey(checks, key), `${key} was never produced`).toBeDefined();
    }
  });
});

describe("the four states, and the denominator that depends on them", () => {
  it("excludes not-applicable from the total, rather than passing it", () => {
    // The defect this whole shape exists to prevent: a site with no schema
    // silently scoring five free passes for schema it does not have.
    const noSchema = exemplary({
      pages: [
        page("https://acme.example/", { jsonLd: [] }),
        page("https://acme.example/services", { jsonLd: [] }),
      ],
    });
    const checks = runSiteChecks(noSchema, exemplaryChecks(), "Acme Roofing");
    const schema = checks.filter((c) => c.key.startsWith("schema-"));
    expect(schema.every((c) => c.status === "not-applicable")).toBe(true);

    // Only the schema checks that reached a verdict on the exemplary site can
    // leave its denominator. `schema-self-review` was already not-applicable
    // there — the fixture publishes no rating markup — so subtracting all five
    // would be the same arithmetic mistake this check exists to prevent.
    const baseline = runSiteChecks(exemplary(), exemplaryChecks(), "Acme Roofing");
    const hadVerdict = baseline.filter(
      (c) => c.key.startsWith("schema-") && (c.status === "pass" || c.status === "fail"),
    ).length;
    expect(tally(checks).total).toBe(tally(baseline).total - hadVerdict);
  });

  it("excludes unmeasured from the total too", () => {
    // Our gap, not theirs — and a denominator that counted it would print a
    // failure rate we caused.
    const noHeaders = exemplary({ homeHeaders: {} });
    const checks = runSiteChecks(noHeaders, exemplaryChecks(), "Acme Roofing");
    const headers = checks.filter((c) => c.key.startsWith("header-"));
    // Six security headers plus the version and compression checks are ours to
    // not know; the HSTS age check is not-applicable without an HSTS header.
    expect(headers.filter((c) => c.status === "unmeasured")).toHaveLength(8);
    expect(headers.filter((c) => c.status === "pass" || c.status === "fail")).toHaveLength(0);
  });

  it("never passes a check about a page when we read no pages", () => {
    // The single failure mode this codebase is built around. Scoped to the
    // checks that actually read a page: robots.txt and llms.txt are fetched
    // independently, and "no robots.txt, so nothing is disallowed" stays a
    // legitimate pass whether or not any page came back.
    const empty = exemplary({ pages: [], homeHeaders: {}, robotsTxt: null });
    const checks = runSiteChecks(empty, null, null);
    const fromPages = checks.filter(
      (c) =>
        !["robots-not-blocking", "robots-names-sitemap", "sitemap-coverage", "llms-txt"].includes(
          c.key,
        ),
    );
    expect(fromPages.filter((c) => c.status === "pass").map((c) => c.key)).toEqual([]);
  });

  it("treats a missing robots.txt as everything allowed, which is a real pass", () => {
    // The opposite error: no robots.txt genuinely means nothing is disallowed,
    // and calling that unmeasured would hide a true green.
    const checks = runSiteChecks(exemplary({ robotsTxt: null }), exemplaryChecks(), "Acme Roofing");
    expect(byKey(checks, "robots-not-blocking")?.status).toBe("pass");
    // But its sitemap line cannot be read from a file that is not there.
    expect(byKey(checks, "robots-names-sitemap")?.status).toBe("not-applicable");
  });
});

describe("each check fires on the thing it is named for", () => {
  const withText = (text: string) =>
    runSiteChecks(
      exemplary({ pages: [page("https://acme.example/", { text })] }),
      exemplaryChecks(),
      "Acme Roofing",
    );

  it("catches mojibake", () => {
    const c = byKey(withText("We repair the cityâ€™s commercial roofs."), "mojibake");
    expect(c?.status).toBe("fail");
    expect(c?.evidence).toContain("â€™");
  });

  it("catches lorem ipsum", () => {
    expect(byKey(withText("Lorem ipsum dolor sit amet."), "lorem")?.status).toBe("fail");
  });

  it("catches an unrendered template expression", () => {
    expect(byKey(withText("Call {{ business.phone }} today."), "template-leakage")?.status).toBe(
      "fail",
    );
  });

  it("does not flag the word null in honest prose", () => {
    // `null` and `undefined` are English. Flagging them would fail a page for
    // writing well, which is why only syntax is matched.
    expect(
      byKey(withText("We could not reject the null hypothesis."), "template-leakage")?.status,
    ).toBe("pass");
  });

  it("catches a javascript: no-op link", () => {
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/", {
            anchors: [{ href: "javascript:void(0)", text: "Book now", rel: "" }],
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "dead-links")?.status).toBe("fail");
  });

  it("does not flag a bare # link, which is how good disclosures are written", () => {
    const checks = runSiteChecks(
      exemplary({
        pages: [page("https://acme.example/", { anchors: [{ href: "#", text: "Menu", rel: "" }] })],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "dead-links")?.status).toBe("pass");
  });

  it("does not flag internal links on a site that itself lives at a dev-looking host", () => {
    // Found by building the report fixture, which is deliberately on a `.test`
    // domain so nothing can be mistaken for a client: every internal link fired.
    // A site served from `.local` or `.test` is not a site full of stray
    // staging links, and the same bug would have hit any client running an
    // internal tool.
    const checks = runSiteChecks(
      exemplary({
        origin: "https://acme.test",
        pages: [
          {
            url: "https://acme.test/",
            status: 200,
            raw: null,
            rendered: extract({
              anchors: [{ href: "https://acme.test/about", text: "About", rel: "" }],
            }),
            error: null,
          },
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "staging-links")?.status).toBe("pass");
  });

  it("catches a staging link", () => {
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/", {
            anchors: [{ href: "http://localhost:3000/about", text: "About", rel: "" }],
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "staging-links")?.status).toBe("fail");
  });

  it("catches an unedited social placeholder but not a real profile", () => {
    const fired = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/", {
            anchors: [{ href: "https://twitter.com/yourhandle", text: "Twitter", rel: "" }],
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(fired, "social-placeholders")?.status).toBe("fail");
    // The exemplary fixture links a real Facebook page and must stay green.
    expect(
      byKey(runSiteChecks(exemplary(), exemplaryChecks(), "Acme Roofing"), "social-placeholders")
        ?.status,
    ).toBe("pass");
  });

  it("catches an undialable tel: link", () => {
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/", {
            anchors: [{ href: "tel:call-us-today", text: "Call", rel: "" }],
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "tel-dialable")?.status).toBe("fail");
  });

  it("tolerates one vague link but not a page built of them", () => {
    const vague = (n: number) =>
      runSiteChecks(
        exemplary({
          pages: [
            page("https://acme.example/", {
              anchors: Array.from({ length: n }, (_, i) => ({
                href: `/post-${i}`,
                text: "Read more",
                rel: "",
              })),
            }),
          ],
        }),
        exemplaryChecks(),
        "Acme Roofing",
      );
    // A blog index with a few "read more"s is ordinary writing, not a finding.
    expect(byKey(vague(3), "link-text")?.status).toBe("pass");
    expect(byKey(vague(20), "link-text")?.status).toBe("fail");
  });

  it("catches a menu item that leads somewhere different on another page", () => {
    const drift: CrawlResult = exemplary({
      pages: [
        page("https://acme.example/", {
          anchors: [{ href: "/contact", text: "Contact", rel: "" }],
        }),
        page("https://acme.example/services", {
          anchors: [{ href: "/contact-us", text: "Contact", rel: "" }],
        }),
      ],
    });
    expect(
      byKey(runSiteChecks(drift, exemplaryChecks(), "Acme Roofing"), "nav-consistency")?.status,
    ).toBe("fail");
  });

  it("does not read a mega-menu as a menu that disagrees with itself", () => {
    // apple.com's word "Mac" links to /mac/, to two shop pages and to a support
    // page — the SAME four destinations on all twenty pages. The old rule
    // unioned the targets, counted four, and reported 18 menu items as leading
    // somewhere different depending on the page.
    const megaMenu = ["/mac/", "/shop/buy-mac", "/shop/mac-accessories", "/support/mac"].map(
      (href) => ({ href, text: "Mac", rel: "" }),
    );
    const same: CrawlResult = exemplary({
      pages: [
        page("https://acme.example/", { anchors: megaMenu }),
        page("https://acme.example/services", { anchors: megaMenu }),
      ],
    });
    const c = byKey(runSiteChecks(same, exemplaryChecks(), "Acme Roofing"), "nav-consistency");
    expect(c?.status).toBe("pass");
  });

  it("still catches drift when one page shares NO destination with another", () => {
    // The same four links, except this page's "Mac" reaches none of the four
    // the other page reaches. That is the finding the union rule was reaching
    // for and the intersection rule keeps.
    const drift: CrawlResult = exemplary({
      pages: [
        page("https://acme.example/", {
          anchors: [
            { href: "/mac/", text: "Mac", rel: "" },
            { href: "/shop/buy-mac", text: "Mac", rel: "" },
          ],
        }),
        page("https://acme.example/services", {
          anchors: [{ href: "/computers/apple", text: "Mac", rel: "" }],
        }),
      ],
    });
    expect(
      byKey(runSiteChecks(drift, exemplaryChecks(), "Acme Roofing"), "nav-consistency")?.status,
    ).toBe("fail");
  });

  it("reads the aria-label, not the visible text, when a link has one", () => {
    // Every "Learn more" on apple.com is written
    // `aria-label="Learn more about accessibility"` around a span reading
    // "Learn more". Sixty labelled links were reported as bare.
    const labelled = Array.from({ length: 20 }, (_, i) => ({
      href: `/post-${i}`,
      text: "Read more",
      rel: "",
      ariaLabel: `Read more about roof repair ${i}`,
    }));
    const checks = runSiteChecks(
      exemplary({ pages: [page("https://acme.example/", { anchors: labelled })] }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "link-text")?.status).toBe("pass");
  });

  it("counts a link whose aria-label is ALSO vague", () => {
    const bare = Array.from({ length: 20 }, (_, i) => ({
      href: `/post-${i}`,
      text: "A perfectly good label",
      rel: "",
      ariaLabel: "Read more",
    }));
    const checks = runSiteChecks(
      exemplary({ pages: [page("https://acme.example/", { anchors: bare })] }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    // The point is the destination, not which attribute carries it.
    expect(byKey(checks, "link-text")?.status).toBe("fail");
  });

  it("cannot judge link text on a report stored before aria-labels were captured", () => {
    // Built past `page()`, which fills the attribute in — the whole point here
    // is an extract that predates it. Absent is our gap, and must never read as
    // "this link has no label".
    const stored = page("https://acme.example/");
    const rendered = {
      ...stored.rendered!,
      anchors: [{ href: "/x", text: "Read more", rel: "", target: "" }],
    };
    const old = runSiteChecks(
      exemplary({ pages: [{ ...stored, rendered }] }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(old, "link-text")?.status).toBe("unmeasured");
  });

  it("names the true link total beside the capped one", () => {
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/", {
            anchors: [{ href: "/x", text: "Our services", rel: "", ariaLabel: "" }],
            anchorCount: 4000,
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    // Printing "all 1 links we read" as if 1 were the site's link count is the
    // capped-list mistake this codebase keeps having to fix.
    expect(byKey(checks, "link-text")?.evidence).toContain("4000");
  });

  it("folds query-string deep-links into the page they declare themselves to be", () => {
    // apple.com handed us /accessibility/features/ five times — ?vision,
    // ?hearing, ?speech, ?cognitive and bare — each declaring the bare URL
    // canonical. Compared as five pages they read as five sharing a headline
    // and five sharing a description. They are one page.
    const tabs = ["", "?vision", "?hearing", "?speech", "?cognitive"].map((q) =>
      page(`https://acme.example/services${q}`, {
        canonical: "https://acme.example/services",
        title: "Roof repair services — Acme Roofing",
        metaDescription: "What we repair, how long it takes, and what a commercial roof job costs.",
        headings: [{ level: 1, text: "What we repair" }],
      }),
    );
    const checks = runSiteChecks(
      exemplary({ pages: [page("https://acme.example/"), ...tabs] }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "h1-distinct")?.status).toBe("pass");
    expect(byKey(checks, "duplicate-descriptions")?.status).toBe("pass");
  });

  it("still catches two genuinely different pages sharing a headline", () => {
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/services", { headings: [{ level: 1, text: "Our work" }] }),
          page("https://acme.example/about", { headings: [{ level: 1, text: "Our work" }] }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "h1-distinct")?.status).toBe("fail");
  });

  it("does not fail three duplicates for correctly naming the page they duplicate", () => {
    // apple.com serves one comparison page at /airpods-4/compare/,
    // /airpods-max/compare/ and /airpods-pro/compare/, all three naming
    // /airpods/compare/ canonical and all three headlined the same. That is
    // what a canonical is FOR, and we failed it for doing the right thing.
    const dup = (path: string) =>
      page(`https://acme.example/${path}`, {
        canonical: "https://acme.example/compare",
        headings: [{ level: 1, text: "Compare our roof systems" }],
      });
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/"),
          page("https://acme.example/services", {
            headings: [{ level: 1, text: "What we repair" }],
          }),
          dup("flat/compare"),
          dup("metal/compare"),
          dup("tile/compare"),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "canonical-self")?.status).toBe("pass");
  });

  it("catches a canonical that contradicts the page it names", () => {
    // We read both pages, and they carry different headlines. This page has
    // told search engines to index something it is not.
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/", { headings: [{ level: 1, text: "Roof repair in Boise" }] }),
          page("https://acme.example/services", {
            canonical: "https://acme.example/",
            headings: [{ level: 1, text: "What we repair" }],
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    const c = byKey(checks, "canonical-self");
    expect(c?.status).toBe("fail");
    expect(c?.evidence).toContain("different headlines");
  });

  it("catches pages that name one target and disagree on their own headlines", () => {
    // Three different pages cannot all be duplicates of one page — and this
    // needs no access to the target at all, which we never crawled.
    const checks = runSiteChecks(
      exemplary({
        pages: [
          // A self-canonical page, so this is the disagreement rule firing and
          // not the whole-crawl backstop.
          page("https://acme.example/"),
          ...["a", "b", "c"].map((n) =>
            page(`https://acme.example/${n}`, {
              canonical: "https://acme.example/elsewhere",
              headings: [{ level: 1, text: `Page ${n}` }],
            }),
          ),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    const c = byKey(checks, "canonical-self");
    expect(c?.status).toBe("fail");
    expect(c?.evidence).toContain("different headlines");
  });

  it("catches a whole crawl naming one address, even with one headline everywhere", () => {
    // The backstop for a template that writes the site name as every h1 AND
    // canonicalises everything to the home page. A site cannot be one page
    // served at every address.
    const checks = runSiteChecks(
      exemplary({
        pages: ["a", "b", "c"].map((n) =>
          page(`https://acme.example/${n}`, {
            canonical: "https://acme.example/",
            headings: [{ level: 1, text: "Acme Roofing" }],
          }),
        ),
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "canonical-self")?.status).toBe("fail");
  });

  it("does not fail a duplicate whose target we never read", () => {
    // A target we never fetched is not evidence either way, and our gap must
    // not become their defect.
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/"),
          page("https://acme.example/services"),
          page("https://acme.example/roofing", { canonical: "https://acme.example/never-crawled" }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "canonical-self")?.status).toBe("pass");
  });

  it("does not ask a page that canonicalises away to name itself in its alternates", () => {
    const ALT = [
      { rel: "alternate", href: "https://acme.example/services", hreflang: "en" },
      { rel: "alternate", href: "https://acme.example/es/servicios", hreflang: "es" },
    ];
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/services", { links: ALT }),
          // A duplicate carrying its canonical's alternate set. Naming ITSELF
          // in there would be the mistake.
          page("https://acme.example/roof-repair", {
            canonical: "https://acme.example/services",
            links: ALT,
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "hreflang-self")?.status).toBe("pass");
  });

  it("does not fail a description that misses the band by two characters", () => {
    // apple.com failed twice at 50-170: a 172-character home page and a
    // 48-character specs page. Truncation is by pixel width; no character count
    // predicts it, so a tight band manufactures findings.
    const of = (n: number) => "a".repeat(n);
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/", { metaDescription: of(172) }),
          page("https://acme.example/services", { metaDescription: of(48) }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "description-length")?.status).toBe("pass");

    // A stub and a wall of text are still findings — that is what the band is for.
    for (const n of [12, 400]) {
      const bad = runSiteChecks(
        exemplary({ pages: [page("https://acme.example/", { metaDescription: of(n) })] }),
        exemplaryChecks(),
        "Acme Roofing",
      );
      expect(byKey(bad, "description-length")?.status).toBe("fail");
    }
  });

  it("records a missing llms.txt without counting it against the site", () => {
    // `checks.ts` already took llms.txt out of the Findability score because no
    // answer engine has published that it reads one. A red row is a grade-down,
    // so leaving it failing here contradicted a decision already made.
    const checks = runSiteChecks(
      exemplary({ llmsTxt: { present: false, firstLine: null } }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "llms-txt")?.status).toBe("not-applicable");
    expect(byKey(checks, "llms-txt")?.why).not.toMatch(/the one file/i);
    // Having one is still worth saying.
    expect(byKey(runSiteChecks(exemplary(), exemplaryChecks(), "Acme"), "llms-txt")?.status).toBe(
      "pass",
    );
  });

  it("does not pass a permissions-policy whose every directive is a wildcard", () => {
    // Measured in a browser: `geolocation=*` behaves identically to sending no
    // header at all. A check a site can green with a no-op is not a check.
    const withHeader = (v: string) =>
      byKey(
        runSiteChecks(
          exemplary({ homeHeaders: { ...HEADERS, "permissions-policy": v } }),
          exemplaryChecks(),
          "Acme Roofing",
        ),
        "header-permissions-policy",
      );
    expect(withHeader("camera=*, geolocation=*")?.status).toBe("fail");
    expect(withHeader("camera=(), geolocation=*")?.status).toBe("pass");
    expect(withHeader("camera=(self)")?.status).toBe("pass");
  });

  it("says what permissions-policy actually does, not what browsers already do", () => {
    const c = byKey(
      runSiteChecks(exemplary(), exemplaryChecks(), "Acme"),
      "header-permissions-policy",
    );
    // A cross-origin iframe is refused camera and geolocation with no header
    // set at all, and granted them the moment the SITE writes allow= on the
    // iframe. Nothing about it is quiet, and claiming otherwise is the shape of
    // overstatement that discredits every other line.
    expect(c?.why).not.toMatch(/quietly|embedded third party/i);
  });

  it("fails only the two referrer policies that leak more than sending nothing", () => {
    const rp = (v: string | null) => {
      const headers = { ...HEADERS };
      if (v === null) delete headers["referrer-policy"];
      else headers["referrer-policy"] = v;
      return byKey(
        runSiteChecks(exemplary({ homeHeaders: headers }), exemplaryChecks(), "Acme Roofing"),
        "header-referrer-policy",
      );
    };
    // Measured, from a page at /some/deep/path?secret=token123:
    //   no header / strict-origin-when-cross-origin  ->  Referer: http://host/
    //   unsafe-url / no-referrer-when-downgrade      ->  the whole address
    expect(rp("unsafe-url")?.status).toBe("fail");
    expect(rp("no-referrer-when-downgrade")?.status).toBe("fail");
    expect(rp("strict-origin-when-cross-origin")?.status).toBe("pass");
    expect(rp("no-referrer")?.status).toBe("pass");
    // Absent is neither: the site did nothing, and the browser's own default
    // does not leak the address. Blaming them for it would be as wrong as
    // crediting them for it.
    expect(rp(null)?.status).toBe("not-applicable");
    // A list: the browser takes the last value it understands.
    expect(rp("no-referrer, unsafe-url")?.status).toBe("fail");
    expect(rp("unsafe-url, strict-origin-when-cross-origin")?.status).toBe("pass");
  });

  it("does not say a form is unguarded when we watched it refuse an empty submit", () => {
    // viget.com's contact form is marked method="get" with nothing required —
    // and we pressed its button and watched it paint an error instead of
    // submitting. Publishing "the browser cannot stop a half-filled form" in
    // the same report as "the form showed an error rather than submitting" is
    // two answers to one question, and the probe already settled it.
    const crawl = exemplary({
      pages: [
        {
          ...page("https://acme.example/contact", {
            forms: [
              {
                kind: "enquiry",
                action: null,
                method: "get",
                fieldCount: 3,
                hasContactField: true,
                hasSubmit: true,
                fields: [
                  { type: "email", name: "email", autocomplete: "email", required: false },
                  { type: "tel", name: "phone", autocomplete: "tel", required: false },
                  { type: "textarea", name: "message", autocomplete: null, required: false },
                ],
              },
            ],
          }),
          formProbe: {
            url: "https://acme.example/contact",
            emptyRefused: true,
            emptyHow: "the form showed an error rather than submitting",
            invalidEmailRefused: true,
            invalidEmailHow: "the form showed an error rather than submitting",
            blocked: 0,
          },
        },
      ],
    });
    const checks = runSiteChecks(crawl, exemplaryChecks(), "Acme Roofing");
    expect(byKey(checks, "form-required")?.status).toBe("not-applicable");
    expect(byKey(checks, "form-required")?.evidence).toContain("its script does the checking");
    expect(byKey(checks, "form-method")?.status).toBe("not-applicable");
    // The lints that hold whatever submits the form are untouched.
    expect(byKey(checks, "form-field-types")?.status).toBe("pass");
  });

  it("still fails a bare GET form when no probe watched it", () => {
    // Markup is a prediction. Without an observation to overrule it, it stands.
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/contact", {
            forms: [
              {
                kind: "enquiry",
                action: null,
                method: "get",
                fieldCount: 2,
                hasContactField: true,
                hasSubmit: true,
                fields: [
                  { type: "email", name: "email", autocomplete: "email", required: false },
                  { type: "textarea", name: "message", autocomplete: null, required: false },
                ],
              },
            ],
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "form-required")?.status).toBe("fail");
    expect(byKey(checks, "form-method")?.status).toBe("fail");
  });

  it("will not claim a sitemap gap it did not finish reading", () => {
    // viget.com publishes a sitemap INDEX with 35 children holding 1,636 URLs.
    // We followed the first few, counted 66, and reported that 179 of their own
    // pages were missing from their sitemap. Every number in that sentence was
    // ours.
    const truncated = runSiteChecks(
      exemplary({ sitemap: { present: true, urlCount: 66, sample: [], truncated: true } }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(truncated, "sitemap-coverage")?.status).toBe("unmeasured");

    // Absent means the run predates the field, which is "we do not know" and
    // not "we read the whole thing".
    const older = runSiteChecks(
      exemplary({ sitemap: { present: true, urlCount: 66, sample: [] } }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(older, "sitemap-coverage")?.status).toBe("unmeasured");
  });

  it("catches a page with no h1 at all", () => {
    const none = runSiteChecks(
      exemplary({ pages: [page("https://acme.example/", { headings: [] })] }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(none, "h1-present")?.status).toBe("fail");
    // And says nothing about crowding, which is a separate question this page
    // does not raise.
    expect(byKey(none, "h1-one-headline")?.status).toBe("pass");
  });

  it("lets a second h1 alone and catches a third", () => {
    // Two has a standard, correct cause — a visually-hidden headline beside the
    // visible one — and 28 of the corpus's 44 multi-h1 pages sit at exactly two.
    const heads = (n: number) =>
      runSiteChecks(
        exemplary({
          pages: [
            page("https://acme.example/", {
              headings: Array.from({ length: n }, (_, i) => ({ level: 1, text: `Heading ${i}` })),
            }),
          ],
        }),
        exemplaryChecks(),
        "Acme Roofing",
      );
    expect(byKey(heads(2), "h1-one-headline")?.status).toBe("pass");
    expect(byKey(heads(3), "h1-one-headline")?.status).toBe("fail");
    // A crowded page still HAS a headline, so the other row stays green.
    expect(byKey(heads(3), "h1-present")?.status).toBe("pass");
    expect(byKey(heads(33), "h1-one-headline")?.evidence).toContain("has 33");
  });

  it("catches each security header individually", () => {
    const { "x-frame-options": _dropped, ...rest } = HEADERS;
    const checks = runSiteChecks(
      exemplary({ homeHeaders: rest }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "header-x-frame-options")?.status).toBe("fail");
    // And only that one — the value of splitting the aggregate is that five
    // stay green and name themselves.
    expect(byKey(checks, "header-content-security-policy")?.status).toBe("pass");
  });

  it("catches a version number in the server header", () => {
    const checks = runSiteChecks(
      exemplary({ homeHeaders: { ...HEADERS, server: "nginx/1.18.0" } }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "header-version-leak")?.status).toBe("fail");
  });

  it("catches a blanket Disallow but not a rule aimed at one crawler", () => {
    const blocked = runSiteChecks(
      exemplary({ robotsTxt: "User-agent: *\nDisallow: /" }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(blocked, "robots-not-blocking")?.status).toBe("fail");

    // A policy about one bot is a decision, not an accident.
    const targeted = runSiteChecks(
      exemplary({ robotsTxt: "User-agent: SemrushBot\nDisallow: /\n\nUser-agent: *\nAllow: /" }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(targeted, "robots-not-blocking")?.status).toBe("pass");
  });

  it("does not read a Disallow: / in another crawler's group as a blanket block", () => {
    // Wix-shaped: the wildcard group allows everything; PetalBot's group blocks itself.
    const wix = runSiteChecks(
      exemplary({ robotsTxt: "User-agent: *\nAllow: /\n\nUser-agent: PetalBot\nDisallow: /\n" }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(wix, "robots-not-blocking")?.status).toBe("pass");

    // The wildcard group disallows only a section; GPTBot's group blocks itself.
    const section = runSiteChecks(
      exemplary({
        robotsTxt: "User-agent: *\nDisallow: /wp-admin/\n\nUser-agent: GPTBot\nDisallow: /\n",
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(section, "robots-not-blocking")?.status).toBe("pass");

    // Still a fail when the blanket rule comes after a crawler-specific group.
    const afterGroup = runSiteChecks(
      exemplary({ robotsTxt: "User-agent: Googlebot\nDisallow:\n\nUser-agent: *\nDisallow: /" }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(afterGroup, "robots-not-blocking")?.status).toBe("fail");
  });

  it("reads the wildcard rules the way the crawl does: longest match, and /* covers the root", () => {
    const status = (robotsTxt: string) =>
      byKey(
        runSiteChecks(exemplary({ robotsTxt }), exemplaryChecks(), "Acme Roofing"),
        "robots-not-blocking",
      )?.status;
    // Blocked for everyone, spelled two more ways.
    expect(status("User-agent: *\nDisallow: /*\n")).toBe("fail");
    expect(status("User-agent: *\nDisallow: / # closed\n")).toBe("fail");
    // An Allow that covers the root and is at least as long wins.
    expect(status("User-agent: *\nDisallow: /\nAllow: /*\n")).toBe("pass");
    // An equal-length Allow wins a tie, whichever line came first.
    expect(status("User-agent: *\nDisallow: /\nAllow: /\n")).toBe("pass");
    // Two wildcard groups are one group.
    expect(status("User-agent: *\nDisallow: /\n\nUser-agent: *\nAllow: /*\n")).toBe("pass");
    // Only the home page open, every other page shut, is a blanket block
    // (review round 3): the rule deciding an ordinary page covers the root.
    expect(status("User-agent: *\nAllow: /$\nDisallow: /\n")).toBe("fail");
    // RFC 9309 allows a lone CR as a line ending.
    expect(status("User-agent: *\rDisallow: /\r")).toBe("fail");
    // A rule that matches only some paths never turns a blanket block into a
    // pass, whatever letters it holds (review round 4).
    for (const extra of [
      "Disallow: /a",
      "Allow: /a",
      "Allow: /an",
      "Allow: /*-",
      "Allow: /*page",
      "Allow: /*e$",
      "Allow: /*a",
      "Allow: /blog/",
      "Allow: /*.html$",
    ]) {
      expect(status(`User-agent: *\nDisallow: /\n${extra}\n`), extra).toBe("fail");
    }
    // Section rules alone are not a blanket block.
    for (const only of ["Disallow: /*.php", "Disallow: /*?", "Disallow: /*/", "Disallow: /$"]) {
      expect(status(`User-agent: *\n${only}\n`), only).toBe("pass");
    }
    // Every spelling of "everything" blocks, and an everything-Allow at least as
    // long lifts it.
    // A shorter everything-Allow does not lift a longer everything-Disallow.
    expect(status("User-agent: *\nDisallow: /*\nAllow: /\n")).toBe("fail");
    for (const all of ["Disallow: /*$", "Disallow: *", "Disallow: /**"]) {
      expect(status(`User-agent: *\n${all}\n`), all).toBe("fail");
    }
    // Only the wildcard groups decide: a bot whose name holds a "*", or an
    // empty User-agent line, is not everyone.
    expect(status("User-agent: *\nDisallow: /\n\nUser-agent: bad*bot\nAllow: /\n")).toBe("fail");
    expect(status("User-agent:\nDisallow: /\n\nUser-agent: *\nAllow: /\n")).toBe("pass");
    // Home page only is not the whole site.
    expect(status("User-agent: *\nDisallow: /$\n")).toBe("pass");
  });

  it("quotes the line that blocks the site, not a line the file does not have", () => {
    const c = byKey(
      runSiteChecks(
        exemplary({ robotsTxt: "User-agent: *\nDisallow: /* # closed\n" }),
        exemplaryChecks(),
        "Acme Roofing",
      ),
      "robots-not-blocking",
    );
    expect(c?.evidence).toBe("Disallow: /* applies to every crawler");
  });

  it("catches schema pointing at a domain they no longer use", () => {
    const old = JSON.stringify({
      "@type": "Organization",
      name: "Acme Roofing",
      url: "https://old-acme-roofing.example",
      logo: "https://acme.example/logo.png",
    });
    const checks = runSiteChecks(
      exemplary({ pages: [page("https://acme.example/", { jsonLd: [old] })] }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "schema-url-matches")?.status).toBe("fail");
  });

  it("catches a schema phone that is not the one on the page", () => {
    const wrong = JSON.stringify({
      "@type": "Organization",
      name: "Acme Roofing",
      url: "https://acme.example",
      logo: "/logo.png",
      telephone: "(208) 555-9999",
    });
    const checks = runSiteChecks(
      exemplary({ pages: [page("https://acme.example/", { jsonLd: [wrong] })] }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "schema-phone-matches")?.status).toBe("fail");
  });

  it("will not call a large all-first-party site analytics-free", () => {
    // apple.com: 47 scripts, every one its own, telemetry inside the bundle.
    // Markup cannot see it, so we do not get to call it absent.
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/", {
            scriptSrcs: Array.from({ length: 12 }, (_, i) => `/ac/built/${i}.js`),
            inlineScriptUrls: [],
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "analytics")?.status).toBe("unmeasured");
  });

  it("catches a site with no analytics at all", () => {
    const checks = runSiteChecks(
      exemplary({ pages: [page("https://acme.example/", { scriptSrcs: ["/js/main.js"] })] }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "analytics")?.status).toBe("fail");
  });

  it("reports a sitemap thinner than the site's own linking", () => {
    const checks = runSiteChecks(
      exemplary({
        sitemap: { present: true, urlCount: 1, truncated: false },
        pages: [
          page("https://acme.example/", {
            anchors: ["/a", "/b", "/c", "/d"].map((href) => ({ href, text: href, rel: "" })),
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "sitemap-coverage")?.status).toBe("fail");
  });

  // W3 (TEC-01, SEO-06): read as this site's pages, reported as its own fault.
  it("fails a sitemap written on another scheme or host, naming an example", () => {
    const checks = runSiteChecks(
      exemplary({
        sitemap: { present: true, urlCount: 83, truncated: false },
        selection: {
          pagesConsidered: 84,
          sitemapSource: "https://acme.example/sitemap.xml",
          sitemapOffOrigin: 83,
          sitemapOffOriginExample: "http://www.acme.example/",
        },
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    const c = byKey(checks, "sitemap-same-host");
    expect(c?.status).toBe("fail");
    expect(c?.evidence).toContain("83 of the 83");
    expect(c?.evidence).toContain("http://www.acme.example/");
  });

  it("passes a sitemap on the site's own address, and is unmeasured on a row that predates the count", () => {
    const sel = {
      pagesConsidered: 3,
      sitemapSource: "https://acme.example/sitemap.xml",
      sitemapOffOrigin: 0,
      sitemapOffOriginExample: null,
    };
    const ok = runSiteChecks(
      exemplary({ sitemap: { present: true, urlCount: 3, truncated: false }, selection: sel }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(ok, "sitemap-same-host")?.status).toBe("pass");
    const older = runSiteChecks(
      exemplary({ sitemap: { present: true, urlCount: 3, truncated: false } }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(older, "sitemap-same-host")?.status).toBe("unmeasured");
  });
});

describe("Tier 1 — each check fires on the thing it is named for", () => {
  const one = (over: Partial<PageExtract>) =>
    runSiteChecks(
      exemplary({ pages: [page("https://acme.example/", over)] }),
      exemplaryChecks(),
      "Acme Roofing",
    );

  it("catches the noindex a staging site leaves behind", () => {
    // The highest-value check in the battery: nothing on the page looks wrong,
    // the owner cannot see it, and it removes them from search entirely.
    const c = byKey(
      one({ metas: { charset: "utf-8", robots: "noindex, nofollow" } }),
      "meta-noindex",
    );
    expect(c?.status).toBe("fail");
    expect(c?.evidence).toContain("noindex");
  });

  it("does not read an ordinary robots meta as noindex", () => {
    expect(
      byKey(
        one({ metas: { charset: "utf-8", robots: "index, follow, max-snippet:-1" } }),
        "meta-noindex",
      )?.status,
    ).toBe("pass");
  });

  it("catches a missing charset, which is what turns apostrophes into mojibake", () => {
    expect(byKey(one({ metas: {} }), "meta-charset")?.status).toBe("fail");
  });

  it("catches every page pointing its canonical at the home page", () => {
    // The headlines are what make these two DIFFERENT pages. Two addresses
    // serving one page, with one headline between them, is a duplicate handled
    // properly — and is tested for separately.
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/", { headings: [{ level: 1, text: "Roof repair in Boise" }] }),
          page("https://acme.example/services", {
            canonical: "https://acme.example/",
            headings: [{ level: 1, text: "What we repair" }],
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "canonical-self")?.status).toBe("fail");
  });

  it("forgives a trailing slash and a www, which are not what that check is about", () => {
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/services", {
            canonical: "https://www.acme.example/services/",
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "canonical-self")?.status).toBe("pass");
  });

  it("catches a canonical left pointing at a staging host", () => {
    const checks = one({ canonical: "https://acme.staging.example/" });
    expect(byKey(checks, "canonical-origin")?.status).toBe("fail");
  });

  it("catches a missing favicon", () => {
    expect(
      byKey(
        one({ links: [{ rel: "canonical", href: "https://acme.example/" }] }),
        "favicon-declared",
      )?.status,
    ).toBe("fail");
  });

  it("catches a relative og:image, which renders no card anywhere", () => {
    expect(byKey(one({ social: { "og:image": "/og.jpg" } }), "og-image-absolute")?.status).toBe(
      "fail",
    );
  });

  it("skips the og:image check entirely when there is no og:image", () => {
    // Not a failure — this site declares no share image, which the meta section
    // already reports. Two headings for one gap reads as two problems.
    expect(byKey(one({ social: {} }), "og-image-absolute")?.status).toBe("not-applicable");
  });

  it("tolerates a long title but not an absurd one", () => {
    expect(
      byKey(one({ title: "Acme Roofing — Commercial Roof Repair in Boise, Idaho" }), "title-length")
        ?.status,
    ).toBe("pass");
    expect(byKey(one({ title: "A".repeat(120) }), "title-length")?.status).toBe("fail");
  });

  it("catches the same description repeated on every page", () => {
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/"),
          page("https://acme.example/services", { canonical: "https://acme.example/services" }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    // Both pages inherit the base description in this fixture.
    expect(byKey(checks, "duplicate-descriptions")?.status).toBe("fail");
  });

  it("catches an email field a phone keyboard cannot help with", () => {
    const checks = one({
      forms: [
        {
          kind: "enquiry",
          action: "/enquiry",
          method: "post",
          fieldCount: 2,
          hasContactField: true,
          hasSubmit: true,
          fields: [
            { type: "text", name: "email", autocomplete: "email", required: true },
            { type: "textarea", name: "message", autocomplete: null, required: true },
          ],
        },
      ],
    });
    const c = byKey(checks, "form-field-types");
    expect(c?.status).toBe("fail");
    expect(c?.evidence).toContain('type="text"');
  });

  it("catches an enquiry form that submits with GET", () => {
    const checks = one({
      forms: [
        {
          kind: "enquiry",
          action: "/enquiry",
          method: "get",
          fieldCount: 2,
          hasContactField: true,
          hasSubmit: true,
          fields: [{ type: "email", name: "email", autocomplete: "email", required: true }],
        },
      ],
    });
    expect(byKey(checks, "form-method")?.status).toBe("fail");
  });

  it("calls an unrecognised third-party form endpoint unmeasured, never broken", () => {
    // Our provider list will always be incomplete. Reporting a working in-house
    // endpoint as broken is the false alarm that costs a prospect's trust in
    // every other line of the report.
    const checks = one({
      forms: [
        {
          kind: "enquiry",
          action: "https://forms.some-agency.example/submit/abc",
          method: "post",
          fieldCount: 2,
          hasContactField: true,
          hasSubmit: true,
          fields: [{ type: "email", name: "email", autocomplete: "email", required: true }],
        },
      ],
    });
    expect(byKey(checks, "form-action")?.status).toBe("unmeasured");
  });

  it("recognises a known provider and passes it", () => {
    const checks = one({
      forms: [
        {
          kind: "enquiry",
          action: "https://formspree.io/f/xyzabc",
          method: "post",
          fieldCount: 2,
          hasContactField: true,
          hasSubmit: true,
          fields: [{ type: "email", name: "email", autocomplete: "email", required: true }],
        },
      ],
    });
    expect(byKey(checks, "form-action")?.status).toBe("pass");
  });

  it("skips hreflang on a monolingual site rather than passing it", () => {
    expect(byKey(one({}), "hreflang-self")?.status).toBe("not-applicable");
  });

  it("catches an hreflang set that does not name itself", () => {
    const checks = one({
      links: [
        { rel: "icon", href: "/favicon.ico" },
        { rel: "canonical", href: "https://acme.example/" },
        { rel: "alternate", href: "https://acme.example/es/", hreflang: "es" },
      ],
    });
    expect(byKey(checks, "hreflang-self")?.status).toBe("fail");
  });
});

describe("Tier 3 — what the browser itself reported", () => {
  const withVitals = (v: Partial<NonNullable<PageCapture["vitals"]>>) =>
    runSiteChecks(
      exemplary({ pages: [page("https://acme.example/", {}, { ...CLEAN_VITALS, ...v })] }),
      exemplaryChecks(),
      "Acme Roofing",
    );

  it("catches a JavaScript error, which no amount of markup reading can reach", () => {
    // W4: a THROWN error, which the crawl now records apart from console lines.
    const c = byKey(
      withVitals({ scriptErrors: ["TypeError: n.slice is not a function"] }),
      "console-errors",
    );
    expect(c?.status).toBe("fail");
    expect(c?.evidence).toContain("TypeError");
  });

  it("catches a page that scrolls sideways on a phone", () => {
    const c = byKey(withVitals({ overflowAt375: 84 }), "mobile-overflow");
    expect(c?.status).toBe("fail");
    expect(c?.evidence).toContain("84px");
  });

  it("forgives a few pixels, which is a scrollbar and not a layout bug", () => {
    expect(byKey(withVitals({ overflowAt375: 3 }), "mobile-overflow")?.status).toBe("pass");
  });

  it("blames the site for its own broken file", () => {
    const c = byKey(
      withVitals({
        failedRequests: [
          { url: "https://acme.example/css/main.css", status: 404, firstParty: true },
        ],
      }),
      "failed-requests",
    );
    expect(c?.status).toBe("fail");
  });

  it("does not blame the site for a third party that failed", () => {
    // An ad blocker, our network, or somebody else's outage. Reporting it as
    // their broken site is the exact error this codebase exists to avoid.
    const c = byKey(
      withVitals({
        failedRequests: [
          {
            url: "https://connect.facebook.net/en_US/fbevents.js",
            status: null,
            firstParty: false,
          },
        ],
      }),
      "failed-requests",
    );
    expect(c?.status).toBe("pass");
  });

  it("catches text too small to read", () => {
    const c = byKey(
      withVitals({ tinyText: { count: 6, sample: "Terms and conditions apply" } }),
      "tiny-text",
    );
    expect(c?.status).toBe("fail");
    expect(c?.evidence).toContain("Terms and conditions");
  });

  it("catches an image downloaded far larger than it is drawn", () => {
    const c = byKey(
      withVitals({
        oversizedImages: [
          { src: "https://acme.example/hero.jpg", naturalWidth: 4000, renderedWidth: 600 },
        ],
      }),
      "oversized-images",
    );
    expect(c?.status).toBe("fail");
    expect(c?.evidence).toContain("4000px");
  });

  it("is unmeasured on a report stored before the browser recorded any of this", () => {
    // Not "nothing went wrong" — the opposite claim, and the one that would
    // matter most to get wrong.
    const stored = runSiteChecks(
      exemplary({ pages: [page("https://acme.example/", {}, null)] }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    for (const key of TIER3_CHECK_KEYS) {
      expect(byKey(stored, key)?.status, key).toBe("unmeasured");
    }
  });
});

/**
 * Five faults the stored corpus found when the current battery was re-scored
 * over 29 sites we had already crawled (see `scripts/replay-checks.mts`).
 *
 * Every one of them accused a site of something it had not done, which is the
 * only bug shape in this report that costs anything: a missed finding is a
 * missed sale, and an invented one is a stranger reading a confident sentence
 * about their site that is false. Each test below is the exact shape the corpus
 * produced, not a contrived one.
 */
describe("faults the stored corpus found", () => {
  it("reads a logo published as an ImageObject, which is how SEO plugins emit it", () => {
    // NINE of the fifteen sites we reported as "missing logo" published this.
    const asObject = JSON.stringify({
      "@type": "Organization",
      name: "Acme Roofing",
      url: "https://acme.example",
      logo: { "@type": "ImageObject", url: "https://acme.example/logo.png" },
    });
    const checks = runSiteChecks(
      exemplary({ pages: [page("https://acme.example/", { jsonLd: [asObject] })] }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "schema-org-complete")?.status).toBe("pass");
  });

  it("follows a logo declared as an @id reference into the node it names", () => {
    const graph = JSON.stringify({
      "@graph": [
        {
          "@type": "Organization",
          name: "Acme Roofing",
          url: "https://acme.example",
          logo: { "@id": "https://acme.example/#logo" },
        },
        {
          "@type": "ImageObject",
          "@id": "https://acme.example/#logo",
          url: "https://acme.example/logo.png",
        },
      ],
    });
    const checks = runSiteChecks(
      exemplary({ pages: [page("https://acme.example/", { jsonLd: [graph] })] }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "schema-org-complete")?.status).toBe("pass");
  });

  it("still fails an @id that names a node the page never declares", () => {
    const dangling = JSON.stringify({
      "@type": "Organization",
      name: "Acme Roofing",
      url: "https://acme.example",
      logo: { "@id": "https://acme.example/#nowhere" },
    });
    const checks = runSiteChecks(
      exemplary({ pages: [page("https://acme.example/", { jsonLd: [dangling] })] }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "schema-org-complete")?.status).toBe("fail");
    expect(byKey(checks, "schema-org-complete")?.evidence).toContain("logo");
  });

  it("resolves a relative schema url against the page it was declared on", () => {
    // airstrip.com publishes exactly this and we told them it pointed nowhere.
    const relative = JSON.stringify({
      "@type": "Organization",
      name: "Acme Roofing",
      url: "/",
      logo: "https://acme.example/logo.png",
    });
    const checks = runSiteChecks(
      exemplary({ pages: [page("https://acme.example/", { jsonLd: [relative] })] }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "schema-url-matches")?.status).toBe("pass");
    // The resolved address, not the "/" — printing the raw declaration back at
    // someone who passed reads as a bug in the report.
    expect(byKey(checks, "schema-url-matches")?.evidence).toContain("acme.example");
  });

  it("does not read ordinary copy about the future as an unfinished site", () => {
    // Both of these were real fails: a working careers page, and a locations
    // list announcing a new store.
    const prose = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/", {
            text: "Our list of open positions changes, so check back soon. Boise, ID (Coming Soon)",
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(prose, "under-construction")?.status).toBe("pass");
  });

  it("still catches a page whose own headline says it is unfinished", () => {
    const headline = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/gallery", {
            headings: [{ level: 1, text: "Coming soon" }],
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(headline, "under-construction")?.status).toBe("fail");
    expect(byKey(headline, "under-construction")?.evidence).toContain("Coming soon");
  });

  it("accepts a title that names the business but drops the category words", () => {
    // "Worthe Real Estate Group" vs "Worthe — Over 7,000,000 SF of properties in
    // the Los Angeles area". A good title, scored a fail.
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/", {
            title: "Acme — Commercial roof repair across the Treasure Valley",
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing Group LLC",
    );
    expect(byKey(checks, "name-in-title")?.status).toBe("pass");
  });

  it("skips a leading article when taking the distinctive word of a name", () => {
    const checks = runSiteChecks(
      exemplary({ pages: [page("https://acme.example/", { title: "The Pointe" })] }),
      exemplaryChecks(),
      "The Pointe Burbank",
    );
    expect(byKey(checks, "name-in-title")?.status).toBe("pass");
  });

  it("still fails a title that never names the business at all", () => {
    const checks = runSiteChecks(
      exemplary({ pages: [page("https://acme.example/", { title: "Your Thermistor Experts" })] }),
      exemplaryChecks(),
      "QTI Sensing Solutions",
    );
    expect(byKey(checks, "name-in-title")?.status).toBe("fail");
  });

  it("does not call an outbound http link a lapse in the site's own security", () => {
    // Three of four fails were `http://www.facebook.com/…` and the like.
    // Following one navigates AWAY; the padlock on the page they left is
    // untouched, and the destination redirects to https anyway.
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/", {
            anchors: [
              {
                href: "http://www.facebook.com/acmeroofing",
                text: "Facebook",
                rel: "",
                target: "",
              },
              { href: "http://www.chamberofcommerce.org/", text: "Chamber", rel: "", target: "" },
            ],
            anchorCount: 2,
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "insecure-links")?.status).toBe("pass");
  });

  it("says it did not try a form, rather than that the site has none", () => {
    // All 29 sites in the stored corpus were told "we found no enquiry form to
    // try" — five of them while publishing a form we had simply never pressed,
    // because the probe did not exist when they were crawled. A choice of ours,
    // stated as a fact about their site.
    const notTried = runSiteChecks(exemplary(), exemplaryChecks(), "Acme Roofing");
    for (const key of ["form-rejects-empty", "form-rejects-bad-email"]) {
      expect(byKey(notTried, key)?.status, key).toBe("unmeasured");
      expect(byKey(notTried, key)?.evidence, key).toBe("we did not try a form on this run");
    }

    // And when we DID look and the site has no form, that is its own answer.
    const looked = runSiteChecks(
      exemplary({
        pages: exemplary().pages.map((p) => ({ ...p, formProbe: null })),
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    for (const key of ["form-rejects-empty", "form-rejects-bad-email"]) {
      expect(byKey(looked, key)?.status, key).toBe("not-applicable");
      expect(byKey(looked, key)?.evidence, key).toContain("no enquiry form");
    }
  });

  it("still catches a link back to the site's own http address", () => {
    const checks = runSiteChecks(
      exemplary({
        pages: [
          page("https://acme.example/", {
            anchors: [
              { href: "http://www.acme.example/services", text: "Services", rel: "", target: "" },
            ],
            anchorCount: 1,
          }),
        ],
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    expect(byKey(checks, "insecure-links")?.status).toBe("fail");
    expect(byKey(checks, "insecure-links")?.evidence).toContain("acme.example/services");
  });
});

describe("sitemap-coverage compares addresses the way a crawler does", () => {
  // Every case here is a real site that was told its own pages were missing
  // from a sitemap they were in. The sitemap is read whole (`urlCount` equals
  // the sample) so the per-page comparison runs rather than the count shortcut.
  const site = (sample: string[], pages: PageCapture[]) =>
    runSiteChecks(
      exemplary({
        sitemap: { present: true, urlCount: sample.length, sample, truncated: false },
        pages,
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
  const home = (hrefs: string[], over: Partial<PageExtract> = {}) =>
    page("https://acme.example/", {
      anchors: hrefs.map((href) => ({ href, text: href, rel: "" })),
      ...over,
    });

  it("does not fail a sitemap that lists http:// while the site serves https://", () => {
    // richardmacdonald.com: every sitemap URL is http://, the crawl ran over
    // https://, and a key that kept the scheme named all 52 pages as missing.
    const checks = site(["http://acme.example/", "http://acme.example/a"], [home(["/a"])]);
    expect(byKey(checks, "sitemap-coverage")?.status).toBe("pass");
  });

  it("does not fail a sitemap that percent-encodes what the page links raw", () => {
    // coyote.us links to `/courses/arts-&-crafts-`; its sitemap lists
    // `/courses/arts-%26-crafts-`. One address to every browser and crawler.
    const checks = site(
      ["https://acme.example/", "https://acme.example/courses/arts-%26-crafts-"],
      [home(["/courses/arts-&-crafts-"])],
    );
    expect(byKey(checks, "sitemap-coverage")?.status).toBe("pass");
  });

  it("does not fail a sitemap that lists www. while the site links bare", () => {
    const checks = site(
      ["https://www.acme.example/", "https://www.acme.example/a"],
      [home(["/a"])],
    );
    expect(byKey(checks, "sitemap-coverage")?.status).toBe("pass");
  });

  it("does not demand a page the site itself hides from search", () => {
    // vascularperfusion.solutions: `/cart` carries robots noindex, the same
    // report flagged it under meta-noindex, and then called it missing from
    // the sitemap. Two rows, opposite complaints, one page.
    const checks = site(
      ["https://acme.example/", "https://acme.example/a"],
      [
        home(["/cart", "/a"]),
        page("https://acme.example/cart", {
          anchors: [],
          metas: { charset: "utf-8", robots: "noindex" },
        }),
        page("https://acme.example/a", { anchors: [] }),
      ],
    );
    expect(byKey(checks, "sitemap-coverage")?.status).toBe("pass");
  });

  it("does not demand an alias whose canonical the sitemap already lists", () => {
    // preveta.com, richardmacdonald.com and sapidyne.com all serve `/home/`
    // beside `/`, each declaring the canonical `/`. The sitemap lists `/`.
    const checks = site(
      ["https://acme.example/", "https://acme.example/a"],
      [
        home(["/home/", "/a"]),
        page("https://acme.example/home/", { anchors: [], canonical: "https://acme.example/" }),
        page("https://acme.example/a", { anchors: [] }),
      ],
    );
    expect(byKey(checks, "sitemap-coverage")?.status).toBe("pass");
  });

  it("still reports a linked page we never read that the sitemap omits", () => {
    // GUARD for the exclusions above: a link with no crawled page behind it has
    // no canonical and no robots meta to excuse it. That is a real gap.
    const checks = site(["https://acme.example/"], [home(["/secret"])]);
    expect(byKey(checks, "sitemap-coverage")?.status).toBe("fail");
    expect(byKey(checks, "sitemap-coverage")?.evidence).toContain("/secret");
  });

  it("does not demand a sitemap entry for a file the site links to", () => {
    // sapidyne.com links 33 PDFs and images under /uploads/; theburbankstudios.com
    // links 85 more under /api/media/file/ and /images/. Those WERE the finding:
    // 37 and 90 "missing pages", almost every one of them a download. A sitemap
    // lists pages, and a brochure is not one.
    const checks = site(
      ["https://acme.example/", "https://acme.example/a"],
      [
        home(["/a", "/brochure.pdf", "/uploads/hero_orig.png", "/api/media/file/plan.jpg"]),
        page("https://acme.example/a", { anchors: [] }),
      ],
    );
    expect(byKey(checks, "sitemap-coverage")?.status).toBe("pass");
  });

  it("still demands a sitemap entry for a page served under a page extension", () => {
    // GUARD for the exclusion above. sapidyne.com serves its store under .html
    // and theburbankstudios.com serves its whole site that way; excusing every
    // dotted address would excuse those real pages with the downloads.
    const checks = site(["https://acme.example/"], [home(["/store/rack-set.html"])]);
    expect(byKey(checks, "sitemap-coverage")?.status).toBe("fail");
    expect(byKey(checks, "sitemap-coverage")?.evidence).toContain("/store/rack-set.html");
  });

  it("counts a sitemap entry that is a confirmed alias of the page linked", () => {
    // vascularperfusion.solutions: Squarespace serves the homepage at `/` and at
    // `/home`, both declaring one canonical, and its sitemap lists `/home`. The
    // fold ran on the LINKED side only, so the sitemap entry never met the
    // address it lists and the site was told its homepage was missing.
    const checks = site(
      ["https://acme.example/home"],
      [
        home(["/"]),
        page("https://acme.example/home", { anchors: [], canonical: "https://acme.example/" }),
      ],
    );
    expect(byKey(checks, "sitemap-coverage")?.status).toBe("pass");
  });

  it("compares a path that does not decode as written rather than dropping it", () => {
    // GUARD: a lone `%` throws in decodeURIComponent. The address must survive
    // the comparison, not vanish from it.
    const checks = site(["https://acme.example/", "https://acme.example/100%"], [home(["/100%"])]);
    expect(byKey(checks, "sitemap-coverage")?.status).toBe("pass");
  });
});

describe("content checks count the pages a site actually publishes", () => {
  const run = (pages: PageCapture[]) =>
    runSiteChecks(exemplary({ pages }), exemplaryChecks(), "Acme Roofing");

  it("counts an alias and its canonical as one page without a headline", () => {
    // preveta.com serves `/` and `/home/`, both declaring `/`. Counted apart
    // they doubled every homepage finding: "2 of 20 have no headline", both
    // of them the same page.
    const checks = run([
      page("https://acme.example/", { headings: [] }),
      page("https://acme.example/home/", { headings: [], canonical: "https://acme.example/" }),
      page("https://acme.example/services", { headings: [{ level: 1, text: "What we repair" }] }),
    ]);
    const c = byKey(checks, "h1-present");
    expect(c?.status).toBe("fail");
    expect(c?.evidence).toMatch(/^1 of 2\b/);
  });

  it("does not fail a headline missing from a page the site hides from search", () => {
    const checks = run([
      page("https://acme.example/"),
      page("https://acme.example/cart", {
        headings: [],
        metas: { charset: "utf-8", robots: "noindex" },
      }),
    ]);
    expect(byKey(checks, "h1-present")?.status).toBe("pass");
  });

  it("does not fail a description on a page the site hides from search", () => {
    const checks = run([
      page("https://acme.example/"),
      page("https://acme.example/cart", {
        metaDescription: "Your cart",
        metas: { charset: "utf-8", robots: "noindex" },
      }),
    ]);
    expect(byKey(checks, "description-length")?.status).toBe("pass");
  });

  it("does not fail a title on a page the site hides from search", () => {
    // `description-length` was scoped to the published pages when the fold
    // landed and `title-length` was left on the raw list, so the two checks
    // disagreed about which pages the site has.
    const checks = run([
      page("https://acme.example/"),
      page("https://acme.example/cart", {
        title: "Cart",
        metas: { charset: "utf-8", robots: "noindex" },
      }),
    ]);
    expect(byKey(checks, "title-length")?.status).toBe("pass");
  });

  it("counts an alias and its canonical as one title", () => {
    const checks = run([
      page("https://acme.example/"),
      page("https://acme.example/home/", { canonical: "https://acme.example/" }),
      page("https://acme.example/services", { title: "Roof repair services — Acme Roofing" }),
    ]);
    expect(byKey(checks, "title-length")?.evidence).toMatch(/^all 2\b/);
  });

  it("still fails a title too short on a page the site publishes", () => {
    // GUARD: the scoping must narrow which pages are measured, not which
    // verdicts can be reached.
    const checks = run([
      page("https://acme.example/"),
      page("https://acme.example/a", { title: "Cart" }),
    ]);
    expect(byKey(checks, "title-length")?.status).toBe("fail");
  });

  it("still reports the noindex on the page it just excused", () => {
    // GUARD: excusing a hidden page from the content checks must not hide the
    // page from the check that exists to report it.
    const checks = run([
      page("https://acme.example/"),
      page("https://acme.example/cart", {
        headings: [],
        metas: { charset: "utf-8", robots: "noindex" },
      }),
    ]);
    expect(byKey(checks, "meta-noindex")?.status).toBe("fail");
  });

  it("keeps a page whose robots meta was never captured", () => {
    // GUARD: a stored report from before `metas` existed does not know whether
    // its pages are noindexed. Dropping them on a guess would silence a real
    // finding to hide our gap.
    const old = page("https://acme.example/old", { headings: [] });
    delete old.rendered!.metas;
    const checks = run([page("https://acme.example/"), old]);
    expect(byKey(checks, "h1-present")?.status).toBe("fail");
  });

  it("marks the headline checks not-applicable when every page is hidden from search", () => {
    // Not `unmeasured` — we read the pages fine. Not `fail` — a site that
    // withdraws itself from search owes it no headlines. The noindex itself
    // is reported where it belongs.
    const checks = run([
      page("https://acme.example/", {
        headings: [],
        metas: { charset: "utf-8", robots: "noindex" },
      }),
    ]);
    expect(byKey(checks, "h1-present")?.status).toBe("not-applicable");
    expect(byKey(checks, "meta-noindex")?.status).toBe("fail");
  });
});

describe("a page that mis-declares another page's canonical is not an alias of it", () => {
  // sapidyne.com: 19 of 20 pages declare the canonical `/`, each with its own
  // title and its own headline. That is the defect `canonical-self` reports.
  // Folding them onto the homepage measured the whole site as one page and
  // read "all 1 are between 40 and 200 characters" — a real finding, hidden
  // behind a misconfiguration. Only a page that READS as the same document
  // (title, description, headline) is an alias.
  const misdeclared = [
    page("https://acme.example/", {
      anchors: ["/about", "/contact"].map((href) => ({ href, text: href, rel: "" })),
    }),
    page("https://acme.example/about", {
      anchors: [],
      title: "About Acme Roofing",
      headings: [],
      canonical: "https://acme.example/",
    }),
    page("https://acme.example/contact", {
      anchors: [],
      title: "Contact Acme Roofing",
      headings: [{ level: 1, text: "Get in touch" }],
      canonical: "https://acme.example/",
    }),
  ];

  it("still counts every mis-declared page when looking for headlines", () => {
    const checks = runSiteChecks(
      exemplary({ pages: misdeclared }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    const c = byKey(checks, "h1-present");
    expect(c?.status).toBe("fail");
    expect(c?.evidence).toMatch(/^1 of 3\b/);
  });

  it("still expects the sitemap to list every mis-declared page", () => {
    const checks = runSiteChecks(
      exemplary({
        sitemap: {
          present: true,
          urlCount: 1,
          sample: ["https://acme.example/"],
          truncated: false,
        },
        pages: misdeclared,
      }),
      exemplaryChecks(),
      "Acme Roofing",
    );
    const c = byKey(checks, "sitemap-coverage");
    expect(c?.status).toBe("fail");
    expect(c?.evidence).toMatch(/acme\.example\/(about|contact)/);
  });
});

// W3 (LG-02): a probe verdict says which form it is about, so "a form that
// catches an empty submission: pass" can no longer be earned by a newsletter
// box without anyone being able to tell.
describe("form probe evidence names the form", () => {
  it("leads the evidence with the form the probe pressed", () => {
    const crawl = exemplary({
      pages: exemplary().pages.map((p, i) =>
        i === 0
          ? {
              ...p,
              formProbe: {
                url: "https://acme.example/contact",
                form: "the 8-field form on /contact",
                emptyRefused: true,
                emptyHow: "the browser blocks it — the form marks its fields required",
                invalidEmailRefused: true,
                invalidEmailHow: "the form showed an error rather than submitting",
                blocked: 0,
              },
            }
          : p,
      ),
    });
    const checks = runSiteChecks(crawl, exemplaryChecks(), "Acme Roofing");
    expect(byKey(checks, "form-rejects-empty")?.evidence).toBe(
      "the 8-field form on /contact: the browser blocks it — the form marks its fields required",
    );
    expect(byKey(checks, "form-rejects-bad-email")?.evidence).toMatch(
      /^the 8-field form on \/contact: /,
    );
  });
});

describe("W3 review round 1 — sitemap-same-host and the form probe's evidence", () => {
  const SEL = (over: Record<string, unknown> = {}) => ({
    pagesConsidered: 3,
    sitemapSource: "https://acme.example/sitemap.xml",
    sitemapOffOrigin: 0,
    sitemapOffOriginExample: null,
    sitemapAmbiguousOrigin: 0,
    ...over,
  });
  const SAME_HOST = (crawl: CrawlResult) =>
    byKey(runSiteChecks(crawl, exemplaryChecks(), "Acme Roofing"), "sitemap-same-host");

  it("a sitemap we could not read is unmeasured, not not-applicable", () => {
    const c = SAME_HOST(
      exemplary({
        sitemap: { present: false, urlCount: 0, truncated: false },
        sidecarErrors: { robots: null, llms: null, sitemap: "socket hang up" },
      }),
    );
    expect(c?.status).toBe("unmeasured");
    expect(c?.evidence).toMatch(/could not read the sitemap/);
  });

  it("a site with no sitemap at all is not-applicable", () => {
    const c = SAME_HOST(exemplary({ sitemap: { present: false, urlCount: 0, truncated: false } }));
    expect(c?.status).toBe("not-applicable");
  });

  it("a truncated read is unmeasured, even when the part it read has a fault", () => {
    const c = SAME_HOST(
      exemplary({
        sitemap: { present: true, urlCount: 40, truncated: true },
        selection: SEL({
          sitemapOffOrigin: 2,
          sitemapOffOriginExample: "http://www.acme.example/",
        }),
      }),
    );
    expect(c?.status).toBe("unmeasured");
  });

  it("another scheme or www. host with nothing to say which the site uses is unmeasured, not a pass", () => {
    const c = SAME_HOST(
      exemplary({
        sitemap: { present: true, urlCount: 3, truncated: false },
        selection: SEL({ sitemapAmbiguousOrigin: 3 }),
      }),
    );
    expect(c?.status).toBe("unmeasured");
  });

  it("passes in the words the check is now worded in", () => {
    const c = SAME_HOST(
      exemplary({ sitemap: { present: true, urlCount: 3, truncated: false }, selection: SEL() }),
    );
    expect(c?.status).toBe("pass");
    expect(c?.evidence).toBe("no address it lists is written on another scheme or www. host");
  });

  it("names the form alone when the probe recorded no reason", () => {
    const crawl = exemplary({
      pages: exemplary().pages.map((p, i) =>
        i === 0
          ? {
              ...p,
              formProbe: {
                url: "https://acme.example/contact",
                form: "the 8-field form on /contact",
                emptyRefused: true,
                emptyHow: null,
                invalidEmailRefused: null,
                invalidEmailHow: null,
                blocked: 0,
              },
            }
          : p,
      ),
    });
    const checks = runSiteChecks(crawl, exemplaryChecks(), "Acme Roofing");
    expect(byKey(checks, "form-rejects-empty")?.evidence).toBe("the 8-field form on /contact");
  });
});

// W3 review round 4, finding 4. A page whose probe never ran (timeout, mismatch)
// and that carries an enquiry form is a form we did not try, whatever the other
// pages' probes said: "we found no enquiry form to try" is then false.
describe("form probe — a form we could not try is not a form we found absent (W3 review round 4)", () => {
  const enquiryForm = {
    kind: "enquiry" as const,
    action: "/contact",
    method: "post",
    fieldCount: 4,
    hasContactField: true,
    hasSubmit: true,
    fields: [
      { type: "text" as const, name: "name", autocomplete: "name", required: true },
      { type: "email" as const, name: "email", autocomplete: "email", required: true },
      { type: "tel" as const, name: "phone", autocomplete: "tel", required: false },
      { type: "textarea" as const, name: "message", autocomplete: null, required: true },
    ],
  };

  it("a 4-field enquiry form on /contact whose probe timed out, beside a home page probed with no form, is unknown", () => {
    const crawl = exemplary({
      pages: [
        { ...page("https://acme.example/", { forms: [] }), formProbe: null },
        page("https://acme.example/contact", { forms: [enquiryForm] }),
      ],
    });
    const checks = runSiteChecks(crawl, exemplaryChecks(), "Acme Roofing");
    for (const key of ["form-rejects-empty", "form-rejects-bad-email"]) {
      const c = byKey(checks, key);
      expect(c?.status).toBe("unmeasured");
      expect(c?.evidence).toBe("we could not try every form");
    }
  });

  it("with no enquiry form on any page, the probe's null still means we found none to try", () => {
    const crawl = exemplary({
      pages: [
        { ...page("https://acme.example/", { forms: [] }), formProbe: null },
        page("https://acme.example/about", { forms: [] }),
      ],
    });
    const checks = runSiteChecks(crawl, exemplaryChecks(), "Acme Roofing");
    expect(byKey(checks, "form-rejects-empty")?.evidence).toBe("we found no enquiry form to try");
  });
});

// W3 review round 5, finding 3. The probe read for a page must be that page's own:
// a dropped page (a 404) must not shift the probes of the pages after it.
describe("form probe — the probe belongs to its own page after a dropped page (W3 review round 5, finding 3)", () => {
  const enquiryForm = {
    kind: "enquiry" as const,
    action: "/contact",
    method: "post",
    fieldCount: 4,
    hasContactField: true,
    hasSubmit: true,
    fields: [
      { type: "text" as const, name: "name", autocomplete: "name", required: true },
      { type: "email" as const, name: "email", autocomplete: "email", required: true },
      { type: "tel" as const, name: "phone", autocomplete: "tel", required: false },
      { type: "textarea" as const, name: "message", autocomplete: null, required: true },
    ],
  };

  it("home (no probe), /old (404), /about (no probe), /contact (enquiry form, no probe): unmeasured, not absent", () => {
    const crawl = exemplary({
      pages: [
        { ...page("https://acme.example/", { forms: [] }), formProbe: null },
        { ...page("https://acme.example/old", { forms: [] }), status: 404 },
        { ...page("https://acme.example/about", { forms: [] }), formProbe: null },
        page("https://acme.example/contact", { forms: [enquiryForm] }),
      ],
    });
    const checks = runSiteChecks(crawl, exemplaryChecks(), "Acme Roofing");
    for (const key of ["form-rejects-empty", "form-rejects-bad-email"]) {
      const c = byKey(checks, key);
      expect(c?.status).toBe("unmeasured");
      expect(c?.evidence).toBe("we could not try every form");
    }
  });

  it("control: the same pages without the 404 are still unmeasured", () => {
    const crawl = exemplary({
      pages: [
        { ...page("https://acme.example/", { forms: [] }), formProbe: null },
        { ...page("https://acme.example/about", { forms: [] }), formProbe: null },
        page("https://acme.example/contact", { forms: [enquiryForm] }),
      ],
    });
    const checks = runSiteChecks(crawl, exemplaryChecks(), "Acme Roofing");
    expect(byKey(checks, "form-rejects-empty")?.evidence).toBe("we could not try every form");
  });
});

describe("W4: the checks the Technical report leans on say what is true", () => {
  const run = (over: Partial<CrawlResult>) =>
    runSiteChecks(exemplary(over), exemplaryChecks(), "Acme Roofing");
  const withVitals = (v: Partial<NonNullable<PageCapture["vitals"]>>) =>
    run({ pages: [page("https://acme.example/", {}, { ...CLEAN_VITALS, ...v })] });

  describe("script errors are thrown errors, not console messages", () => {
    it("counts zero script errors on a page that only logs a styled console.error", () => {
      // The shape of a real false fail: a `%c` banner printed with
      // console.error, reported as "a script that throws stops running".
      const c = byKey(
        withVitals({
          consoleErrors: ["%c%d font-size:0;color:transparent NaN"],
          scriptErrors: [],
        }),
        "console-errors",
      );
      expect(c?.status).toBe("pass");
      expect(c?.evidence).toContain("no script threw");
      expect(c?.evidence).toContain("notes rather than failures");
    });

    it("cannot tell a run stored before the split, so it does not guess", () => {
      const { scriptErrors: _absent, ...oldShape } = CLEAN_VITALS;
      const c = byKey(
        run({
          pages: [
            page(
              "https://acme.example/",
              {},
              {
                ...oldShape,
                consoleErrors: ["TypeError: x is undefined"],
              },
            ),
          ],
        }),
        "console-errors",
      );
      expect(c?.status).toBe("unmeasured");
    });
  });

  describe("noindex on a page that is hidden on purpose", () => {
    const hidden = (url: string) =>
      byKey(
        run({
          pages: [
            page("https://acme.example/"),
            page(url, { metas: { robots: "noindex, follow" } }),
          ],
        }),
        "meta-noindex",
      );

    it.each([
      "https://acme.example/privacy",
      "https://acme.example/privacy-policy/",
      "https://acme.example/legal/terms",
      "https://acme.example/thank-you",
      "https://acme.example/search",
      "https://acme.example/login",
    ])("passes %s, and says it is deliberate", (url) => {
      const c = hidden(url);
      expect(c?.status).toBe("pass");
      expect(c?.evidence).toContain("deliberately");
    });

    it("still fails a services page that asks to be hidden", () => {
      expect(hidden("https://acme.example/services")?.status).toBe("fail");
    });

    it("matches whole path segments, not a word inside a slug", () => {
      expect(hidden("https://acme.example/privacy-in-dental-offices-blog")?.status).toBe("fail");
    });
  });

  describe("an address with {{ in it is a template defect, not a page", () => {
    const sample = ["https://acme.example/", "https://acme.example/a"];
    const checks = run({
      sitemap: { present: true, urlCount: sample.length, sample, truncated: false },
      pages: [
        page("https://acme.example/", {
          anchors: [
            { href: "/a", text: "A", rel: "" },
            { href: "https://acme.example/{{url}}", text: "Read", rel: "" },
          ],
        }),
      ],
    });

    it("leaves it out of the sitemap comparison", () => {
      expect(byKey(checks, "sitemap-coverage")?.status).toBe("pass");
    });

    it("reports it under template-leakage, where the defect is", () => {
      const c = byKey(checks, "template-leakage");
      expect(c?.status).toBe("fail");
      expect(c?.evidence).toContain("{{url}}");
    });
  });

  describe("security headers: observation and consequence, no version strings", () => {
    it("counts frame-ancestors in a content policy as doing X-Frame-Options' job", () => {
      const { "x-frame-options": _dropped, ...rest } = HEADERS;
      const c = byKey(
        run({
          homeHeaders: {
            ...rest,
            "content-security-policy": "default-src 'self'; frame-ancestors 'self'",
          },
        }),
        "header-x-frame-options",
      );
      expect(c?.status).toBe("pass");
      expect(c?.evidence).toContain("frame-ancestors");
    });

    it("names the software and never the version it announces", () => {
      const c = byKey(
        run({ homeHeaders: { ...HEADERS, server: "Apache/2.4.18 (Ubuntu)" } }),
        "header-version-leak",
      );
      expect(c?.status).toBe("fail");
      expect(c?.evidence).toContain("Apache");
      expect(c?.evidence).not.toMatch(/\d+\.\d+/);
    });

    it("never says what 'anyone can' do, or calls a site vulnerable or insecure", () => {
      const all = run({ homeHeaders: {} });
      for (const c of all) {
        expect(c.why, c.key).not.toMatch(/\banyone can\b|\bvulnerab|\binsecure\b/i);
      }
    });
  });
});

describe("W4 review round 1", () => {
  const run = (over: Partial<CrawlResult>) =>
    runSiteChecks(exemplary(over), exemplaryChecks(), "Acme Roofing");
  const { "x-frame-options": _x, ...noXfo } = HEADERS;

  it("does not count frame-ancestors * as protection against framing", () => {
    const c = byKey(
      run({
        homeHeaders: {
          ...noXfo,
          "content-security-policy": "default-src 'self'; frame-ancestors *",
        },
      }),
      "header-x-frame-options",
    );
    expect(c?.status).toBe("fail");
  });

  it("reads frame-ancestors in the second of two comma-joined policies", () => {
    const c = byKey(
      run({
        homeHeaders: {
          ...noXfo,
          "content-security-policy": "default-src 'self', frame-ancestors 'self'",
        },
      }),
      "header-x-frame-options",
    );
    expect(c?.status).toBe("pass");
  });

  it.each([
    ["https://acme.example/search/boise-homes-for-sale", false],
    ["https://acme.example/legal/estate-planning", false],
    ["https://acme.example/privacy-statement", true],
    ["https://acme.example/thank-you-for-contacting-us", true],
    ["https://acme.example/terms.php", true],
  ])("treats noindex on %s as deliberate: %s", (url, deliberate) => {
    const c = byKey(
      run({ pages: [page("https://acme.example/"), page(url, { metas: { robots: "noindex" } })] }),
      "meta-noindex",
    );
    expect(c?.status).toBe(deliberate ? "pass" : "fail");
  });

  it("is unmeasured, not a pass, when every linked page is a placeholder", () => {
    const c = byKey(
      run({
        sitemap: {
          present: true,
          urlCount: 1,
          sample: ["https://acme.example/"],
          truncated: false,
        },
        pages: [
          page("https://acme.example/", { anchors: [{ href: "/{{url}}", text: "x", rel: "" }] }),
        ],
      }),
      "sitemap-coverage",
    );
    expect(c?.status).toBe("unmeasured");
  });
});

describe("W4 review round 2", () => {
  const run = (over: Partial<CrawlResult>) =>
    runSiteChecks(exemplary(over), exemplaryChecks(), "Acme Roofing");
  const { "x-frame-options": _x, ...noXfo } = HEADERS;

  it("keeps the rest of the battery when every linked page is a placeholder", () => {
    const checks = run({
      sitemap: { present: true, urlCount: 1, sample: ["https://acme.example/"], truncated: false },
      pages: [
        page("https://acme.example/", { anchors: [{ href: "/{{url}}", text: "x", rel: "" }] }),
      ],
    });
    expect(byKey(checks, "llms-txt")).toBeDefined();
  });

  it.each(["frame-ancestors https://*", "frame-ancestors 'self' http://*"])(
    "does not count %s as protection",
    (csp) => {
      const c = byKey(
        run({ homeHeaders: { ...noXfo, "content-security-policy": csp } }),
        "header-x-frame-options",
      );
      expect(c?.status).toBe("fail");
    },
  );

  it.each([
    ["https://acme.example/privacy/index.html", true],
    ["https://acme.example/privacy-policy/amp", true],
    ["https://acme.example/thank-you-for-contacting-us", true],
    ["https://acme.example/thank-you-notes-for-teachers", false],
  ])("treats noindex on %s as deliberate: %s", (url, deliberate) => {
    const c = byKey(
      run({ pages: [page("https://acme.example/"), page(url, { metas: { robots: "noindex" } })] }),
      "meta-noindex",
    );
    expect(c?.status).toBe(deliberate ? "pass" : "fail");
  });

  it("says one page, not 1 pages", () => {
    const c = byKey(
      run({ pages: [page("https://acme.example/", {}, { ...CLEAN_VITALS })] }),
      "console-errors",
    );
    expect(c?.evidence).toContain("the one page");
  });
});

describe("package 23 — W4 minors and the home page's address", () => {
  const run = (over: Partial<CrawlResult>) =>
    runSiteChecks(exemplary(over), exemplaryChecks(), "Acme Roofing");
  const { "x-frame-options": _x, ...noXfo } = HEADERS;

  it.each([
    ["frame-ancestors https://*:443", "fail"],
    ["frame-ancestors *:443", "fail"],
    ["frame-ancestors http://*:80", "fail"],
    ["frame-ancestors https://*.acme.example:443", "pass"],
    ["frame-ancestors;", "pass"],
    ["default-src 'self'; frame-ancestors", "pass"],
    ["frame-ancestors *; frame-ancestors 'none'", "fail"],
  ])("#2267: %s is a %s", (csp, status) => {
    const c = byKey(
      run({ homeHeaders: { ...noXfo, "content-security-policy": csp } }),
      "header-x-frame-options",
    );
    expect(c?.status).toBe(status);
  });

  it.each([
    ["thank-you-contact", true],
    ["thank-you-contact-us", true],
    ["thank-you-consultation", true],
    ["thank-you-for-2024-registration", true],
    ["thank-you-notes-for-teachers", false],
    ["thank-you-contact-lens-guide", false],
  ])("#2267: noindex on /%s is deliberate: %s", (slug, deliberate) => {
    const url = `https://acme.example/${slug}`;
    const c = byKey(
      run({ pages: [page("https://acme.example/"), page(url, { metas: { robots: "noindex" } })] }),
      "meta-noindex",
    );
    expect(c?.status).toBe(deliberate ? "pass" : "fail");
  });

  it("#2280: does not say every crawler when one is named in a group of its own", () => {
    const evidence = (robotsTxt: string) =>
      byKey(run({ robotsTxt }), "robots-not-blocking")?.evidence;
    expect(evidence("User-agent: *\nDisallow: /\n\nUser-agent: Googlebot\nAllow: /")).toBe(
      "Disallow: / applies to every crawler not named in a group of its own",
    );
    expect(evidence("User-agent: *\nDisallow: /")).toBe("Disallow: / applies to every crawler");
    // Named beside the wildcard, a crawler reads the same rules.
    expect(evidence("User-agent: Googlebot\nUser-agent: *\nDisallow: /")).toBe(
      "Disallow: / applies to every crawler",
    );
  });

  it("#2270: a probe on a page the checks drop does not decide the form verdict", () => {
    const failing = {
      url: "https://acme.example/old",
      emptyRefused: false,
      emptyHow: "the form submitted with every field empty",
      invalidEmailRefused: false,
      invalidEmailHow: "x",
      blocked: 1,
    };
    const home = page("https://acme.example/", { forms: [] });
    const old = { ...page("https://acme.example/old"), status: 404, formProbe: failing };
    const status = (pages: PageCapture[]) => byKey(run({ pages }), "form-rejects-empty")?.status;
    expect(status([{ ...home, formProbe: null }, old])).toBe("not-applicable");
    // Never tried on any page we read, whatever a dropped page carries.
    expect(byKey(run({ pages: [home, old] }), "form-rejects-empty")?.evidence).toBe(
      "we did not try a form on this run",
    );
  });

  it("#2271: does not judge another page's title as the home page's", () => {
    const about = page("https://acme.example/about", { title: "About us" });
    const status = (over: Partial<CrawlResult>) => byKey(run(over), "name-in-title")?.status;
    expect(status({ pages: [about] })).toBe("fail"); // an older report: page one is home
    expect(status({ pages: [about], homeUrl: null })).toBe("unmeasured");
    expect(
      status({
        pages: [about, page("https://acme.example/")],
        homeUrl: "https://acme.example/",
      }),
    ).toBe("pass");
  });
});
