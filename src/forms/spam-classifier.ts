import type { FormType } from "./types.js";
import type { TurnstileOutcome } from "./turnstile.js";
import { VENDORED_DISPOSABLE_DOMAINS } from "./disposable-domains.snapshot.js";

/**
 * A submission at or above this score is classified auto-spam by ingest.
 *
 * Lowered 100 → 60 (2026-07-15): live data showed the classifier auto-bucketed
 * essentially nothing while ~1-in-4 delivered messages were spam. The dominant
 * bypass — human-plausible Latin-script cold outreach (SEO / virtual-assistant
 * pitches) with 0-1 links — sums only 25-55 from content signals. 60 lets the
 * high-precision multi-word keyword phrases + the gibberish/bare-domain signals
 * below actually bite. No single signal buckets alone (each needs corroboration),
 * with deliberate exceptions: lorem-ipsum filler (+60) is machine-generated content
 * with zero genuine use, and the blocked-domain, va-template and bot-rsvp signals
 * are defined as SPAM_THRESHOLD. `spam_auto` is recoverable, so a false positive is a nuisance
 * the operator can undo, not a lost lead.
 *
 * Lowered 60 → 50 (2026-11-03, forms spam review, recommendation 2): three spam
 * notifications reached clients at `links:1,keywords:1` (55). No real lead in the
 * stored record scored above 39, and three scored 20 to 39, so 40 is ruled out.
 * Two signals that sat at exactly 50 were trimmed so neither buckets alone: two
 * links now sum 45 and a forged Turnstile token scores 45 (the operator's answer,
 * workspace `decisions/2026-11-03-2036-spam-threshold-50-two-link-invariant.md`).
 * Non-Latin text went from 25 to 20, so with one link it sums 45, not 50.
 */
export const SPAM_THRESHOLD = 50;

export type SpamVerdict = { score: number; reasons: string[] };

/**
 * Maintained SELLER-VOICE spam-keyword list (case-insensitive substring match on
 * hyphen-normalized text — see countKeywordHits). Tunable from the `spam_score` /
 * `spam_reason` data the pipeline records. Keep entries specific enough to avoid
 * false positives: where a term is also legitimate business vocabulary (casino
 * resorts, weight-loss studios, transport escorts, payday lenders), list only the
 * clearly-promotional phrasing, never the bare term.
 *
 * SEO/marketing-topic policy (operator decision 2026-07-15): the fleet's sites are
 * niche and specific — they rank top for their own names — and clients who want
 * SEO/marketing help ask the agency DIRECTLY, so SEO-topic content arriving through
 * a public contact form is near-always solicitation. SEO-topic phrases therefore
 * live HERE at full weight (an SEO-help ask through the form is deliberately
 * filtered; `spam_auto` is recoverable and the operator prefers hand-delivering the
 * rare real one over receiving the flood). Each entry is +30, so TWO seller phrases
 * bucket; no single phrase can (apart from lorem-ipsum, blocked-domain, va-template and bot-rsvp,
 * no single signal scores above 45).
 *
 * Accepted (the operator, 2026-12-26, #1915): a few entries a customer could also write
 * ("free shipping", "would you be open") bucket with a single link. None of the 755
 * messages stored on 2026-11-03 was a real one like that, and a held one is recoverable.
 *
 * NOTE: entries must not be substrings of each other ("page one" + "page one of
 * google" would double-count one occurrence) and must be written hyphen-free (the
 * matcher folds `-–—` to spaces, so "link-building" in a message matches
 * "link building" here).
 */
