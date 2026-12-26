import type { AuditResult } from "../types.js";
import type { AnswerSpace } from "./answer-space.js";
import type { AssetCheck } from "./assets.js";
import type { BasicsCheck } from "./basics.js";
import type { ConsistencyResult } from "./consistency.js";
import type { AccuracyResult } from "./accuracy.js";
import type { GoalFit, SiteGoal } from "./goals.js";
import type { StackReadout } from "./stack.js";
import type { DnsFindings } from "./dns.js";
import type { HttpFindings } from "./http-probes.js";
import type { FormProbe } from "./interaction.js";
import type { AccessibilityResult, AxePageResult, PageVitals } from "./accessibility.js";
import type { SiteCheck } from "./site-checks.js";
import type { JourneyMap } from "./journey.js";
import type { RunRecord } from "./run-record.js";

// Re-exported so a consumer reading `probes.answerSpace` off the `./audit`
// entry can name its type, rather than only matching it structurally. The
// report renderer in reddoor-website is the consumer this is for.
export type { AnswerSpace, SourceCount } from "./answer-space.js";
export type { AssetCheck, ProbedUrl } from "./assets.js";
export type { BasicsCheck, Reachability } from "./basics.js";
export type { ConsistencyResult, ContactVariant } from "./consistency.js";
export type { StackItem, StackLayer, StackReadout } from "./stack.js";
export type { CheckStatus, SiteCheck } from "./site-checks.js";
export type { DnsFindings } from "./dns.js";
export type { HttpFindings } from "./http-probes.js";
export type { FormProbe } from "./interaction.js";
export type {
  AccessibilityResult,
  AxeImpact,
  AxePageResult,
  AxeViolation,
} from "./accessibility.js";
export { tally } from "./site-checks.js";
export { LAYER_LABELS, LAYER_ORDER } from "./stack.js";
export type { GoalFit, GoalRequirement, Scope, SiteGoal } from "./goals.js";
export { GOAL_LABELS, orderRequirements } from "./goals.js";
export type { ContactAffordance, JourneyMap, PageJourney } from "./journey.js";

/** Every pipeline stage resolves to this. A failed stage degrades its report
 *  section to "not measured" — it never kills the run (spec: error handling). */
export type StageResult<T> = { ok: true; data: T } | { ok: false; error: string };

export type RobotsAgentAccess = {
  agent: string;
  /** May this agent fetch "/" per robots.txt? (No robots.txt → allowed.) */
  allowed: boolean;
  /** The deciding rule, e.g. "User-agent: GPTBot → Disallow: /". Null = no rule matched. */
  matchedRule: string | null;
};

/** One `<a href>`. `href` is exactly as authored — relative, absolute, `tel:`,
 *  `mailto:`, `#anchor` — and is resolved against the page URL by whoever needs
 *  an absolute one. Resolving here would discard the distinction between a
 *  genuinely absolute link and a relative one, which is itself a finding when a
 *  site hardcodes a staging host. */
export type PageAnchor = {
  href: string;
  text: string;
  rel: string;
  /** As authored, lower-cased — `_blank` on a link that opens a new tab.
   *  Optional: absent on reports stored before it was captured, which reads as
   *  "not measured" rather than "opens in this tab". */
  target?: string;
  /** `aria-label` as authored, empty when there is none. This is the label a
   *  screen reader actually announces, so a link whose visible text is "Learn
   *  more" is not necessarily a link that announces "Learn more".
   *
   *  Optional for the same reason `target` is: a report stored before it was
   *  captured has it absent everywhere, and absent must read as "we did not
   *  look", never as "there is none". */
  ariaLabel?: string;
};

/**
 * What a form is FOR, inferred from its shape.
 *
 * - `enquiry`   asks for a way to reply AND for something else — a name, a
 *               message, a budget. This is the one that reaches a human.
 * - `subscribe` asks for a way to reply and nothing else: a lone email box.
 *               A newsletter signup is a conversion, but it is not a way to
 *               get an answer, and a visitor with a question is not served by
 *               one.
 * - `other`     everything else — search, filters, logins, calculators. No
 *               attempt is made to tell those apart; the shapes overlap too
 *               much to do it honestly from markup.
 *
 * The distinction earns its keep on real data. One audited site carries a
 * one-field email box in the footer of every page. Counting that as a contact
 * route put the whole site at zero clicks from "reaching them", when in fact
 * the only form that reaches a person was the nine-field one on its contact
 * page.
 */
