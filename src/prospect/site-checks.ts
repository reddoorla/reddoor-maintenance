import { resolveNavigable } from "./journey.js";
import { homePageOf, usablePages } from "./pages.js";
import { parseRobots, siteWideRule } from "./crawl.js";
import type { Scope } from "./goals.js";
import type { PageVitals } from "./accessibility.js";
import type { FormProbe } from "./interaction.js";
import type { DnsFindings } from "./dns.js";
import { MIN_OG_IMAGE_EDGE, type HttpFindings, type ProbeVerdict } from "./http-probes.js";
import type { ChecksResult, CrawlResult, FormShape, PageAnchor, PageExtract } from "./types.js";

/**
 * The things a careful person would check with a browser and ten minutes.
 *
 * Every check here is a pure function of what the crawl already stored. Nothing
 * in this file makes a request, which is the point: it can be run over every
 * audit already in the database without touching a prospect's server, and a bug
 * found by that replay costs nothing to fix.
 *
 * FOUR STATES, NOT THREE. The rest of this codebase already knows that our
 * failed measurement must never render as the site's defect, which is why
 * `unmeasured` exists. This file adds the state that review kept catching:
 * `not-applicable`. A site with no `LocalBusiness` schema, no HSTS header and no
 * RTL content must not silently PASS the checks about those — that inflates
 * "34 of 35 passed" with checks that never ran, which is the same dishonesty as
 * a false failure wearing nicer clothes. Both non-verdicts leave the
 * denominator; see `tally`.
 *
 * THE FLOOR IS BARE HTML. A hand-written page with a title, a heading and a
 * paragraph should pass almost all of this. A check that a careful, ordinary
 * site fails is not measuring care, it is measuring fashion, and it makes the
 * report an argument rather than a document. Where a bar had to be set, it is
 * set generously and the reasoning is written down next to it.
 *
 * WHAT PASSES IS ONE LINE. Most of these will be green on most sites, and that
 * is by design — they cost one row inside a collapsed section and are invisible
 * until the day one fails, at which point it is the most useful row on the
 * page. That is what makes a trivial check worth having, and it is the only
 * thing that makes it worth having.
 */

export type CheckStatus = "pass" | "fail" | "unmeasured" | "not-applicable";

export type SiteCheck = {
  key: string;
  /** What was checked, in the reader's terms rather than ours. */
  label: string;
  status: CheckStatus;
  /**
   * What we found — the receipt, on a pass as much as on a fail. A green row
   * saying "we looked and it is fine" is worth more when it says what it
   * looked at.
   */
  evidence: string | null;
  /** Why it matters to them. Printed only on a fail; a cleared check needs no
   *  argument. */
  why: string;
  scope: Scope;
};

/**
 * How many checks actually reached a verdict, and how many of those passed.
 *
 * `total` counts ONLY `pass` and `fail`. Printing "34 of 40" where six of the
 * forty were never applicable to this site would be a number we inflated on our
 * own behalf, and a reader who worked out what we had done would be right to
 * discard the other thirty-four.
 */
/** "all 12 links", but "the one link" — because "all 1" reads like a bug in the
 *  report, and a reader who spots one wonders what else is generated wrong. */
function countOf(n: number, singular: string, plural: string): string {
  return n === 1 ? `the one ${singular}` : `all ${n} ${plural}`;
}

export function tally(checks: SiteCheck[]): { passed: number; failed: number; total: number } {
  const passed = checks.filter((c) => c.status === "pass").length;
  const failed = checks.filter((c) => c.status === "fail").length;
  return { passed, failed, total: passed + failed };
}

/** One check, phrased once. `evidence` is the receipt either way; `ok` is the
 *  verdict. Use `skip`/`unknown` rather than passing a check that did not run. */
function check(
  key: string,
  label: string,
  why: string,
  scope: Scope,
  ok: boolean,
  evidence: string | null,
): SiteCheck {
  return { key, label, status: ok ? "pass" : "fail", evidence, why, scope };
}

/** This site has nothing for the check to be about — no schema block, no HSTS
 *  header, no second page. Not a pass, and it leaves the denominator. */
function skip(key: string, label: string, why: string, scope: Scope, note: string): SiteCheck {
  return { key, label, status: "not-applicable", evidence: note, why, scope };
}

/** WE could not look. Also leaves the denominator, and for the more important
 *  reason: it is our gap, and it must never be printed as their defect. */
function unknown(
  key: string,
  label: string,
  why: string,
  scope: Scope,
  note: string | null = null,
): SiteCheck {
  return { key, label, status: "unmeasured", evidence: note, why, scope };
}

// ─── Anchors ─────────────────────────────────────────────────────────────────

/**
 * Link text that names no destination.
 *
 * Deliberately short and deliberately whole-phrase. "More" inside "More about
 * our process" is a fine link; a link whose ENTIRE text is "more" is not, and
 * matching a substring would have flagged the first.
 */
const VAGUE_LINK_TEXT = new Set([
  "click here",
  "here",
  "read more",
  "learn more",
  "more",
  "more info",
  "more information",
  "find out more",
  "this",
  "link",
  "this link",
  "continue",
  "go",
]);

/** Hosts that only ever appear in a link by mistake. `*.local` and the RFC
 *  reserved names are development leftovers; a visitor following one gets a
 *  browser error page with the site's name at the top of it. */
const LOCAL_HOST =
  /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|.*\.local|.*\.test|.*\.localhost)$/i;

/** Placeholder social URLs, as shipped by the theme. Matched on the whole path
 *  so a real profile at /yourbusiness-la is untouched. */
const PLACEHOLDER_SOCIAL =
  /^(?:https?:\/\/)?(?:www\.)?(?:facebook|twitter|x|instagram|linkedin|youtube|tiktok|pinterest)\.com\/?(?:(?:in|company|user|channel|@)\/)?(?:yourhandle|username|yourusername|yourpage|yourcompany|your-business|profile\.php|home)?\/?$/i;

/** A `tel:` a phone can actually dial: digits, with the punctuation a dialler
 *  tolerates. `tel:call-us-today` is a link that does nothing. */
const DIALABLE_TEL = /^tel:\+?[0-9().\-\s]{6,}$/i;

function anchorChecks(pages: { url: string; extract: PageExtract }[], origin: string): SiteCheck[] {
  const out: SiteCheck[] = [];
  const measured = pages.length > 0 && pages.every((p) => p.extract.anchors !== undefined);

  const WHY_DEAD = "A link that goes nowhere reads as a broken site to the person who clicks it.";
  if (!measured) {
    return [
      unknown("dead-links", "Links that go nowhere", WHY_DEAD, "quick"),
      unknown(
        "staging-links",
        "Links pointing at a development address",
        "A link to localhost or a staging host takes the visitor to a browser error page with your name on it.",
        "quick",
      ),
      unknown(
        "insecure-links",
        "Links back to your own http address",
        "A link to the http:// spelling of your own address makes the visitor ask for the page in the clear before your redirect sends them back, and costs them a round trip to do it.",
        "quick",
      ),
      unknown(
        "link-text",
        "Links that say where they go",
        "“Read more” tells a visitor nothing, and it is the whole label a screen reader announces.",
        "content",
      ),
      unknown(
        "tel-dialable",
        "Phone links a phone can dial",
        "A tel: link that is not a number does nothing at all when tapped.",
        "quick",
      ),
      unknown(
        "social-placeholders",
        "Social links that go to your accounts",
        "An unedited theme placeholder sends visitors to a login page or a stranger.",
        "quick",
      ),
      unknown(
        "nav-consistency",
        "Navigation that agrees with itself",
        "The same menu item leading to two different pages is confusing in a way visitors blame on you.",
        "quick",
      ),
    ];
  }

  const all: { a: PageAnchor; page: string }[] = [];
  for (const p of pages) for (const a of p.extract.anchors ?? []) all.push({ a, page: p.url });
  // `anchors` is capped per page; `anchorCount` is not. Every denominator below
  // says "the links we read" and uses `all.length` on purpose — but where a
  // count is quoted as a proportion, the true total has to appear beside it or
  // we are printing our own ceiling as the site's link count. apple.com: 6000
  // read, 14,153 there.
  const trueTotal = pages.reduce((n, p) => n + (p.extract.anchorCount ?? 0), 0);
  const ofTrue = trueTotal > all.length ? ` — of ${trueTotal} on these pages` : "";

  // `href=""` never reaches us — extract.ts only collects anchors with a
  // non-empty href — so the whole finding here is the javascript: no-op. A bare
  // `href="#"` is deliberately NOT counted: it is how a great many perfectly
  // good disclosure buttons are written, and we cannot see the click handler
  // that makes it work.
  const dead = all.filter(({ a }) => /^javascript:\s*(void\s*\(\s*0\s*\)|;)?\s*$/i.test(a.href));
  out.push(
    check(
      "dead-links",
      "Links that go nowhere",
      WHY_DEAD,
      "quick",
      dead.length === 0,
      dead.length === 0
        ? `none among the ${all.length} links we read`
        : `${dead.length} of ${all.length}: ${dead
            .slice(0, 3)
            .map((d) => `“${d.a.text || d.a.href}” on ${d.page}`)
            .join(", ")}`,
    ),
  );

  // A link to the site's OWN host is never a stray development link, whatever
  // that host looks like. Without this the check fired on every internal link
  // of any site served from a `.test`, `.local` or `localhost` name — which
  // includes our own fixture, and would have included any client running an
  // internal tool. The finding is a link that leaves for a development
  // address, not a site that lives at one.
  let ownHost: string | null = null;
  try {
    ownHost = new URL(origin).hostname.toLowerCase();
  } catch {
    ownHost = null;
  }
  const staging = all.filter(({ a, page }) => {
    const abs = resolveNavigable(a.href, page);
    if (!abs) return false;
    try {
      const host = new URL(abs).hostname.toLowerCase();
      return host !== ownHost && LOCAL_HOST.test(host);
    } catch {
      return false;
    }
  });
  out.push(
    check(
      "staging-links",
      "Links pointing at a development address",
      "A link to localhost or a staging host takes the visitor to a browser error page with your name on it.",
      "quick",
      staging.length === 0,
      staging.length === 0
        ? "none"
        : `${staging.length} ${staging.length === 1 ? "link" : "links"}, including ${staging
            .slice(0, 3)
            .map((s) => s.a.href)
            .join(", ")}`,
    ),
  );

  // Only meaningful on a site that is itself on https — on an http site the
  // finding is the site, and `insecureEntry` already says so.
  if (origin.startsWith("https://")) {
    // Only links back to the site's OWN host.
    //
    // The rule was every http:// link, and it was wrong about what happens.
    // Following an outbound one navigates AWAY: the padlock on the page they
    // left is untouched, browsers now upgrade top-level http navigations on
    // their own, and the destination almost always redirects to https anyway.
    // Four of seven measurable sites failed this, and three of the four failed
    // on `http://www.facebook.com/…` and the like — old social links that cost
    // their visitors nothing. That is a finding invented out of a claim that
    // does not follow.
    //
    // A link to your own http address is a different thing and still true: the
    // first request really does leave in the clear, and HSTS cannot help on a
    // browser's first contact with the site.
    const insecure = all.filter(({ a }) => {
      const href = a.href.trim();
      if (!/^http:\/\//i.test(href)) return false;
      try {
        return new URL(href).hostname.replace(/^www\./i, "") === ownHost?.replace(/^www\./i, "");
      } catch {
        return false;
      }
    });
    out.push(
      check(
        "insecure-links",
        "Links back to your own http address",
        "A link to the http:// spelling of your own address makes the visitor ask for the page in the clear before your redirect sends them back, and costs them a round trip to do it.",
        "quick",
        insecure.length === 0,
        insecure.length === 0
          ? "every link to your own pages stays on https"
          : `${insecure.length} ${insecure.length === 1 ? "link" : "links"} to your own http:// address, including ${insecure
              .slice(0, 3)
              .map((s) => s.a.href)
              .join(", ")}`,
      ),
    );
  } else {
    out.push(
      skip(
        "insecure-links",
        "Links back to your own http address",
        "A link to the http:// spelling of your own address makes the visitor ask for the page in the clear before your redirect sends them back, and costs them a round trip to do it.",
        "quick",
        "the site is not served over https, which is the finding above instead",
      ),
    );
  }

  // The label the link ACTUALLY announces, which is the aria-label when there is
  // one and the visible text otherwise. Judging the text alone failed 60 of
  // apple.com's links, every one of them written
  // `aria-label="Learn more about accessibility"` around a span reading "Learn
  // more" — a labelled link marked bare, which is the same blind spot that got
  // T0-05 cut. A vague aria-label still counts: the point is the destination,
  // not the attribute.
  //
  // `ariaLabel` is optional, and absent means we never captured it. On a report
  // stored before it existed that is every anchor, so the check goes unmeasured
  // rather than judging text we know is only half the label.
  const labelled = all.every(({ a }) => a.ariaLabel !== undefined);
  const WHY_TEXT =
    "“Read more” tells a visitor nothing, and with no aria-label behind it, it is the whole label a screen reader announces when it lists the links on your page.";
  if (!labelled) {
    out.push(unknown("link-text", "Links that say where they go", WHY_TEXT, "content"));
  } else {
    const vague = all.filter(({ a }) =>
      VAGUE_LINK_TEXT.has((a.ariaLabel || a.text).trim().toLowerCase()),
    );
    // A generous bar on purpose. One "read more" on a blog index is ordinary
    // writing; a page built entirely out of them is the finding, and a threshold
    // of one would fail most of the good web.
    const VAGUE_LIMIT = 5;
    out.push(
      check(
        "link-text",
        "Links that say where they go",
        WHY_TEXT,
        "content",
        vague.length <= VAGUE_LIMIT,
        vague.length === 0
          ? `all ${all.length} links we read${ofTrue} name their destination`
          : `${vague.length} of the ${all.length} we read${ofTrue} say only “${[...new Set(vague.map((v) => (v.a.ariaLabel || v.a.text).trim()))].slice(0, 3).join("”, “")}”`,
      ),
    );
  }

  const tels = all.filter(({ a }) => /^tel:/i.test(a.href.trim()));
  const badTels = tels.filter(({ a }) => !DIALABLE_TEL.test(a.href.trim()));
  const WHY_TEL = "A tel: link that is not a number does nothing at all when it is tapped.";
  out.push(
    tels.length === 0
      ? skip(
          "tel-dialable",
          "Phone links a phone can dial",
          WHY_TEL,
          "quick",
          "no tel: links on the pages we read",
        )
      : check(
          "tel-dialable",
          "Phone links a phone can dial",
          WHY_TEL,
          "quick",
          badTels.length === 0,
          badTels.length === 0
            ? `all ${tels.length} dial a number`
            : badTels
                .map((b) => b.a.href)
                .slice(0, 3)
                .join(", "),
        ),
  );

  const placeholders = all.filter(({ a }) => PLACEHOLDER_SOCIAL.test(a.href.trim()));
  out.push(
    check(
      "social-placeholders",
      "Social links that go to your accounts",
      "An unedited theme placeholder sends a visitor to a login page or to somebody else entirely.",
      "quick",
      placeholders.length === 0,
      placeholders.length === 0
        ? "none left unedited"
        : placeholders
            .map((p) => p.a.href)
            .slice(0, 3)
            .join(", "),
    ),
  );

  // Nav drift, defined off the shared template rather than guessed at: a link
  // whose TEXT appears on every page we read is part of the navigation, and it
  // should reach the same place from every page. `consistency.ts` derives the
  // same shared set for its off-template check; this asks whether that set
  // agrees with itself.
  out.push(navConsistency(pages));

  return out;
}

function navConsistency(pages: { url: string; extract: PageExtract }[]): SiteCheck {
  const WHY =
    "The same menu item leading to two different pages is the kind of confusion visitors blame on you rather than on the menu.";
  // Needs at least two pages to compare, and a nav is only a nav if it repeats.
  if (pages.length < 2) {
    return skip(
      "nav-consistency",
      "Navigation that agrees with itself",
      WHY,
      "quick",
      "only one page was read, so there is no shared navigation to compare",
    );
  }

  const perPage = pages.map(({ url, extract }) => {
    const m = new Map<string, Set<string>>();
    for (const a of extract.anchors ?? []) {
      const text = a.text.trim().toLowerCase();
      const abs = resolveNavigable(a.href, url);
      if (!text || !abs) continue;
      if (!m.has(text)) m.set(text, new Set());
      m.get(text)!.add(abs);
    }
    return m;
  });

  const shared = [...(perPage[0]?.keys() ?? [])].filter((text) =>
    perPage.every((m) => m.has(text)),
  );
  if (shared.length === 0) {
    return skip(
      "nav-consistency",
      "Navigation that agrees with itself",
      WHY,
      "quick",
      "no link text appears on every page, so we could not identify a shared navigation",
    );
  }

  // Drift is "there is NO destination this text reaches from every page", not
  // "this text reaches more than one destination". The union rule read a
  // mega-menu as a broken menu: on apple.com the word "Mac" links to /mac/, to
  // two shop pages and to a support page — the same four destinations on all
  // twenty pages, byte for byte — and the union counted four, so 18 menu items
  // were reported as leading somewhere different depending on the page. The
  // intersection is /mac/ on every page, which is the truth.
  //
  // Strictly weaker than the union rule: an empty intersection over sets that
  // are each non-empty implies more than one distinct target, so nothing that
  // passes today can begin to fail. It can only stop lying.
  const drifting = shared.filter((text) => {
    let common: Set<string> | null = null;
    for (const m of perPage) {
      const here = m.get(text) ?? new Set<string>();
      const kept: string[] = common === null ? [...here] : [...common].filter((t) => here.has(t));
      common = new Set(kept);
      if (common.size === 0) return true;
    }
    return common === null || common.size === 0;
  });

  return check(
    "nav-consistency",
    "Navigation that agrees with itself",
    WHY,
    "quick",
    drifting.length === 0,
    drifting.length === 0
      ? `${shared.length} shared menu ${shared.length === 1 ? "item goes" : "items go"} to the same place on every page`
      : `${drifting
          .map((d) => `“${d}”`)
          .slice(0, 3)
          .join(
            ", ",
          )} ${drifting.length === 1 ? "leads" : "lead"} somewhere different depending on the page`,
  );
}

// ─── Page text ───────────────────────────────────────────────────────────────

const LOREM = /\b(lorem ipsum|dolor sit amet|consectetur adipiscing)\b/i;

/** Placeholder copy a theme ships and an owner forgets. Whole phrases, because
 *  "your text here" as a fragment of a real sentence is not a finding. */
const PLACEHOLDER_COPY =
  /\b(your (?:text|content|title|headline|company name|business name) here|insert (?:text|content|your) |add your (?:text|content) here|edit this text|this is a sample|sample text|placeholder text|coming soon\.{3})/i;

/**
 * Template syntax that reached the page.
 *
 * Bare `null` and `undefined` are deliberately absent: they are English words
 * that appear in honest prose ("the null hypothesis"), and flagging them would
 * fail a page for writing well. What is matched is syntax nobody types on
 * purpose.
 */
const TEMPLATE_LEAKAGE = /(\{\{[^}]{0,80}\}\}|\[object Object\]|<%=?[^%]{0,80}%>|\$\{[^}]{0,60}\})/;