export const SPAM_KEYWORDS: readonly string[] = [
  "viagra",
  "cialis",
  "online casino",
  "casino bonus",
  "porn",
  "payday loans online",
  "buy crypto",
  "crypto wallet",
  "bitcoin investment",
  "cheap seo",
  "forex signals",
  "escort girls",
  "replica watches",
  "weight loss pills",
  // Cold-outreach / SEO-pitch vertical (2026-07-15, expanded from the live miss
  // corpus the same day). Multi-word and solicitation-shaped: a real lead describing
  // their OWN site/needs occasionally grazes one of these, but never two.
  "guest post",
  "guest article",
  "article for your website",
  "link building",
  "backlinks",
  "page one", // "You're not on page one. Your competitors are." (covers "page one of google" too)
  "first page", // covers "first page of google"
  "1st page", // "The Wiki links show up on the 1st page of Google 97% of the time"
  "google ranking",
  "rank higher",
  "drive traffic",
  "increase your traffic",
  "top of search results",
  "people already searching",
  "seo problem",
  "seo process", // "no long SEO process, no delay"
  "leads and sales",
  "position your brand",
  "above competitors",
  "businesses like yours",
  "no obligation",
  "would you be interested",
  "would you be open",
  "tried emailing you", // the "I tried emailing you, but it seems it didn't go through" opener
  // Virtual-assistant flood (MAVIS et al. — rotating sender names/domains with
  // reworded bodies, so the exact-duplicate velocity signal can't see it; these are
  // the template's invariants).
  "virtual assistant",
  "virtual intelligent system", // "MAVIS (My Advanced Virtual Intelligent System)" — in every copy
  "mavis",
  "overtake and handle",
  "custom built ai", // matches "custom-built AI" via hyphen folding
  // Wikipedia-page-creation vertical.
  "wikipedia page",
  "wiki links",
  // Product-blast ad copy (the dog-harness family).
  "get yours today",
  "free shipping",
];

/**
 * BUYER-COMPATIBLE outreach phrases: common in cold pitches but also plausible in a
 * genuine prospect's own words ("do you offer a free consultation?", "we need it
 * within 24 hours"). Alone they score a weak +10 (capped at 2 hits / +20), never enough
 * to bucket. They can still top another signal up to the threshold: one with a
 * disposable sender (55) or link markup (50), both with a content family (50); each
 * is pinned by a test (#1915). When at least one seller-voice phrase is present the
 * message is demonstrably a pitch, and these PROMOTE to full keyword weight as
 * corroboration.
 */
export const BUYER_KEYWORDS: readonly string[] = ["within 24 hours", "free consultation"];

/**
 * Sender domains where EVERY submission the fleet has ever received was spam.
 *
 * A second, stricter tier than DISPOSABLE_EMAIL_DOMAINS. The disposable list says
 * "a throwaway provider — be suspicious", so it scores a corroborating +45 and
 * cannot bucket alone. This list says "we have looked at the traffic from this
 * domain and there is no legitimate traffic", so it buckets on its own.
 *
 * Why the weaker tier was not enough (the case that created this list): 17
 * submissions arrived from `jmailservice.com` between 2026-06-17 and 2026-08-25
 * across FOUR unrelated client sites, none legitimate — and 10 of them were
 * emailed to the operator. They dodged every existing signal in turn:
 *
 * - the content scorer, because the bodies vary and most sum under 60 (the last
 *   two scored 30 and 0);
 * - the cross-site `repeat-sender` signal, because the sender rotates a plausible
 *   `firstname.lastname@` local part — 11 distinct addresses across 17 sends, so
 *   the email-exact lookup almost never saw a repeat;
 * - and the disposable list's +45, which even if the domain were listed there
 *   would have bucketed only the 5 sends that already carried a corroborating
 *   signal, and none of the ones that reached the inbox.
 *
 * The rotation is the point: the identity changes every time, the DOMAIN does not.
 *
 * ENTRY BAR — this list is deliberately hard to add to, because it is the only
 * signal with no corroboration requirement:
 *
 * 1. Query the live traffic for the domain and read EVERY row. Not a sample.
 * 2. Every one must be spam. One genuine lead disqualifies the domain — put it on
 *    the disposable list instead, where it needs corroboration.
 * 3. Never list a shared mailbox provider (gmail.com, outlook.com, a webmail host,
 *    an ISP domain). Those carry real leads by definition, and a single entry here
 *    would silently bucket every genuine lead using it.
 *
 * Matching is by registrable domain OR any subdomain of it, so a move to
 * `mail.<domain>` does not reopen the hole. Entries must be bare lowercase
 * domains; `spam-classifier.test.ts` enforces the shape and that no domain
 * appears on both lists.
 */