export type FormKind = "enquiry" | "subscribe" | "other";

/** One `<form>`, in enough detail to tell an enquiry form from a newsletter box
 *  or a search field. That distinction is the whole point: a site nobody can
 *  actually reach must not score as though it has a conversion path. */
/** One control a visitor fills in. Just the three attributes that decide
 *  whether the form is easy to complete on a phone. */
export type FormField = {
  /** Lower-cased, defaulting to "text" for a bare `<input>` exactly as a
   *  browser does; `textarea` and `select` carry their tag name. */
  type: string;
  name: string | null;
  autocomplete: string | null;
  required: boolean;
};

export type FormShape = {
  kind: FormKind;
  /** As authored, or null for a form that posts to its own URL. */
  action: string | null;
  /** Lower-cased; defaults to "get", which is what a browser does. */
  method: string;
  /** Visible, named controls — hidden inputs, submits and buttons excluded, so
   *  a one-field newsletter box does not read the same as a real enquiry form. */
  fieldCount: number;
  /** Does it ask for an email address or a phone number? A search box does not,
   *  and this is what separates "can be contacted" from "can be searched". */
  hasContactField: boolean;
  hasSubmit: boolean;
  /** Per-field detail. Optional: absent on reports stored before it existed,
   *  and absence must read as "not measured", never as "no fields". */
  fields?: FormField[];
};

export type PageExtract = {
  title: string | null;
  metaDescription: string | null;
  canonical: string | null;
  /** property/name → content for og:* and twitter:* metas. */
  social: Record<string, string>;
  /** `level` is 1-6 (H1-H6). */
  headings: { level: number; text: string }[];
  /** Raw text of each <script type="application/ld+json"> block. */
  jsonLd: string[];
  images: { total: number; withAlt: number };
  hasViewportMeta: boolean;
  /** Visible text, whitespace-collapsed. */
  text: string;
  /**
   * Anchors in document order, CAPPED — see `anchorCount` for the true total.
   *
   * Capped because this whole extract is persisted into
   * `prospect_audits.result_json`, once per page per audit, and a navigation-
   * heavy page can carry several hundred anchors. The cap is generous enough
   * that no ordinary page reaches it.
   *
   * The count is reported separately rather than left implicit, because a
   * truncated list that looks complete is exactly the kind of quiet lie this
   * audit is built not to tell: "we checked every link" and "we checked the
   * first 300" are different claims.
   *
   * Optional: reports stored before this existed lack it, and a reader must
   * treat its absence as "not measured" rather than "no links".
   */
  anchors?: PageAnchor[];
  /** True number of `<a href>` on the page, before `anchors` was capped. */
  anchorCount?: number;
  /** `src` of each `<img>`, as authored. Same resolution note as `anchors`. */
  imageSrcs?: string[];
  forms?: FormShape[];
  /**
   * Every `<meta>` that is not `og:`/`twitter:` — those are in `social`, and
   * carrying them twice would double the biggest part of a persisted extract.
   * Keyed by lower-cased `name` or `property`, so `robots`, `generator`,
   * `charset` and `viewport` are all reachable by the name they are written by.
   *
   * `metaDescription` and `hasViewportMeta` remain projected separately because
   * older stored reports have them and nothing should have to know that
   * `metas.description` is the same string.
   *
   * Optional: absent on reports stored before it existed, and absence must read
   * as "not measured", never as "this page declares no metas".
   */
  metas?: Record<string, string>;
  /**
   * Every `<link>` in the document, as authored.
   *
   * The elements were ALREADY collected by the extractor — only the canonical
   * one was ever projected onto this type — so this is a projection change
   * rather than a new traversal.
   *
   * Optional: absent on reports stored before it existed. Absence means "not
   * measured", never "this page declares no favicon".
   */
  links?: { rel: string; href: string; hreflang?: string; type?: string }[];
  /**
   * `src` of each `<script src>`, as authored, CAPPED — see `scriptCount` for
   * the true total, exactly as `anchors`/`anchorCount` do.
   *
   * These are the receipts the stack readout is built from: `/wp-content/
   * plugins/<name>/`, `/_next/`, `hs-scripts.com`. Inline scripts are not
   * collected — only ones with a `src`, because a src is an address a reader
   * can go and check and an inline blob is not.
   */
  scriptSrcs?: string[];
  /**
   * URLs NAMED inside inline scripts — a different claim from a script that
   * is loaded, and the one that matters for a site which defers its tags.
   *
   * A page that injects `googletagmanager.com` only after the first scroll has
   * no analytics `src` in the DOM at crawl time. Reading that as "no analytics"
   * is our missing measurement reported as their defect. Absent on reports
   * stored before this existed, which reads as "not measured".
   */
  inlineScriptUrls?: string[];
  /** True number of `<script src>` on the page, before `scriptSrcs` was capped. */
  scriptCount?: number;
  /**
   * Text carried in the page's structured data payloads — the body of every
   * `<script type="application/json">` and `…+json` sibling, concatenated and
   * capped.
   *
   * It is NOT visible text, so it stays out of `text` and out of every count
   * built on `text`. It exists because it IS in the served bytes: an assistant
   * with no JS engine read a value that lived only inside such a payload on 3
   * of 3 runs, while a value written at runtime came back "not stated" on 3 of
   * 3 (`docs/aeo-evidence-base.md`). `jsDependence` reads this field alongside
   * `text`, so it now penalises only words that appear NOWHERE in the served
   * HTML — a stock Next.js or Nuxt page was losing up to 60 of readability's
   * 100 points for copy the assistant can actually see (#828).
   *
   * The bodies of EXECUTABLE inline scripts are excluded on purpose — see the
   * extractor's `DATA_SCRIPT_TYPE`.
   *
   * Optional: absent on reports stored before this existed, and absence must
   * read as "not measured". An empty string is the other thing: measured, and
   * this page ships no structured payload.
   */
  dataText?: string;
};