/**
 * Mojibake — UTF-8 read as Latin-1, then re-encoded.
 *
 * `â€™` for an apostrophe, `Â` before a space, `ï»¿` for a stray byte-order
 * mark. Extremely common on sites that have been migrated between platforms,
 * extremely visible to a reader, and a one-line fix. The sequences below only
 * occur as an encoding accident.
 */
const MOJIBAKE = /(â€[™œ“”˜]|Ã[©¨¤¡«»]|ï»¿|Â[\s£©®])/;

/**
 * A page that ANNOUNCES itself unfinished — matched against its title and its
 * headings, never its prose.
 *
 * Running text was the first rule and the corpus falsified it twice out of
 * twice: "the list of open positions is always changing, so check back soon"
 * on a working careers page, and "Santa Ana, CA (Coming Soon)" beside a new
 * store on a locations list. Both are the business working, and we reported
 * both as the business broken. A heading is what separates a page that IS a
 * placeholder from a page that mentions the future.
 *
 * "page not found" left with the prose rule. Whether a missing page behaves is
 * asked and answered against a real request (see basics.ts); matching the
 * phrase in body text could only ever add a second, worse-informed voice.
 */
const UNDER_CONSTRUCTION =
  /\b(under construction|coming soon|site is being (?:built|updated)|check back soon)\b/i;

/** An address carrying an unrendered `{{ … }}` placeholder, literal or
 *  percent-encoded as a URL parser leaves it. */
export function isTemplatePlaceholderUrl(url: string): boolean {
  return /\{\{|%7B%7B/i.test(url);
}

/** The first link whose address is an unrendered placeholder, as a
 *  template-leakage hit: the visitor who clicks it lands on a 404. */
function placeholderLink(
  pages: { url: string; extract: PageExtract }[],
): { page: string; snippet: string } | null {
  for (const p of pages) {
    const a = p.extract.anchors?.find((x) => isTemplatePlaceholderUrl(x.href));
    if (a)
      return {
        page: p.url,
        snippet: `a link points to ${a.href}, so a visitor who follows it lands on a missing page`,
      };
  }
  return null;
}

function textChecks(
  pages: { url: string; extract: PageExtract }[],
  home: { extract: PageExtract } | null,
  businessName: string | null,
): SiteCheck[] {
  const out: SiteCheck[] = [];

  const firstMatch = (re: RegExp): { page: string; snippet: string } | null => {
    for (const p of pages) {
      const m = re.exec(p.extract.text);
      if (m) {
        const at = Math.max(0, m.index - 40);
        return { page: p.url, snippet: `…${p.extract.text.slice(at, m.index + 60).trim()}…` };
      }
    }
    return null;
  };

  const cases: [string, string, string, Scope, RegExp][] = [
    [
      "lorem",
      "Placeholder Latin left in the copy",
      "Lorem ipsum on a live page tells a visitor the site was never finished.",
      "quick",
      LOREM,
    ],
    [
      "placeholder-copy",
      "Theme placeholder text left in the copy",
      "“Your text here” on a live page reads as a site nobody has looked at since it was built.",
      "quick",
      PLACEHOLDER_COPY,
    ],
    [
      "template-leakage",
      "Template code showing as text",
      "A visitor sees the machinery instead of the sentence, which reads as broken rather than unfinished.",
      "quick",
      TEMPLATE_LEAKAGE,
    ],
    [
      "mojibake",
      "Text with broken characters",
      "Apostrophes and quotes rendering as â€™ is the most visible sign of a migration nobody checked, and it is a one-line fix at the source.",
      "quick",
      MOJIBAKE,
    ],
  ];

  for (const [key, label, why, scope, re] of cases) {
    if (pages.length === 0) {
      out.push(unknown(key, label, why, scope));
      continue;
    }
    const hit = firstMatch(re) ?? (key === "template-leakage" ? placeholderLink(pages) : null);
    out.push(
      check(
        key,
        label,
        why,
        scope,
        hit === null,
        hit === null
          ? `none across the ${pages.length} pages we read`
          : `${hit.page}: ${hit.snippet}`,
      ),
    );
  }

  out.push(underConstruction(pages));
  out.push(nameInTitle(home, businessName));
  return out;
}

/** See `UNDER_CONSTRUCTION`: the title and the headings, which is where a page
 *  that is a placeholder says so, and not the prose, where saying so is
 *  ordinary copy. */
function underConstruction(pages: { url: string; extract: PageExtract }[]): SiteCheck {
  const KEY = "under-construction";
  const LABEL = "Pages that say they are unfinished";
  const WHY = "A live page announcing it is coming soon is a page better unlinked until it is not.";
  if (pages.length === 0) return unknown(KEY, LABEL, WHY, "content");

  for (const p of pages) {
    const headlines = [p.extract.title ?? "", ...p.extract.headings.map((h) => h.text)];
    for (const line of headlines) {
      const m = UNDER_CONSTRUCTION.exec(line);
      if (m) {
        return check(KEY, LABEL, WHY, "content", false, `${p.url}: “${line.trim()}”`);
      }
    }
  }
  return check(
    KEY,
    LABEL,
    WHY,
    "content",
    true,
    `no page announces itself unfinished, across the ${pages.length} we read`,
  );
}

/** Dropped before taking the head of a business name: "The Pointe Burbank" is
 *  distinguished by "pointe", and every name beginning "The" would otherwise be
 *  tested against a word that appears in half the titles on the web. */
const LEADING_ARTICLES = new Set(["the"]);

function nameInTitle(
  home: { extract: PageExtract } | null,
  businessName: string | null,
): SiteCheck {
  const WHY =
    "The title is the line in a search result, a browser tab and a shared link. Without your name in it, all three are anonymous.";
  const LABEL = "Your name in the page title";
  // Depends on a name the analyze stage inferred. No name is OUR gap, and a
  // check that grades a site against a name we guessed at would be worse than
  // no check.
  if (!businessName) return unknown("name-in-title", LABEL, WHY, "quick");
  if (!home || !home.extract.title) {
    return unknown("name-in-title", LABEL, WHY, "quick");
  }
  // The DISTINCTIVE word, not every word of the name.
  //
  // Requiring all of them was the first rule and the corpus caught it out:
  // "Worthe Real Estate Group" against the title "Worthe — Over 7,000,000 SF of
  // properties in the Los Angeles area" was scored a fail. That is a good
  // title. It names the company and says what they do, and we failed it for
  // dropping a category word the model had appended to the name. Three of the
  // four fails were that same shape.
  //
  // The question this check asks is whether a stranger seeing the tab, the
  // search result or the shared link learns whose page it is — so the test is
  // the head of the name, the part a person types first. "QTI Sensing
  // Solutions" against "Your Thermistor Experts" still fails, which is the one
  // fail of the four that was real.
  const words = businessName
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 2 && !LEADING_ARTICLES.has(w));
  const head = words[0];
  const title = home.extract.title.toLowerCase();
  const hit = head !== undefined && title.includes(head);
  return check("name-in-title", LABEL, WHY, "quick", hit, `“${home.extract.title}”`);
}

// ─── Headings ────────────────────────────────────────────────────────────────

function headingChecks(
  pages: { url: string; extract: PageExtract }[],
  businessName: string | null,
): SiteCheck[] {
  const WHY_PRESENT =
    "The h1 is the page's headline. A page without one gives a reader — and an assistant looking for something to quote — nothing that says what the page is about.";
  const WHY_ONE =
    "When everything on the page is marked as the page's headline, none of it is, and whatever gets quoted back is whichever one came first in the markup.";
  if (pages.length === 0) {
    return [
      unknown("h1-present", "A headline on every page", WHY_PRESENT, "content"),
      unknown("h1-one-headline", "One headline, not a list of them", WHY_ONE, "content"),
      unknown(
        "h1-not-name",
        "Headlines that say what the page is about",
        "A headline that is just your company name on every page describes none of them.",
        "content",
      ),
      unknown(
        "h1-distinct",
        "A different headline on each page",
        "Identical headlines make every page look like the same page, to a reader and to a search engine.",
        "content",
      ),
    ];
  }

  // One entry per declared address, minus the pages hidden from search — see
  // `contentPages`. Pages we read that are ALL hidden are neither our gap nor
  // their defect: the noindex is reported where it belongs, and a site that
  // withdraws itself from search owes it no headlines.
  const counted = contentPages(pages);
  if (counted.length === 0) {
    const HIDDEN =
      "every page we read asks not to be indexed, which is reported under meta-noindex";
    return [
      skip("h1-present", "A headline on every page", WHY_PRESENT, "content", HIDDEN),
      skip("h1-one-headline", "One headline, not a list of them", WHY_ONE, "content", HIDDEN),
      skip(
        "h1-not-name",
        "Headlines that say what the page is about",
        "A headline that is just your company name on every page describes none of them.",
        "content",
        HIDDEN,
      ),
      skip(
        "h1-distinct",
        "A different headline on each page",
        "Identical headlines make every page look like the same page, to a reader and to a search engine.",
        "content",
        HIDDEN,
      ),
    ];
  }

  const h1sPerPage = counted.map((p) => ({
    url: p.url,
    h1s: p.extract.headings.filter((h) => h.level === 1).map((h) => h.text.trim()),
  }));

  // Two findings, two rows.
  //
  // These were one check, "exactly one h1 per page", and it was the loudest row
  // in the battery — 24 of the 29 sites in the stored corpus failed it, on one
  // line of evidence reading "has none, has 2, has 33". Two different faults of
  // two different sizes, welded together and reported as one.
  //
  // NO h1 is a real defect, and 115 of 489 pages had none. SEVERAL is a
  // different question with a different answer: the HTML spec permits an h1 per
  // sectioning element and Google has said on the record that more than one is
  // fine, so "you have two" is not a finding we can defend. Twenty-eight of the
  // corpus's 44 multi-h1 pages sit at exactly two.
  //
  // Note: extract.ts records a heading by its ACCESSIBLE name, so `<h1><img
  // alt="Acme"></h1>` counts. It did not until this split, and every page using
  // that very ordinary pattern was arriving here as a page with no headline.
  const missing = h1sPerPage.filter((p) => p.h1s.length === 0);
  const out: SiteCheck[] = [
    check(
      "h1-present",
      "A headline on every page",
      WHY_PRESENT,
      "content",
      missing.length === 0,
      missing.length === 0
        ? `all ${counted.length} pages carry one`
        : `${missing.length} of ${counted.length}: ${missing
            .slice(0, 3)
            .map((p) => p.url)
            .join(", ")}`,
    ),
  ];

  // Three, not two. Two has a standard and correct cause — a visually-hidden
  // headline for screen readers alongside the visible one — and the corpus is
  // full of it. Three has no such pattern behind it; past that the number
  // climbs fast (5, 6, 8, 27, 33), which is a template marking every card on
  // the page as the headline.
  const CROWDED_AT = 3;
  const crowded = h1sPerPage.filter((p) => p.h1s.length >= CROWDED_AT);
  out.push(
    check(
      "h1-one-headline",
      "One headline, not a list of them",
      WHY_ONE,
      "content",
      crowded.length === 0,
      crowded.length === 0
        ? `no page marks more than two of its lines as the headline, across the ${counted.length} we read`
        : crowded
            .slice(0, 3)
            .map((p) => `${p.url} has ${p.h1s.length}`)
            .join(", "),
    ),
  );

  const WHY_NAME = "A headline that is only your company name describes none of the page below it.";
  const LABEL_NAME = "Headlines that say what the page is about";
  const named = h1sPerPage.filter((p) => p.h1s.length === 1);
  if (!businessName || named.length === 0) {
    out.push(unknown("h1-not-name", LABEL_NAME, WHY_NAME, "content"));
  } else {
    const bare = named.filter(
      (p) =>
        p.h1s[0]!.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "") ===
        businessName.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ""),
    );
    out.push(
      check(
        "h1-not-name",
        LABEL_NAME,
        WHY_NAME,
        "content",
        bare.length === 0,
        bare.length === 0
          ? "every headline describes its page"
          : `${bare.length} ${bare.length === 1 ? "page's headline is" : "pages' headlines are"} just “${businessName}”`,
      ),
    );
  }

  const WHY_DISTINCT =
    "Identical headlines make every page look like the same page, to a reader scanning tabs and to a search engine choosing which one to show.";
  const LABEL_DISTINCT = "A different headline on each page";
  if (counted.length < 2) {
    out.push(
      skip(
        "h1-distinct",
        LABEL_DISTINCT,
        WHY_DISTINCT,
        "content",
        "only one page was read, so there is nothing to compare it with",
      ),
    );
  } else {
    // `counted` is already one entry per address the site says it has. Five
    // `?tab=` deep-links into one page are one headline, not five identical
    // ones — see `contentPages`.
    const distinct = counted.filter(
      (p) => p.extract.headings.filter((h) => h.level === 1).length === 1,
    );
    if (distinct.length < 2) {
      out.push(
        skip(
          "h1-distinct",
          LABEL_DISTINCT,
          WHY_DISTINCT,
          "content",
          distinct.length === 0
            ? "no page we read carries exactly one headline, which is reported above"
            : "the pages we read all declare the same address, so there is nothing to compare",
        ),
      );
    } else {
      const texts = distinct.map((p) =>
        p.extract.headings
          .find((h) => h.level === 1)!
          .text.trim()
          .toLowerCase(),
      );
      const dupes = texts.filter((t, i) => texts.indexOf(t) !== i);
      out.push(
        check(
          "h1-distinct",
          LABEL_DISTINCT,
          WHY_DISTINCT,
          "content",
          dupes.length === 0,
          dupes.length === 0
            ? `${texts.length} pages, ${new Set(texts).size} different headlines`
            : `“${[...new Set(dupes)].slice(0, 2).join("”, “")}” appears on more than one page`,
        ),
      );
    }
  }

  return out;
}

// ─── Structured data ─────────────────────────────────────────────────────────

/**
 * Every check here is CONDITIONAL, and that is the whole design.
 *
 * A site with no `LocalBusiness` block has not failed a LocalBusiness check —
 * it has no LocalBusiness to check, which is a different sentence and belongs
 * outside the denominator. The absence of schema ALTOGETHER is already reported
 * by `checks.schema.missingExpected`; asking the same question twice under two
 * headings reads as two problems.
 */
type SchemaNode = Record<string, unknown>;

function collectNodes(node: unknown, into: SchemaNode[], depth = 0): void {
  if (depth > 8) return;
  if (Array.isArray(node)) {
    for (const n of node) collectNodes(n, into, depth + 1);
    return;
  }
  if (!node || typeof node !== "object") return;
  const obj = node as SchemaNode;
  if (obj["@type"]) into.push(obj);
  for (const [k, v] of Object.entries(obj)) {
    if (k === "@type") continue;
    if (v && typeof v === "object") collectNodes(v, into, depth + 1);
  }
}

