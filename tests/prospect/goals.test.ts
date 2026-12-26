import { describe, expect, it } from "vitest";
import { checkGoal, orderRequirements, type SiteGoal } from "../../src/prospect/goals.js";
import type {
  ChecksResult,
  CrawlResult,
  JourneyMap,
  PageAnchor,
  PageCapture,
  PageExtract,
} from "../../src/prospect/types.js";

function extract(over: Partial<PageExtract> = {}): PageExtract {
  return {
    title: "A page",
    metaDescription: null,
    canonical: null,
    social: {},
    headings: [],
    jsonLd: [],
    images: { total: 0, withAlt: 0 },
    hasViewportMeta: true,
    text: "",
    ...over,
  };
}

// `forms` defaults to undefined, not [], because that is what a report stored
// before form extraction shipped actually looks like — and the difference
// between "no form" and "we never looked" is the whole point of the tri-state.
function crawl(
  text: string,
  anchors: PageAnchor[] = [],
  forms: PageExtract["forms"] = undefined,
): CrawlResult {
  const page: PageCapture = {
    url: "https://example.com/",
    status: 200,
    raw: extract({ text, anchors, ...(forms ? { forms } : {}) }),
    rendered: null,
    error: null,
  };
  return {
    origin: "https://example.com",
    robotsTxt: null,
    agentAccess: [],
    sitemap: { present: false, urlCount: 0 },
    llmsTxt: { present: false, firstLine: null },
    sidecarErrors: { robots: null, llms: null, sitemap: null },
    homeHeaders: {},
    pages: [page],
  };
}

function checks(over: Partial<ChecksResult> = {}): ChecksResult {
  return {
    crawlerAccessMeasured: true,
    crawlerAccess: { blockedAi: [], allowedAi: [], blockedClassical: [] },
    jsDependence: { avgMissing: 0, perPage: [] },
    schema: { typesFound: [], missingExpected: [], invalidBlocks: 0 },
    meta: {
      pageCount: 1,
      missingTitle: 0,
      missingDescription: 0,
      missingCanonical: 0,
      missingSocial: 0,
      pagesWithoutExtract: 0,
    },
    headings: { pagesWithoutH1: 0, pagesWithLevelSkips: 0 },
    securityHeaders: { present: [], missing: [] },
    sitemapMeasured: true,
    sitemapPresent: true,
    llmsTxtMeasured: true,
    llmsTxtPresent: false,
    viewportOk: true,
    ...over,
  };
}

const anchor = (href: string, text = ""): PageAnchor => ({ href, text, rel: "" });
const status = (fit: ReturnType<typeof checkGoal>, key: string): string | undefined =>
  fit.requirements.find((r) => r.key === key)?.status;
const met = (fit: ReturnType<typeof checkGoal>, key: string): boolean => status(fit, key) === "met";
const evidenceFor = (fit: ReturnType<typeof checkGoal>, key: string): string =>
  fit.requirements.find((r) => r.key === key)?.evidence ?? "";

/** A journey map with nothing wrong with it, so each test states only the one
 *  thing it is about. `anchorsMeasured: true` is the measured case; the
 *  unmeasured one is a test of its own. */
function journey(over: Partial<JourneyMap> = {}): JourneyMap {
  return {
    affordances: [],
    pages: [],
    deadEnds: [],
    worstClicksToContact: 1,
    pagesExamined: 4,
    anchorsMeasured: true,
    pagesWithTruncatedAnchors: [],
    ...over,
  };
}

describe("checkGoal — booking", () => {
  it("finds a third-party booking link", () => {
    const fit = checkGoal(
      "book",
      "inferred",
      crawl("", [anchor("https://www.zocdoc.com/practice/x")]),
      null,
    );
    expect(met(fit, "booking")).toBe(true);
    expect(fit.requirements.find((r) => r.key === "booking")?.evidence).toContain("zocdoc");
  });

  it("does not credit booking for a phone number alone", () => {
    // The distinction the prompt calls out: a practice with one footer number
    // is "call", not "book", and grading it as booking would report a missing
    // feature it never claimed to have.
    const fit = checkGoal("book", "inferred", crawl("Call us on 310-378-9241"), null);
    expect(met(fit, "booking")).toBe(false);
  });

  it("reads opening hours out of prose", () => {
    const fit = checkGoal("book", "inferred", crawl("Mon - Fri 7:00 am to 5:00 pm"), null);
    expect(met(fit, "hours")).toBe(true);
  });

  it("accepts opening hours declared only in schema", () => {
    const fit = checkGoal(
      "book",
      "inferred",
      crawl(""),
      checks({
        schema: {
          typesFound: ["LocalBusiness", "openingHoursSpecification"],
          missingExpected: [],
          invalidBlocks: 0,
        },
      }),
    );
    expect(met(fit, "hours")).toBe(true);
  });
});