export type PageCapture = {
  url: string;
  /** HTTP status of the raw fetch. Null = the fetch itself failed. */
  status: number | null;
  /** Extract of the raw HTTP HTML (what non-JS crawlers see). */
  raw: PageExtract | null;
  /** Extract of the Playwright-rendered DOM (what a browser sees). */
  rendered: PageExtract | null;
  error: string | null;
  /**
   * What the axe rule set found on this page, collected in the SAME browser
   * pass that produced `rendered` — never a second navigation.
   *
   * Null means the rules did not run: an older stored report, a page that
   * failed to render, or a scan that threw. It must never read as "no
   * violations", which is the opposite claim.
   */
  axe?: AxePageResult | null;
  /**
   * What the browser itself reported while this page was open — console errors,
   * failed requests, mobile overflow. Same pass as `rendered` and `axe`.
   *
   * Null means nothing was measured. It must never read as "nothing went
   * wrong", which is the opposite claim.
   */
  vitals?: PageVitals | null;
  /**
   * What happened when we pressed this page's enquiry-form submit button.
   *
   * Present on at most ONE page per crawl, and null everywhere else — absence
   * means "we did not interact here", never "the form is fine". Optional for
   * reports stored before any of this existed.
   */
  formProbe?: FormProbe | null;
};