const typeOf = (n: SchemaNode): string[] => {
  const t = n["@type"];
  const raw =
    typeof t === "string" ? [t] : Array.isArray(t) ? t.filter((x) => typeof x === "string") : [];
  return raw.map((s) => String(s).replace(/^https?:\/\/schema\.org\//i, ""));
};

const isType = (n: SchemaNode, names: string[]): boolean =>
  typeOf(n).some((t) => names.some((name) => t.toLowerCase() === name.toLowerCase()));

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/**
 * The address inside a schema.org value, whatever shape the emitter chose.
 *
 * `logo` was read as a string only, and the corpus said that was wrong: of the
 * fifteen sites we reported as "missing logo", NINE publish a perfectly
 * well-formed `{"@type":"ImageObject","url":…}` — the shape Yoast, Rank Math
 * and Google's own documentation all use. We were reading the rarer spelling
 * and printing our own narrowness as their omission, which is the one thing
 * this report may never do.
 *
 * An object carrying only `@id` is a REFERENCE to a node declared elsewhere in
 * the same @graph, so it is resolved against the nodes we collected rather than
 * counted on its own: an `@id` pointing at nothing really is a dangling
 * declaration, and should still fail.
 */
function schemaUrl(value: unknown, nodes: SchemaNode[], depth = 0): string | null {
  if (depth > 3) return null;
  const direct = str(value);
  if (direct) return direct;
  if (Array.isArray(value)) {
    for (const v of value) {
      const hit = schemaUrl(v, nodes, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const obj = value as SchemaNode;
  const inline = str(obj["url"]) ?? str(obj["contentUrl"]);
  if (inline) return inline;
  const id = str(obj["@id"]);
  if (!id) return null;
  const target = nodes.find((n) => n !== obj && str(n["@id"]) === id);
  return target ? schemaUrl(target, nodes, depth + 1) : null;
}

function schemaChecks(
  pages: { url: string; extract: PageExtract }[],
  origin: string,
  phones: string[],
): SiteCheck[] {
  const nodes: SchemaNode[] = [];
  // Which page each node was embedded in. JSON-LD resolves a relative IRI
  // against the document it sits in, so a block reading `"url": "/"` is a
  // correct self-reference and only looks like a dangling one if you compare
  // the raw string — see `schema-url-matches`.
  const declaredOn = new Map<SchemaNode, string>();
  let parsedAny = false;
  for (const p of pages) {
    for (const block of p.extract.jsonLd) {
      const before = nodes.length;
      try {
        collectNodes(JSON.parse(block), nodes);
        parsedAny = true;
      } catch {
        // Invalid blocks are counted by checks.schema.invalidBlocks; here they
        // simply contribute nothing.
      }
      for (let i = before; i < nodes.length; i++) declaredOn.set(nodes[i]!, p.url);
    }
  }

  const ORG = ["Organization", "LocalBusiness", "ProfessionalService", "Corporation"];
  const org = nodes.find((n) => isType(n, ORG));
  const local = nodes.find((n) => isType(n, ["LocalBusiness", "ProfessionalService"]));

  const noSchema = (key: string, label: string, why: string): SiteCheck =>
    skip(
      key,
      label,
      why,
      "content",
      parsedAny
        ? "no such block in your structured data"
        : "this site publishes no structured data",
    );

  const out: SiteCheck[] = [];

  const WHY_ORG =
    "This is the block an assistant reads to learn who you are. Half-filled, it answers half the question and the rest gets taken from a directory you do not control.";
  if (!org) {
    out.push(noSchema("schema-org-complete", "Your business details in structured data", WHY_ORG));
  } else {
    // `name` stays string-only — its schema.org range is Text. `url` and `logo`
    // do not: both accept an object, and reading only the string spelling is
    // what made this check the loudest false accusation in the battery.
    const missing = (["name", "url", "logo"] as const).filter((f) =>
      f === "name" ? !str(org[f]) : !schemaUrl(org[f], nodes),
    );
    out.push(
      check(
        "schema-org-complete",
        "Your business details in structured data",
        WHY_ORG,
        "content",
        missing.length === 0,
        missing.length === 0
          ? `name, url and logo all present on your ${typeOf(org)[0]} block`
          : `your ${typeOf(org)[0]} block is missing ${missing.join(", ")}`,
      ),
    );
  }

  const WHY_LOCAL =
    "A local business block without an address, a phone or opening hours is the one an assistant will fill in from elsewhere.";
  if (!local) {
    out.push(
      noSchema("schema-local-complete", "Your address and hours in structured data", WHY_LOCAL),
    );
  } else {
    const missing = (["address", "telephone", "openingHours"] as const).filter(
      (f) => local[f] === undefined && local[`${f}Specification`] === undefined,
    );
    out.push(
      check(
        "schema-local-complete",
        "Your address and hours in structured data",
        WHY_LOCAL,
        "content",
        missing.length === 0,
        missing.length === 0
          ? "address, telephone and opening hours all present"
          : `missing ${missing.join(", ")}`,
      ),
    );
  }

  const WHY_URL =
    "A structured-data url pointing at a domain you no longer use tells every assistant that reads it to go and look somewhere else.";
  const declaredUrl = org ? schemaUrl(org["url"], nodes) : null;
  if (!declaredUrl) {
    out.push(noSchema("schema-url-matches", "Structured data pointing at this site", WHY_URL));
  } else {
    // Resolved against the page the block was declared on, because that is what
    // a JSON-LD parser does. airstrip.com publishes `"url": "/"` on its
    // homepage — correct, and unambiguous to every consumer — and a raw string
    // comparison read it as a url pointing at nothing and failed them for it.
    //
    // An unparseable url is still a fail, not an exception: it is a declaration
    // pointing at nothing this site serves.
    const base = (org ? declaredOn.get(org) : null) ?? origin;
    const absolute = ((): string | null => {
      try {
        return new URL(declaredUrl, base).toString();
      } catch {
        return null;
      }
    })();
    const host = (u: string): string | null => {
      try {
        return new URL(u).hostname.replace(/^www\./i, "").toLowerCase();
      } catch {
        return null;
      }
    };
    const declaredHost = absolute === null ? null : host(absolute);
    const sameHost = declaredHost !== null && declaredHost === host(origin);
    out.push(
      check(
        "schema-url-matches",
        "Structured data pointing at this site",
        WHY_URL,
        "content",
        sameHost,
        // The resolved address, since that is the one we compared. Printing the
        // raw "/" back at a reader who passed would read as a bug in us.
        absolute ?? declaredUrl,
      ),
    );
  }

  const WHY_PHONE =
    "When the number in your structured data is not the number on your page, an assistant may quote either one.";
  const schemaPhone = org ? str(org["telephone"]) : null;
  const digits = (s: string): string => s.replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");
  if (!schemaPhone || phones.length === 0) {
    out.push(
      skip(
        "schema-phone-matches",
        "One phone number, everywhere",
        WHY_PHONE,
        "quick",
        !schemaPhone
          ? "no telephone in your structured data"
          : "we found no phone number in the page text to compare it with",
      ),
    );
  } else {
    const match = phones.some((p) => digits(p) === digits(schemaPhone));
    out.push(
      check(
        "schema-phone-matches",
        "One phone number, everywhere",
        WHY_PHONE,
        "quick",
        match,
        match
          ? `${schemaPhone}, matching the page`
          : `${schemaPhone} in schema, not among the numbers on your pages`,
      ),
    );
  }

  // Self-serving reviews are INELIGIBLE FOR RICH RESULTS — they are not a
  // penalty, and calling them one would be exactly the overstatement this
  // report cannot afford. A Review nested under a Product or a named third
  // party is fine; one hanging off the organisation's own block is not.
  const WHY_REVIEW =
    "Google does not show star ratings a business publishes about itself, so the markup does nothing but sit there.";
  const selfReview = nodes.filter(
    (n) => isType(n, ["AggregateRating", "Review"]) && org !== undefined,
  );
  const selfServing = org
    ? selfReview.filter(() => org["aggregateRating"] !== undefined || org["review"] !== undefined)
    : [];
  if (!org || selfReview.length === 0) {
    out.push(
      skip(
        "schema-self-review",
        "Ratings you publish about yourself",
        WHY_REVIEW,
        "content",
        "no review or rating markup on this site",
      ),
    );
  } else {
    out.push(
      check(
        "schema-self-review",
        "Ratings you publish about yourself",
        WHY_REVIEW,
        "content",
        selfServing.length === 0,
        selfServing.length === 0
          ? "your rating markup is attached to something other than your own organisation"
          : `an aggregateRating sits on your own ${typeOf(org)[0]} block`,
      ),
    );
  }

  return out;
}

// ─── Response headers ────────────────────────────────────────────────────────

/**
 * The six headers, one check each.
 *
 * Split from a single aggregate deliberately. As one row, "4 of 6 security
 * headers" is a grade nobody can act on; as six rows it is four green lines and
 * two named one-line fixes, and the reader can see which. Every one of them is
 * a line in a config file, which is why they are all `quick`.
 */
const SECURITY_HEADER_CHECKS: {
  header: string;
  label: string;
  why: string;
  /**
   * Optional: whether the VALUE actually restricts anything.
   *
   * Presence alone is a weak test, and on one header it was no test at all —
   * `Permissions-Policy: geolocation=*` behaves identically to sending no
   * header, and passed. A check a site can green by shipping a no-op is not a
   * check.
   *
   * `referrer-policy` had the same hole and has been pulled out of this list
   * entirely — see `referrerPolicyCheck`, where absence is not a finding at all.
   * The remaining four are presence-only: `content-security-policy: default-src
   * *` and `x-frame-options: ALLOWALL` are no-ops that would pass, and both
   * need their own browser check before they get a rule here. Writing one from
   * the specification is how the `permissions-policy` wording went wrong in the
   * first place.
   */
  restricts?: (value: string) => boolean;
}[] = [
  {
    header: "strict-transport-security",
    label: "Telling browsers to always use https",
    why: "Your server does not tell browsers to use https every time, so a visitor's first request of the day can still go over plain http before the redirect.",
  },
  {
    header: "content-security-policy",
    label: "A policy for what may run on your pages",
    why: "A content policy lists where your pages may load scripts from. It is the standard second line of defence if a script you include is ever changed by someone else.",
  },
  {
    header: "x-content-type-options",
    label: "Stopping browsers guessing file types",
    why: "This one line tells browsers to trust the file type your server declares instead of guessing it, which is the standard setting.",
  },
  {
    header: "x-frame-options",
    label: "Stopping other sites framing yours",
    why: "Your server does not send X-Frame-Options or a frame-ancestors policy. That is the standard protection against another site showing yours inside a frame of its own.",
  },
  {
    header: "permissions-policy",
    label: "Declaring what your pages may ask for",
    // NOT "it stops an embedded third party quietly asking for their camera",
    // which is what this said and is not true. Tested in a browser: a
    // cross-origin iframe is refused camera and geolocation with no header set
    // at all, and is GRANTED them with no header set the moment the site writes
    // `allow="geolocation"` on the iframe itself. The gate is the attribute the
    // site author types, so nothing here happens quietly. What the header adds
    // is the ability to say no to code already running on the page — including
    // code the owner did not write, if a dependency is ever compromised.
    why: "It limits what code running on your own pages may ask visitors for — including code you did not write, if a dependency is ever compromised.",
    // At least one directive whose allowlist is not `*`. `camera=()` denies it
    // outright, `camera=(self)` keeps it to your own code, `camera=*` grants it
    // to anything the page delegates to — which is the browser default, so a
    // header made only of those changes nothing.
    restricts: (value) =>
      value
        .split(",")
        .map((d) => d.trim())
        .filter(Boolean)
        .some((d) => {
          const eq = d.indexOf("=");
          if (eq < 0) return false;
          const allow = d.slice(eq + 1).trim();
          return allow !== "*";
        }),
  },
];

/** A `server` or `x-powered-by` that names a version. The header on its own is
 *  ordinary; the version number is the part that tells an attacker which list
 *  of known holes to work through. */
const VERSIONED = /\d+\.\d+/;

/** Whether a content policy's `frame-ancestors` actually restricts framing.
 *  `*`, `http:` and `https:` allow every site, which is no protection; a
 *  header carrying two policies joined by "," is read policy by policy. */
export function restrictsFraming(csp: string | undefined): boolean {
  if (!csp) return false;
  return csp.split(",").some((policy) => {
    // A directive written twice counts once, as first written.
    const directive = policy
      .split(";")
      .map((d) => d.trim().split(/\s+/))
      .find(([name]) => name?.toLowerCase() === "frame-ancestors");
    if (!directive) return false;
    const sources = directive.slice(1);
    // No source at all means 'none': every frame is refused (CSP).
    // `*`, a bare scheme, or a host wildcard like `https://*`, with or without
    // a port, allows every site.
    return !sources.some((s) => /^(?:\*|https?:|(?:https?:\/\/)?\*(?::(?:\*|\d+))?\/?)$/i.test(s));
  });
}

/** "Apache/2.4.18 (Ubuntu)" → "Apache". The product, never the build. */
export function softwareName(value: string): string {
  const name = value.split(/[\s/,(]/)[0]?.trim();
  return name && !VERSIONED.test(name) ? name : "";
}

/**
 * Two values leak MORE than sending nothing. Everything else, absence included,
 * is fine.
 *
 * This used to be a presence check whose `why` read "by default the full URL a
 * visitor came from is handed to every site they click through to". Measured in
 * a browser, from a page at `/some/deep/path?secret=token123`, a cross-origin
 * request carries:
 *
 *   no header                        Referer: http://host/          ← origin only
 *   strict-origin-when-cross-origin  Referer: http://host/
 *   origin-when-cross-origin         Referer: http://host/
 *   same-origin / no-referrer        Referer: (none)
 *   no-referrer-when-downgrade       Referer: http://host/some/deep/path?secret=token123
 *   unsafe-url                       Referer: http://host/some/deep/path?secret=token123
 *
 * So the old `why` described the pre-2020 default, and the old check failed
 * every site that simply left the header alone while passing the two that
 * actually spill the query string. Both halves were backwards.
 *
 * Absence is `not-applicable`, not a pass: the site did nothing, and crediting
 * it for the browser's behaviour would be as dishonest as blaming it.
 */
const LEAKS_MORE_THAN_DEFAULT = new Set(["unsafe-url", "no-referrer-when-downgrade"]);

function referrerPolicyCheck(headers: Record<string, string>, measured: boolean): SiteCheck {
  const LABEL = "Not leaking more of your addresses than the browser already does";
  const WHY =
    "Browsers already trim the page address to your bare domain before handing it to a site a visitor clicks through to. Two values of this header undo that and send the whole address, query string included.";
  if (!measured) return unknown("header-referrer-policy", LABEL, WHY, "quick");
  const raw = headers["referrer-policy"];
  if (raw === undefined) {
    return skip(
      "header-referrer-policy",
      LABEL,
      WHY,
      "quick",
      "no referrer-policy header, so the browser's own default applies — which does not leak the address",
    );
  }
  // A list is legal; the browser takes the last value it understands.
  const values = raw
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  const effective = [...values].reverse().find((v) => KNOWN_REFERRER_POLICIES.has(v)) ?? null;
  if (effective === null) {
    return skip(
      "header-referrer-policy",
      LABEL,
      WHY,
      "quick",
      `referrer-policy names no value a browser recognises (“${raw.slice(0, 60)}”), so the default applies`,
    );
  }
  const leaks = LEAKS_MORE_THAN_DEFAULT.has(effective);
  return check(
    "header-referrer-policy",
    LABEL,
    WHY,
    "quick",
    !leaks,
    leaks
      ? `referrer-policy: ${effective} — that sends the full address, query string and all, to every site your visitors click through to`
      : `referrer-policy: ${effective}`,
  );
}

const KNOWN_REFERRER_POLICIES = new Set([
  "no-referrer",
  "no-referrer-when-downgrade",
  "origin",
  "origin-when-cross-origin",
  "same-origin",
  "strict-origin",
  "strict-origin-when-cross-origin",
  "unsafe-url",
]);

function headerChecks(headers: Record<string, string>, measured: boolean): SiteCheck[] {
  const out: SiteCheck[] = [];

  for (const { header, label, why, restricts } of SECURITY_HEADER_CHECKS) {
    if (!measured) {
      out.push(unknown(`header-${header}`, label, why, "quick"));
      continue;
    }
    const value = headers[header];
    // `frame-ancestors` in a content policy does X-Frame-Options' job and
    // supersedes it in every current browser (LGL-05), so it counts as present.
    const framedByPolicy =
      header === "x-frame-options" && restrictsFraming(headers["content-security-policy"]);
    const present = value !== undefined || framedByPolicy;
    const ok = framedByPolicy || (present && (restricts === undefined || restricts(value!)));
    out.push(
      check(
        `header-${header}`,
        label,
        why,
        "quick",
        ok,
        !present
          ? `no ${header} header`
          : ok
            ? value === undefined
              ? "frame-ancestors is set in your content policy, which does the same job"
              : `${header} is set`
            : `${header} is set, but every directive in it is “*” — which is what the browser does without the header`,
      ),
    );
  }

  out.push(referrerPolicyCheck(headers, measured));

  // The evidence names the software, never the version string (LGL-05): the
  // raw header stays in `crawl.homeHeaders` for the release-line lookup, and a
  // report is not the place to publish a prospect's exact build.
  const WHY_LEAK =
    "Your server announces which software version it runs. That costs you nothing on its own, but it is one more thing to keep current, and most hosts switch it off.";
  if (!measured) {
    out.push(
      unknown("header-version-leak", "Not advertising your software versions", WHY_LEAK, "quick"),
    );
  } else {
    const leaks = ["server", "x-powered-by"]
      .filter((h) => headers[h] && VERSIONED.test(headers[h]!))
      .map((h) => {
        const name = softwareName(headers[h]!);
        return name
          ? `your ${h} header names its software version (${name})`
          : `your ${h} header carries a version number`;
      });
    out.push(
      check(
        "header-version-leak",
        "Not advertising your software versions",
        WHY_LEAK,
        "quick",
        leaks.length === 0,
        leaks.length === 0 ? "no version numbers in your response headers" : leaks.join(", "),
      ),
    );
  }

  const WHY_GZIP =
    "Uncompressed HTML is roughly four times the bytes for the same page, paid for by every visitor on a phone.";
  if (!measured) {
    out.push(unknown("header-compression", "Pages sent compressed", WHY_GZIP, "quick"));
  } else {
    const enc = headers["content-encoding"] ?? "";
    const ok = /gzip|br|zstd|deflate/i.test(enc);
    out.push(
      check(
        "header-compression",
        "Pages sent compressed",
        WHY_GZIP,
        "quick",
        ok,
        ok ? `content-encoding: ${enc}` : "your HTML is served uncompressed",
      ),
    );
  }

  // Conditional on HSTS existing at all: a site with no HSTS has already been
  // reported by the check above, and failing it twice reads as two problems.
  const WHY_MAXAGE =
    "A max-age of a few minutes gives almost none of the protection the header exists for.";
  const hsts = headers["strict-transport-security"];
  const SIX_MONTHS = 15_552_000;
  if (!measured || !hsts) {
    out.push(
      skip(
        "header-hsts-age",
        "An https policy that lasts",
        WHY_MAXAGE,
        "quick",
        "no strict-transport-security header to read a max-age from",
      ),
    );
  } else {
    const m = /max-age\s*=\s*(\d+)/i.exec(hsts);
    const age = m ? Number(m[1]) : 0;
    out.push(
      check(
        "header-hsts-age",
        "An https policy that lasts",
        WHY_MAXAGE,
        "quick",
        age >= SIX_MONTHS,
        `max-age=${age}${age >= SIX_MONTHS ? "" : " — six months is the usual minimum"}`,
      ),
    );
  }

  return out;
}

// ─── robots.txt and the sitemap ──────────────────────────────────────────────

function sidecarChecks(
  crawl: CrawlResult,
  linkedPages: Set<string>,
  /** Address → the address of the page it is a CONFIRMED alias of. Built once
   *  in `runSiteChecks` so the sitemap's side of this comparison folds the same
   *  way the linked side already does. */
  aliasOf: ReadonlyMap<string, string>,
): SiteCheck[] {
  // Addresses with `{{` are template defects, not pages (TEC-05), so they are
  // left out of every count this function compares against.
  const realLinks = [...linkedPages].filter((a) => !isTemplatePlaceholderUrl(a)).length;
  const out: SiteCheck[] = [];
  const robotsMeasured = crawl.sidecarErrors.robots === null;

  const WHY_DISALLOW =
    "A blanket Disallow tells every search engine and every assistant to stay off the whole site. It is usually left over from a staging server.";
  if (!robotsMeasured) {
    out.push(
      unknown(
        "robots-not-blocking",
        "robots.txt not blocking your whole site",
        WHY_DISALLOW,
        "quick",
      ),
    );
  } else if (crawl.robotsTxt === null) {
    // No robots.txt is not a defect — it means everything is allowed, which is
    // exactly what this check wants to be true.
    out.push(
      check(
        "robots-not-blocking",
        "robots.txt not blocking your whole site",
        WHY_DISALLOW,
        "quick",
        true,
        "no robots.txt, so nothing is disallowed",
      ),
    );
  } else {
    // Only the rules every crawler must follow: the `*` groups, merged, and no
    // group named for one bot (that is a policy, not an accident, and is
    // reported per agent elsewhere). "The whole site" is a Disallow that
    // matches every path (`/`, `/*`, `*`, `/*$`), lifted only by an Allow that
    // also matches every path and is at least as long (longest match, Allow on
    // a tie, as the crawl reads it). A rule that matches some paths, Allow or
    // Disallow, leaves a blanket block a blanket block; `Disallow: /$` or
    // `Disallow: /a` alone shuts one page or one section and is not this
    // finding.
    const groups = parseRobots(crawl.robotsTxt);
    const deciding = siteWideRule(
      groups.filter((g) => g.agents.includes("*")).flatMap((g) => g.rules),
    );
    const blocker = deciding?.type === "disallow" ? deciding : null;
    const blocked = blocker !== null;
    // A crawler named in a group of its own never reads the `*` rules (RFC 9309).
    const anyNamed = groups.some((g) => !g.agents.includes("*"));
    out.push(
      check(
        "robots-not-blocking",
        "robots.txt not blocking your whole site",
        WHY_DISALLOW,
        "quick",
        !blocked,
        blocked
          ? `${blocker.line.trim()} applies to every crawler${anyNamed ? " not named in a group of its own" : ""}`
          : "nothing site-wide is disallowed",
      ),
    );
  }

  const WHY_SITEMAP_LINE =
    "Naming the sitemap in robots.txt is how a crawler that has never seen your site finds the list of your pages.";
  if (!robotsMeasured || crawl.robotsTxt === null) {
    out.push(
      skip(
        "robots-names-sitemap",
        "robots.txt naming your sitemap",
        WHY_SITEMAP_LINE,
        "quick",
        robotsMeasured ? "this site has no robots.txt" : "we could not read robots.txt on this run",
      ),
    );
  } else {
    const named = /^\s*sitemap\s*:/im.test(crawl.robotsTxt);
    out.push(
      check(
        "robots-names-sitemap",
        "robots.txt naming your sitemap",
        WHY_SITEMAP_LINE,
        "quick",
        named,
        named ? "a Sitemap: line is present" : "no Sitemap: line in robots.txt",
      ),
    );
  }

  const sitemapMeasured = crawl.sidecarErrors.sitemap === null;
  const WHY_COVERAGE =
    "A sitemap listing fewer pages than your own navigation links to leaves the rest to be found by luck.";
  if (!sitemapMeasured || !crawl.sitemap.present) {
    out.push(
      skip(
        "sitemap-coverage",
        "A sitemap that lists your pages",
        WHY_COVERAGE,
        "content",
        sitemapMeasured
          ? "this site has no sitemap.xml"
          : "we could not read the sitemap on this run",
      ),
    );
  } else if (realLinks === 0) {
    // No links at all, or only `{{` placeholders: nothing to compare against.
    out.push(
      unknown("sitemap-coverage", "A sitemap that lists your pages", WHY_COVERAGE, "content"),
    );
  } else if (crawl.sitemap.truncated !== false) {
    // A COUNT WE DID NOT FINISH READING CANNOT BECOME A FINDING.
    //
    // The guard below already refuses to name pages against a truncated
    // SAMPLE. This is the truncation one level up: a sitemap index whose
    // children we stopped following. viget.com publishes 35 of them holding
    // 1,636 URLs; we followed the first few, counted 66, and reported that 179
    // of their own pages were missing from their sitemap. Every number in that
    // sentence was ours.
    //
    // `undefined` lands here too, and deliberately. It means the run predates
    // this field, so we do not know whether the read was complete — and "we do
    // not know" is not "we read the whole thing". A flat sitemap, which is what
    // almost every small business publishes, records `false` and is unaffected.
    out.push(
      unknown("sitemap-coverage", "A sitemap that lists your pages", WHY_COVERAGE, "content"),
    );
  } else {
    // Compared against pages WE found links to, never against our own crawl
    // cap. "We read 14 of your pages" is a fact about our limit, and using it
    // as the denominator would report our ceiling as their gap.
    const ok = crawl.sitemap.urlCount >= realLinks;
    // When the crawl carried the WHOLE sitemap, a count is not the best we can
    // do — we can name a page it leaves out, and a named page is a job where a
    // count is only a worry. Only when it is whole: against a truncated sample
    // an absent URL may be one we did not carry, and printing that as their
    // omission is our own ceiling reported as their gap for the second time in
    // the same check.
    const sample = crawl.sitemap.sample;
    const whole = sample !== undefined && crawl.sitemap.urlCount <= sample.length;
    // Both sides keyed by `norm2`: `linkedPages` already is, and a sitemap that
    // lists `http://`, `www.` or `%26` where the pages link `https://`, bare or
    // `&` is the same list. Keying only one side named whole sites as missing.
    // Folded through the same alias map as the linked side. Squarespace serves
    // vascularperfusion.solutions' homepage at `/` and `/home`, both declaring
    // one canonical, and lists `/home` in the sitemap — so the entry that lists
    // their homepage never met the address their own links point at, and they
    // were told their homepage was missing.
    const listed = new Set(
      sample?.map((u) => {
        const at = norm2(u) ?? u;
        return aliasOf.get(at) ?? at;
      }),
    );
    // An address with `{{` in it is an unrendered template placeholder, not a
    // page (TEC-05: a site was told `/{{url}}` was missing from its sitemap).
    // `template-leakage` reports it as the defect it is.
    const unlisted = whole
      ? [...linkedPages].filter((a) => !listed.has(a) && !isTemplatePlaceholderUrl(a))
      : [];
    out.push(
      check(
        "sitemap-coverage",
        "A sitemap that lists your pages",
        WHY_COVERAGE,
        "content",
        ok && unlisted.length === 0,
        unlisted.length > 0
          ? `${unlisted.length} ${unlisted.length === 1 ? "page your own links point to is" : "pages your own links point to are"} missing from it — ${unlisted[0]}`
          : `${crawl.sitemap.urlCount} URLs listed, against ${realLinks} distinct pages your own links point to`,
      ),
    );
  }

  // THE SITEMAP'S OWN ADDRESSES (W3, the audit-system review's TEC-01 and
  // SEO-06). A sitemap listing `http://` or the other side of `www.` for the
  // address the site answers on is read as this site's pages (crawl.ts
  // `toSameOrigin`), so the crawl is not short of pages; it is still a fault,
  // because every crawler that trusts the file is sent through a redirect, or
  // to a host that may not answer, for every page it lists.
  const WHY_SAME_HOST =
    "A sitemap should list each page at the address it answers on. Listing another scheme or the other side of www. sends every crawler that reads it through a redirect for every page.";
  const sel = crawl.selection;
  const SAME_HOST = "A sitemap on the address your site answers on";
  if (!sitemapMeasured) {
    // A sitemap we could not read is our gap, never a finding and never "none".
    out.push(
      unknown(
        "sitemap-same-host",
        SAME_HOST,
        WHY_SAME_HOST,
        "quick",
        "we could not read the sitemap on this run",
      ),
    );
  } else if (!crawl.sitemap.present) {
    out.push(
      skip("sitemap-same-host", SAME_HOST, WHY_SAME_HOST, "quick", "this site has no sitemap"),
    );
  } else if (sel === undefined || crawl.sitemap.truncated !== false) {
    // Without the stored selection, or from a sitemap we read only in part, a
    // mismatch may be in the part we did not read: a truncated read may not
    // become a finding.
    out.push(
      unknown(
        "sitemap-same-host",
        SAME_HOST,
        WHY_SAME_HOST,
        "quick",
        sel === undefined ? undefined : "we did not read every sitemap the site lists",
      ),
    );
  } else {
    const off = sel.sitemapOffOrigin;
    const ambiguous = sel.sitemapAmbiguousOrigin ?? 0;
    if (off > 0) {
      out.push(
        check(
          "sitemap-same-host",
          SAME_HOST,
          WHY_SAME_HOST,
          "quick",
          false,
          `${off} of the ${crawl.sitemap.urlCount} addresses it lists are written like ${sel.sitemapOffOriginExample ?? "another host"}, not on ${crawl.origin}`,
        ),
      );
    } else if (ambiguous > 0) {
      // Another scheme or www. host, and nothing says which one the site uses:
      // neither a pass nor a fault.
      out.push(
        unknown(
          "sitemap-same-host",
          SAME_HOST,
          WHY_SAME_HOST,
          "quick",
          "we could not tell which address the site answers on",
        ),
      );
    } else {
      out.push(
        check(
          "sitemap-same-host",
          SAME_HOST,
          WHY_SAME_HOST,
          "quick",
          true,
          "no address it lists is written on another scheme or www. host",
        ),
      );
    }
  }

  // REPORTED, NEVER FAILED — and this is a reconciliation, not a softening.
  //
  // `checks.ts` already took llms.txt out of the Findability score, on the
  // grounds that "no answer engine has documented consuming llms.txt to build
  // an answer, and Google has publicly dismissed it. Scoring a proposal nobody
  // has committed to reading, and then grading a prospect down for not having
  // one, is the one place this audit asserted more than it knew."
  //
  // A red row in the battery IS a grade-down. We removed it from the number and
  // left it in the list, under a `why` calling llms.txt "the one file that tells
  // an assistant what you do" — the exact claim the score comment says we cannot
  // make. Having one is worth noting. Not having one is not a finding, and until
  // an engine documents reading it, saying otherwise sells a fix that does
  // nothing.
  const WHY_LLMS =
    "A short llms.txt states, in your own words, what you do and which pages matter. No answer engine has published that it reads one, so this is recorded rather than counted against you.";
  const llmsMeasured = crawl.sidecarErrors.llms === null;
  if (!llmsMeasured) {
    out.push(unknown("llms-txt", "A file written for AI assistants", WHY_LLMS, "content"));
  } else if (crawl.llmsTxt.present) {
    out.push(
      check(
        "llms-txt",
        "A file written for AI assistants",
        WHY_LLMS,
        "content",
        true,
        crawl.llmsTxt.firstLine ?? "present",
      ),
    );
  } else {
    out.push(
      skip(
        "llms-txt",
        "A file written for AI assistants",
        WHY_LLMS,
        "content",
        "no llms.txt — recorded, not counted against you, because no engine has published that it reads one",
      ),
    );
  }

  return out;
}

// ─── Analytics ───────────────────────────────────────────────────────────────

/** Scripts a site must be serving before "all of them are ours" reads as an
 *  engineering operation with its own telemetry rather than a simple site. See
 *  `analyticsCheck` — a judgement call, stated as one. */
const FIRST_PARTY_BUNDLE = 10;

const ANALYTICS_MARKERS =
  /(googletagmanager\.com|google-analytics\.com|plausible\.io|usefathom\.com|clarity\.ms|segment\.(?:com|io)|matomo|piwik|statcounter|hotjar\.com|posthog\.com|umami|simpleanalytics|cloudflareinsights\.com)/i;

function analyticsCheck(pages: { url: string; extract: PageExtract }[]): SiteCheck {
  const WHY =
    "Without any analytics you cannot tell whether a change helped, which visit turned into an enquiry, or whether the work was worth doing.";
  const LABEL = "Something measuring whether any of this works";
  const readable = pages.filter((p) => p.extract.scriptSrcs !== undefined);
  if (readable.length === 0) return unknown("analytics", LABEL, WHY, "quick");

  // Loaded scripts AND hosts named inside inline ones, because a growing share
  // of careful sites defer their tags. reddoorla.com injects gtag.js only after
  // the first pointer or scroll, for privacy — so at crawl time there is no
  // analytics `src` in the DOM at all, and reading that as "this site measures
  // nothing" was our blindness printed as their defect. It is exactly the
  // client who did the considerate thing who would have received that line.
  const loaded = readable.flatMap((p) => p.extract.scriptSrcs ?? []);
  const named = readable.flatMap((p) => p.extract.inlineScriptUrls ?? []);
  const hit = loaded.find((s) => ANALYTICS_MARKERS.test(s));
  const deferred = hit ? undefined : named.find((h) => ANALYTICS_MARKERS.test(h));

  // WHAT THIS CHECK CANNOT SEE, AND WHERE THAT MATTERS.
  //
  // Analytics is only visible here when it is somebody else's script. A site
  // that ships its own bundle and reports to its own endpoint from inside it is
  // invisible to any amount of markup reading. apple.com is exactly that: 47
  // scripts, every one first-party, no third-party host anywhere — and we told
  // it that it measures nothing.
  //
  // The discriminator below is a judgement call and worth naming as one. A
  // large all-first-party bundle is an engineering operation that plausibly has
  // its own telemetry; one hand-written `main.js` on a plumber's website is
  // not, and "no analytics" is a sound and useful reading there. Ten is the
  // line, chosen because it separates those two cases and nothing more
  // principled was available.
  //
  // The direction of the error is deliberate: we lose the finding on a handful
  // of very large sites, rather than accuse a capable client of flying blind
  // when they are not. They would check, and they would be right.
  //
  // Judged on LOADED scripts only. `inlineScriptUrls` catches deferred loaders,
  // which is why the markers are tested against it above — but it also picks up
  // any URL that happens to sit in a template string, so it is far too noisy to
  // answer "does this site run anybody else's code". apple.com had exactly two
  // such URLs, a support link and an SVG namespace, and requiring none of them
  // kept this guard switched off.
  const thirdParty = loaded.filter((src) => /^https?:\/\//i.test(src));
  if (!hit && !deferred && thirdParty.length === 0 && loaded.length >= FIRST_PARTY_BUNDLE) {
    return unknown("analytics", LABEL, WHY, "quick");
  }

  return check(
    "analytics",
    LABEL,
    WHY,
    "quick",
    hit !== undefined || deferred !== undefined,
    hit ??
      (deferred
        ? `${deferred}, loaded on first interaction`
        : "no third-party analytics on the pages we read"),
  );
}

/**
 * Paths where `noindex` is the owner's choice, not a staging leftover: legal
 * pages, thank-you and confirmation pages, search results, and login or
 * account pages. Matched on a whole path segment, so `/privacy-policy` and
 * `/legal/terms` match and `/privacy-dentistry-blog-post` does not.
 */
const DELIBERATELY_HIDDEN_SEGMENT =
  /^(?:privacy(?:-policy|-notice|-statement)?|terms(?:-of-(?:use|service))?|terms-(?:and-)?conditions|legal|disclaimer|cookies?(?:-policy|-notice)?|thank-?you(?:-for-[a-z0-9-]+|-page|-\d+|-(?:contact(?:-us)?|consultation|submission|request|booking|order))?|thanks|confirmation|search|login|log-in|signin|sign-in|wp-login|account|my-account)$/i;

export function isDeliberatelyHiddenPath(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.searchParams.has("s") && u.pathname === "/") return true;
    // The LAST segment only (W4 review): `/legal/terms` is a legal page, but
    // `/search/boise-homes` and `/legal/estate-planning` are content.
    // A trailing `index.html` or an AMP twin names the page above it.
    const segs = u.pathname
      .split("/")
      .filter(Boolean)
      .map((x) => x.replace(/\.(?:html?|php|aspx?)$/i, ""));
    while (segs.length > 1 && /^(?:index|amp)$/i.test(segs[segs.length - 1]!)) segs.pop();
    const last = segs.pop();
    return (
      last !== undefined &&
      DELIBERATELY_HIDDEN_SEGMENT.test(last.replace(/\.(?:html?|php|aspx?)$/i, ""))
    );
  } catch {
    return false;
  }
}

// ─── Metas ───────────────────────────────────────────────────────────────────

/**
 * What the page tells search engines and assistants about itself.
 *
 * `<meta name="robots">` is the highest-value check in the whole battery. A
 * site ships `noindex` from staging, loses everything, and nothing on the page
 * looks wrong — it is invisible to the owner and instantly visible to us.
 *
 * Deliberately NOT here: the viewport-zoom check. axe's `meta-viewport` rule
 * tests exactly that (`user-scalable=no`, `maximum-scale` under 2) against the
 * rendered DOM, and asking the same question twice under two headings reads as
 * two problems.
 */
function metaChecks(pages: { url: string; extract: PageExtract }[]): SiteCheck[] {
  const out: SiteCheck[] = [];
  const readable = pages.filter((p) => p.extract.metas !== undefined);

  const WHY_NOINDEX =
    "This one line tells every search engine and assistant to leave the page out of their results entirely. It is almost always left over from a staging site, and nothing on the page looks wrong.";
  const WHY_NOFOLLOW =
    "It tells search engines not to follow any link on the page, so nothing you link to gets credit from it.";
  const WHY_CHARSET =
    "Without a declared character set the browser guesses, and a wrong guess is what turns apostrophes into â€™.";

  if (readable.length === 0) {
    return [
      unknown("meta-noindex", "Pages search engines are allowed to list", WHY_NOINDEX, "quick"),
      unknown("meta-nofollow", "Links search engines are allowed to follow", WHY_NOFOLLOW, "quick"),
      unknown("meta-charset", "A declared character set", WHY_CHARSET, "quick"),
      unknown(
        "title-length",
        "Titles that survive a search result",
        "A title that is too long is cut off mid-word in the result, and one that is too short wastes the most valuable line you get.",
        "content",
      ),
      unknown(
        "description-length",
        "Descriptions that survive a search result",
        "The description is the sentence under your link. Too long and it is truncated; too short and the engine writes its own.",
        "content",
      ),
      unknown(
        "og-image-absolute",
        "A share image with a full web address",
        "A relative og:image renders no card at all on Slack, LinkedIn or iMessage — the link arrives as bare text.",
        "quick",
      ),
      unknown(
        "duplicate-descriptions",
        "A different description on each page",
        "Identical descriptions make every page look like the same page in a search result.",
        "content",
      ),
    ];
  }

  const flagged = (token: RegExp): { url: string; value: string }[] =>
    readable
      .filter((p) => token.test(p.extract.metas?.["robots"] ?? ""))
      .map((p) => ({ url: p.url, value: p.extract.metas!["robots"]! }));

  // A privacy page, a thank-you page, a search results page or a login page
  // is hidden ON PURPOSE far more often than by accident (TEC-05: one site's
  // privacy page failed this, with "left over from a staging site" printed
  // under it). Those pass, and the evidence says why.
  const allNoindex = flagged(/\bnoindex\b/i);
  const deliberate = allNoindex.filter((n) => isDeliberatelyHiddenPath(n.url));
  const noindex = allNoindex.filter((n) => !isDeliberatelyHiddenPath(n.url));
  const deliberateNote =
    deliberate.length === 0
      ? ""
      : `; ${deliberate.length} ${deliberate.length === 1 ? "page is" : "pages are"} hidden deliberately, as is usual on this kind of page: ${deliberate
          .slice(0, 3)
          .map((n) => n.url)
          .join(", ")}`;
  out.push(
    check(
      "meta-noindex",
      "Pages search engines are allowed to list",
      WHY_NOINDEX,
      "quick",
      noindex.length === 0,
      noindex.length === 0
        ? `none of the ${readable.length} pages we read asks to be hidden by mistake${deliberateNote}`
        : `${noindex.length} ${noindex.length === 1 ? "page carries" : "pages carry"} noindex: ${noindex
            .slice(0, 3)
            .map((n) => n.url)
            .join(", ")}${deliberateNote}`,
    ),
  );

  const nofollow = flagged(/\bnofollow\b/i);
  out.push(
    check(
      "meta-nofollow",
      "Links search engines are allowed to follow",
      WHY_NOFOLLOW,
      "quick",
      nofollow.length === 0,
      nofollow.length === 0
        ? "no page-wide nofollow"
        : `${nofollow.length} ${nofollow.length === 1 ? "page" : "pages"}`,
    ),
  );

  const noCharset = readable.filter((p) => !p.extract.metas?.["charset"]);
  out.push(
    check(
      "meta-charset",
      "A declared character set",
      WHY_CHARSET,
      "quick",
      noCharset.length === 0,
      noCharset.length === 0
        ? `declared on all ${readable.length} pages`
        : `missing on ${noCharset.length} ${noCharset.length === 1 ? "page" : "pages"}`,
    ),
  );

  // Generous bands, on purpose. Sixty characters is where Google truncates by
  // PIXEL width, not by character count, so a hard 60 fails a great many
  // perfectly good titles. Only the genuinely broken ends are flagged.
  const TITLE_MIN = 10;
  const TITLE_MAX = 70;
  // Over the pages the site publishes, the same list `description-length` uses.
  // The two checks read the same field on the same pages and must not disagree
  // about which pages those are. See `contentPages`.
  const titled = contentPages(pages).filter((p) => p.extract.title);
  if (titled.length === 0) {
    out.push(
      skip(
        "title-length",
        "Titles that survive a search result",
        "A title that is too long is cut off mid-word in the result, and one that is too short wastes the most valuable line you get.",
        "content",
        "no page we read carries a title, which is reported separately",
      ),
    );
  } else {
    const bad = titled.filter(
      (p) => p.extract.title!.length < TITLE_MIN || p.extract.title!.length > TITLE_MAX,
    );
    out.push(
      check(
        "title-length",
        "Titles that survive a search result",
        "A title that is too long is cut off mid-word in the result, and one that is too short wastes the most valuable line you get.",
        "content",
        bad.length === 0,
        bad.length === 0
          ? `all ${titled.length} are between ${TITLE_MIN} and ${TITLE_MAX} characters`
          : bad
              .slice(0, 2)
              .map((p) => `${p.url}: ${p.extract.title!.length} characters`)
              .join(", "),
      ),
    );
  }

  // Wide on purpose, and wider than it was. The band exists to catch a stub
  // ("Home") and a wall of text that is cut off mid-sentence — not to enforce a
  // character budget, because truncation is by PIXEL width and no character
  // count predicts it. At 50–170 apple.com failed twice: a 172-character home
  // page and a 48-character specs page, both by two characters, and both
  // perfectly good descriptions. That is the same mistake the title band
  // already avoids by running 10–70 rather than clamping at 60.
  const DESC_MIN = 40;
  const DESC_MAX = 200;
  // Over the pages the site publishes — one per declared address, none it hides
  // from search. See `contentPages`.
  const described = contentPages(pages).filter((p) => p.extract.metaDescription);
  if (described.length === 0) {
    out.push(
      skip(
        "description-length",
        "Descriptions that survive a search result",
        "The description is the sentence under your link. Too long and it is truncated; too short and the engine writes its own.",
        "content",
        "no page we read carries a description, which is reported separately",
      ),
    );
  } else {
    const bad = described.filter(
      (p) =>
        p.extract.metaDescription!.length < DESC_MIN ||
        p.extract.metaDescription!.length > DESC_MAX,
    );
    out.push(
      check(
        "description-length",
        "Descriptions that survive a search result",
        "The description is the sentence under your link. Too long and it is truncated; too short and the engine writes its own.",
        "content",
        bad.length === 0,
        bad.length === 0
          ? `all ${described.length} are between ${DESC_MIN} and ${DESC_MAX} characters`
          : bad
              .slice(0, 2)
              .map((p) => `${p.url}: ${p.extract.metaDescription!.length} characters`)
              .join(", "),
      ),
    );
  }

  const WHY_OG =
    "A relative og:image renders no card at all on Slack, LinkedIn or iMessage — the link arrives as bare text.";
  const withOg = pages.filter((p) => p.extract.social["og:image"]);
  if (withOg.length === 0) {
    out.push(
      skip(
        "og-image-absolute",
        "A share image with a full web address",
        WHY_OG,
        "quick",
        "no page we read declares an og:image",
      ),
    );
  } else {
    const relative = withOg.filter((p) => !/^https?:\/\//i.test(p.extract.social["og:image"]!));
    out.push(
      check(
        "og-image-absolute",
        "A share image with a full web address",
        WHY_OG,
        "quick",
        relative.length === 0,
        relative.length === 0
          ? withOg[0]!.extract.social["og:image"]!
          : `${relative[0]!.url} declares “${relative[0]!.extract.social["og:image"]}”, which has no host`,
      ),
    );
  }

  const WHY_DUP_DESC =
    "Identical descriptions make every page look like the same page in a search result, and the engine usually replaces them with a sentence of its own choosing.";
  // One entry per declared address, for the same reason `h1-distinct` folds:
  // the same page fetched under five query strings is not five pages sharing a
  // description. See `byDeclaredAddress`.
  const distinctDescribed = byDeclaredAddress(described);
  if (distinctDescribed.length < 2) {
    out.push(
      skip(
        "duplicate-descriptions",
        "A different description on each page",
        WHY_DUP_DESC,
        "content",
        described.length < 2
          ? "fewer than two pages carry a description, so there is nothing to compare"
          : "the pages we read that carry a description all declare the same address, so there is nothing to compare",
      ),
    );
  } else {
    const seen = new Map<string, string[]>();
    for (const p of distinctDescribed) {
      const key = p.extract.metaDescription!.trim().toLowerCase();
      seen.set(key, [...(seen.get(key) ?? []), p.url]);
    }
    const dupes = [...seen.entries()].filter(([, urls]) => urls.length > 1);
    out.push(
      check(
        "duplicate-descriptions",
        "A different description on each page",
        WHY_DUP_DESC,
        "content",
        dupes.length === 0,
        dupes.length === 0
          ? `${distinctDescribed.length} pages, ${seen.size} different descriptions`
          : `${dupes[0]![1].length} pages share one description`,
      ),
    );
  }

  return out;
}

// ─── The <link> set ──────────────────────────────────────────────────────────

function linkChecks(
  pages: { url: string; extract: PageExtract }[],
  origin: string,
  /** Whether the Tier 2 probe reached a verdict on the icon itself. */
  faviconProbed: boolean,
): SiteCheck[] {
  const readable = pages.filter((p) => p.extract.links !== undefined);
  const WHY_FAVICON =
    "Without one the browser shows a blank page icon in the tab and the bookmark, which is the smallest possible thing to fix and the most often seen.";
  const WHY_CANON_SELF =
    "A canonical naming another page tells search engines to index that page instead of this one. That is right for a genuine duplicate, and the fastest way to remove real pages from search results when it is not.";
  const WHY_CANON_ORIGIN =
    "A canonical on another domain hands every page's search ranking to that domain. It is usually a staging host or a site they used to own.";
  const WHY_HREFLANG =
    "An hreflang set that does not name itself is ignored, so the translated pages compete with each other instead of being offered to the right reader.";

  if (readable.length === 0) {
    return [
      unknown("favicon-declared", "An icon for the browser tab", WHY_FAVICON, "quick"),
      unknown("canonical-self", "Pages that point at themselves", WHY_CANON_SELF, "structural"),
      unknown(
        "canonical-origin",
        "Canonicals that stay on your domain",
        WHY_CANON_ORIGIN,
        "structural",
      ),
      unknown("hreflang-self", "Language alternates that name themselves", WHY_HREFLANG, "content"),
    ];
  }

  const out: SiteCheck[] = [];
  const icon = readable
    .flatMap((p) => p.extract.links ?? [])
    .find((l) => /(^|\s)(icon|shortcut icon|apple-touch-icon)(\s|$)/.test(l.rel));
  // SUPERSEDED once we have actually fetched the icon.
  //
  // Declaring `<link rel="icon">` is optional: `/favicon.ico` at the root is
  // the older convention and every browser asks for it unprompted. apple.com
  // declares no icon link at all and its tab icon is perfect — and our own
  // report said so on the very next line, failing "an icon for the browser
  // tab" directly above passing "a favicon that actually loads". Two answers to
  // one question, and the wrong one first.
  //
  // So when the probe reached a verdict, `favicon-served` owns this and the
  // declaration is a detail, not a finding. Without a probe — an old stored
  // report — the declaration is the best evidence there is and still stands.
  out.push(
    faviconProbed
      ? skip(
          "favicon-declared",
          "An icon for the browser tab",
          WHY_FAVICON,
          "quick",
          icon
            ? "the icon your pages declare is the one we fetched, reported below"
            : "no icon is declared, so we fetched /favicon.ico instead — reported below",
        )
      : check(
          "favicon-declared",
          "An icon for the browser tab",
          WHY_FAVICON,
          "quick",
          icon !== undefined,
          icon ? `rel="${icon.rel}" → ${icon.href}` : "no icon link on the pages we read",
        ),
  );

  const host = (u: string, base?: string): string | null => {
    try {
      return new URL(u, base).hostname.replace(/^www\./i, "").toLowerCase();
    } catch {
      return null;
    }
  };
  const ownHost = host(origin);

  const canonical = pages.filter((p) => p.extract.canonical);
  if (canonical.length === 0) {
    out.push(
      skip(
        "canonical-self",
        "Pages that point at themselves",
        WHY_CANON_SELF,
        "structural",
        "no page we read declares a canonical, which is reported separately",
      ),
      skip(
        "canonical-origin",
        "Canonicals that stay on your domain",
        WHY_CANON_ORIGIN,
        "structural",
        "no page we read declares a canonical",
      ),
    );
  } else {
    // Compared path-wise and host-wise, ignoring a trailing slash and a `www.`,
    // because those differences are not what this check is about and flagging
    // them would bury the one case that matters.
    const norm = (u: string, base: string): string | null => {
      try {
        const parsed = new URL(u, base);
        return `${parsed.hostname.replace(/^www\./i, "").toLowerCase()}${
          parsed.pathname.replace(/\/+$/, "") || "/"
        }`;
      } catch {
        return null;
      }
    };
    const notSelf = canonical.filter((p) => {
      const a = norm(p.extract.canonical!, p.url);
      const b = norm(p.url, p.url);
      return a === null || b === null || a !== b;
    });

    // A page naming ANOTHER page canonical is not a defect — it is what a
    // canonical is FOR, and it is how a competent site handles a duplicate.
    // apple.com serves one comparison page at `/airpods-4/compare/`,
    // `/airpods-max/compare/` and `/airpods-pro/compare/`, all three correctly
    // naming `/airpods/compare/` and all three headlined "Compare AirPods
    // models". We failed it twice for doing the right thing: first for pointing
    // away at all, then, after a first attempt at a threshold, for doing it
    // three times.
    //
    // COUNTING CANNOT SEPARATE THESE. "Many pages, one target" is the shape of
    // a proper consolidation AND of the classic wipeout; the difference is
    // whether the pages really are the same page. So the headline is the
    // instrument, and there are three ways for it to say no.
    //
    //   1. The named page is one we also read, and carries a different
    //      headline. The page has told search engines to index something it is
    //      not. This is what catches every-page-names-the-home-page.
    //
    //   2. Several pages name the same target and do not agree on a headline
    //      among themselves. They cannot all be duplicates of one page, so the
    //      canonical is a constant where an address belongs — and this needs no
    //      access to the target at all.
    //
    //   3. Three or more pages, and every single one names one same address.
    //      A site cannot be one page served at every address, whatever its
    //      headlines say. The backstop for a template that also writes one
    //      headline everywhere.
    //
    // A lone page pointing at a target we never read is none of the three, and
    // stays a pass: our gap is not their defect.
    const soleH1 = (p: { extract: PageExtract }): string | null => {
      const h1s = p.extract.headings.filter((h) => h.level === 1);
      return h1s.length === 1 ? h1s[0]!.text.trim().toLowerCase() : null;
    };
    const byAddress = new Map<string, { url: string; extract: PageExtract }>();
    for (const p of pages) {
      const key = norm(p.url, p.url);
      if (key !== null && !byAddress.has(key)) byAddress.set(key, p);
    }

    // (1) contradicted by the page it names
    const contradicted = notSelf.filter((p) => {
      const target = norm(p.extract.canonical!, p.url);
      const other = target === null ? undefined : byAddress.get(target);
      if (other === undefined) return false;
      const mine = soleH1(p);
      const theirs = soleH1(other);
      return mine !== null && theirs !== null && mine !== theirs;
    });

    // (2) claimants of one target that are not the same page as each other
    const byTarget = new Map<string, { url: string; extract: PageExtract }[]>();
    for (const p of notSelf) {
      const t = norm(p.extract.canonical!, p.url);
      if (t !== null) byTarget.set(t, [...(byTarget.get(t) ?? []), p]);
    }
    const disagreeing = [...byTarget.entries()].filter(([, claimants]) => {
      const heads = claimants.map(soleH1).filter((h): h is string => h !== null);
      return heads.length > 1 && new Set(heads).size > 1;
    });

    // (3) the whole crawl pointing at one address
    const WIPEOUT_AT = 3;
    const wipeout =
      canonical.length >= WIPEOUT_AT && notSelf.length === canonical.length && byTarget.size === 1;

    const collapsing = contradicted.length > 0 || disagreeing.length > 0 || wipeout;
    out.push(
      check(
        "canonical-self",
        "Pages that point at themselves",
        WHY_CANON_SELF,
        "structural",
        !collapsing,
        collapsing
          ? contradicted.length > 0
            ? `${contradicted[0]!.url} names ${contradicted[0]!.extract.canonical} canonical, and the two carry different headlines`
            : wipeout
              ? `all ${canonical.length} pages we read name ${[...byTarget.keys()][0]} canonical`
              : `${disagreeing[0]![1].length} pages with different headlines all name ${disagreeing[0]![0]} canonical`
          : notSelf.length === 0
            ? `all ${canonical.length} canonicals point at their own page`
            : `${canonical.length - notSelf.length} of ${canonical.length} point at their own page; the ${notSelf.length === 1 ? "other names a page it duplicates" : `other ${notSelf.length} name a page they duplicate`}`,
      ),
    );

    const offOrigin = canonical.filter((p) => {
      const h = host(p.extract.canonical!, p.url);
      return h !== null && h !== ownHost;
    });
    out.push(
      check(
        "canonical-origin",
        "Canonicals that stay on your domain",
        WHY_CANON_ORIGIN,
        "structural",
        offOrigin.length === 0,
        offOrigin.length === 0
          ? "every canonical stays on this domain"
          : `${offOrigin[0]!.url} points at ${offOrigin[0]!.extract.canonical}`,
      ),
    );
  }

  // Conditional by nature: a monolingual site has no alternates, and passing it
  // would be five free points for something it does not do.
  const alternates = readable.filter((p) =>
    (p.extract.links ?? []).some((l) => l.rel === "alternate" && l.hreflang),
  );
  if (alternates.length === 0) {
    out.push(
      skip(
        "hreflang-self",
        "Language alternates that name themselves",
        WHY_HREFLANG,
        "content",
        "this site publishes no language alternates",
      ),
    );
  } else {
    // A page that names another page canonical carries THAT page's alternate
    // set, and naming itself in it would be the mistake. apple.com's
    // `/airpods-4/compare/` lists one alternate — `/airpods/compare/`, the page
    // it declares itself a duplicate of — and we read the missing
    // self-reference as a broken hreflang set.
    const own = alternates.filter((p) => {
      const c = p.extract.canonical ? norm2(p.extract.canonical, p.url) : null;
      return c === null || c === norm2(p.url);
    });
    if (own.length === 0) {
      out.push(
        skip(
          "hreflang-self",
          "Language alternates that name themselves",
          WHY_HREFLANG,
          "content",
          "every page we read that publishes alternates declares a different page canonical, so the set is not its own to name",
        ),
      );
      return out;
    }
    const missingSelf = own.filter((p) => {
      const mine = norm2(p.url);
      return !(p.extract.links ?? []).some(
        (l) => l.rel === "alternate" && l.hreflang && norm2(l.href, p.url) === mine,
      );
    });
    out.push(
      check(
        "hreflang-self",
        "Language alternates that name themselves",
        WHY_HREFLANG,
        "content",
        missingSelf.length === 0,
        missingSelf.length === 0
          ? `${own.length} ${own.length === 1 ? "page lists" : "pages list"} themselves among their alternates`
          : `${missingSelf[0]!.url} is not among its own alternates`,
      ),
    );
  }

  return out;
}

/**
 * The address a page says it IS: its canonical when it declares one, its own
 * URL otherwise.
 *
 * Two pages sharing a declared address are ONE page, and comparing them to each
 * other invents findings. apple.com produced both shapes in a single crawl:
 * `/accessibility/features/` was fetched five times under `?vision`, `?hearing`
 * and three more tab deep-links, and `/airpods-4/compare/` and
 * `/airpods-max/compare/` both serve — and both correctly declare — the page at
 * `/airpods/compare/`. Compared as six pages they read as five sharing one
 * description and two sharing a headline. Folded, apple.com has neither
 * problem, and never did.
 *
 * `norm2` already drops the query string, which is what folds the deep links.
 * The canonical is what folds a duplicate served at a different path.
 */
function declaredAddress(p: { url: string; extract: PageExtract }): string | null {
  return p.extract.canonical ? norm2(p.extract.canonical, p.url) : norm2(p.url);
}

/**
 * One entry per distinct declared address, keeping the first page to claim it.
 *
 * ONLY for the checks that compare pages to each other. It must never become
 * the crawl's page list: on a site where every page names the home page
 * canonical — the exact failure `canonical-self` exists to catch — this folds
 * the whole site to one entry. That is why every caller re-checks that it still
 * has two pages to compare and skips rather than passing when it does not.
 */
function byDeclaredAddress<T extends { url: string; extract: PageExtract }>(pages: T[]): T[] {
  const seen = new Map<string, T>();
  for (const p of pages) {
    const key = declaredAddress(p) ?? p.url;
    if (!seen.has(key)) seen.set(key, p);
  }
  return [...seen.values()];
}

/** A page the site itself withdraws from search, by `<meta name="robots">`.
 *  Unknown — `metas` never captured, a report from before the field existed —
 *  is NOT hidden: dropping a page on a guess would silence a real finding to
 *  hide our own gap. */
/**
 * Is this address a PAGE, or a file the site happens to link to?
 *
 * `sitemap-coverage` asks whether a site's own links point at anything its
 * sitemap leaves out. Every anchor counted, that question also demanded a
 * sitemap entry for every brochure: sapidyne.com links 33 PDFs and images under
 * `/uploads/`, theburbankstudios.com 85 under `/api/media/file/` and
 * `/images/`, and those WERE the findings — 37 and 90 "missing pages", almost
 * every one a download. A sitemap lists pages. A PDF is not one.
 *
 * An ALLOW-list of page extensions, not a deny-list of file ones, because the
 * two fail in opposite directions and only one of them is acceptable here. An
 * unknown extension we have not thought of reads as a file and is excused: a
 * finding we miss. A deny-list would read it as a page and demand it: a
 * stranger told to list their `.dwg` in a sitemap. Missing our own gap beats
 * printing their fault.
 *
 * No extension at all is a page — that is what most of the web looks like.
 */
function isPageAddress(address: string): boolean {
  const last = address.split("/").pop() ?? "";
  const ext = /\.([A-Za-z0-9]{1,5})$/.exec(last);
  return ext === null || PAGE_EXTENSIONS.has(ext[1]!.toLowerCase());
}

/** Extensions a PAGE is served under. sapidyne.com's store is `.html` and
 *  theburbankstudios.com's whole site is; `.php` and the classic-ASP spellings
 *  still turn up on the sites this audit is aimed at. */
const PAGE_EXTENSIONS = new Set([
  "html",
  "htm",
  "xhtml",
  "shtml",
  "php",
  "asp",
  "aspx",
  "jsp",
  "jspx",
  "cfm",
]);

function hiddenFromSearch(extract: PageExtract): boolean {
  return /\bnoindex\b/i.test(extract.metas?.["robots"] ?? "");
}

/** The same document under two addresses: title, description and headline all
 *  agree. Declaring another page's canonical is not enough on its own — see
 *  `contentPages`. */
function sameDocument(a: { extract: PageExtract }, b: { extract: PageExtract }): boolean {
  const h1s = (e: PageExtract) =>
    e.headings
      .filter((h) => h.level === 1)
      .map((h) => h.text.trim())
      .join("\n");
  return (
    a.extract.title === b.extract.title &&
    a.extract.metaDescription === b.extract.metaDescription &&
    h1s(a.extract) === h1s(b.extract)
  );
}

/**
 * The address a page WE READ folds onto: the address it declares, when the
 * page at that address was also read and is the same document. Null when the
 * page stands on its own — it declares itself, or it declares a page we never
 * read, or it declares a page it does not resemble.
 */
function aliasAddress<T extends { url: string; extract: PageExtract }>(
  p: T,
  read: Map<string, T>,
): string | null {
  const declared = declaredAddress(p);
  if (!declared || declared === norm2(p.url)) return null;
  const target = read.get(declared);
  return target !== undefined && sameDocument(target, p) ? declared : null;
}

/**
 * The pages a content check may count — and only those: minus the pages the
 * site hides from search, and minus an alias of a page already counted.
 *
 * ALIASES. preveta.com and richardmacdonald.com serve `/home/` beside `/`, and
 * icovy.com an `/old-home-2`, each declaring `/` and reading exactly like it.
 * Counted apart they doubled every homepage finding — "2 of 20 have no
 * headline", both of them the same page.
 *
 * BUT ONLY A CONFIRMED ALIAS. sapidyne.com declares `/` as the canonical on 19
 * of its 20 pages, each with its own title and its own headline. That is the
 * defect `canonical-self` reports, not aliasing, and folding on the declaration
 * alone measured the whole site as one page — "all 1 are between 40 and 200
 * characters". A page folds only onto a page we read that reads the same
 * (`sameDocument`); otherwise it stands, and owes its own headline. This is
 * also why `byDeclaredAddress` — which folds on the declaration, for the checks
 * that compare pages to each other — must never become the crawl's page list.
 *
 * NOINDEX. A page the site withdraws from search owes it no headline, no
 * description and no sitemap entry. vascularperfusion.solutions was told its
 * `/cart` — which its own robots meta hides, and which the same report flagged
 * under meta-noindex — was missing from the sitemap. Two rows, opposite
 * complaints, one page. `meta-noindex` itself still reads every page.
 */
function contentPages<T extends { url: string; extract: PageExtract }>(pages: T[]): T[] {
  const read = new Map<string, T>();
  for (const p of pages) {
    const at = norm2(p.url);
    if (at && !read.has(at)) read.set(at, p);
  }
  const counted = new Set<string>();
  const out: T[] = [];
  for (const p of pages) {
    if (hiddenFromSearch(p.extract)) continue;
    const at = aliasAddress(p, read) ?? norm2(p.url) ?? p.url;
    if (counted.has(at)) continue;
    counted.add(at);
    out.push(p);
  }
  return out;
}

/**
 * Host + path, trailing slash and `www.` ignored — the comparison every URL
 * equality check in this file wants. Scheme and query are dropped by
 * construction: richardmacdonald.com's sitemap lists every URL as `http://`
 * against an `https://` crawl, and a key that kept the scheme named all 52 of
 * their pages — the homepage first — as missing from it.
 *
 * Percent-escapes are decoded. coyote.us links to `/courses/arts-&-crafts-` and
 * its sitemap lists `/courses/arts-%26-crafts-`; those are one address to every
 * browser and every crawler, and comparing the raw strings reported that page
 * as missing from a sitemap it is in. A path that does not decode (a lone `%`)
 * is compared as written rather than thrown away.
 */
function norm2(u: string, base?: string): string | null {
  try {
    const parsed = new URL(u, base);
    const path = parsed.pathname.replace(/\/+$/, "") || "/";
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      decoded = path;
    }
    return `${parsed.hostname.replace(/^www\./i, "").toLowerCase()}${decoded}`;
  } catch {
    return null;
  }
}

// ─── Forms, in the detail that decides whether they get filled in ────────────

/** Providers whose endpoint we recognise, so an action pointing at one is not
 *  reported as a mystery. Deliberately incomplete — see the check. */
const FORM_PROVIDERS =
  /(formspree\.io|hsforms\.(?:net|com)|typeform\.com|jotform\.com|wufoo\.com|formstack\.com|getform\.io|basin\.com|netlify|web3forms\.com|formsubmit\.co|google\.com\/forms)/i;

function formChecks(
  pages: { url: string; extract: PageExtract }[],
  /** What the Tier 4 probe watched a form on this site actually do, when it
   *  reached a verdict. Markup is a prediction; this is an observation. */
  probes: (FormProbe | null | undefined)[] = [],
): SiteCheck[] {
  const WHY_TYPES =
    "An email field typed as plain text gives a phone the ordinary keyboard, so the visitor hunts for the @ at exactly the moment they had decided to write to you.";
  const WHY_AUTOCOMPLETE =
    "With these, a phone offers to fill the whole form in one tap. Without them it does not offer at all.";
  const WHY_METHOD =
    "A form that submits with GET puts everything the visitor typed into the address bar, and from there into your server logs and their browser history.";
  const WHY_ACTION =
    "A form posting to an endpoint nobody owns any more looks like it worked and silently goes nowhere.";
  const WHY_REQUIRED =
    "Without it the browser cannot stop a half-filled form being sent, and the visitor finds out something was missing only if somebody tells them.";

  // A FORM WE WATCHED REFUSE AN EMPTY SUBMISSION is a form whose markup did not
  // govern the outcome — its JavaScript did.
  //
  // viget.com's contact form is marked `method="get"` with nothing `required`,
  // and we pressed its button and watched it paint an error instead of
  // submitting. We then published, in the same report, that the browser cannot
  // stop a half-filled form being sent. Two answers to one question, and the
  // wrong one was the finding: the probe had already settled it.
  //
  // So the two markup lints that ONLY matter when the browser is doing the
  // submitting step aside when the probe says it is not. `form-field-types` and
  // `form-autocomplete` are untouched — a text input where an email belongs
  // still gives a phone the wrong keyboard however the form is sent.
  const watched = probes.filter((p): p is FormProbe => !!p);
  const jsControlled = new Set(
    watched.filter((p) => p.emptyRefused === true).map((p) => norm2(p.url) ?? p.url),
  );
  const scriptRuns = (url: string) => jsControlled.has(norm2(url) ?? url);

  const enquiries = pages.flatMap((p) =>
    (p.extract.forms ?? [])
      .filter((f) => f.kind === "enquiry")
      .map((f) => ({ form: f, url: p.url })),
  );
  const measured = enquiries.filter((e) => e.form.fields !== undefined);

  if (enquiries.length === 0) {
    const note = "no enquiry form on the pages we read, which is reported separately";
    return [
      skip("form-field-types", "Fields typed for a phone keyboard", WHY_TYPES, "content", note),
      skip(
        "form-autocomplete",
        "Fields a phone can fill in one tap",
        WHY_AUTOCOMPLETE,
        "content",
        note,
      ),
      skip("form-method", "A form that does not put answers in the URL", WHY_METHOD, "quick", note),
      skip(
        "form-action",
        "A form that posts somewhere we recognise",
        WHY_ACTION,
        "structural",
        note,
      ),
      skip("form-required", "Fields marked as required", WHY_REQUIRED, "quick", note),
    ];
  }
  if (measured.length === 0) {
    return [
      unknown("form-field-types", "Fields typed for a phone keyboard", WHY_TYPES, "content"),
      unknown(
        "form-autocomplete",
        "Fields a phone can fill in one tap",
        WHY_AUTOCOMPLETE,
        "content",
      ),
      unknown("form-method", "A form that does not put answers in the URL", WHY_METHOD, "quick"),
      unknown("form-action", "A form that posts somewhere we recognise", WHY_ACTION, "structural"),
      unknown("form-required", "Fields marked as required", WHY_REQUIRED, "quick"),
    ];
  }

  const out: SiteCheck[] = [];
  const looksLikeEmail = (f: NonNullable<FormShape["fields"]>[number]): boolean =>
    /e-?mail/i.test(`${f.name ?? ""} ${f.autocomplete ?? ""}`);
  const looksLikePhone = (f: NonNullable<FormShape["fields"]>[number]): boolean =>
    /\b(phone|tel|mobile)\b/i.test(`${f.name ?? ""} ${f.autocomplete ?? ""}`);

  const mistyped = measured.flatMap(({ form, url }) =>
    (form.fields ?? [])
      .filter(
        (f) => (looksLikeEmail(f) && f.type !== "email") || (looksLikePhone(f) && f.type !== "tel"),
      )
      .map((f) => `${url}: ${f.name ?? "a field"} is type="${f.type}"`),
  );
  out.push(
    check(
      "form-field-types",
      "Fields typed for a phone keyboard",
      WHY_TYPES,
      "content",
      mistyped.length === 0,
      mistyped.length === 0
        ? "your email and phone fields use the right input types"
        : mistyped.slice(0, 2).join(", "),
    ),
  );

  const withAuto = measured.filter(({ form }) => (form.fields ?? []).some((f) => f.autocomplete));
  out.push(
    check(
      "form-autocomplete",
      "Fields a phone can fill in one tap",
      WHY_AUTOCOMPLETE,
      "content",
      withAuto.length === measured.length,
      withAuto.length === measured.length
        ? `${countOf(measured.length, "enquiry form", "enquiry forms")} ${
            measured.length === 1 ? "carries" : "carry"
          } autocomplete`
        : `${measured.length - withAuto.length} of ${measured.length} carry none`,
    ),
  );

  const getForms = measured.filter(({ form, url }) => form.method !== "post" && !scriptRuns(url));
  const getButScripted = measured.filter(
    ({ form, url }) => form.method !== "post" && scriptRuns(url),
  );
  out.push(
    getForms.length === 0 && getButScripted.length > 0
      ? skip(
          "form-method",
          "A form that does not put answers in the URL",
          WHY_METHOD,
          "quick",
          `${getButScripted[0]!.url} is marked GET, but we watched its script handle the submit instead, so the attribute never decides`,
        )
      : check(
          "form-method",
          "A form that does not put answers in the URL",
          WHY_METHOD,
          "quick",
          getForms.length === 0,
          getForms.length === 0
            ? "every enquiry form posts"
            : `${getForms[0]!.url} submits with ${getForms[0]!.form.method.toUpperCase()}`,
        ),
  );

  // A provider we do not recognise is UNMEASURED, never a failure: our list will
  // always be incomplete, and calling a working in-house endpoint broken is
  // exactly the false alarm that costs a prospect's trust in everything else.
  const offsite = measured.filter(({ form, url }) => {
    const action = form.action;
    if (!action) return false;
    const h = norm2(action, url);
    const own = norm2(url);
    return h !== null && own !== null && h.split("/")[0] !== own.split("/")[0];
  });
  const unrecognised = offsite.filter(({ form }) => !FORM_PROVIDERS.test(form.action ?? ""));
  out.push(
    unrecognised.length > 0
      ? unknown("form-action", "A form that posts somewhere we recognise", WHY_ACTION, "structural")
      : check(
          "form-action",
          "A form that posts somewhere we recognise",
          WHY_ACTION,
          "structural",
          true,
          offsite.length === 0
            ? "your forms post to your own site"
            : `posts to ${offsite[0]!.form.action}`,
        ),
  );

  const bare = measured.filter(({ form }) => !(form.fields ?? []).some((f) => f.required));
  const noRequired = bare.filter(({ url }) => !scriptRuns(url));
  const bareButChecked = bare.filter(({ url }) => scriptRuns(url));
  out.push(
    noRequired.length === 0 && bareButChecked.length > 0
      ? skip(
          "form-required",
          "Fields marked as required",
          WHY_REQUIRED,
          "quick",
          `${bareButChecked[0]!.url} marks none, and we watched it refuse an empty submission anyway — its script does the checking`,
        )
      : check(
          "form-required",
          "Fields marked as required",
          WHY_REQUIRED,
          "quick",
          noRequired.length === 0,
          noRequired.length === 0
            ? `every enquiry form marks at least one field required`
            : `${noRequired[0]!.url} marks none`,
        ),
  );

  return out;
}

// ─── What the browser itself reported ────────────────────────────────────────

/**
 * The five findings a browser hands you for free once you have already opened
 * the page, and which no amount of markup reading can reach.
 *
 * A JavaScript error on the home page is the single most demonstrable "your
 * site is broken" finding there is: it is invisible in the HTML, invisible to
 * the owner, and a reader can confirm it in fifteen seconds with their own
 * developer tools. Horizontal overflow at 375px is the same shape — the most
 * common mobile bug on the web, and one nobody sees until somebody looks.
 */
function browserChecks(
  pages: { url: string; extract: PageExtract; vitals?: unknown }[],
): SiteCheck[] {
  const WHY_CONSOLE =
    "A script that throws stops running, so whatever it was doing — a menu, a form, a gallery — silently stops working for every visitor from that point on.";
  const WHY_REQUESTS =
    "A file the page asks for and does not get is a missing image, an unstyled section or a feature that does nothing.";
  const WHY_OVERFLOW =
    "Something on the page is wider than a phone screen, so the whole page scrolls sideways. Most of your visitors are on a phone, and this is the first thing they will notice.";
  const WHY_TINY =
    "Text under twelve pixels is uncomfortable on a desktop and unreadable on a phone without pinching.";
  const WHY_HEAVY =
    "These images are downloaded at several times the size they are shown at, so every visitor pays for pixels they never see.";

  const withVitals = pages.filter((p): p is typeof p & { vitals: PageVitals } => p.vitals != null);
  if (withVitals.length === 0) {
    return [
      unknown("console-errors", "Pages without JavaScript errors", WHY_CONSOLE, "structural"),
      unknown("failed-requests", "Files the page asks for and gets", WHY_REQUESTS, "quick"),
      unknown("mobile-overflow", "Pages that fit a phone screen", WHY_OVERFLOW, "structural"),
      unknown("tiny-text", "Text big enough to read", WHY_TINY, "content"),
      unknown("oversized-images", "Images sized for where they are shown", WHY_HEAVY, "quick"),
    ];
  }

  const out: SiteCheck[] = [];

  // THROWN ERRORS ONLY (TEC-05). A `console.error` is a message a script chose
  // to print — one was a styled `%c` banner, another a browser CSP
  // notice — and "a script that throws stops running" is not true of it. Runs
  // stored before `scriptErrors` existed mixed the two in `consoleErrors`, so
  // for them we cannot say which is which: unmeasured, not a guess.
  const separated = withVitals.filter(
    (p): p is typeof p & { vitals: PageVitals & { scriptErrors: string[] } } =>
      Array.isArray(p.vitals.scriptErrors),
  );
  if (separated.length === 0) {
    out.push(
      unknown(
        "console-errors",
        "Pages without JavaScript errors",
        WHY_CONSOLE,
        "structural",
        "this run did not separate thrown errors from console messages",
      ),
    );
  } else {
    const erroring = separated.filter((p) => p.vitals.scriptErrors.length > 0);
    const logged = separated.filter((p) => p.vitals.consoleErrors.length > 0).length;
    const note =
      logged === 0
        ? ""
        : `; ${logged} ${logged === 1 ? "page" : "pages"} also logged console messages, which are notes rather than failures`;
    out.push(
      check(
        "console-errors",
        "Pages without JavaScript errors",
        WHY_CONSOLE,
        "structural",
        erroring.length === 0,
        erroring.length === 0
          ? `no script threw on ${separated.length === 1 ? "the one page" : `the ${separated.length} pages`} we opened${note}`
          : `${erroring[0]!.url}: ${erroring[0]!.vitals.scriptErrors[0]}`,
      ),
    );
  }

  // FIRST-PARTY ONLY. A blocked analytics beacon or a third-party widget that
  // 404s is our network, an ad blocker, or somebody else's outage — reporting
  // it as their broken site is the exact error this codebase exists to avoid.
  const broken = withVitals.flatMap((p) =>
    p.vitals.failedRequests.filter((r) => r.firstParty).map((r) => ({ ...r, page: p.url })),
  );
  out.push(
    check(
      "failed-requests",
      "Files the page asks for and gets",
      WHY_REQUESTS,
      "quick",
      broken.length === 0,
      broken.length === 0
        ? "every file your pages asked for came back"
        : `${broken.length}: ${broken
            .slice(0, 2)
            .map((b) => `${b.url}${b.status ? ` (${b.status})` : ""}`)
            .join(", ")}`,
    ),
  );

  const measuredOverflow = withVitals.filter((p) => p.vitals.overflowAt375 !== null);
  if (measuredOverflow.length === 0) {
    out.push(
      unknown("mobile-overflow", "Pages that fit a phone screen", WHY_OVERFLOW, "structural"),
    );
  } else {
    // A couple of pixels is a rounding artefact of a scrollbar or a border, not
    // a layout bug. The bar is where a human would actually see the page move.
    const OVERFLOW_TOLERANCE = 4;
    const wide = measuredOverflow.filter((p) => p.vitals.overflowAt375! > OVERFLOW_TOLERANCE);
    out.push(
      check(
        "mobile-overflow",
        "Pages that fit a phone screen",
        WHY_OVERFLOW,
        "structural",
        wide.length === 0,
        wide.length === 0
          ? `all ${measuredOverflow.length} fit a 375px screen`
          : `${wide[0]!.url} is ${wide[0]!.vitals.overflowAt375}px wider than the screen`,
      ),
    );
  }

  const measuredText = withVitals.filter((p) => p.vitals.tinyText !== null);
  if (measuredText.length === 0) {
    out.push(unknown("tiny-text", "Text big enough to read", WHY_TINY, "content"));
  } else {
    const tiny = measuredText.filter((p) => p.vitals.tinyText!.count > 0);
    out.push(
      check(
        "tiny-text",
        "Text big enough to read",
        WHY_TINY,
        "content",
        tiny.length === 0,
        tiny.length === 0
          ? "no text under 12px on the pages we opened"
          : `${tiny[0]!.url}: ${tiny[0]!.vitals.tinyText!.count} ${
              tiny[0]!.vitals.tinyText!.count === 1 ? "passage" : "passages"
            }, e.g. “${tiny[0]!.vitals.tinyText!.sample}”`,
      ),
    );
  }

  const heavy = withVitals.flatMap((p) => p.vitals.oversizedImages);
  out.push(
    check(
      "oversized-images",
      "Images sized for where they are shown",
      WHY_HEAVY,
      "quick",
      heavy.length === 0,
      heavy.length === 0
        ? "every image is close to the size it is drawn at"
        : `${heavy[0]!.src} is ${heavy[0]!.naturalWidth}px wide and drawn at ${heavy[0]!.renderedWidth}px`,
    ),
  );

  return out;
}

// ─── The domain, as opposed to the website ───────────────────────────────────

/**
 * Five findings that never touch their web server.
 *
 * Every one of these is invisible from any amount of reading their HTML, and
 * two of them — "anyone can send email as you" and "your domain renews in
 * forty-one days" — are acted on the same afternoon they are read.
 */
/** A published DNS record can run to several hundred characters. The reader
 *  needs to see that one exists and how it ends — `~all`, `p=reject` — not to
 *  read every include. The full record is one `dig` away and we are not it. */
function clipRecord(record: string, max = 90): string {
  const one = record.replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).trimEnd()}…`;
}

const DMARC_LABEL = "A DMARC policy that turns forged mail away";

/**
 * What a DMARC record asks receivers to do, in three states.
 *
 * `monitoring` is `p=none`, and also a record with no readable `p=` tag:
 * RFC 7489 makes `p` required, and a receiver that cannot read one applies no
 * policy, which is the same outcome as `none`. Only `quarantine` and `reject`
 * turn a forged message away, and `quarantine` at `pct=0` asks for that on no
 * message at all. `reject` at `pct=0` still enforces: the messages `pct` leaves
 * out get the next policy down, which is quarantine (RFC 7489 6.6.4).
 */
export type DmarcState = "missing" | "monitoring" | "enforcing";
export function dmarcPolicyTag(record: string): string | null {
  return /(?:^|;)\s*p\s*=\s*([a-z]+)/i.exec(record)?.[1]?.toLowerCase() ?? null;
}
/** `p=quarantine; pct=0`: a policy applied to none of the mail. */
function quarantinesNothing(record: string): boolean {
  return (
    dmarcPolicyTag(record) === "quarantine" && /(?:^|;)\s*pct\s*=\s*0+\s*(?:;|$)/i.test(record)
  );
}
export function dmarcState(record: string | null): DmarcState {
  if (record === null) return "missing";
  const policy = dmarcPolicyTag(record);
  if (quarantinesNothing(record)) return "monitoring";
  return policy === "quarantine" || policy === "reject" ? "enforcing" : "monitoring";
}
/** What a record that enforces nothing does with a forged message, in words. */
function monitoringEvidence(record: string): string {
  const why =
    dmarcPolicyTag(record) === "none"
      ? "monitoring only (p=none)"
      : quarantinesNothing(record)
        ? "applied to none of your mail (p=quarantine; pct=0)"
        : "no valid p= policy, so receivers apply none";
  // `rua` asks for summaries and `ruf` for copies of single failures; either is
  // a report. A tag with no address after it asks for nothing.
  const reported = /(?:^|;)\s*ru[af]\s*=\s*[^;\s]/i.test(record);
  return `${why}: forged mail is still delivered${reported ? " and reported to you" : ", and no report address is set"} — ${clipRecord(record)}`;
}

export function dnsChecks(dns: DnsFindings | null): SiteCheck[] {
  // OBSERVATION PLUS ITS ORDINARY CONSEQUENCE, never what "anyone can" do
  // (LGL-05). A missing record is a fact about the domain; an exploit is a
  // claim we have not tested, and a compliance reader acts on the second.
  const WHY_SPF =
    "SPF is the published list of servers allowed to send mail as your domain. Without it, receiving mail servers have less to go on, and your own mail is more likely to be filed as spam.";
  const WHY_DMARC =
    "DMARC tells receiving mail servers what to do with a message that claims to be from your domain but fails its checks. At p=none they deliver it anyway, and at most report it to you; quarantine or reject is what turns it away.";
  const WHY_MX =
    "There is no mail server listed for your domain, so email sent to any address at it is rejected.";
  const WHY_CONTACT_MX =
    "The address you publish is on a domain with no mail server, so anything sent to it bounces.";
  // WHAT THIS CHECK CANNOT SEE. The registry publishes the date a registration
  // lapses. It does not publish whether the registrar will renew it
  // automatically, and most well-run domains renew inside the last thirty days
  // — so a date close at hand is a thing to confirm, not a fault we have found.
  // Saying otherwise would be our missing measurement dressed up as their
  // defect, and the client who answers "auto-renew is on" is then right and we
  // are wrong about the one line they checked.
  const WHY_EXPIRY =
    "Registration dates are public; whether it renews automatically is not, so this is one to confirm at your registrar rather than a fault we can see. When a registration does lapse the site and the email stop together, usually on a weekend, and getting them back is neither quick nor certain.";

  if (!dns || !dns.measured) {
    return [
      unknown("dns-spf", "An SPF record, so your email is trusted", WHY_SPF, "quick"),
      unknown("dns-dmarc", DMARC_LABEL, WHY_DMARC, "quick"),
      unknown("dns-mx", "A mail server for your domain", WHY_MX, "structural"),
      unknown("dns-contact-mx", "An email address that can receive mail", WHY_CONTACT_MX, "quick"),
      unknown("domain-expiry", "A domain registration with room to spare", WHY_EXPIRY, "quick"),
    ];
  }

  const out: SiteCheck[] = [];

  out.push(
    dns.spf === undefined
      ? unknown("dns-spf", "An SPF record, so your email is trusted", WHY_SPF, "quick")
      : check(
          "dns-spf",
          "An SPF record, so your email is trusted",
          WHY_SPF,
          "quick",
          dns.spf !== null,
          (dns.spf ? clipRecord(dns.spf) : null) ?? `no v=spf1 record on ${dns.domain}`,
        ),
  );

  // THREE STATES, NOT TWO (TEC-04). Presence used to pass, so `p=none` —
  // a policy that delivers forged mail and only reports it — printed as
  // "SPF is enforced", on three of the four stored domains that had a record.
  // Monitoring is a fail with its own wording, never a pass.
  if (dns.dmarc === undefined) {
    out.push(unknown("dns-dmarc", DMARC_LABEL, WHY_DMARC, "quick"));
  } else {
    const state = dmarcState(dns.dmarc);
    out.push(
      check(
        "dns-dmarc",
        DMARC_LABEL,
        WHY_DMARC,
        "quick",
        state === "enforcing",
        state === "missing"
          ? `no record at _dmarc.${dns.domain}`
          : state === "monitoring"
            ? monitoringEvidence(dns.dmarc!)
            : clipRecord(dns.dmarc!),
      ),
    );
  }

  out.push(
    dns.mx === undefined
      ? unknown("dns-mx", "A mail server for your domain", WHY_MX, "structural")
      : check(
          "dns-mx",
          "A mail server for your domain",
          WHY_MX,
          "structural",
          dns.mx.length > 0,
          dns.mx.length > 0
            ? dns.mx.slice(0, 2).join(", ")
            : `no MX record on ${dns.domain} names a mail server`,
        ),
  );

  out.push(
    dns.contactMx === undefined
      ? unknown("dns-contact-mx", "An email address that can receive mail", WHY_CONTACT_MX, "quick")
      : dns.contactMx === null
        ? skip(
            "dns-contact-mx",
            "An email address that can receive mail",
            WHY_CONTACT_MX,
            "quick",
            "the addresses you publish are on your own domain, which is checked above",
          )
        : check(
            "dns-contact-mx",
            "An email address that can receive mail",
            WHY_CONTACT_MX,
            "quick",
            dns.contactMx.hasMx,
            `${dns.contactMx.domain}${dns.contactMx.hasMx ? " accepts mail" : " has no mail server"}`,
          ),
  );

  // Thirty days is the point at which this stops being a diary note and starts
  // being a thing to do today. Many ccTLDs publish no expiry at all, which is
  // the registry's choice and reads as unmeasured.
  const DAYS = 30;
  if (dns.expiresAt === undefined) {
    out.push(
      unknown("domain-expiry", "A domain registration with room to spare", WHY_EXPIRY, "quick"),
    );
  } else {
    const on = dns.expiresAt.slice(0, 10);
    const days = Math.round((Date.parse(dns.expiresAt) - Date.now()) / 86_400_000);
    // Never "renews on" — that word asserts an auto-renewal the registry does
    // not publish. The date is the whole of what we know.
    const evidence =
      days < 0
        ? `the registration lapsed on ${on}`
        : days > DAYS
          ? `registered through ${on}`
          : `registered through ${on} — ${days === 1 ? "1 day" : `${days} days`} away`;
    out.push(
      check(
        "domain-expiry",
        "A domain registration with room to spare",
        WHY_EXPIRY,
        "quick",
        days > DAYS,
        evidence,
      ),
    );
  }

  return out;
}

/**
 * The Tier 2 verdicts — what the server actually served.
 *
 * Every field of `HttpFindings` is three-state, and the shape below is the same
 * three times over: `undefined` becomes `unmeasured`, `null` becomes
 * `not-applicable`, and only a real answer reaches a pass or a fail. A probe we
 * could not read (403 from bot management, 429 we caused ourselves) arrives as
 * the verdict `unverified` and stops there — it never becomes a finding.
 */
export function httpChecks(http: HttpFindings | null): SiteCheck[] {
  const WHY_FAVICON =
    "The icon in the browser tab and the bookmark bar. When the file is missing the tab shows a blank sheet, which is the difference between a site that looks maintained and one that does not.";
  const WHY_UPGRADE =
    "Somebody typing your address without https, or following an old link, should land on the secure version in one step. Every extra redirect is delay on the first impression, and a chain that ends on http means the page is served in the clear.";
  const WHY_STABLE =
    "Two requests seconds apart got different answers, which is what an overloaded or half-deployed server looks like from outside. Some visitors are seeing the bad one.";
  const WHY_SLASH =
    "When /about and /about/ both answer with the same page and neither says which is real, search engines index both and split the credit between them.";
  const WHY_INDEX =
    "Your homepage answers at two addresses. Links, shares and search results scatter across both instead of accumulating on one.";
  const WHY_CASE =
    "The same page answers at two spellings, so the same content competes with itself in search results.";
  const WHY_SITEMAP_LIVE =
    "A sitemap is a list you hand to search engines saying 'these pages exist'. Entries that no longer answer waste the crawl budget you were trying to direct.";
  const WHY_EXTERNAL =
    "A link on your site that leads nowhere is a dead end for the visitor and a small mark against the page for a search engine.";
  const WHY_OG_SERVED =
    "This is the picture that appears when your page is shared in a message, on LinkedIn, or in a Slack channel. When the file does not load, the share renders as a bare grey box.";
  const WHY_OG_SIZE = `A share image under ${MIN_OG_IMAGE_EDGE} pixels on either edge is either cropped to nothing or dropped entirely by the platform showing it.`;
  const WHY_LOGO =
    "A logo that does not load leaves a broken-image icon at the top of every page, and it is the first thing on the page.";
  const WHY_CHAINS =
    "A link that redirects more than once makes every visitor wait through each hop, and search engines pass less credit along a chain than a direct link.";

  const ALL: [string, string, string, Scope][] = [
    ["favicon-served", "A favicon that actually loads", WHY_FAVICON, "quick"],
    ["https-upgrade", "http:// reaching https:// without a detour", WHY_UPGRADE, "structural"],
    ["home-stable", "A homepage that answers the same way twice", WHY_STABLE, "structural"],
    ["trailing-slash", "One address per page, slash or no slash", WHY_SLASH, "structural"],
    ["index-alias", "A homepage that lives at one address", WHY_INDEX, "structural"],
    ["case-alias", "Paths that do not answer to two spellings", WHY_CASE, "structural"],
    ["sitemap-urls-live", "A sitemap whose pages still exist", WHY_SITEMAP_LIVE, "quick"],
    ["external-links-live", "Outbound links that still work", WHY_EXTERNAL, "quick"],
    ["og-image-served", "A share image that loads", WHY_OG_SERVED, "quick"],
    ["og-image-size", "A share image big enough to render", WHY_OG_SIZE, "quick"],
    ["logo-served", "A logo that loads", WHY_LOGO, "quick"],
    ["redirect-chains", "Internal links that go straight there", WHY_CHAINS, "quick"],
  ];

  const meta = new Map(ALL.map(([key, label, why, scope]) => [key, { label, why, scope }]));
  const unmeasuredAll = (): SiteCheck[] =>
    ALL.map(([key, label, why, scope]) => unknown(key, label, why, scope));

  if (!http || !http.measured) return unmeasuredAll();

  const out: SiteCheck[] = [];
  /**
   * One place where the three states are read, so no check below can invent a
   * fourth reading — and so `not-applicable` and `unmeasured` cannot both be
   * pushed for the same key, which is what happened when each check decided
   * for itself.
   *
   *   undefined from `value`    we never got an answer           → unmeasured
   *   undefined from `verdict`  we got one and could not read it → unmeasured
   *   null from `verdict`       there was nothing of this kind   → not-applicable
   */
  const add = (
    key: string,
    value: unknown,
    verdict: () => { ok: boolean; evidence: string } | null | undefined,
  ): void => {
    const m = meta.get(key)!;
    if (value === undefined) return void out.push(unknown(key, m.label, m.why, m.scope));
    const v = verdict();
    if (v === undefined) return void out.push(unknown(key, m.label, m.why, m.scope));
    if (v === null) return void out.push(skip(key, m.label, m.why, m.scope, notApplicable(key)));
    out.push(check(key, m.label, m.why, m.scope, v.ok, v.evidence));
  };

  const notApplicable = (key: string): string =>
    key === "index-alias"
      ? "/index.html does not answer, which is the behaviour we were hoping for"
      : key === "case-alias"
        ? "a differently-cased path 404s, which is the behaviour we were hoping for"
        : key === "og-image-served" || key === "og-image-size"
          ? "the homepage declares no share image, which is covered above"
          : key === "sitemap-urls-live"
            ? "there is no sitemap to check, which is covered above"
            : key === "external-links-live"
              ? "this site does not link out to anywhere else"
              : "there was nothing of this kind to check";

  /** A probe that answered 403 or 429 told us about a CDN, not about the site. */
  const fromVerdict = (v: ProbeVerdict, ok: string, bad: string) =>
    v === "unverified" ? undefined : { ok: v === "ok", evidence: v === "ok" ? ok : bad };

  add("favicon-served", http.favicon, () => {
    const f = http.favicon!;
    return fromVerdict(
      f.verdict,
      f.declared ? "the declared icon is served" : "/favicon.ico is served",
      f.declared ? `the icon at ${f.url} does not load` : "no icon at /favicon.ico",
    );
  });

  add("https-upgrade", http.httpUpgrade, () => {
    const u = http.httpUpgrade!;
    if (!u.https) return { ok: false, evidence: "http:// does not end up on https://" };
    const hops = u.hops;
    if (hops === null) return { ok: true, evidence: "http:// arrives on https://" };
    return {
      ok: hops <= 2,
      evidence:
        hops <= 2
          ? `http:// arrives on https:// in ${hops === 1 ? "one hop" : `${hops} hops`}`
          : `http:// takes ${hops} redirects to reach https://`,
    };
  });

  add("home-stable", http.homeSamples, () => {
    const [a, b] = http.homeSamples!;
    // Both halves must have answered, and a pair of matching non-2xx statuses
    // is a different check's business — reporting it here would say
    // "intermittent" about a server that is consistently down.
    if (a === null || b === null) return null;
    if (a === b)
      return a >= 200 && a < 400 ? { ok: true, evidence: `two requests, both ${a}` } : null;
    return { ok: false, evidence: `two requests seconds apart answered ${a} and ${b}` };
  });

  add("trailing-slash", http.trailingSlash, () => {
    const t = http.trailingSlash!;
    return { ok: t.settled, evidence: `${t.path} — ${t.detail}` };
  });

  add("index-alias", http.indexAlias, () => {
    const i = http.indexAlias;
    return i === null ? null : { ok: !i!.duplicate, evidence: `/index.html — ${i!.detail}` };
  });

  add("case-alias", http.caseAlias, () => {
    const c = http.caseAlias;
    return c === null ? null : { ok: !c!.duplicate, evidence: `${c!.path} — ${c!.detail}` };
  });

  add("sitemap-urls-live", http.sitemapUrls, () => {
    const s = http.sitemapUrls;
    if (s === null) return null;
    const { checked, total, broken } = s!;
    // The denominator travels with the verdict: "every URL works" would be a
    // lie about a sitemap of four hundred when we asked about twelve. Phrased
    // so the two numbers cannot be read as a ratio of working to broken —
    // "12 of 49 answer" says the other 37 did not, and means the opposite.
    return broken.length === 0
      ? {
          ok: true,
          evidence:
            checked >= total
              ? `all ${total} answer`
              : `we sampled ${checked} of ${total}; all of them answer`,
        }
      : {
          ok: false,
          evidence: `${broken.length} of the ${checked} we sampled are gone — ${broken[0]!.url}`,
        };
  });

  add("external-links-live", http.externalLinks, () => {
    const e = http.externalLinks;
    if (e === null) return null;
    const { checked, total, broken } = e!;
    return broken.length === 0
      ? {
          ok: true,
          evidence:
            checked >= total
              ? `${countOf(total, "outbound link", "outbound links")} ${
                  total === 1 ? "answers" : "answer"
                }`
              : `we sampled ${checked} of ${total} outbound links; all of them answer`,
        }
      : {
          ok: false,
          evidence: `${broken.length} of the ${checked} we sampled are dead — ${broken[0]!.url}`,
        };
  });

  add("og-image-served", http.ogImage, () => {
    const o = http.ogImage;
    if (o === null) return null;
    return fromVerdict(
      o!.verdict,
      "the share image loads",
      `the share image does not load — ${o!.url}`,
    );
  });

  add("og-image-size", http.ogImage, () => {
    const o = http.ogImage;
    if (o === null) return null;
    // A format we cannot measure — SVG above all — is not a small image.
    if (o!.width === null || o!.height === null) return null;
    const small = o!.width < MIN_OG_IMAGE_EDGE || o!.height < MIN_OG_IMAGE_EDGE;
    return { ok: !small, evidence: `${o!.width}×${o!.height}` };
  });

  add("logo-served", http.logo, () => {
    const l = http.logo;
    if (l === null) return null;
    return fromVerdict(l!.verdict, `${l!.how} loads`, `${l!.how} does not load — ${l!.url}`);
  });

  add("redirect-chains", http.redirectChains, () => {
    const r = http.redirectChains!;
    return r.chained.length === 0
      ? { ok: true, evidence: `${r.checked} internal links, none redirecting twice` }
      : {
          ok: false,
          evidence: `${r.chained.length} of ${r.checked} take ${r.chained[0]!.hops} hops — ${r.chained[0]!.url}`,
        };
  });

  return out;
}