describe("checkGoal — enquiry", () => {
  it("credits a form that asks enough to brief a conversation", () => {
    const fit = checkGoal(
      "enquire",
      "inferred",
      crawl(
        "",
        [],
        [
          {
            kind: "enquiry",
            action: "/submit",
            method: "post",
            fieldCount: 6,
            hasContactField: true,
            hasSubmit: true,
          },
        ],
      ),
      null,
    );
    expect(met(fit, "qualifying-form")).toBe(true);
  });

  it("does not credit a two-field name-and-email box", () => {
    const fit = checkGoal(
      "enquire",
      "inferred",
      crawl(
        "",
        [],
        [
          {
            kind: "enquiry",
            action: null,
            method: "post",
            fieldCount: 2,
            hasContactField: true,
            hasSubmit: true,
          },
        ],
      ),
      null,
    );
    expect(met(fit, "qualifying-form")).toBe(false);
  });

  it("requires BOTH a currency amount and price language before calling it a price signal", () => {
    // A case study saying "17% revenue lift" and "$2.4M raised" is not pricing.
    // Requiring the two together is what keeps this from firing on every
    // portfolio page on the web.
    const caseStudy = checkGoal(
      "enquire",
      "inferred",
      crawl("We delivered a 17% lift and $2.4M in new revenue"),
      null,
    );
    expect(met(caseStudy, "price-signal")).toBe(false);

    const realPrice = checkGoal(
      "enquire",
      "inferred",
      crawl("Branding packages starting at $12,000"),
      null,
    );
    expect(met(realPrice, "price-signal")).toBe(true);
  });
});

describe("checkGoal — contact basics", () => {
  it("counts a tel: link found anywhere on the site", () => {
    const fit = checkGoal(
      "call",
      "inferred",
      crawl(""),
      checks({
        consistency: {
          phones: [
            { normalized: "3103789241", seenAs: ["310-378-9241"], pages: ["/"], linked: true },
          ],
          emails: [],
          copyrightYears: [],
          newestCopyrightYear: null,
          pagesOffTemplate: [],
          sharedNavLinks: 3,
          pagesExamined: 1,
          pagesWithTruncatedAnchors: [],
        },
      }),
    );
    expect(met(fit, "tappable-phone")).toBe(true);
  });

  it("treats an older report's missing `linked` as not measured, never as a pass", () => {
    const fit = checkGoal(
      "call",
      "inferred",
      crawl(""),
      checks({
        consistency: {
          phones: [{ normalized: "3103789241", seenAs: ["310-378-9241"], pages: ["/"] }],
          emails: [],
          copyrightYears: [],
          newestCopyrightYear: null,
          pagesOffTemplate: [],
          sharedNavLinks: 3,
          pagesExamined: 1,
          pagesWithTruncatedAnchors: [],
        },
      }),
    );
    expect(met(fit, "tappable-phone")).toBe(false);
  });
});

describe("checkGoal — unknown", () => {
  it("produces no requirements at all", () => {
    // Grading a site against a purpose we could not identify would report our
    // own guess as their failing. The finding is that we could not tell.
    const fit = checkGoal("unknown", "inferred", crawl("Welcome to our website"), null);
    expect(fit.requirements).toEqual([]);
    expect(fit.total).toBe(0);
  });
});

describe("checkGoal — provenance", () => {
  it("records whether the goal was supplied or inferred", () => {
    expect(checkGoal("buy", "operator", crawl(""), null).source).toBe("operator");
    expect(checkGoal("buy", "inferred", crawl(""), null).source).toBe("inferred");
  });

  it("gives every goal a non-empty checklist except unknown", () => {
    const goals: SiteGoal[] = ["book", "enquire", "call", "visit", "buy", "demo", "partner"];
    for (const g of goals) {
      expect(checkGoal(g, "inferred", crawl(""), null).requirements.length).toBeGreaterThan(0);
    }
  });
});

describe("content checks match an answer, never a topic", () => {
  // Both false positives this section has shipped were the same bug wearing a
  // different noun, so the guard is written against the CLASS rather than the
  // two instances we happened to catch. Every sentence below mentions a topic
  // one of the checks looks for, and answers none of them — the way a real site
  // mentions them in passing. Nothing may fire.
  //
  // When a check is loosened, this corpus is where it has to stay quiet. If a
  // new pattern needs a line removed from here to pass, the pattern is wrong.
  const DECOYS = [
    "Building relationships with our new patients is what Michelle likes best about working here.",
    "Returning patients can skip this step, and please return to reception afterwards.",
    "We opened on the same day the pier reopened, back in 1994.",
    "Our office is a short walk from the park in the centre of town.",
    "We take real pride in the delivery of care and the volume of work we handle.",
    "Requirements for your first visit are listed below.",
    "Dr. Alvarez holds credentials from three separate boards.",
    "We photographed each package at our studio over two afternoons.",
    "That campaign eventually delivered $2.4M in new revenue for the client.",
    // Everything below is a sentence this section actually fired on, taken off
    // the stored audits — fourteen "met" receipts across ten real sites. Each
    // one was printed to a client as proof they had answered a question they
    // had never answered, which is the costliest thing this report can do.
    //
    // Placeholder copy left in a theme. It names three of the topics and
    // answers none of them, which is precisely the bare-noun failure.
    "Lorem ipsum dolor sit amet, consectetur adipiscing elit — shipping, returns and parking information coming soon.",
    // The country list inside a phone-input widget, extracted as page text.
    "United Kingdom (+44) British Indian Ocean Territory (+246) Palestinian Territory, Occupied (+970)",
    // A client's name on a portfolio page. The site sells to distributors; it
    // is not looking for any.
    "Recent clients include Harbor Freight, Meridian Distribution and the Valley Wholesale Group.",
    // Somebody ELSE's policy, quoted on a comparison page. Reading it as this
    // site's returns policy quotes a competitor's promise back to the client.
    "Compared with the national chains, who advertise a 30-day money-back guarantee, we would rather just fix the problem.",
    // Boilerplate at the foot of a legal page.
    "Nothing on this page constitutes advice, and all trademarks, service marks and distribution rights remain the property of their respective owners.",
    // A penalty is not a price. This one was quoted as proof the site publishes
    // what it charges.
    "A $50 cancellation fee applies to appointments missed without 24 hours of notice.",
  ].join(" ");

  const GOALS: SiteGoal[] = ["book", "enquire", "call", "visit", "buy", "demo", "partner"];

  it.each(GOALS)("stays silent on the decoy corpus for goal %s", (goal) => {
    const fit = checkGoal(goal, "inferred", crawl(DECOYS), null);
    const wrong = fit.requirements
      .filter((r) => r.scope === "content" && r.status === "met")
      .map((r) => `${r.key} matched: ${r.evidence}`);
    expect(wrong).toEqual([]);
  });

  it("the corpus is not silent by accident — real answers still register", () => {
    // Guards the guard. A corpus that no longer reaches the checks at all would
    // pass the test above forever while measuring nothing.
    const real =
      "We are accepting new patients. Free parking is behind the building. " +
      "Shipping is free over $50 and our returns policy runs 30 days. " +
      "Book a free consultation with no obligation.";
    const book = checkGoal("book", "inferred", crawl(real), null);
    expect(met(book, "new-clients")).toBe(true);
    const visit = checkGoal("visit", "inferred", crawl(real), null);
    expect(met(visit, "getting-there")).toBe(true);
    const buy = checkGoal("buy", "inferred", crawl(real), null);
    expect(met(buy, "shipping")).toBe(true);
    expect(met(buy, "returns")).toBe(true);
    const call = checkGoal("call", "inferred", crawl(real), null);
    expect(met(call, "what-to-expect")).toBe(true);
  });
});