export type CrawlResult = {
  /** Normalized origin, e.g. "https://example.com". */
  origin: string;
  robotsTxt: string | null;
  /** One entry per agent in crawl.ts's ALL_AGENTS (6 AI + 2 classical). */
  agentAccess: RobotsAgentAccess[];
  /** `sample` is a capped slice of the URLs, absent on reports stored before
   *  it existed — read absence as "not measured", never as "the sitemap is
   *  empty". `urlCount` is the true total either way. */
  sitemap: {
    present: boolean;
    urlCount: number;
    sample?: string[];
    /**
     * True when we stopped reading before the sitemap ended, which makes
     * `urlCount` a FLOOR rather than a count.
     *
     * A sitemap index is followed only so far — see `MAX_SITEMAP_CHILDREN` —
     * and viget.com publishes 35 children holding 1,636 URLs between them. We
     * read the first few, counted 66, and told them 179 of their own pages were
     * missing from their sitemap. Our ceiling, reported as their gap, which is
     * the one mistake this report keeps having to be stopped from making.
     *
     * Optional: absent on reports stored before it was tracked, and absent must
     * read as "we do not know", never as "we read the whole thing".
     */
    truncated?: boolean;
  };
  /**
   * How the pages were chosen, so the report can state its denominator. Absent
   * on reports stored before it was recorded: read absence as "not measured".
   */
  selection?: {
    /** Distinct pages of this site the crawl knew of and was allowed to read
     *  (the home page, its links, the sitemap) before the page cap. With
     *  `pages.length`: "we read 20 of the 95 pages we found". */
    pagesConsidered: number;
    /** Where the sitemap was read from: a robots.txt `Sitemap:` line, else
     *  `/sitemap.xml`, `/sitemap_index.xml` or `/wp-sitemap.xml`. Null when
     *  none was found. */
    sitemapSource: string | null;
    /** Listed URLs written on another scheme or the other side of `www.` from
     *  the address the site answers on. They are read as this site's pages
     *  (older reports dropped them, uncounted); the mismatch is a finding. */
    sitemapOffOrigin: number;
    sitemapOffOriginExample: string | null;
    /** Listed URLs on another scheme or `www.` host where nothing says which one
     *  the site answers on (the entry we read was http, say, and the sitemap is
     *  https). Not counted as a fault; the check that reads them is unmeasured.
     *  Absent on reports stored before it existed. */
    sitemapAmbiguousOrigin?: number;
  };
  llmsTxt: { present: boolean; firstLine: string | null };
  /** Per sidecar, the error that stopped us fetching it, or null. A fetch that
   *  FAILED must never be reported as "the site has no robots.txt" — that would
   *  claim the crawlers are unrestricted when we simply did not look. */
  sidecarErrors: { robots: string | null; llms: string | null; sitemap: string | null };
  /** Lower-cased homepage response headers (security-header check input). */
  homeHeaders: Record<string, string>;
  /** The home page's address in `pages`, or null when it is not among them
   *  because robots.txt disallows it or it is a login or system address. Absent on reports stored before #2271,
   *  where the first page is the home page. Read it with `homePageOf`. */
  homeUrl?: string | null;
  pages: PageCapture[];
};

export type ChecksResult = {
  /** False when the robots.txt fetch itself failed, so "no AI crawler is
   *  blocked" would be our silence rather than the site's answer. The report
   *  must say "not measured" for crawler access when this is false. */
  crawlerAccessMeasured: boolean;
  crawlerAccess: { blockedAi: string[]; allowedAi: string[]; blockedClassical: string[] };
  jsDependence: {
    /** 0..1 — fraction of rendered words absent from the raw HTML, weighted by
     *  page size (total missing words / total rendered words across every
     *  comparable page) — or null when no page produced a comparable pair.
     *  Never 0 for "nothing measured": a page whose raw fetch was blocked, or
     *  whose rendered text tokenizes to nothing, drops out of the average
     *  rather than forcing it toward a false "perfectly crawlable". */
    avgMissing: number | null;
    perPage: {
      url: string;
      /** 0..1 — this page's own missing fraction (unweighted). */
      missing: number;
      /** Token count wordSet(rendered.text) produced for this page — the
       *  weight avgMissing gives it, and why a "coming soon" stub can't swing
       *  the headline number the way a full page does. */
      renderedWords: number;
    }[];
  };
  schema: { typesFound: string[]; missingExpected: string[]; invalidBlocks: number };
  meta: {
    pageCount: number;
    missingTitle: number;
    missingDescription: number;
    missingCanonical: number;
    missingSocial: number;
    /** Pages where neither the raw nor the rendered fetch produced an extract
     *  — excluded from pageCount and every other meta denominator above, so a
     *  report reading "1 of 2 pages missing a description" doesn't silently
     *  hide the third page that produced nothing at all. */
    pagesWithoutExtract: number;
  };
  headings: { pagesWithoutH1: number; pagesWithLevelSkips: number };
  securityHeaders: { present: string[]; missing: string[] };
  /** False when the sitemap.xml fetch itself failed (crawl.sidecarErrors.sitemap
   *  !== null), so `sitemapPresent: false` would otherwise read as "confirmed
   *  absent" rather than "we never got an answer". The report must say "not
   *  measured" for sitemap presence when this is false, and computeScores must
   *  treat it as neutral rather than penalizing the technical component for a
   *  fetch we could not complete. */
  sitemapMeasured: boolean;
  sitemapPresent: boolean;
  /** Same as sitemapMeasured, for the llms.txt fetch (crawl.sidecarErrors.llms). */
  llmsTxtMeasured: boolean;
  llmsTxtPresent: boolean;
  viewportOk: boolean;
  /** Can a visitor get from where they landed to a way of contacting you?
   *  Optional: reports stored before this was measured lack it, and a reader
   *  must say "not measured" rather than "no path". See journey.ts. */
  journey?: JourneyMap;
  /** Does the site tell the same story on every page? See consistency.ts. */
  consistency?: ConsistencyResult;
};