/**
 * The two verdicts that came from pressing the button.
 *
 * Both are about the same failure a business actually suffers: an enquiry that
 * never arrives. A form that submits empty puts a blank message in the inbox
 * and tells the visitor it worked; a form that accepts "not-an-email" takes a
 * real enquiry and leaves no way to answer it. Neither is visible in the
 * markup — the form looks perfect either way.
 *
 * `undefined` on either field means the click told us nothing (a cross-origin
 * form, a control we could not reach, a browser pass that never ran) and reads
 * as unmeasured. A form we could not press is our gap, never their defect.
 */
/** A probe verdict's evidence, led by the form it is about when the probe
 *  recorded one: "the 8-field form on /contact: the browser blocks it". */
function namedForm(probe: FormProbe, how: string | null): string {
  const said = how ?? "";
  if (!probe.form) return said;
  return said ? `${probe.form}: ${said}` : probe.form;
}

function formInteractionChecks(
  pages: { extract: PageExtract; formProbe?: FormProbe | null | undefined }[],
): SiteCheck[] {
  const WHY_EMPTY =
    "Somebody who taps send too early should be told what is missing. A form that submits anyway puts a blank enquiry in your inbox and tells them it worked, so they never follow up and you have nothing to follow up on.";
  const WHY_EMAIL =
    "A mistyped address is the one mistake that costs you the whole enquiry: the message arrives, and there is no way to answer it. Catching it while the visitor is still on the page is the only chance to fix it.";

  // The pages every other form check reads, never the crawl's own list: a probe
  // stored on a page those checks drop must not decide the verdict (#2270).
  const probes = pages.map((p) => p.formProbe);
  const probe = probes.find((p) => p) ?? null;

  // Absent on every page means the browser pass never tried a form — probing
  // was turned off for this run, or the crawl predates the probe entirely.
  // OURS, so it reads as unmeasured. Saying "we found no enquiry form" instead
  // would be a false statement about their site covering a choice of ours, and
  // it was one: all 29 sites in the stored corpus were told exactly that, five
  // of them while publishing a form we had simply never pressed.
  const neverTried = probes.every((p) => p === undefined);
  if (neverTried) {
    const NOTE = "we did not try a form on this run";
    return [
      unknown(
        "form-rejects-empty",
        "A form that catches an empty submission",
        WHY_EMPTY,
        "quick",
        NOTE,
      ),
      unknown(
        "form-rejects-bad-email",
        "A form that catches a mistyped email",
        WHY_EMAIL,
        "quick",
        NOTE,
      ),
    ];
  }

  // A page with an enquiry form whose probe never ran (a timeout, a mismatch)
  // is a form we did not try. A null on another page is no answer for it, so
  // "no enquiry form to try" would be false (W3 review round 4).
  const untried = pages.some(
    (p) => p.formProbe === undefined && (p.extract.forms ?? []).some((f) => f.kind === "enquiry"),
  );
  if (!probe && untried) {
    const NOTE = "we could not try every form";
    return [
      unknown(
        "form-rejects-empty",
        "A form that catches an empty submission",
        WHY_EMPTY,
        "quick",
        NOTE,
      ),
      unknown(
        "form-rejects-bad-email",
        "A form that catches a mistyped email",
        WHY_EMAIL,
        "quick",
        NOTE,
      ),
    ];
  }

  if (!probe) {
    // We looked and no page we read has a form we could identify as an enquiry.
    // That IS a fact about the site — but the goal battery owns "is there a way
    // to get in touch", so this says nothing about it.
    return [
      skip(
        "form-rejects-empty",
        "A form that catches an empty submission",
        WHY_EMPTY,
        "quick",
        "we found no enquiry form to try",
      ),
      skip(
        "form-rejects-bad-email",
        "A form that catches a mistyped email",
        WHY_EMAIL,
        "quick",
        "we found no enquiry form to try",
      ),
    ];
  }

  const out: SiteCheck[] = [
    probe.emptyRefused === undefined
      ? unknown("form-rejects-empty", "A form that catches an empty submission", WHY_EMPTY, "quick")
      : check(
          "form-rejects-empty",
          "A form that catches an empty submission",
          WHY_EMPTY,
          "quick",
          probe.emptyRefused,
          namedForm(probe, probe.emptyHow),
        ),
  ];

  out.push(
    probe.invalidEmailRefused === null
      ? skip(
          "form-rejects-bad-email",
          "A form that catches a mistyped email",
          WHY_EMAIL,
          "quick",
          "this form does not ask for an email address",
        )
      : probe.invalidEmailRefused === undefined
        ? unknown(
            "form-rejects-bad-email",
            "A form that catches a mistyped email",
            WHY_EMAIL,
            "quick",
          )
        : check(
            "form-rejects-bad-email",
            "A form that catches a mistyped email",
            WHY_EMAIL,
            "quick",
            probe.invalidEmailRefused,
            namedForm(probe, probe.invalidEmailHow),
          ),
  );

  return out;
}