describe("every tightened pattern can still come back green", () => {
  // The other half of the bargain. Tightening a pattern until nothing matches
  // is not a fix — it just moves the lie from "Yes" to "No". So for each
  // pattern narrowed above, one ordinary sentence a real business would write,
  // which has to register.
  const GREEN: [SiteGoal, string, string][] = [
    ["visit", "getting-there", "Free parking is available in the lot behind the building."],
    ["visit", "getting-there", "Parking is validated for two hours at the front desk."],
    ["visit", "getting-there", "The Metro station is a five-minute walk from our front door."],
    [
      "buy",
      "shipping",
      "Shipping is free on orders over $75, and everything ships within two days.",
    ],
    ["buy", "shipping", "Standard delivery times are three to five business days."],
    [
      "buy",
      "returns",
      "Our returns policy runs 30 days from delivery, and return shipping is free.",
    ],
    ["buy", "returns", "You can return any unopened item within 60 days for a full refund."],
    [
      "partner",
      "partner-route",
      "Interested in becoming a distributor? Our dealer application takes ten minutes.",
    ],
    ["partner", "partner-route", "We are opening a reseller programme in the new year."],
    ["partner", "requirements", "Exclusive territories are still available across the Midwest."],
    ["call", "what-to-expect", "Here is what to expect on your first call with us."],
    ["call", "what-to-expect", "Your first consultation is free and there is no obligation."],
    ["book", "new-clients", "We are currently accepting new patients at both locations."],
  ];

  it.each(GREEN)("%s / %s", (goal, key, sentence) => {
    const fit = checkGoal(goal, "inferred", crawl(sentence), null);
    expect(met(fit, key), `"${sentence}" must register as ${key}`).toBe(true);
  });
});

describe("booking and map links are matched by host, not by substring", () => {
  // Found by replaying over the stored audits: `linksTo` compared the raw href
  // against a host list with `includes`, so any URL containing "cal.com" —
  // medical.com, surgical.com, socal.com, a mailto: address at any of them —
  // credited "A way to book without calling" and printed that URL as the
  // receipt. Medtech and clinic prospects link to *medical.com constantly.
  it("does not credit booking to a domain that merely contains a booking host", () => {
    for (const href of [
      "https://www.medical.com/products",
      "https://surgical.com/",
      "https://socal.com/about",
      "mailto:hello@cal.com",
      "tel:+13105550142",
      "/local/cal.com/page",
    ]) {
      const fit = checkGoal("book", "inferred", crawl("", [anchor(href)]), null);
      expect(met(fit, "booking"), `${href} is not a booking link`).toBe(false);
    }
  });

  it("still credits the real host, including a subdomain of it", () => {
    for (const href of ["https://cal.com/dr-alvarez", "https://acme.cal.com/intro"]) {
      const fit = checkGoal("book", "inferred", crawl("", [anchor(href)]), null);
      expect(met(fit, "booking"), `${href} is a booking link`).toBe(true);
    }
  });

  it("credits the map links people actually use", () => {
    for (const href of [
      "https://maps.google.com/?q=1820+Catalina+Ave",
      "https://www.google.com/maps/place/Somewhere",
      "https://www.bing.com/maps?q=1820+Catalina+Ave",
      "https://maps.app.goo.gl/abc123",
      "https://maps.apple.com/?address=1820+Catalina",
    ]) {
      const fit = checkGoal("visit", "inferred", crawl("", [anchor(href)]), null);
      expect(met(fit, "address"), `${href} is a map link`).toBe(true);
    }
  });

  it("does not credit an address to a URL that merely mentions a map host in its path", () => {
    const fit = checkGoal(
      "visit",
      "inferred",
      crawl("", [anchor("https://roadmaps.example.com/google.com/maps")]),
      null,
    );
    expect(met(fit, "address")).toBe(false);
  });
});