export type BuyerQuestion = {
  /** Stable key from the fixed set in questions.ts. Absent on reports stored
   *  before the set was fixed, when the model still wrote its own questions. */
  id?: string;
  question: string;
  /** "unknown" is ours, never the model's: it means we did not get an answer
   *  for a question we asked, so the row is shown and excluded from the score.
   *  A missing answer of ours must never be scored as a "no" about them. */
  answered: "yes" | "partial" | "no" | "unknown";
  /** Is there a passage an AI answer could quote verbatim? */
  quotable: boolean;
  page: string | null;
  evidence: string | null;
  /**
   * Set when the model said `no` and the question's key words are on a page
   * we crawled: the verdict was then made `unknown`, because "your site does
   * not answer this" is not ours to say about words the site does use. The
   * report prints "we did not find a direct answer in the N pages we read".
   * Absent on reports stored before the check existed.
   */
  notFound?: { term: string; page: string };
};

export type Fix = {
  title: string;
  why: string;
  impact: "high" | "medium" | "low";
  effort: "low" | "medium" | "high";
  tier: "crawl" | "content" | "technical";
  /** The goal-requirement key this fix would satisfy, when it maps to one —
   *  the handle `reconcileFixes` uses to drop a fix for something we already
   *  measured as present. Null is the normal case: most good fixes (a heavy
   *  image, a broken link, a stale year) answer to no requirement at all.
   *  Absent on reports stored before the model was asked to tag them. */
  addresses?: string | null;
  /** Where the fix came from. "measured": produced by code from a check that
   *  ran on this audit — a finding. "recommendation": written by the model —
   *  judgement, rendered below the findings and labelled as such. Absent on
   *  reports stored before the split, which were all model-written. */
  origin?: "measured" | "recommendation";
};

export type AnalyzeResult = {
  /** The business's proper name, as a searchable proper noun — "Acme Roofing",
   *  not a description of it. Empty string when the site never states one,
   *  which is itself a finding. This is what the visibility probes query and
   *  brand-match against; `business` below is prose and unsearchable. */
  businessName: string;
  /** The model's read of what this company does, for whom, where. */
  business: string;
  entityClarity: { score: number; missing: string[] };
  /** The one action this site is built to produce — the lens goals.ts reads
   *  every requirement through. Optional for reports stored before it existed;
   *  absence means the goal section reads "not measured". */
  primaryGoal?: SiteGoal;
  buyerQuestions: BuyerQuestion[];
  /** Which fixed question set was asked — `${goal}-v${QUESTION_SET_VERSION}`.
   *  Absent on reports stored before the set was fixed. Two audits' Answers
   *  scores are comparable exactly when this matches; see sameQuestionSet. */
  questionSetId?: string;
  /** #676. Whether the buyer questions were chosen by hand or are the goal's
   *  fixed set. Absent on reports stored before the choice existed, which were
   *  all generated. */
  questionsSource?: "chosen" | "generated";
  /** #676. Whether `categoryQueries` are the operator's searches or the ones
   *  the model wrote from the site. The report says which, because "searches we
   *  chose with you" and "searches we chose from your site" are different
   *  claims about how much the number can be trusted. */
  termsSource?: "chosen" | "generated";
  /** Standalone searches for the visibility probes — what a buyer types before
   *  they know this company exists. Distinct from `buyerQuestions`, which are
   *  phrased about this site and are unanswerable on their own; see the schema
   *  comment in analyze.ts for what that cost us. Never mentions the business. */
  categoryQueries: string[];
  fixes: Fix[];
  narrative: { findability: string; readability: string; answers: string };
};