export const TIER2_HTTP_CHECK_KEYS = [
  "favicon-served",
  "https-upgrade",
  "home-stable",
  "trailing-slash",
  "index-alias",
  "case-alias",
  "sitemap-urls-live",
  "external-links-live",
  "og-image-served",
  "og-image-size",
  "logo-served",
  "redirect-chains",
] as const;

export const TIER2_DNS_CHECK_KEYS = [
  "dns-spf",
  "dns-dmarc",
  "dns-mx",
  "dns-contact-mx",
  "domain-expiry",
] as const;

export const TIER3_CHECK_KEYS = [
  "console-errors",
  "failed-requests",
  "mobile-overflow",
  "tiny-text",
  "oversized-images",
] as const;

export const TIER1_CHECK_KEYS = [
  "meta-noindex",
  "meta-nofollow",
  "meta-charset",
  "title-length",
  "description-length",
  "og-image-absolute",
  "duplicate-descriptions",
  "favicon-declared",
  "canonical-self",
  "canonical-origin",
  "hreflang-self",
  "form-field-types",
  "form-autocomplete",
  "form-method",
  "form-action",
  "form-required",
] as const;

export const TIER0_CHECK_KEYS = [
  "dead-links",
  "staging-links",
  "insecure-links",
  "link-text",
  "tel-dialable",
  "social-placeholders",
  "nav-consistency",
  "lorem",
  "placeholder-copy",
  "template-leakage",
  "mojibake",
  "under-construction",
  "name-in-title",
  "h1-present",
  "h1-one-headline",
  "h1-not-name",
  "h1-distinct",
  "schema-org-complete",
  "schema-local-complete",
  "schema-url-matches",
  "schema-phone-matches",
  "schema-self-review",
  ...SECURITY_HEADER_CHECKS.map((h) => `header-${h.header}`),
  "header-version-leak",
  "header-compression",
  "header-hsts-age",
  "robots-not-blocking",
  "robots-names-sitemap",
  "sitemap-coverage",
  "sitemap-same-host",
  "llms-txt",
  "analytics",
] as const;