describe("checkGoal — reachability agrees with the site-health section", () => {
  // The two sections print on the same page. `reachable` was read off
  // `worstClicksToContact`, which journey.ts computes only over pages that HAVE
  // a path — pages in `deadEnds` never move it. So the goal section said "Yes,
  // a route from wherever they land" directly above a list of pages with no
  // route, in front of the client.
  it("is missing when any examined page is a dead end, however short the worst path", () => {
    const fit = checkGoal(
      "call",
      "inferred",
      crawl(""),
      checks({
        journey: journey({
          deadEnds: ["https://example.com/blog/hello", "https://example.com/team"],
          worstClicksToContact: 1,
          pagesExamined: 6,
        }),
      }),
    );
    expect(status(fit, "reachable")).toBe("missing");
    const evidence = evidenceFor(fit, "reachable");
    expect(evidence).toContain("https://example.com/blog/hello");
    expect(evidence).toContain("https://example.com/team");
    // How many of how many — a five-page sample must never read as the site.
    expect(evidence).toMatch(/2 of 6/);
  });

  it("is missing, not unmeasured, when no page has a path at all", () => {
    const fit = checkGoal(
      "call",
      "inferred",
      crawl(""),
      checks({
        journey: journey({
          deadEnds: ["https://example.com/"],
          worstClicksToContact: null,
          pagesExamined: 1,
        }),
      }),
    );
    expect(status(fit, "reachable")).toBe("missing");
  });

  it("is NOT measured when the crawl never recorded links", () => {
    // `anchorsMeasured: false` means we have no link data, so `deadEnds` is
    // empty because we did not look — not because there are none. Reading that
    // as a pass is our missing data reported as their site being fine; reading
    // it as a failure is our missing data reported as their defect.
    const fit = checkGoal(
      "call",
      "inferred",
      crawl(""),
      checks({
        journey: journey({
          anchorsMeasured: false,
          deadEnds: [],
          worstClicksToContact: null,
          pagesExamined: 5,
        }),
      }),
    );
    expect(status(fit, "reachable")).toBe("unmeasured");
    expect(evidenceFor(fit, "reachable")).toBe("");
  });

  it("is met only when nothing is stranded and the worst page is within two clicks", () => {
    const near = checkGoal(
      "call",
      "inferred",
      crawl("", []),
      checks({ journey: journey({ worstClicksToContact: 2, pagesExamined: 5 }) }),
    );
    expect(status(near, "reachable")).toBe("met");

    const far = checkGoal(
      "call",
      "inferred",
      crawl("", []),
      checks({ journey: journey({ worstClicksToContact: 3, pagesExamined: 5 }) }),
    );
    expect(status(far, "reachable")).toBe("missing");
  });

  it("counts in English", () => {
    // The report printed "at most 1 clicks away".
    const one = checkGoal(
      "call",
      "inferred",
      crawl(""),
      checks({ journey: journey({ worstClicksToContact: 1 }) }),
    );
    expect(evidenceFor(one, "reachable")).toContain("1 click ");
    expect(evidenceFor(one, "reachable")).not.toContain("1 clicks");

    const two = checkGoal(
      "call",
      "inferred",
      crawl(""),
      checks({ journey: journey({ worstClicksToContact: 2 }) }),
    );
    expect(evidenceFor(two, "reachable")).toContain("2 clicks");
  });
});

describe("priceSignal — the phrasings real sites use", () => {
  it("reads the two commonest ways a price is written", () => {
    for (const real of ["Treatment plans start at $250.", "$99 new patient special this month."]) {
      expect(met(checkGoal("enquire", "inferred", crawl(real), null), "price-signal"), real).toBe(
        true,
      );
    }
  });

  it("does not read a penalty as a price", () => {
    // A cancellation fee tells a buyer nothing about what the work costs, and
    // quoting one as "you publish your pricing" is the same error as quoting a
    // case-study figure.
    for (const penalty of [
      "A $50 cancellation fee applies to appointments missed without notice.",
      "Late fees of $25 are charged on invoices more than 30 days overdue.",
      "There is a $35 fee for a returned check.",
    ]) {
      expect(
        met(checkGoal("enquire", "inferred", crawl(penalty), null), "price-signal"),
        penalty,
      ).toBe(false);
    }
  });

  it("reads a fine as a penalty only in the forms no price uses (fined, a fine of)", () => {
    // B-09's bare word "fines" was split out of this PR (the operator, 11-24,
    // workspace decisions/2026-11-24-1749-qw-checks-round-6-dirty.md): review
    // rounds 3 to 6 found it hiding real prices in four senses. These stay prices.
    for (const text of [
      "Omelette aux fines herbes from $14.",
      "Fines–herbes salmon from $28.",
      "Stay in Fines Creek cabins from $120 a night.",
      "Crusher fines starting at $38 per yard, delivered.",
      "Screened fines ranging from $30 to $55 a yard.",
    ]) {
      expect(met(checkGoal("enquire", "inferred", crawl(text), null), "price-signal"), text).toBe(
        true,
      );
    }
    expect(
      met(
        checkGoal("enquire", "inferred", crawl("Violators are fined starting at $500."), null),
        "price-signal",
      ),
    ).toBe(false);

    // "a fine of" is a penalty; the adjective "fine" is not.
    expect(
      met(
        checkGoal(
          "enquire",
          "inferred",
          crawl("Late returns carry a fine of $5 a day, from $5 per item."),
          null,
        ),
        "price-signal",
      ),
    ).toBe(false);
    // A legal practice's own fees are prices, even beside the words a statute uses.
    expect(
      met(
        checkGoal(
          "enquire",
          "inferred",
          crawl("Defense for a first offense, from $2,500 flat fee. Civil suits from $5,000."),
          null,
        ),
        "price-signal",
      ),
    ).toBe(true);
    expect(
      met(
        checkGoal("enquire", "inferred", crawl("Fine dining from $40 a plate."), null),
        "price-signal",
      ),
    ).toBe(true);

    // Control: an ordinary price next to ordinary words stays a price.
    expect(
      met(
        checkGoal(
          "enquire",
          "inferred",
          crawl("Consultations from $150; packages from $900."),
          null,
        ),
        "price-signal",
      ),
    ).toBe(true);
  });
});