export type ProbeAnswer = {
  engine: string;
  query: string;
  /** "branded" ("who is X", and "X reviews" only with `--reviews`) always echoes the name back even when
   *  an engine knows nothing real, so it cannot be trusted as a discoverability
   *  signal. "category" is a real buyer question — the one the score is built
   *  from. "competitor" is a head-to-head comparison query. */
  kind: "branded" | "category" | "competitor";
  domainCited: boolean;
  brandMentioned: boolean;
  /**
   * Did this answer count toward `visibilityScore`?
   *
   * Recorded here rather than re-derived by the renderer, because the gate is
   * not simply `domainCited || brandMentioned` — a mention only counts when the
   * name is distinctive enough for it to mean anything (see `isDistinctiveName`).
   * The report used to re-derive it with the looser rule and printed "You were
   * named in this answer" above a card contributing zero to the number beside it.
   *
   * Optional because reports persisted before this field existed still render;
   * `render.ts` falls back to the old expression for those, which is what those
   * documents already said.
   */
  countedAsVisible?: boolean;
  citedDomains: string[];
  /** First ~300 chars of the engine's answer — the report's receipt. */
  snippet: string;
  /**
   * The engine's answer in full, for every kind of probe.
   *
   * The accuracy stage reads the BRANDED ones (and only those, by `kind`) to
   * work out which statements about the business its own site actually
   * supports, and a 300-character snippet cuts off mid-sentence — every claim
   * past it would be invisible, and invisible reads the same as absent. Category
   * answers are kept whole too, so a later re-cut of the report does not depend
   * on the snippet: five of seven were cut to 300 characters and could not be
   * recovered.
   *
   * Optional because reports stored before the accuracy stage existed do not
   * have it, and there the stage must report that it could not run rather than
   * report an absence of claims.
   */
  fullAnswer?: string;
  /** True when `snippet` is a truncated prefix of a longer answer — set
   *  right where the truncation happens (probes.ts's SNIPPET_CHARS), so the
   *  renderer never has to re-derive "was this cut short?" from a length
   *  check of its own against a constant it can't see. */
  truncated: boolean;
  /** ISO-8601, set when the answer came back — this stage's whole output is
   *  quotable claims about a live third party, and answer engines' answers
   *  drift, so a disputed line in a report needs a date attached. */
  askedAt: string;
};