export const BLOCKED_EMAIL_DOMAINS: readonly string[] = [
  // 17/17 spam, 2026-06-17 → 2026-08-25, across four unrelated sites: MSOT (5),
  // Reddoor's own site (5), Vineyard Custom Homes (4), Espada (3). Rotating
  // `firstname.lastname@` sender identities — 11 addresses over those 17 sends.
  "jmailservice.com",

  // The MAVIS virtual-assistant flood, whose body invariants already sit in
  // SPAM_KEYWORDS ("mavis", "virtual intelligent system", "tried emailing you").
  // Seven sender domains, 35 submissions, 2026-06-17 → 2026-08-25, every one a VA
  // pitch and 12 of them emailed to the operator. Each domain rotates first-name
  // identities across unrelated client sites exactly as jmailservice.com does, so
  // the email-exact repeat-sender signal cannot see the pattern. Counts are
  // sends/addresses at the time of listing.
  "trustedvirtualteam.com", // 9 / 5
  "toptalentvas.com", // 7 / 4
  "virtualhandsupport.com", // 5 / 4
  "vas4hire.com", // 4 / 2
  "vettedvas.com", // 4 / 3
  "thevirtualassistanthub.net", // 3 / 2
  "yourvachoice.com", // 3 / 1

  // The 2026-10-08 spam pass, each domain's every live row read (SELECT-only):
  //
  // - vasdirect.com: added at the operator's ask. 6/6 VA-flood pitches,
  //   2026-08-19 → 2026-10-08, Espada (3), ERP Industrials (2), Reddoor (1), five
  //   rotating first-name addresses. The 10-08 copy reached the inbox as `new`.
  // - virtualeaseservice.com: 7/7 the same VA template, 2026-08-20 → 2026-09-23,
  //   ERP Industrials (4), Espada (2), Reddoor (1), four addresses.
  // - parallelaid.com: 3/3 MAVIS pitches, 2026-06-20 → 2026-08-08, ERP Industrials
  //   (2), Beachfront Dentistry (1), three addresses. The 08-08 copy is still `new`.
  // - erpfunds.com: 3/3 product blasts (dog harness, backpacks, posture corrector),
  //   2026-09-06 → 2026-09-20, all to ERP Industrials from sales@. Same-site, so
  //   repeat-sender cannot see it, and the 09-12 copy reached the inbox at 55.
  "vasdirect.com",
  "virtualeaseservice.com",
  "parallelaid.com",
  "erpfunds.com",

  // DELIBERATELY NOT LISTED, checked 2026-08-26 — both would pass a naive
  // "100% of its submissions are spam" query, which is why rule 1 says read the
  // rows rather than trust the ratio:
  //
  // - lemos.com — 10/10 "spam", and all ten are the OPERATOR's own landing-page
  //   test submissions from tucker@lemos.com. Blocking it would bucket his own
  //   testing.
  // - melottogroup.com — 3/3 genuine cold outreach, but one fixed address with no
  //   rotation, which repeat-sender already catches. Nothing to add.
];

/**
 * Maintained disposable / throwaway email domains. The hand-kept list here is
 * joined by VENDORED_DISPOSABLE_DOMAINS, a pinned snapshot of the public CC0
 * disposable-email-domains list (refresh it with
 * scripts/refresh-disposable-domains.mts). Both feed the same corroborated +45.
 */
export const DISPOSABLE_EMAIL_DOMAINS: readonly string[] = [
  "mailinator.com",
  "guerrillamail.com",
  "10minutemail.com",
  "tempmail.com",
  "trashmail.com",
  "yopmail.com",
  "sharklasers.com",
  "getnada.com",
  "throwawaymail.com",
  "maildrop.cc",
];

// A URL candidate ends at whitespace, `,` or `;` so comma/semicolon-glued
// URLs ("a.com,b.com") count individually instead of matching as one.
const URL_RE = /https?:\/\/[^\s,;]+|www\.[^\s,;]+/gi;
const LINK_MARKUP_RE = /<a\s[^>]*href|\[url[=\]]/i;
const ONLY_URL_RE = /^(https?:\/\/\S+|www\.\S+)$/i;

/** Count of bare http(s)/www URLs in a string. */
function countUrls(text: string): number {
  return (text.match(URL_RE) ?? []).length;
}

/** A line break that starts something new: a blank line, or a next line that does
 *  not begin with a lowercase letter (a list marker, a number, a capital). A wrapped
 *  sentence goes on in lowercase. Kept as a break so no phrase matches across it:
 *  "- a landing page\n- one contact form" is two list items and not "page one"
 *  (#2466 review, where a genuine enquiry with a link scored 55). The cost is a
 *  template that wraps just before a capital, which goes unmatched as it always did. */
const NEW_LINE_RE = /\r?\n(?=[^\S\n]*(?:\n|[^\s\p{Ll}]))/gu;

/** A run of dashes and the space around it, read once spaces are folded. Only a lone dash inside a word is part of
 *  the word ("link-building"). Any other is punctuation: "our landing page - one that
 *  converts", "page- one" and "page--one" are not "page one" (#2466 review). */