describe("orderRequirements", () => {
  it("puts unmet first, then cheapest to fix first", () => {
    // The commercial ladder, and the only place it appears: a reader meets the
    // afternoon's work first and reaches the structural questions having
    // already agreed with everything above them.
    const fit = checkGoal("book", "inferred", crawl(""), null);
    const ordered = orderRequirements(fit.requirements);
    const scopes = ordered.filter((r) => r.status === "missing").map((r) => r.scope);
    const rank = { quick: 0, content: 1, structural: 2 };
    for (let i = 1; i < scopes.length; i++) {
      expect(rank[scopes[i]!]).toBeGreaterThanOrEqual(rank[scopes[i - 1]!]);
    }
    const rankOf = { missing: 0, met: 1, unmeasured: 2 } as const;
    for (let i = 1; i < ordered.length; i++) {
      expect(rankOf[ordered[i]!.status]).toBeGreaterThanOrEqual(rankOf[ordered[i - 1]!.status]);
    }
  });
});

describe("checkGoal — never converts our own missing data into their defect", () => {
  // Found on live data, not in a fixture. Both of these read their input from
  // `checks`, which reports stored before those fields existed do not carry.
  // With a two-state boolean they came back `false`, and the report told sites
  // that have a tappable number and a reachable contact page that they had
  // neither.
  it("marks the reachability check unmeasured when there is no journey map", () => {
    const fit = checkGoal("enquire", "inferred", crawl(""), checks());
    expect(status(fit, "reachable")).toBe("unmeasured");
  });

  it("marks the tappable-phone check unmeasured when no phone was found at all", () => {
    const fit = checkGoal("enquire", "inferred", crawl(""), checks());
    expect(status(fit, "tappable-phone")).toBe("unmeasured");
  });

  it("does not score OUR OWN case-study numbers as a published price", () => {
    // Found by replaying the check over the stored audits: reddoorla.com scored
    // a published price off its own results copy. Both the price word and the
    // amount are in one sentence, so only the subject of the sentence separates
    // a rate card from a growth chart.
    const results =
      "We helped them double sales year over year for five straight years, from $1M to $16M.";
    expect(met(checkGoal("enquire", "inferred", crawl(results), null), "price-signal")).toBe(false);

    // The counter-case, from a real prospect: a pricing comparison table. It
    // must survive, or the check measures nothing.
    const table = "Avg Monthly Cost $20k+/mo with a retainer. Up to 2-Week Trial.";
    expect(met(checkGoal("enquire", "inferred", crawl(table), null), "price-signal")).toBe(true);
  });

  it("marks the form check unmeasured when the crawl never extracted forms", () => {
    // `forms` is optional on PageExtract, so every report stored before form
    // extraction shipped carries `undefined` — which counted as zero fields and
    // told six real sites they had no usable enquiry form. Same error as the
    // phone and reachability checks, in a field added later.
    const noExtraction = checkGoal("enquire", "inferred", crawl("", [], undefined), null);
    expect(status(noExtraction, "qualifying-form")).toBe("unmeasured");

    // An empty array is a real measurement: we looked, there was no form.
    const looked = checkGoal("enquire", "inferred", crawl("", [], []), null);
    expect(status(looked, "qualifying-form")).toBe("missing");
  });

  it("keeps unmeasured checks out of the denominator", () => {
    // "3 of 4" must never count something we did not look at.
    const fit = checkGoal("enquire", "inferred", crawl(""), checks());
    const judged = fit.requirements.filter((r) => r.status !== "unmeasured").length;
    expect(fit.total).toBe(judged);
    expect(fit.total).toBeLessThan(fit.requirements.length);
  });

  it("does not credit 'taking new clients' to a staff bio that merely says 'new patients'", () => {
    // Found on the live Beachfront run, and the same class as the Ludlow price
    // bug: every dental site on earth contains the words "new patients", so
    // matching them measures that the site is about dentistry and nothing else.
    const bio = "Building relationships with our new patients is what Michelle likes best.";
    expect(met(checkGoal("book", "inferred", crawl(bio), null), "new-clients")).toBe(false);

    const answer = "We are currently accepting new patients at both locations.";
    expect(met(checkGoal("book", "inferred", crawl(answer), null), "new-clients")).toBe(true);
  });

  it("counts a NEGATIVE answer as an answer", () => {
    // The requirement is that the site says, not that the answer is yes. A
    // practice at capacity that says so has done the visitor the service; the
    // failure is silence.
    const full = "We are not accepting new patients until the spring.";
    expect(met(checkGoal("book", "inferred", crawl(full), null), "new-clients")).toBe(true);
  });

  it("quotes evidence in the case the site wrote it", () => {
    // The quote is shown to the client as the receipt. Lower-casing the site's
    // own copy makes it read as though we mangled it.
    const fit = checkGoal(
      "book",
      "inferred",
      crawl("Dr. Michelle Alvarez is accepting new patients in Hermosa Beach."),
      null,
    );
    const evidence = fit.requirements.find((r) => r.key === "new-clients")?.evidence ?? "";
    expect(evidence).toContain("Michelle Alvarez");
    expect(evidence).not.toContain("michelle alvarez");
  });

  it("does not read a price signal from a case-study figure in the next sentence", () => {
    // Ludlow Kingsley scored a price signal off "shooting lovely portraits of
    // each package", with the dollar amount coming from an unrelated case study.
    //
    // This test used to pad the gap to 400 characters, which made it pass
    // against a proximity rule that did not actually work — the decoy corpus
    // caught that. At the distance these two really occur, only the sentence
    // boundary separates them, so that is what the check has to read.
    const adjacent =
      "We photographed each package at our studio. That campaign delivered $2.4M in new revenue.";
    expect(met(checkGoal("enquire", "inferred", crawl(adjacent), null), "price-signal")).toBe(
      false,
    );
  });

  it("still reads a real price out of the sentence that quotes it", () => {
    for (const real of [
      "Branding packages starting at $12,000.",
      "Our rates begin at $200 per hour.",
      "Retainers from $4,500 per month.",
    ]) {
      expect(met(checkGoal("enquire", "inferred", crawl(real), null), "price-signal")).toBe(true);
    }
  });
});