export type ProbesResult = {
  answers: ProbeAnswer[];
  /** 0..100 — fraction of CATEGORY answers (real buyer questions) where the
   *  prospect was cited or mentioned. Null — never 0 — when no category query
   *  ran at all, e.g. the analyze stage failed and supplied no buyer questions.
   *  Deliberately excludes branded answers: "who is X" (and "X reviews", when asked) echo the name
   *  back even when the engine knows nothing real, which would put a floor
   *  under the score that has nothing to do with discoverability. */
  visibilityScore: number | null;
  /** Did any branded query produce a real citation of the prospect's own
   *  domain — not merely an echo of the name in prose. Reported separately from
   *  visibilityScore because it answers a different question ("does the engine
   *  know this business exists at all") from the one the score answers ("would
   *  it surface this business to someone who didn't already name it"). */
  brandedRecognized: boolean;
  /**
   * Whether the "<name> reviews" query was asked. It is off by default and runs
   * only with `--reviews`, so a run without it has no branded-recognition line
   * from a reviews answer and its competitor counts cover fewer queries; compare
   * runs only when this matches. Optional: reports stored before it existed do
   * not say, and read as "not recorded".
   */
  reviewsAsked?: boolean;
  competitorsSeen: { domain: string; count: number }[];
  /**
   * Cited domains that carry the prospect's OWN business name — a different
   * company, not a competitor. See `isNamesake` for the rule and the real case
   * that motivated it.
   *
   * A subset of `competitorsSeen`, deliberately not subtracted from it: that
   * field is what stored reports and the renderer already read, and changing
   * what it contains would rewrite documents that have already been sent. The
   * renderer is what separates the two.
   *
   * Optional because this type also describes runs deserialized from
   * `prospect_audits.result_json`, and every report stored before this field
   * existed lacks it. Absent means "not measured", never "no namesake" —
   * `runVisibilityProbes` always sets it, readers must still handle absence.
   */
  namesakes?: { domain: string; count: number }[];
  /** How many CATEGORY probes were sent versus how many came back.
   *
   *  These differ whenever an engine errors: a probe that fails after its retry
   *  is skipped, and before this existed it vanished from the denominator too —
   *  so the score was computed over the survivors. Ask five, have three fail,
   *  and one of the two survivors names you, and the report read "named in 1 of
   *  2 searches" and scored 50 where the truth was 1 of 5. A flakier run scored
   *  HIGHER, nothing recorded that three probes died, and no two runs were
   *  comparable. `attempted` is now the divisor and both numbers are reported so
   *  a degraded run can say so.
   *
   *  Optional because this type also describes runs deserialized from
   *  `prospect_audits.result_json`, and every report stored before this field
   *  existed lacks it. `runVisibilityProbes` always sets it; readers must still
   *  handle its absence rather than assume a stored report has it. */
  categoryProbes?: { attempted: number; answered: number };
  /**
   * The shape of the answer the prospect is absent from — see answer-space.ts.
   *
   * `visibilityScore` cannot carry a report on its own: across the 12 audits
   * stored to date it is 0 for eight of them and takes four distinct values in
   * total, so it cannot rank most prospects against each other at all — and a
   * bare 0 invites the one question we cannot honestly answer, "how do we make
   * it go up?". Two zeros can mean opposite things: a category answered by
   * Stryker, Arthrex and the FDA (no website work reaches that answer — the
   * honest counsel is not to buy AEO) versus one answered by five local
   * practices exactly the prospect's size (plainly reachable, and they simply
   * are not there). This is the evidence that tells those apart.
   *
   * Related to `competitorsSeen` but not a replacement for it: that field
   * predates this one and is what stored reports and the current renderer read,
   * so it stays. What is new here is the denominator — how many distinct
   * sources the engine drew on, how many of them it takes to cover half the
   * citations, and where the prospect's own domain ranks among them.
   *
   * Optional because this type also describes runs deserialized from
   * `prospect_audits.result_json`, and every report stored before this field
   * existed lacks it. `runVisibilityProbes` always sets it; readers must still
   * handle its absence rather than assume a stored report has it.
   */
  answerSpace?: AnswerSpace;
};

export type LighthouseScores = {
  performance: number | null;
  accessibility: number | null;
  bestPractices: number | null;
  seo: number | null;
  summary: string;
  status: AuditResult["status"];
};

export type Scores = {
  findability: number | null;
  readability: number | null;
  answers: number | null;
  aiVisibility: number | null;
};