const DASH_RUN_RE = / ?[-–—][-–— ]*/g;

/** `text` as the phrase lists spell it: lowercase, with every dash inside a word and
 *  every run of whitespace folded to one space. "link-building" was a live keyword dodge, and a
 *  pasted template wraps, so a line break or a double space inside a phrase hid it
 *  (#1914). `|` marks a break no phrase crosses; no listed phrase holds one. */
function foldForPhrases(text: string): string {
  return text
    .replace(NEW_LINE_RE, "|")
    .replace(/\s+/g, " ")
    .replace(DASH_RUN_RE, (run) => (run.length === 1 ? " " : "|"))
    .toLowerCase();
}

/** How many of `keywords` appear in `text` (each counted once), see foldForPhrases. */
function countKeywordHits(text: string, keywords: readonly string[]): number {
  const lower = foldForPhrases(text);
  return keywords.filter((kw) => lower.includes(kw)).length;
}

/** Like countKeywordHits, but each phrase must start and end on a word boundary, so
 *  "ever considered selling" does not match inside "never considered selling". Used
 *  for CONTENT_FAMILIES only (phrases are plain words, no regex metacharacters). */
function countPhraseHits(text: string, phrases: readonly string[]): number {
  const lower = foldForPhrases(text);
  return phrases.filter((p) => {
    const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`).test(lower);
  }).length;
}

/**
 * Weight of a corroborating content family: enough to bucket together with one other
 * signal (a link +25, a seller keyword +30, a bare domain +20), never alone. Kept
 * below SPAM_THRESHOLD so a family on its own is delivered (test-pinned).
 */
const CORROBORATING_FAMILY_WEIGHT = 30;

/**
 * Content families found in the 2026-11-03 forms spam review: polite prose with no
 * link, every one scoring 0, mostly on ERP Industrials and Espada. Each family adds
 * CORROBORATING_FAMILY_WEIGHT once, however many of its phrases appear.
 *
 * Corroborating only, by the operator's call (2026-11-03): Espada (industrial) and
 * Vineyard (builder) can receive genuine bid invitations, so a family never buckets
 * alone. It does bucket with one more signal, a link included (the brief: "enough
 * together with a link or a free-mail sender"): a genuine RFQ that points at an
 * attachment and links its documents scores 55 and goes to `spam_auto`. That is the trade the operator
 * chose. There is no free-mail signal (shared mailbox providers are deliberately
 * never scored), so the free-mail half of that sentence does not apply: a family from
 * a gmail sender with nothing else scores 30 and is delivered. The
 * classifier has no per-site weighting, so the same weight applies on every site,
 * including ERP, which gets no product RFQs and could have taken full weight.
 *
 * Phrases are the templates' invariants, lowercase and hyphen-free like
 * SPAM_KEYWORDS, and specific enough that a buyer describing their own project
 * ("could you provide an estimate", "scope of work", "lead time") matches none.
 * The bid-lure phrases point at documents the form cannot carry, so a genuine RFQ that
 * says the same and carries a link buckets at 55: that is the accepted loss above.
 * Everything a genuine lead or a reply to one also writes was left out: "interested
 * in procuring", "interest in purchasing your products", "arrange for a sales
 * representative", "appreciate a quotation", "seeking a qualified company" (review
 * round 1), "proposed unit price", "invite your team to submit" (round 2), and, in
 * round 4, "invitation to bid" and a bare "attached rfq" (a subcontractor replying
 * "thanks for the invitation to bid / the attached RFQ") and "invite your team to
 * submit a quote" (a homeowner asking a builder for a quote). Phrases match on word
 * boundaries. The broker phrases
 * are second-person and anchored to selling a business, so neither a collector asking
 * a gallery "are you interested in selling", a broker with "buyers actively looking"
 * for land, nor an owner who has "considered selling the business", nor one reporting
 * that someone asked "if I'd ever considered selling the business" matches (rounds 2
 * to 5).
 */
export const CONTENT_FAMILIES: Readonly<Record<string, readonly string[]>> = {
  // Fake RFQ / procurement lures: a project or purchase that needs a quote, with the
  // documents "attached" or "available for review" somewhere else (the form takes no
  // attachments).
  "bid-lure": ["review the attached rfq", "specifications are available for your review"],
  // "I have buyers for your business" broker template.
  "broker-template": [
    "buyers interested in purchasing businesses",
    "have you ever considered selling the business",
    "considered selling your business",
    "if selling has crossed your mind",
  ],
};

/**
 * The virtual-assistant flood's second template (2026-09-24 onward): "a trained VA who
 * runs/operates our custom AI system". 12 live copies across seven sender domains; two
 * reached the inbox with score 0 (vaelitecrew.com 10-06, vasdirect.com 10-08). 9 of the
 * 12 carry both phrases; the other 3 come from blocked domains.
 *
 * Deliberately NOT in SPAM_KEYWORDS: as seller keywords either phrase promoted a buyer
 * phrase to full weight, so a genuine "we have a trained VA who handles our scheduling …
 * do you offer a free consultation?" scored 60 (review round 2, 2026-10-08). Scored only
 * when BOTH appear, the template buckets and a lead describing its own VA or AI system
 * scores nothing (Operator decisions 99).
 */
const VA_TEMPLATE_PHRASES: readonly string[] = ["trained va who", "our custom ai system"];

/** Distinct lorem-ipsum vocabulary stems. Form-tester bots submit truncated filler
 *  ("Velit ullam reprehen", "Dolore harum volupta") — too short for the velocity
 *  signal and invisible to gibberish (they're real Latin words). Two DISTINCT stems
 *  are required so a lone romance-language cognate (voluptuous, tempora) can never
 *  fire; no human writes two lorem-ipsum words in a genuine inquiry. */
const LOREM_STEMS: readonly RegExp[] = [
  /\blorem\b/i,
  /\bipsum\b/i,
  /\bvelit\b/i,
  /\bullam/i,
  /\bharum\b/i,
  /\breprehen/i,
  /\bvolupt/i,
  /\bnostrud\b/i,
  /\badipisc/i,
  /\beiusmod\b/i,
  /\bincididunt\b/i,
  /\bconsectetur\b/i,
  /\baliqua\b/i,
];

function countLoremStems(text: string): number {
  return LOREM_STEMS.filter((re) => re.test(text)).length;
}

/** Fraction of letters that are outside the Latin script (0..1). */
function nonLatinRatio(text: string): number {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length === 0) return 0;
  const nonLatin = letters.filter((ch) => !/\p{Script=Latin}/u.test(ch)).length;
  return nonLatin / letters.length;
}

/** Domain part of an email, lowercased; "" when unparseable. */
function emailDomain(email: string): string {
  const at = email.lastIndexOf("@");
  return at === -1
    ? ""
    : email
        .slice(at + 1)
        .trim()
        .toLowerCase();
}

/**
 * True when `domain` is a blocked sender domain or any subdomain of one.
 *
 * Suffix-matched on a label boundary, so `mail.jmailservice.com` is blocked while
 * `notjmailservice.com` (an unrelated registration that merely ends in the same
 * letters) is not. `domain` is already lowercased by emailDomain().
 */
function isBlockedDomain(domain: string): boolean {
  if (domain === "") return false;
  return BLOCKED_EMAIL_DOMAINS.some((b) => domain === b || domain.endsWith(`.${b}`));
}

/** len > 20 and > 70% of its letters uppercase. */
function isAllCaps(text: string): boolean {
  if (text.length <= 20) return false;
  const letters = text.match(/[a-zA-Z]/g) ?? [];
  if (letters.length === 0) return false;
  const upper = letters.filter((c) => c >= "A" && c <= "Z").length;
  return upper / letters.length > 0.7;
}

/**
 * True when `text` has a token of >= `minLen` ASCII letters that looks like random
 * keyboard mash, via EITHER of two discriminators (measured 2026-07-15 against
 * /usr/share/dict/words + the live mash corpus — each alone misses live samples the
 * other catches, and together they flag ZERO dictionary words or common brand names):
 *
 * 1. A run of >= 7 consecutive non-vowels, with `y` counted as a VOWEL
 *    (`OsDMQohNGefhfCqqQCwr` has a 10-run, `zddDVjhArCJ` a 7-run). The original
 *    >=5-with-y-as-consonant rule fired on ordinary English — every psych* word
 *    >= 10 letters (p-s-y-c-h is itself a 5-run), "worthwhile", "nightclubs",
 *    3,138 dictionary words in all — i.e. gibberish(+35) + one pasted link(+25)
 *    silently bucketed whole genuine-lead verticals (a psychology practice!).
 * 2. >= 3 interior lower→upper case flips (`IjIiJuhkojCYrNDFTXe`, `XiwkUDgrboTgMSVX`
 *    — live samples whose longest y-as-vowel run is only 6). Real CamelCase tokens
 *    (JavaScript, SquareSpace, MailChimp) have at most 1-2 humps.
 *
 * LATIN a-z ONLY: a native-script name (王小明, Владимир) has no a-z letters here and
 * is never flagged — that is the non-latin signal's job, deliberately de-weighted so
 * a real foreign name isn't spam.
 */
function hasGibberishToken(text: string, minLen: number): boolean {
  for (const run of text.match(/[A-Za-z]+/g) ?? []) {
    if (run.length < minLen) continue;
    // A DNA or RNA sequence (a primer quoted to a genomics site) is all A/C/G/T/U (N is
    // the "any base" code; the rest of the IUPAC set is all consonants, so it stays
    // out, or real mash would be exempt) and
    // is not keyboard mash. Scored as gibberish (+35) it bucketed a real inquiry with
    // one link even at 60, and at 50 with a bare domain too (review round 2,
    // 2026-11-03).
    if (/^[ACGTUNacgtun]+$/.test(run)) continue;
    if (/[^aeiouyAEIOUY]{7,}/.test(run)) return true;
    let flips = 0;
    for (let i = 1; i < run.length; i++) {
      const prev = run[i - 1]!;
      const cur = run[i]!;
      if (prev >= "a" && prev <= "z" && cur >= "A" && cur <= "Z") flips++;
    }
    if (flips >= 3) return true;
  }
  return false;
}

/**
 * Consonant pairs that English, and the common non-English names the fleet's guests
 * carry, actually use. `y` counts as a vowel. A pair of consonants outside this set is
 * an "odd pair". Deliberately absent: `pm`, which one of the seven bot names depends on.
 */
const NAME_CONSONANT_PAIRS: ReadonlySet<string> = new Set(
  (
    "bb bh bl br cc ch ck cl cr ct cz dd dg dl dm dr dw dz ff fl fr gd gg gh gl gn gr gw " +
    "hb hd hj hk hl hm hn hr hs ht kh kj kn ks kw lb lc ld lf lg lk ll lm ln lp ls lt lv " +
    "mb mm mn mp mr ms nc nd nf ng nh nj nk nl nm nn nq nr ns nt nv nz pf ph pl pp pr ps " +
    "pt rb rc rd rf rg rk rl rm rn rp rr rs rt rv rz sc sh sj sk sl sm sn sp ss st sv sw " +
    "sz th tj tl tr ts tt tw tz vl wd wk wl wn wr ws wt xt zh zz"
  ).split(" "),
);

/**
 * True when `name` is ONE all-letter token with at least one odd consonant pair, or that
 * ends on a `q`. The seven bot RSVPs of 2026-10-07 → 10-25 all pass; no
 * single-token name among the 190 stored Sonder RSVPs does. It is weak alone by design:
 * plenty of real names trip it (Farooq, Niamh, Krzysztof, Tadhg), which is
 * why `bot-rsvp` requires it together with the other two conditions.
 */
function isRandomSingleTokenName(name: string): boolean {
  const t = name.trim().toLowerCase();
  if (!/^[a-z]+$/.test(t)) return false;
  const vowel = (c: string) => "aeiouy".includes(c);
  for (let i = 1; i < t.length; i++) {
    const a = t[i - 1]!;
    const b = t[i]!;
    if (!vowel(a) && !vowel(b) && !NAME_CONSONANT_PAIRS.has(a + b)) return true;
  }
  return t.endsWith("q");
}

/** Gmail and googlemail ignore dots in the local part, so a bot can mint endless
 *  "different" addresses for one inbox by sprinkling them. Dots inside a `+tag` are not
 *  that trick, so they do not count (#1916). */
function gmailLocalDots(email: string): number {
  const at = email.lastIndexOf("@");
  if (at === -1) return 0;
  const domain = email
    .slice(at + 1)
    .trim()
    .toLowerCase();
  if (domain !== "gmail.com" && domain !== "googlemail.com") return 0;
  const [mailbox = ""] = email.slice(0, at).split("+");
  return (mailbox.match(/\./g) ?? []).length;
}

/** The RSVP's `guests` field as a whole number, or 0 when it is missing or not one. */
function guestCount(extraFields: Record<string, unknown>): number {
  const raw = extraFields?.guests;
  const s = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim() : "";
  return /^\d+$/.test(s) ? Number(s) : 0;
}

// A domain-like token with a known TLD but NO scheme/`www` (those are already caught by
// URL_RE). The leading `(?<![@\w.])` excludes an email's domain (`a@foo.com`), a
// sub-label continuation, and file-ish `name.ext` runs. Curated TLD set keeps it from
// firing on `node.js` / `index.html`. Used only when no real URL was found.
const BARE_DOMAIN_RE =
  /(?<![@\w.])[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.(?:com|net|org|io|co|biz|info|online|site|shop|store|xyz|agency|digital|marketing|dev|app)\b/i;

/**
 * Pure content spam scorer. Folds message/name/email content signals plus the
 * Turnstile verdict into a numeric score with human-readable reason strings.
 * Never throws; `formType` is accepted for future per-type tuning.
 */
export function classifySpam(input: {
  name: string;
  email: string;
  message?: string;
  formType: FormType;
  extraFields: Record<string, unknown>;
  turnstile: TurnstileOutcome;
}): SpamVerdict {
  const name = input.name ?? "";
  const email = input.email ?? "";
  const message = input.message ?? "";
  const reasons: string[] = [];
  let score = 0;

  // Site-specific free-text fields (e.g. extra.comments) carry the same spam
  // signals as message — fold every STRING extraFields value into the scanned
  // body so a site with a custom "comments"/"details" field isn't a blind spot.
  // Non-string values (numbers, booleans, nested objects) are ignored.
  //
  // On a row ingest stored as site-composed (`composedMessage: true`, which only
  // ingest sets — see ingest.ts `storedExtraFields`), `visitorText` repeats part
  // of the message, so it is left out: folding it in counted a pasted URL twice
  // (a genuine reddoor applicant went from links:1, 25, to links:2, 50, and to 60
  // with one buyer keyword on `submissions rescore`). Everywhere else a
  // `visitorText` key is just another free-text field and is scored.
  const fields = input.extraFields ?? {};
  const skipVisitorText = fields.composedMessage === true;
  const extraText = Object.entries(fields)
    .filter(([k]) => !(skipVisitorText && k === "visitorText"))
    .map(([, v]) => v)
    .filter((v): v is string => typeof v === "string")
    .join(" ");
  const body = extraText ? `${message} ${extraText}` : message;

  // 45: post-#400 a "fail" is a FORGED token (invalid-input-response), near-certainly a
  // bot — but kept below the threshold (50) so a forged token alone still needs one
  // corroborating content signal before auto-bucketing (fail-open caution). A benign
  // human never reaches here: expired/duplicate tokens are "unverifiable", not "fail".
  if (input.turnstile === "fail") {
    score += 45;
    reasons.push("turnstile-fail");
  }

  const urls = countUrls(body);
  if (urls > 0) {
    // The first link is +25 and the second +20, capped at two (max +45), so a genuine
    // lead pasting two links (site + portfolio) stays under the threshold (50) on URLs
    // alone; a third adds nothing. One link plus one seller keyword (55) buckets.
    score += urls === 1 ? 25 : 45;
    reasons.push(`links:${urls}`);
  } else if (BARE_DOMAIN_RE.test(body)) {
    // No real http/www URL, but a bare "brand.com" is pasted — the exact dodge spammers
    // use to slip past URL_RE. +20, needs corroboration to bucket.
    score += 20;
    reasons.push("bare-domain");
  }

  if (LINK_MARKUP_RE.test(body)) {
    score += 40;
    reasons.push("link-markup");
  }

  // Two-tier keywords. Seller-voice phrases are unambiguous pitch language: +30
  // each (capped at 3 hits / +90) — TWO seller phrases bucket outright, per the
  // operator's 2026-07-15 steer (see the SPAM_KEYWORDS docstring): genuine leads on
  // this fleet write zero solicitor phrases, and SEO/marketing-help asks through
  // the public form are deliberately filtered. A seller hit also PROMOTES any
  // buyer-compatible phrases in the same message to full weight — a pitch that says
  // "would you be interested" AND "within 24 hours" is corroborating itself.
  // WITHOUT a seller-voice phrase, buyer-compatible hits alone score a weak +10
  // capped at +20, never enough on their own; they can still top up another signal
  // (a disposable sender 45 + 10, a content family 30 + 20) to the threshold.
  const seller = countKeywordHits(body, SPAM_KEYWORDS);
  const buyer = countKeywordHits(body, BUYER_KEYWORDS);
  if (seller > 0) {
    const hits = seller + buyer;
    score += Math.min(hits, 3) * 30;
    reasons.push(`keywords:${hits}`);
  } else if (buyer > 0) {
    score += Math.min(buyer, 2) * 10;
    reasons.push(`keywords-buyer:${buyer}`);
  }

  // Lorem-ipsum form-tester bots: >=2 distinct filler stems is machine-generated
  // content with zero genuine use, so it may bucket alone (+60), as blocked-domain and
  // va-template do — the bodies are too short for the velocity signal and are real
  // Latin words, invisible to the gibberish detector.
  if (countLoremStems(body) >= 2) {
    score += 60;
    reasons.push("lorem-ipsum");
  }

  if (countKeywordHits(body, VA_TEMPLATE_PHRASES) === VA_TEMPLATE_PHRASES.length) {
    score += SPAM_THRESHOLD;
    reasons.push("va-template");
  }

  for (const [family, phrases] of Object.entries(CONTENT_FAMILIES)) {
    if (countPhraseHits(body, phrases) > 0) {
      score += CORROBORATING_FAMILY_WEIGHT;
      reasons.push(family);
    }
  }

  // Body only — a native-script NAME (王小明, Владимир) is not a spam signal.
  // 20: non-Latin alone must need corroboration from other signals before it can
  // reach SPAM_THRESHOLD, and an international lead pasting its one site link (20 +
  // 25 = 45) must stay deliverable at the threshold of 50 (2026-07-06 MEDIUM-4; cut
  // from 25 with the 2026-11-03 threshold change, review round 1).
  if (nonLatinRatio(body) > 0.3) {
    score += 20;
    reasons.push("non-latin");
  }

  // Random keyboard-mash tokens (form-filler bots): body is the strong tell (+35); the
  // NAME corroborates only under a stricter rule (single token, >=12 chars). A real
  // consonant-heavy surname (Krzysztofowicz — max 3-run with y as vowel) no longer trips
  // at all under the 7-run rule. A bot with both name and body mashed sums 70 and is caught.
  if (hasGibberishToken(body, 10)) {
    score += 35;
    reasons.push("gibberish-body");
  }
  if (!name.trim().includes(" ") && hasGibberishToken(name, 12)) {
    score += 35;
    reasons.push("gibberish-name");
  }

  const domain = emailDomain(email);

  // A domain proven to send only spam buckets ALONE. Scored as SPAM_THRESHOLD
  // rather than a literal so the property survives a future threshold change:
  // this signal is defined as "enough on its own", not as "worth 60 points".
  // See the BLOCKED_EMAIL_DOMAINS docstring for the (deliberately high) bar an
  // entry has to clear.
  if (isBlockedDomain(domain)) {
    score += SPAM_THRESHOLD;
    reasons.push("blocked-domain");
  }

  if (DISPOSABLE_EMAIL_DOMAINS.includes(domain) || VENDORED_DISPOSABLE_DOMAINS.has(domain)) {
    score += 45;
    reasons.push("disposable-email");
  }

  if (countUrls(name) > 0) {
    score += 45;
    reasons.push("url-in-name");
  }

  const trimmedMsg = body.trim();
  const degenerate =
    (trimmedMsg.length > 0 && trimmedMsg === name.trim()) || ONLY_URL_RE.test(trimmedMsg);
  if (degenerate) {
    score += 40;
    reasons.push("degenerate");
  }

  if (isAllCaps(body)) {
    score += 15;
    reasons.push("all-caps");
  }

  // Bot RSVPs (Sonder, 2026-10-07 → 10-25): seven RSVPs, each a one-word random name,
  // a gmail address with 3 to 8 dots in its local part, and 13 to 161 guests. All
  // scored 0 and were emailed. Any one of the three is weak alone (a real guest can
  // have an unusual name, a dotted address or a big party), so this buckets only
  // when ALL THREE hold, and then alone (reddoor-workspace
  // reports/2026-11-03-forms-spam-review, recommendation 4).
  // Accepted (the operator, 2026-12-26, #1917): a real guest who types one name with an
  // odd letter pair or a last "q" ("Maxwell", "Farooq"), from such an address, for a party over 10, is held too.
  // It held 0 of the 183 real RSVPs stored then, and a held one is recoverable.
  if (
    input.formType === "rsvp" &&
    isRandomSingleTokenName(name) &&
    gmailLocalDots(email) >= 3 &&
    guestCount(input.extraFields) > 10
  ) {
    score += SPAM_THRESHOLD;
    reasons.push("bot-rsvp");
  }

  return { score, reasons };
}