// W3, from the audit-system review (LG-01): one stored report said a site
// lacks a qualifying form while its home page linked to an eight-field form on
// `/contact` seven times, and the crawl never read that page.
describe("qualifying-form waits for the contact page", () => {
  const link = (href: string, text: string): PageAnchor => ({ href, text, rel: "" });
  const newsletter = [
    {
      kind: "subscribe" as const,
      action: null,
      method: "post",
      fieldCount: 1,
      hasContactField: true,
      hasSubmit: true,
    },
  ];

  it("is unmeasured, not missing, when a linked contact page went unread", () => {
    const home = crawl(
      "",
      Array.from({ length: 7 }, () => link("/contact", "CONTACT")),
      newsletter,
    );
    expect(status(checkGoal("enquire", "inferred", home, null), "qualifying-form")).toBe(
      "unmeasured",
    );
  });

  it("is unmeasured for a link whose words, not its path, say so", () => {
    const home = crawl("", [link("https://www.example.com/start", "Get started")], newsletter);
    expect(status(checkGoal("enquire", "inferred", home, null), "qualifying-form")).toBe(
      "unmeasured",
    );
  });

  it("is missing once the contact page was read and had no such form", () => {
    const withContact = crawl("", [link("/contact/", "Contact")], newsletter);
    withContact.pages.push({
      ...withContact.pages[0]!,
      url: "https://example.com/contact",
      raw: extract({ text: "Call us.", forms: newsletter }),
    });
    expect(status(checkGoal("enquire", "inferred", withContact, null), "qualifying-form")).toBe(
      "missing",
    );
  });

  it("is still met by a real form found elsewhere, read or not", () => {
    const home = crawl(
      "",
      [link("/contact", "Contact")],
      [
        {
          kind: "enquiry",
          action: "/submit",
          method: "post",
          fieldCount: 6,
          hasContactField: true,
          hasSubmit: true,
        },
      ],
    );
    expect(status(checkGoal("enquire", "inferred", home, null), "qualifying-form")).toBe("met");
  });

  it("ignores a contact link on someone else's site", () => {
    const home = crawl("", [link("https://other.example/contact", "Contact")], newsletter);
    expect(status(checkGoal("enquire", "inferred", home, null), "qualifying-form")).toBe("missing");
  });
});

describe("qualifying-form — which unread contact links count (W3 review round 1)", () => {
  const link = (href: string, text: string): PageAnchor => ({ href, text, rel: "" });
  const newsletter = [
    {
      kind: "subscribe" as const,
      action: null,
      method: "post",
      fieldCount: 1,
      hasContactField: true,
      hasSubmit: true,
    },
  ];
  /** The home page and one read page at `url`, which holds no form of its own. */
  const withReadPage = (anchors: PageAnchor[], url: string): CrawlResult => {
    const c = crawl("", anchors, newsletter);
    c.pages.push({
      url,
      status: 200,
      raw: extract({ text: "Call us.", forms: newsletter }),
      rendered: null,
      error: null,
    });
    return c;
  };

  it("reads a query-string link as the page it points at, when that page was read", () => {
    const c = withReadPage([link("/contact?service=x", "CONTACT")], "https://example.com/contact");
    expect(status(checkGoal("enquire", "inferred", c, null), "qualifying-form")).toBe("missing");
  });

  it("does not count a PDF, however contact-like its words", () => {
    const c = crawl("", [link("/enquiry-form.pdf", "Contact")], newsletter);
    expect(status(checkGoal("enquire", "inferred", c, null), "qualifying-form")).toBe("missing");
  });

  it("does not count a blog entry or a dated post as a contact page we failed to read", () => {
    const blog = crawl("", [link("/blog/contact-tips", "Contact")], newsletter);
    expect(status(checkGoal("enquire", "inferred", blog, null), "qualifying-form")).toBe("missing");
    const dated = crawl("", [link("/2019/contact", "Contact")], newsletter);
    expect(status(checkGoal("enquire", "inferred", dated, null), "qualifying-form")).toBe(
      "missing",
    );
  });

  it("counts only the home page's links, not a contact link deep in a page we read", () => {
    const c = withReadPage([link("/contact", "CONTACT")], "https://example.com/deep/post");
    // The link sits on the read page, not the home page.
    c.pages[0]!.raw = extract({ text: "", anchors: [], forms: newsletter });
    c.pages[1]!.raw = extract({
      text: "Call us.",
      anchors: [link("/contact", "CONTACT")],
      forms: newsletter,
    });
    expect(status(checkGoal("enquire", "inferred", c, null), "qualifying-form")).toBe("missing");
  });

  it("still reports unmeasured for a home-page contact link that was never read", () => {
    const c = crawl("", [link("/contact", "CONTACT")], newsletter);
    expect(status(checkGoal("enquire", "inferred", c, null), "qualifying-form")).toBe("unmeasured");
  });
});