export type ProspectAuditResult = {
  url: string;
  /** The resolved searchable proper NOUN — "Acme Roofing", not a description
   *  of it (mirrors `AnalyzeResult.businessName`, the value this is usually
   *  copied from). Distinct from `AnalyzeResult.business` (prose, nested
   *  under `analyze.data`) — the two share a root name only because they're
   *  one level apart, not because they hold the same kind of value. Null
   *  when no name was ever resolved (operator override empty, model returned
   *  none) — itself a finding, not an error. Persisted verbatim into the
   *  database's `business` COLUMN (kept as-is; a rename there would need its
   *  own migration for no benefit) — map at that one boundary, not here. */
  businessName: string | null;
  /** Which credential — which INSTRUMENT — produced the model stages: "api"
   *  is the metered Anthropic API (production), "subscription" is the
   *  claude -p path (dev, see claude-code.ts). A Claude Code harness is not
   *  the same instrument as a bare API call, so runs must be distinguishable
   *  after the fact even when probes were skipped and no engine name was
   *  recorded. Absent on rows persisted before 2026-08-31 — unknown, not
   *  "api". */
  llmAuth: "api" | "subscription";
  generatedAt: string;
  scores: Scores;
  /** The crawl is the one fatal stage (see pipeline.ts): a crawl failure
   *  throws before a ProspectAuditResult is ever built, so the `ok:false`
   *  branch of StageResult can never appear here. Narrowed to the success
   *  shape only, so consumers never handle the impossible branch. */
  crawl: { ok: true; data: CrawlResult };
  checks: StageResult<ChecksResult>;
  lighthouse: StageResult<LighthouseScores>;
  analyze: StageResult<AnalyzeResult>;
  probes: StageResult<ProbesResult>;
  /** Broken links, broken images and image weight. Its own stage rather than
   *  part of `checks` because it is the only site check that makes requests —
   *  `runChecks` is pure and synchronous over the crawl, and it is worth
   *  keeping it that way. Optional for reports stored before it existed. */
  assets?: StageResult<AssetCheck>;
  /** The things a stranger checks first — whether the address works typed the
   *  ordinary ways, what a missing page does, and the handful of basics the
   *  crawl already has the evidence for. See basics.ts. Optional for reports
   *  stored before it existed. */
  basics?: StageResult<BasicsCheck>;
  /** Can a visitor do the one thing this site needs them to do? Read against a
   *  single named goal rather than a generic template — see goals.ts. Optional
   *  for reports stored before it existed. */
  goalFit?: StageResult<GoalFit>;
  /**
   * What they are running — platform, theme, plugins, host, forms, analytics.
   *
   * NOT a check and never part of any denominator: nothing in it passes or
   * fails. It opens the report because naming a reader's own stack back to them
   * answers "do these people know what they are talking about" before the first
   * finding. Optional for reports stored before the stage existed.
   */
  stack?: StageResult<StackReadout>;
  /**
   * The Tier 0 battery — the things a careful person would check with a
   * browser and ten minutes, every one of them a pure function of the crawl.
   *
   * Four states per check, and only `pass`/`fail` count toward the denominator:
   * a site with no schema has not failed the schema checks, and printing
   * "34 of 40" where six were never applicable would be a number inflated on
   * our own behalf. Optional for reports stored before the stage existed.
   */
  siteChecks?: StageResult<SiteCheck[]>;
  /**
   * The axe rule set, run against the rendered DOM.
   *
   * Named rules with named fixes, where the Lighthouse accessibility score is
   * one opaque number over a subset of the same rules. Optional for reports
   * stored before it existed — and absence means the rules did not run, never
   * that nothing was found.
   */
  accessibility?: StageResult<AccessibilityResult>;
  /**
   * What the DOMAIN says — SPF, DMARC, mail servers, registration expiry.
   *
   * None of it touches their web server, and none of it is visible from any
   * amount of reading their HTML. Optional for reports stored before it
   * existed.
   */
  dns?: StageResult<DnsFindings>;
  /**
   * What the server SERVED, as opposed to what the markup declared — the icon,
   * the share image, the sitemap's own URLs, and how many hops a link takes.
   *
   * The only part of the check battery that costs the prospect requests, which
   * is why it is capped, paced, and reports the count it made. Optional for
   * reports stored before it existed.
   */
  http?: StageResult<HttpFindings>;
  /** When an engine describes this business, where is it getting that from —
   *  each statement sorted by SOURCE, never by truth. See accuracy.ts. Optional
   *  for reports stored before the stage was wired in. */
  accuracy?: StageResult<AccuracyResult>;
  /** Bookkeeping, not findings: how long each stage took and what the model
   *  stages reported. Optional so stored rows from before it existed still
   *  type-check. No report renders it. See run-record.ts. */
  run?: RunRecord;
};