/**
 * Every check in this file, for one site.
 *
 * `checks` is accepted but optional: a run whose checks stage failed can still
 * answer most of this from the crawl alone, exactly as `basics` does, and the
 * few checks that need it degrade to `unmeasured` rather than taking the rest
 * down with them.
 */
export function runSiteChecks(
  crawl: CrawlResult,
  checks: ChecksResult | null,
  businessName: string | null = null,
  dns: DnsFindings | null = null,
  http: HttpFindings | null = null,
): SiteCheck[] {
  const set = usablePages(crawl.pages);
  const pages = set.pages.map((p) => ({
    url: p.page.url,
    extract: p.extract,
    formProbe: p.page.formProbe,
    // Carried through so the browser checks can read what the render pass
    // observed without a second traversal of the capture list.
    vitals: p.page.vitals,
  }));

  // Distinct same-origin ADDRESSES the site's own links point at, keyed the way
  // `norm2` keys everything else here. This is the honest denominator for
  // sitemap coverage: our crawl is capped, so using the number of pages we READ
  // would report our own ceiling as their gap.
  //
  // A link whose target we read is folded onto the address of the page it is a
  // confirmed alias of, and dropped when it hides itself from search — the same
  // two exclusions `contentPages` makes, for the same reasons. A link we never
  // followed keeps its own address: with no canonical and no robots meta behind
  // it, nothing excuses it, and a page we could not read that the sitemap
  // leaves out is a real gap.
  const read = new Map<string, (typeof pages)[number]>();
  for (const p of pages) {
    const at = norm2(p.url);
    if (at && !read.has(at)) read.set(at, p);
  }
  const linked = new Set<string>();
  for (const { url, extract } of pages) {
    for (const a of extract.anchors ?? []) {
      const abs = resolveNavigable(a.href, url);
      if (!abs) continue;
      try {
        if (new URL(abs).origin !== crawl.origin) continue;
      } catch {
        // Not a URL we can reason about; it is not evidence either way.
        continue;
      }
      const at = norm2(abs);
      if (!at) continue;
      // A file the site links to is not a page its sitemap owes an entry for.
      if (!isPageAddress(at)) continue;
      const target = read.get(at);
      if (target && hiddenFromSearch(target.extract)) continue;
      linked.add(target ? (aliasAddress(target, read) ?? at) : at);
    }
  }

  // Every confirmed alias, once, so both sides of the sitemap comparison can
  // be read in the same addresses.
  const aliasOf = new Map<string, string>();
  for (const [at, p] of read) {
    const to = aliasAddress(p, read);
    if (to) aliasOf.set(at, to);
  }

  // Phone numbers as the page writes them, for the schema comparison. Read off
  // the consistency inventory rather than re-scraped, so there is one
  // implementation of "what numbers does this site publish" and it is the one
  // with tests.
  const phones = (checks?.consistency?.phones ?? []).map((p) => p.normalized);

  const headersMeasured = Object.keys(crawl.homeHeaders ?? {}).length > 0;

  return [
    ...anchorChecks(pages, crawl.origin),
    ...textChecks(pages, homePageOf(crawl, pages), businessName),
    ...headingChecks(pages, businessName),
    ...schemaChecks(pages, crawl.origin, phones),
    ...metaChecks(pages),
    ...linkChecks(
      pages,
      crawl.origin,
      http?.favicon !== undefined && http.favicon.verdict !== "unverified",
    ),
    ...formChecks(
      pages,
      pages.map((p) => p.formProbe),
    ),
    ...browserChecks(pages),
    ...dnsChecks(dns),
    ...httpChecks(http),
    ...formInteractionChecks(pages),
    ...headerChecks(crawl.homeHeaders ?? {}, headersMeasured),
    ...sidecarChecks(crawl, linked, aliasOf),
    analyticsCheck(pages),
  ];
}