// W3 review round 2. Each block names the finding it pins.
describe("W3 review round 2 — the contact page is read whatever its scheme", () => {
  it("MAJOR (1): an https contact link on an http site counts as the page we read over http", () => {
    const home: CrawlResult = {
      origin: "http://example.com",
      robotsTxt: null,
      agentAccess: [],
      sitemap: { present: false, urlCount: 0 },
      llmsTxt: { present: false, firstLine: null },
      sidecarErrors: { robots: null, llms: null, sitemap: null },
      homeHeaders: {},
      pages: [
        {
          url: "http://example.com/",
          status: 200,
          raw: extract({ anchors: [anchor("https://example.com/contact", "Contact")] }),
          rendered: null,
          error: null,
        },
        {
          url: "http://example.com/contact",
          status: 200,
          // An extracted page with no enquiry form: "we read it and found none".
          raw: extract({ text: "Get in touch.", forms: [] }),
          rendered: null,
          error: null,
        },
      ],
    };
    const fit = checkGoal("enquire", "inferred", home, null);
    // The contact page was read, so the absence of a form there is a finding.
    expect(status(fit, "qualifying-form")).toBe("missing");
  });
});

describe("W3 review round 2 — no readable page means nothing was measured", () => {
  // A home page answered 200 as text/plain: the crawl kept no extract for it.
  const unreadable = (): CrawlResult => {
    const c = crawl("");
    c.pages[0] = { ...c.pages[0]!, raw: null, rendered: null, error: "not HTML (text/plain)" };
    return c;
  };

  it("MAJOR (5): a visit with no extract is unmeasured throughout, never missing", () => {
    const fit = checkGoal("visit", "inferred", unreadable(), null);
    expect(fit.requirements.length).toBeGreaterThan(0);
    expect(fit.requirements.filter((r) => r.status === "missing")).toEqual([]);
    expect(fit.requirements.every((r) => r.status === "unmeasured")).toBe(true);
    expect(status(fit, "hours")).toBe("unmeasured");
    expect(status(fit, "address")).toBe("unmeasured");
    expect(status(fit, "getting-there")).toBe("unmeasured");
    expect(fit.total).toBe(0);
  });

  it("MAJOR (5): an enquiry with no extract is unmeasured, the price signal included", () => {
    const fit = checkGoal("enquire", "inferred", unreadable(), null);
    expect(status(fit, "price-signal")).toBe("unmeasured");
    expect(fit.requirements.filter((r) => r.status === "missing")).toEqual([]);
  });

  it("still reports missing when a page was read and simply lacks the answer", () => {
    const fit = checkGoal("visit", "inferred", crawl("Welcome to our shop."), null);
    expect(status(fit, "hours")).toBe("missing");
  });
});

describe("price-signal — a penalty cancels only the amount it governs (#2277)", () => {
  const priced = (text: string) =>
    checkGoal("enquire", "inferred", crawl(text), null).requirements.find(
      (r) => r.key === "price-signal",
    );

  it.each([
    "Haircuts from $45, and we waive the cancellation fee for members.",
    "Consultations from $150 with no rescheduling charge.",
    "Haircuts from $45 a visit; a late fee of $10 applies to missed visits.",
    "Haircuts from $45 with a late fee of $10.",
    "Packages from $45 and cancellation fees from $20.",
    "Our cancellation fee is waived, haircuts from $45.",
    "Haircuts from $45 with your first late fee waived.",
    "Members never pay a cancellation fee, haircuts from $45.",
    "A late fee of $10 applies to missed visits; haircuts from $45.",
    "No cancellation fee. Haircuts from $45.",
    "Cancellation takes 24 hours' notice; haircuts from $45.",
    "Haircuts from $45 a visit; cancellation needs a day's notice.",
    "Haircuts from $45 a visit (late fee $10).",
    "Late fee $10 Haircuts from $45",
    "24-hour cancellation policy, massage packages from $90.",
    "Our missed appointment fee is $40, new patient exams start at $79.",
  ])("a price: %s", (text) => {
    const r = priced(text);
    expect(r?.status).toBe("met");
    expect(r?.evidence).toMatch(/\$(?:45|79|90|150)/);
  });

  it.each([
    "A $50 cancellation fee applies to appointments missed without notice",
    "Cancellation fees range from $25 to $50.",
    "For late cancellations, fees start at $50.",
    "Rescheduling fees start at $25, or $40 on the day.",
    "No-show fees start at $25.",
    "There is a $35 fee for late or missed appointments.",
    "A $25 fee applies to same-day changes, cancellations and no-shows.",
    "Fees of $25 to $50 apply to late cancellations.",
    "A fee of $50, charged to your card on file, applies to no-shows.",
    "Late cancellation fees: $25 for cuts, $50 for colour, and $75 for bridal.",
    "We do not waive the cancellation fee of $50.",
    "We never waive cancellation fees, which start at $50.",
    "For no-shows, we bill from $50 per person.",
    "For late cancellations, rates start at $50 per hour.",
    "Cancellation within 48 hours, expect to pay from $100 per night.",
    "No-show policy – we collect from $75 per person.",
    "Overdue rentals (kayaks) are from $25 per day.",
    "Cancellation, less than 24 hours: from $50.",
    "In the event of a no-show, your card is debited from $50 per guest.",
    "Late filers are subject to penalties, with minimums from $210 per return.",
  ])("a penalty: %s", (text) => {
    expect(priced(text)?.status).toBe("missing");
  });

  it("does not lose a price list to the no-show fee above it, with no full stop between", () => {
    const text =
      "Cancellation Policy No-show fee $50 Services Swedish massage 60 min $95 Deep tissue 60 min $110 Hot stone 90 min $150 Packages from $400";
    expect(priced(text)?.status).toBe("met");
  });

  it("needs a price word within 60 characters, on either side", () => {
    const filler = "the crew keeps every job site tidy ".repeat(5);
    expect(priced(`We gave $500 to the park and ${filler} packages for all`)?.status).toBe(
      "missing",
    );
    expect(priced(`We have packages for all and ${filler} gave $500 away`)?.status).toBe("missing");
  });

  it("reads a long text with no full stop in one pass", () => {
    const text = `late fee ${"$1 ".repeat(48_000)}${"fee ".repeat(39_000)}`;
    const started = performance.now();
    priced(text);
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("quotes the price as the receipt, not the penalty beside it", () => {
    expect(
      priced(`${"A late fee of $10 applies to every missed visit; ".padEnd(75)}haircuts from $45.`)
        ?.evidence,
    ).toContain("$45");
  });
});

describe("price-signal — a penalty is read off the sentence, not the word fines (#2276)", () => {
  const status = (text: string) =>
    checkGoal("enquire", "inferred", crawl(text), null).requirements.find(
      (r) => r.key === "price-signal",
    )?.status;

  it.each([
    "Penalties include civil suits for no less than $1,000 per violation, attorney costs and fines ranging from $5,000.",
    "Penalties include civil suits for no less than $1,000 and, for each day the violation continues after written notice, fines starting at $5,000.",
    "Penalties may include jail, probation and restitution from $500.",
    "Penalties include up to six months in jail, plus surcharges starting at $1,000 per year.",
    "Violations carry fines starting at $500.",
    "Violations carry fines ranging from $500 to $5,000.",
  ])("a penalty: %s", (text) => {
    expect(status(text)).toBe("missing");
  });

  it.each([
    "Omelette aux fines herbes from $14.",
    "Fines–herbes salmon from $28.",
    "fines-herbes omelette from $14.",
    "Fines herbs from $4 a bunch.",
    "Stay in Fines Creek cabins from $120 a night.",
    "Crusher fines starting at $38 per yard, delivered.",
    "Decomposed granite fines starting at $45 a ton.",
    "Screened fines ranging from $30 to $55 a yard.",
    "Limestone fines of 1/4 inch minus, from $42 per ton.",
    "Traffic violation defense from $299.",
    "Avoid fines for code violations: inspections from $199.",
    "Unpermitted work is subject to fines, and permit drawings start at $600 per project.",
    "Screened fines from $30 per yard, statutory holidays excluded.",
    "Decomposed granite fines starting at $45 a ton, no violations of HOA rules.",
    "Penalties can include license suspension, and our flat fee for a first DUI starts at $1,750.",
    "Penalties include fines and jail time, and legal representation packages start at $1,500.",
    "Our flat fee for a first misdemeanor is no more than $1,500.",
    "We handle traffic violations for a flat fee of no more than $299.",
    "Fee schedule: felony not less than $5,000 per case.",
    "Home energy assessments from $199, late fee waived.",
    "Penalties may include license suspension; traffic ticket defense from $199 per case.",
    "Penalties include fines, jail and license loss, so hire a DUI lawyer from $1,500.",
    "Penalties may include stop-work orders and forced removal, but permit drawings start at $600.",
    "We defend clients accused of violations subject to a fine, and our flat fees start at $750.",
  ])("a price: %s", (text) => {
    expect(status(text)).toBe("met");
  });
});

describe("checkGoal — a disallowed home page (#2271)", () => {
  it("still reads the menu off the first page we could read, so an unread form is unmeasured", () => {
    const other = crawl("", [{ href: "/contact", text: "Contact", rel: "" }], []);
    other.pages[0]!.url = "https://example.com/services";
    other.homeUrl = null;
    expect(
      checkGoal("enquire", "inferred", other, null).requirements.find(
        (r) => r.key === "qualifying-form",
      )?.status,
    ).toBe("unmeasured");
  });
});
