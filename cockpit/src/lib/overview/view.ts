import type { CockpitSnapshot } from "../../../../src/dashboard/snapshot-views.js";
import {
  RECENT_EVENTS_DAYS,
  cockpitModelFromSnapshot,
  storedStatus,
} from "../../../../src/dashboard/snapshot-views.js";
import type { FleetEvent } from "../../../../src/db/fleet-events.js";
import type { CockpitModel, SiteCard, Tier } from "../../../../src/dashboard/fleet-cockpit.js";
import {
  buildNeedsYouFeed,
  isFailedDeployStatus,
  isReadyDeployStatus,
  itemLevel,
} from "../../../../src/dashboard/fleet-cockpit.js";
import type { AttentionItem } from "../../../../src/alerts/attention.js";
import {
  DIRECT_VULN_WAIT_DAYS,
  LOCKFILE_SETTLE_DAYS,
  directVulnEscalatesAt,
  markWaiting,
  transitiveVulnEscalatesAt,
  transitiveVulnAttentionAt,
  TRANSITIVE_ATTENTION_WINDOWS,
} from "../../../../src/alerts/waiting.js";
import { levelOf } from "../../../../src/alerts/ladder.js";
import {
  A11Y_STALE_DAYS,
  CERT_ATTENTION_DAYS,
  CERT_BROKEN_DAYS,
  certDaysNow,
  freshWithin,
  PRODUCTION_STALE_DAYS,
} from "../../../../src/alerts/production-signals.js";
import { collectVulnAlerts, urlProbeFresh } from "../../../../src/alerts/digest-collectors.js";
import { diffAttention } from "../../../../src/alerts/digest-state.js";
import {
  NIGHTLY_CRON,
  SEND_CRON,
  pacificTimeOfCron,
} from "../../../../src/dashboard/nightly-schedule.js";
import { DEFAULT_COPY } from "../../../../src/reports/copy.js";
import {
  isPendingApproval,
  isTestSend,
  UNATTENDED_BY,
  type ReportRow,
} from "../../../../src/reports/report-row.js";
import { cycleBase, nextDueDate } from "../../../../src/reports/due.js";
import type { SubmissionRow } from "../../../../src/reports/submission-row.js";
import { isLeadFormType } from "../../../../src/forms/types.js";
import type { WebsiteRow } from "../../../../src/fleet/site-row.js";
import { a11yRunScannedNoRoute, siteSlug } from "../../../../src/fleet/site-row.js";
import type { OverviewNight } from "../../../../src/fleet-daily/read.js";
import { nightOf } from "../../../../src/fleet-daily/core.js";
import type { StepResult } from "../../../../src/fleet-daily/types.js";
import { tickerView, type TickerEntry } from "./ticker.js";
import { TRIAGE_PATH } from "../../../../src/dashboard/home-path.js";
import { NETLIFY_SITE_NOT_FOUND } from "../../../../src/fleet/roster-url-probe.js";
import { OVERVIEW_NIGHTS } from "../../../../src/fleet-daily/types.js";
import { cycleView, type CycleView } from "./cycle.js";
import {
  readSearch,
  readVisits,
  searchSlots,
  visitsSlots,
  type SearchSeries as SearchReading,
  type TrafficReason,
  type TrafficSlot,
  type TrafficWords,
} from "./traffic.js";

/**
 * P1-78g: the overview at `/` as render-ready data (workspace
 * plans/2026-10-26-cockpit-for-the-team/plan.md, "The overview at `/`"). It reads
 * the snapshot every page reads, plus its `fleet_daily` nights, and nothing else:
 * no GitHub call, and no count typed into the page. Every number it shows has a
 * line in `HOW_WE_COUNT`, and a number nothing measured yet reads "not yet
 * collected", never 0.
 */

export const NOT_YET = "not yet collected";

/** A read that failed when the snapshot was taken: never 0, never "not yet". */
export const UNREADABLE = "not readable";

/** How many nights a window may span: "over the last K nights", K up to this. */
export const WINDOW_NIGHTS = 30;

/** A form's kind in words, for the headline's biggest site. */
const FORM_KIND: Record<string, string> = {
  contact: "a contact form",
  inquiry: "an inquiry form",
  newsletter: "a newsletter signup",
  rsvp: "an RSVP form",
  reserve: "a reservation form",
};

/** A submission kept as real: a lead or signup the client sees. */
const ACCEPTED = new Set(["new", "read", "archived"]);

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);
const count = (n: number, one: string, many: string): string => `${n} ${plural(n, one, many)}`;

/** How long ago, in words: "5 hours ago", "1 week ago". Its own, not the fleet card's
 *  "5h ago", so a client-adjacent page never shows a unit as a letter (review round 4,
 *  O11); null for a missing or unparseable stamp. */
export function agoInWords(iso: string | null, now: Date): string | null {
  const t = iso === null ? Number.NaN : Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const minutes = Math.max(0, Math.floor((now.getTime() - t) / 60_000));
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (minutes < 1) return "just now";
  if (hours < 1) return `${count(minutes, "minute", "minutes")} ago`;
  if (days < 1) return `${count(hours, "hour", "hours")} ago`;
  if (days < 7) return `${count(days, "day", "days")} ago`;
  if (days < 30) return `${count(Math.floor(days / 7), "week", "weeks")} ago`;
  if (days < 365) return `${count(Math.floor(days / 30), "month", "months")} ago`;
  return `${count(Math.floor(days / 365), "year", "years")} ago`;
}

const PACIFIC_STAMP = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

/** A stored time the formatters can read: they throw on any other (#2089). */
const isTime = (iso: string | null | undefined): iso is string =>
  typeof iso === "string" && Number.isFinite(Date.parse(iso));

/** "Oct 27, 11:40pm PT". Throws on a string that is not a time: check `isTime` first. */
export function pacificStamp(iso: string): string {
  const parts = PACIFIC_STAMP.formatToParts(new Date(iso));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("month")} ${get("day")}, ${get("hour")}:${get("minute")}${get("dayPeriod").toLowerCase()} PT`;
}

const PACIFIC_DAY = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  month: "short",
  day: "numeric",
});

/** "Nov 2", the Pacific calendar day of an instant. */
export const pacificDay = (d: Date): string => PACIFIC_DAY.format(d);

/** "2026-11-02", the Pacific calendar day of an instant, with its year: for grouping. */
const pacificYmd = (d: Date): string =>
  d.toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });

// ---- section 1: the one-line status ----

export type BrokenRow = {
  key: string;
  siteName: string;
  url: string;
  reasons: string;
  age: string | null;
};

/** One sentence of the status line. A count links to its group on the Triage page
 *  (an anchor there, not a filter: /triage has none). `term` is its How-we-count line. */
export type StatusPart = { text: string; term: string; href?: string; muted?: boolean };

export type StatusView = {
  /** "17 sites in our care. All live. Nothing needs attention. Checked Oct 26, 11:30pm PT." */
  line: string;
  parts: StatusPart[];
  cls: "ok" | "broken" | "attention" | "watch";
  broken: BrokenRow[];
  counts: {
    broken: number;
    fleetBroken: number;
    attention: number;
    fleetAttention: number;
    watch: number;
    approval: number;
    /** Each level's site entries that are not maintained sites, by what they are (the
     *  bar counts only maintained sites, so these are the status line's excess). */
    offCare: Record<"broken" | "attention" | "watch", OffCare>;
  };
};
/** Site entries the status line counts at a level that the bar does not: launching sites,
 *  and any other site not marked maintained (a misspelt status, or no card at all). */
export type OffCare = { launching: number; other: number };

/** The age in Pacific calendar days (#1850). A bare date is that day as stored; an instant
 *  is its Pacific day. Never negative. */
function ageOf(since: string | undefined | null, now: Date): string | null {
  if (!since) return null;
  const sinceYmd = /^\d{4}-\d{2}-\d{2}$/.test(since) ? since : pacificYmd(new Date(since));
  if (!Number.isFinite(Date.parse(sinceYmd))) return null;
  const days = Math.max(
    0,
    Math.round(
      (Date.parse(`${pacificYmd(now)}T00:00:00Z`) - Date.parse(`${sinceYmd}T00:00:00Z`)) / DAY_MS,
    ),
  );
  // The site's age, from its oldest open Broken item, said beside its name so it is
  // never read as the last reason's (review rounds 6 and 7, R6-2, R7-3).
  return days === 0 ? "first flagged today" : `first flagged ${count(days, "day", "days")} ago`;
}

/** A Broken item in plain words, for section 1. The triage titles are the operator's
 *  ("a sampled page did not answer 2xx or 3xx"); a kind with no line here keeps it. */
const BROKEN_IN_PLAIN_WORDS: Partial<Record<AttentionItem["kind"], string>> = {
  uptime: "a page on the site did not answer at the last check",
  url: "the site's address does not answer",
  domain: "the domain does not answer, or has no working security certificate",
  cert: "its security certificate runs out within 7 days",
  deploy: "the latest deploy failed",
  "function-health": "a server function (the code behind forms and similar) is failing",
  cms: "the site cannot reach its CMS, where its content is edited",
  render: "pages fail to show in a browser",
  form: "the contact form failed its nightly test",
  deadletter: "leads are stuck and have not reached the client",
  "notify-bounce": "lead emails to the client are bouncing",
  turnstile: "the form's spam check is turning people away",
};

/** One item's words. A failed lead email shares its kind with bounces, so it is told
 *  apart by key. Two kinds say what the site's own reading says, so section 1
 *  never contradicts the site's cells: an expired certificate is "expired", and a
 *  failed deploy read too long ago is dated as an old reading, since the deploy
 *  collector has no freshness gate of its own (review round 5, R5-1, R5-4). */
function plainWords(it: AttentionItem, site: WebsiteRow | undefined, now: Date): string {
  if (it.key.startsWith("notify-failed:"))
    return (it.metric ?? 1) > 1
      ? `${it.metric} leads came in but the emails about them failed, so nobody may know`
      : "a lead came in but the email about it failed, so nobody may know";
  if (it.kind === "cert" && site?.domainCheckedAt) {
    const d = certDaysNow(site.certDaysRemaining, site.domainCheckedAt, now);
    if (d !== null && d < 0) return "its security certificate has expired";
  }
  if (
    it.kind === "deploy" &&
    site &&
    !freshWithin(site.deployCheckedAt, PRODUCTION_STALE_DAYS, now)
  )
    // One clause, no semicolon: reasons are joined with "; " (review round 6, R6-2).
    return `the latest deploy had failed when last checked (${isTime(site.deployCheckedAt) ? pacificStamp(site.deployCheckedAt) : "date not recorded"}, no check since)`;
  return BROKEN_IN_PLAIN_WORDS[it.kind] ?? it.title;
}

export function plainReasons(
  items: readonly AttentionItem[],
  site: WebsiteRow | undefined,
  now: Date,
): string | null {
  const words = [...new Set(items.map((it) => plainWords(it, site, now)))];
  return words.length > 0 ? words.join("; ") : null;
}

function statusView(
  model: CockpitModel,
  live: LiveRow[],
  reportsRead: boolean,
  now: Date,
): StatusView {
  const feed = buildNeedsYouFeed(model);
  const cards = new Map(model.cards.map((c) => [c.site.name, c]));
  const cardless = (model.cardless ?? []).filter((i) => i.waiting !== true);
  const cardlessAt = (l: string) =>
    cardless.filter((i) => (i.level ?? levelOf(i, undefined, now)) === l);
  const broken: BrokenRow[] = [
    ...feed
      .filter((i) => i.group === "broken")
      .map((i) => ({
        // #2178: by site id. Two Broken sites whose names slug alike ("Acme Co", "Acme-Co")
        // are two rows now, and a keyed {#each} throws on a repeated key.
        key: i.siteId,
        siteName: i.siteName,
        url: i.url,
        reasons:
          plainReasons(
            (cards.get(i.siteName)?.items ?? []).filter((it) => itemLevel(it) === "broken"),
            cards.get(i.siteName)?.site,
            now,
          ) ?? i.reasons.join(" · "),
        age: ageOf(i.since, now),
      })),
    ...cardlessAt("broken").map((i) => ({
      key: i.key,
      siteName: i.siteName || "The fleet",
      url: `${TRIAGE_PATH}#cardless`,
      reasons: plainReasons([i], undefined, now) ?? i.title,
      age: ageOf(i.firstFlaggedAt, now),
    })),
  ];
  // Sites, never mixed with fleet-wide items: those are counted on their own.
  const brokenSites = feed.filter((i) => i.group === "broken").length;
  const fleetBroken = cardlessAt("broken").length;
  const attention = feed.filter((i) => i.group === "attention").length;
  const fleetAttention = cardlessAt("attention").length;
  const watch = feed.filter((i) => i.group === "watch").length;
  // Every draft waiting for a yes on a site in our care, however many on one site
  // and whatever else that site carries (the feed's approval group holds only sites
  // with nothing worse). Counted over the same sites as the per-site table below,
  // so the count and the table's "Waiting" agree (review round 3, C3).
  const inCareNames = new Set(
    model.cards.filter((c) => c.site.status === "maintained").map((c) => c.site.name),
  );
  const approval = model.pending.filter((p) => inCareNames.has(p.siteName)).length;
  const siteStatus = (i: { siteName: string }) => cards.get(i.siteName)?.site.status;
  const offCare = (g: "broken" | "attention" | "watch"): OffCare => {
    const items = feed.filter((i) => i.group === g);
    return {
      launching: items.filter((i) => siteStatus(i) === "launching").length,
      other: items.filter((i) => siteStatus(i) !== "launching" && siteStatus(i) !== "maintained")
        .length,
    };
  };

  const inCare = inCareNames.size;
  const down = live.filter((r) => r.live.ok === false).length;
  const unsampled = live.filter((r) => r.live.unsampled).length;
  const unknown = live.filter((r) => r.live.ok === null && !r.live.unsampled).length;
  const up = live.filter((r) => r.live.ok === true);
  const oldest = up
    .map((r) => r.live.atIso)
    .filter((t): t is string => t !== null)
    .sort()[0];
  const parts: StatusPart[] = [
    { text: `${count(inCare, "site", "sites")} in our care.`, term: "Sites in our care" },
  ];
  if (live.length > 0) {
    if (down === 0 && unknown === 0 && unsampled === 0)
      parts.push({ text: `${inCare === 1 ? "It was live" : "All live"}.`, term: "Live" });
    else {
      if (down > 0) parts.push({ text: `${down} not live at the last check.`, term: "Live" });
      if (unknown > 0) parts.push({ text: `${unknown} not checked lately.`, term: "Live" });
      if (unsampled > 0)
        parts.push({
          text: `${count(unsampled, "answers at its address, but no page was", "answer at their address, but no page was")} sampled.`,
          term: "Live",
        });
      if (up.length > 0) parts.push({ text: `${up.length} live.`, term: "Live" });
    }
  }
  // Each count links to its group on the Triage page, and only to a group that is
  // there for this data: the feed's groups are the Triage page's ids, and the
  // fleet-wide lane is `#cardless` whenever it holds an item.
  const approvalThere = feed.some((i) => i.group === "approval" && inCareNames.has(i.siteName));
  const toGroup = (g: string) => `${TRIAGE_PATH}#${g}`;
  const levels: StatusPart[] = [];
  const LEVEL = "Broken, attention, watch";
  if (brokenSites > 0)
    levels.push({
      text: `${count(brokenSites, "site", "sites")} broken.`,
      term: LEVEL,
      href: toGroup("broken"),
    });
  if (fleetBroken > 0)
    levels.push({
      text: `${count(fleetBroken, "item not tied to one site is", "items not tied to one site are")} broken.`,
      term: LEVEL,
      href: toGroup("cardless"),
    });
  if (attention > 0)
    levels.push({
      text: `${count(attention, "site needs", "sites need")} attention this week.`,
      term: LEVEL,
      href: toGroup("attention"),
    });
  if (fleetAttention > 0)
    levels.push({
      text: `${count(fleetAttention, "item not tied to one site needs", "items not tied to one site need")} attention too.`,
      term: LEVEL,
      href: toGroup("cardless"),
    });
  if (watch > 0)
    levels.push({
      text: `${count(watch, "site", "sites")} to watch.`,
      term: LEVEL,
      href: toGroup("watch"),
    });
  if (approval > 0)
    levels.push({
      text: `${count(approval, "report waits", "reports wait")} for your yes.`,
      term: "Waiting for your yes",
      // The Triage page has an approval group only for sites with nothing worse;
      // otherwise the drafts sit in this page's own per-site table.
      href: approvalThere ? toGroup("approval") : "#ov-reports",
    });
  // A failed reports read is no drafts waiting: say it, and never "Nothing needs
  // attention" without it (review round 5, R5-3).
  if (!reportsRead)
    levels.push({
      text: `Reports waiting for your yes: ${UNREADABLE}.`,
      term: "Waiting for your yes",
      href: "#ov-reports",
    });
  parts.push(...(levels.length > 0 ? levels : [{ text: "Nothing needs attention.", term: LEVEL }]));
  // The check time closes the strip, muted: the oldest live check across our sites.
  if (oldest !== undefined)
    parts.push({ text: `Checked ${pacificStamp(oldest)}.`, term: "Live", muted: true });
  const cls =
    brokenSites + fleetBroken > 0
      ? "broken"
      : attention + fleetAttention > 0
        ? "attention"
        : watch > 0
          ? "watch"
          : "ok";
  return {
    line: parts.map((p) => p.text).join(" "),
    parts,
    cls,
    broken,
    counts: {
      broken: brokenSites,
      fleetBroken,
      attention,
      fleetAttention,
      watch,
      approval,
      offCare: {
        broken: offCare("broken"),
        attention: offCare("attention"),
        watch: offCare("watch"),
      },
    },
  };
}

// ---- section 2: is every site live? ----

export type Cell = { ok: boolean | null; text: string };

/** A deploy or form cell also says whether its check was fresh: a cell with no verdict
 *  is "no verdict" beside a fresh check and "not checked" beside a stale one, decided
 *  here, where the freshness is (review round 3, correctness m1). */
export type DeployCell = Cell & { fresh: boolean };
export type FormsCell = Cell & { fresh: boolean; testFailed: boolean };

/** The Live cell also says when it was read: the older of its two checks.
 *  `unsampled`: the address answers and the browser check ran, but it sampled no
 *  page, so whether pages answer is unmeasured (src/audits/browser.ts). */
export type LiveCell = Cell & { at: string | null; atIso: string | null; unsampled: boolean };

export type LiveRow = {
  siteId: string;
  siteName: string;
  url: string;
  live: LiveCell;
  domain: Cell;
  deploy: DeployCell;
  forms: FormsCell;
  lastLead: string;
  level: { tier: Tier; text: string };
};

const TIER_TEXT: Record<Tier, string> = {
  broken: "Broken",
  attention: "Attention",
  watch: "Watch",
  healthy: "OK",
  "pre-launch": "Launching",
};

const olderOf = (stamps: Array<string | null>): string | null =>
  stamps
    .filter((t): t is string => t !== null && Number.isFinite(Date.parse(t)))
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;

/** Live = the address resolves (the URL probe) AND its pages answer (the browser
 *  audit's uptime check). Either fresh fail is named; anything stale is unknown. */
export function liveCell(site: WebsiteRow, now: Date): LiveCell {
  const urlFresh = urlProbeFresh(site.urlCheckedAt, now);
  const pagesFresh = freshWithin(site.browserCheckedAt, PRODUCTION_STALE_DAYS, now);
  const stamped = (atIso: string | null) => ({
    atIso,
    at: atIso === null ? null : pacificStamp(atIso),
    unsampled: false,
  });
  const failed = [
    urlFresh && site.urlResolves === "fail"
      ? `address not answering${site.urlStatus ? ` (${urlStatusText(site.urlStatus)})` : ""}`
      : null,
    pagesFresh && site.reachableOk === "fail" ? "a page not answering" : null,
  ].filter((s): s is string => s !== null);
  if (failed.length > 0) {
    const text = failed.join(", ");
    return {
      ok: false,
      text: text[0]!.toUpperCase() + text.slice(1),
      ...stamped(
        olderOf([
          urlFresh && site.urlResolves === "fail" ? site.urlCheckedAt : null,
          pagesFresh && site.reachableOk === "fail" ? site.browserCheckedAt : null,
        ]),
      ),
    };
  }
  if (urlFresh && site.urlResolves === "pass" && pagesFresh && site.reachableOk === "pass")
    return {
      ok: true,
      text: "Live",
      ...stamped(olderOf([site.urlCheckedAt, site.browserCheckedAt])),
    };
  if (urlFresh && site.urlResolves === "pass" && pagesFresh && site.reachableOk === null)
    return {
      ok: null,
      text: "Address answers; no page sampled",
      ...stamped(olderOf([site.urlCheckedAt, site.browserCheckedAt])),
      unsampled: true,
    };
  return { ok: null, text: "Not checked lately", at: null, atIso: null, unsampled: false };
}

/** Network error codes the URL probe stores (`error: <code>`), in plain words. */
const NETWORK_ERROR_TEXT: Record<string, string> = {
  ENOTFOUND: "no such address",
  EAI_AGAIN: "the address could not be looked up",
  ECONNREFUSED: "the server refused the connection",
  ECONNRESET: "the connection was cut off",
  ETIMEDOUT: "it took too long to answer",
  UND_ERR_CONNECT_TIMEOUT: "it took too long to answer",
  CERT_HAS_EXPIRED: "its security certificate has expired",
};

/** The URL probe's stored status (src/fleet/roster-url-probe.ts) in plain words: an
 *  HTTP code with what it means, a known network error by name, and an unknown one
 *  glossed as a network error with its code kept. */
export function urlStatusText(status: string): string {
  if (status === NETLIFY_SITE_NOT_FOUND) return "our host serves no site there";
  if (/^\d{3}$/.test(status)) {
    const n = Number(status);
    if (n === 404) return "page not found, 404";
    if (n >= 500) return `server error ${n}`;
    return `it answered ${n}`;
  }
  const err = /^error:\s*(.+)$/.exec(status);
  if (err) return NETWORK_ERROR_TEXT[err[1]!] ?? `a network error, code ${err[1]}`;
  return status;
}

/** The certificate's days left, by the ladder's own sum (`certDaysNow`, which
 *  `collectDomainAlerts` uses): counted down from the check, and a fresh check that
 *  stored no days is a domain that does not answer, which the ladder calls Broken
 *  (review round 4, C1). */
export function domainCell(site: WebsiteRow, now: Date): Cell {
  if (!freshWithin(site.domainCheckedAt, PRODUCTION_STALE_DAYS, now))
    return { ok: null, text: "Not checked lately" };
  const d = certDaysNow(site.certDaysRemaining, site.domainCheckedAt!, now);
  if (d === null) return { ok: false, text: "Domain does not answer, or no working certificate" };
  if (d < 0) return { ok: false, text: "Certificate expired" };
  return { ok: d > CERT_ATTENTION_DAYS, text: `${count(d, "day", "days")} left` };
}

/** The latest production deploy, as the nightly deploy check last read it. A reading
 *  older than the freshness window is unknown, never a green "published". */
export function deployCell(site: WebsiteRow, now: Date): DeployCell {
  const fresh = freshWithin(site.deployCheckedAt, PRODUCTION_STALE_DAYS, now);
  if (!fresh) return { ok: null, text: "Not checked lately", fresh };
  if (site.deployStatus === null) return { ok: null, text: "No deploy recorded", fresh };
  if (isFailedDeployStatus(site.deployStatus))
    return { ok: false, text: "Latest deploy failed", fresh };
  if (isReadyDeployStatus(site.deployStatus))
    return {
      ok: true,
      text: `Published ${agoInWords(site.lastDeployAt, now) ?? "(date not recorded)"}`,
      fresh,
    };
  return { ok: null, text: "A deploy was in progress", fresh };
}

export const FORM_TEST_FAILED =
  "Test failed, but the test itself is being fixed, so this is not yet a verdict";

/** The nightly live form test. A verdict counts only beside a fresh stamp: a stale
 *  pass is "not tested lately", never "working". */
export function formsCell(site: WebsiteRow, now: Date): FormsCell {
  const fresh = freshWithin(site.formE2eCheckedAt, PRODUCTION_STALE_DAYS, now);
  if (!fresh) return { ok: null, text: "Not tested lately", fresh, testFailed: false };
  // Not a verdict yet: the test's failures on 10-26 were all false, so it does not
  // place a site on the ladder until it is fixed (src/dashboard/fleet-cockpit.ts,
  // collectFormTestAlerts is not registered). Shown in the unknown style, and said.
  if (site.formE2eOk === "fail")
    return { ok: null, text: FORM_TEST_FAILED, fresh, testFailed: true };
  if (site.formE2eOk === "pass") return { ok: true, text: "Test passed", fresh, testFailed: false };
  return {
    ok: null,
    text: "No result (no form, or the test skipped it)",
    fresh,
    testFailed: false,
  };
}

/** What the live checks last said about one site: the four cells "Is every site
 *  live?" showed, and the newest real lead. Shared with `/fleet`, whose table carries
 *  these columns (P1-87, PR 2). */
export type SiteFacts = {
  live: LiveCell;
  domain: Cell;
  deploy: DeployCell;
  forms: FormsCell;
  lastLead: string;
};

/** Each site's newest submission accepted as real. */
function lastRealBySite(
  subs: SubmissionRow[] | null,
  status: (r: SubmissionRow) => string,
): Map<string, SubmissionRow> {
  const lastReal = new Map<string, SubmissionRow>();
  for (const r of subs ?? []) {
    if (!ACCEPTED.has(status(r)) || r.submittedAt === null) continue;
    const prev = lastReal.get(r.siteId);
    if (prev === undefined || Date.parse(r.submittedAt) > Date.parse(prev.submittedAt!))
      lastReal.set(r.siteId, r);
  }
  return lastReal;
}

function siteFacts(
  site: WebsiteRow,
  last: SubmissionRow | undefined,
  subsRead: boolean,
  now: Date,
): SiteFacts {
  return {
    live: liveCell(site, now),
    domain: domainCell(site, now),
    deploy: deployCell(site, now),
    forms: formsCell(site, now),
    lastLead: !subsRead
      ? `last lead ${UNREADABLE}`
      : last === undefined
        ? "no real lead yet"
        : // An RSVP or a signup is a real submission, not a lead.
          `last real ${isLeadFormType(last.formType) ? "lead" : "submission"} ${agoInWords(last.submittedAt, now)}`,
  };
}

/** `/fleet`'s fact columns: every carded site's facts, keyed by its site id, never
 *  its slug (review round 3: an archived "FOO" and a maintained "Foo" share a slug,
 *  and the slug would give one the other's checks). `model` is the cockpit model
 *  the route already built from this snapshot. */
export function siteFactsFromSnapshot(
  s: CockpitSnapshot,
  model: CockpitModel,
  now: Date,
): Record<string, SiteFacts> {
  const lastReal = lastRealBySite(s.submissions, (r) => storedStatus(s, r));
  // Null-prototype: a site id of `__proto__` would otherwise set the prototype (review round 4).
  const out = Object.create(null) as Record<string, SiteFacts>;
  for (const c of model.cards)
    out[c.site.id] = siteFacts(c.site, lastReal.get(c.site.id), s.submissions !== null, now);
  return out;
}

function liveRows(
  model: CockpitModel,
  subs: SubmissionRow[] | null,
  status: (r: SubmissionRow) => string,
  now: Date,
): LiveRow[] {
  const lastReal = lastRealBySite(subs, status);
  return model.cards
    .filter((c) => c.site.status === "maintained")
    .sort((a, b) => a.site.name.localeCompare(b.site.name))
    .map((c: SiteCard) => ({
      siteId: c.site.id,
      siteName: c.site.name,
      url: `/s/${siteSlug(c.site.name)}`,
      ...siteFacts(c.site, lastReal.get(c.site.id), subs !== null, now),
      level: { tier: c.tier, text: TIER_TEXT[c.tier] },
    }));
}

// ---- section 3: leads ----

export type LeadCounts = {
  submissions: number;
  accepted: number;
  notified: number;
  screened: number;
  byHand: number;
};

export type LeadsView = {
  /** Null when the submissions read failed. */
  allTime: LeadCounts | null;
  thisMonth: LeadCounts | null;
  /** Since this, all time: the oldest submission's Pacific date, "Jun 15, 2026". */
  since: string | null;
  /** The site with the most submissions and its share of the total, so the headline
   *  never hides that one site (an RSVP site, today) holds much of it. Null with
   *  fewer than two sites. */
  biggest: {
    siteName: string;
    submissions: number;
    share: number;
    /** Its most used form, in words ("an RSVP form"). */
    formKind: string;
    /** How many of the accepted are from it. */
    accepted: number;
  } | null;
  /** All time, from the newest `fleet_daily` night; this month, from the snapshot's
   *  screen-out buckets. Their own line, never added to `screened`. */
  stoppedAllTime: string;
  /** The night the all-time figure was counted, "Oct 26"; null with no count. */
  stoppedAsOf: string | null;
  stoppedThisMonth: string;
  /** Every site with a submission, biggest first: per-site counts beside the total. */
  perSite: Array<{ siteId: string; siteName: string } & LeadCounts>;
  /** Notified leads only (a lead form, never an RSVP or a signup), this month and all
   *  time: the first screen's "leads sent to clients" tile reads these. */
  leadsSent: { thisMonth: number | null; allTime: number | null };
};

/** `status` is the stored value: one the code does not know is no kind of lead. */
function tally(rows: SubmissionRow[], status: (r: SubmissionRow) => string): LeadCounts {
  const n: LeadCounts = { submissions: 0, accepted: 0, notified: 0, screened: 0, byHand: 0 };
  for (const r of rows) {
    n.submissions++;
    const st = status(r);
    if (ACCEPTED.has(st)) {
      n.accepted++;
      if (r.notifyStatus === "sent") n.notified++;
    } else if (st === "spam_auto") n.screened++;
    else if (st === "spam") n.byHand++;
  }
  return n;
}

const PACIFIC_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
});

function pacificParts(t: number): Record<string, number> {
  return Object.fromEntries(
    PACIFIC_PARTS.formatToParts(new Date(t))
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, Number(p.value)]),
  );
}

/** The start of this Pacific calendar month: the instant, and its day `YYYY-MM-01`
 *  for the screen-out buckets, which are kept by day. */
export function pacificMonthStart(now: Date): { at: number; day: string } {
  const { year, month } = pacificParts(now.getTime());
  const day = `${year}-${String(month).padStart(2, "0")}-01`;
  // Midnight Pacific is 07:00 or 08:00 UTC, by daylight saving on the 1st.
  for (const h of [7, 8]) {
    const at = Date.UTC(year!, month! - 1, 1, h);
    const p = pacificParts(at);
    if (p.day === 1 && p.hour === 0) return { at, day };
  }
  throw new Error(`pacificMonthStart: no Pacific midnight on ${day}`);
}

const LONG_DAY = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  month: "short",
  day: "numeric",
  year: "numeric",
});

function leadsView(
  s: CockpitSnapshot,
  siteName: (id: string) => string,
  status: (r: SubmissionRow) => string,
  now: Date,
): LeadsView {
  const subs = s.submissions;
  const month = pacificMonthStart(now);
  const latestScreen = newestMeasured(s.nights, (c) => c.screenouts);
  const monthBuckets = (s.screenOuts ?? []).filter((b) => b.date >= month.day);
  const bySite = new Map<string, SubmissionRow[]>();
  for (const r of subs ?? []) bySite.set(r.siteId, [...(bySite.get(r.siteId) ?? []), r]);
  const oldest = (subs ?? [])
    .map((r) => (r.submittedAt === null ? Number.NaN : Date.parse(r.submittedAt)))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b)[0];
  const perSite = [...bySite]
    .map(([id, rows]) => ({ siteId: id, siteName: siteName(id), ...tally(rows, status) }))
    .sort((a, b) => b.submissions - a.submissions || a.siteName.localeCompare(b.siteName));
  const total = subs?.length ?? 0;
  const top = perSite[0];
  const topKind = (() => {
    const kinds = new Map<string, number>();
    for (const r of bySite.get(top?.siteId ?? "") ?? [])
      kinds.set(r.formType, (kinds.get(r.formType) ?? 0) + 1);
    const [kind] = [...kinds].sort((a, b) => b[1] - a[1])[0] ?? [];
    return kind === undefined ? "its forms" : (FORM_KIND[kind] ?? `its ${kind} form`);
  })();
  const inMonth = (r: SubmissionRow) =>
    r.submittedAt !== null && Date.parse(r.submittedAt) >= month.at;
  const notifiedLeads = (rows: SubmissionRow[]) =>
    rows.filter(
      (r) => isLeadFormType(r.formType) && ACCEPTED.has(status(r)) && r.notifyStatus === "sent",
    ).length;
  return {
    leadsSent:
      subs === null
        ? { thisMonth: null, allTime: null }
        : { thisMonth: notifiedLeads(subs.filter(inMonth)), allTime: notifiedLeads(subs) },
    allTime: subs === null ? null : tally(subs, status),
    thisMonth:
      subs === null
        ? null
        : tally(
            subs.filter((r) => r.submittedAt !== null && Date.parse(r.submittedAt) >= month.at),
            status,
          ),
    since: oldest === undefined ? null : LONG_DAY.format(new Date(oldest)),
    biggest:
      top === undefined || perSite.length < 2
        ? null
        : {
            siteName: top.siteName,
            submissions: top.submissions,
            share: Math.round((100 * top.submissions) / total),
            formKind: topKind,
            accepted: top.accepted,
          },
    stoppedAllTime:
      s.nights === null
        ? UNREADABLE
        : latestScreen === null
          ? NOT_YET
          : WHOLE.format(latestScreen.value.honeypot + latestScreen.value.tooFast),
    stoppedAsOf: latestScreen === null ? null : nightLabel(latestScreen.night),
    stoppedThisMonth:
      s.screenOuts === null
        ? UNREADABLE
        : String(monthBuckets.reduce((t, b) => t + b.honeypot + b.tooFast, 0)),
    perSite,
  };
}

// ---- section 4: client reports ----

/** The step's number in the nightly, counted from `NIGHTLY_STEPS`, so a reordered
 *  nightly renumbers every proof below instead of leaving a typed "Step 5" behind. */
export function stepNumber(file: string): number {
  const i = NIGHTLY_STEPS.findIndex((s) => s.file === file);
  if (i < 0) throw new Error(`overview: no nightly step ${file}`);
  return i + 1;
}

const LIGHTHOUSE_STEP = "fleet-lighthouse.yml";

/** The nightly job that proves each check a Maintenance report carries. Keyed by
 *  the report's own check names (`DEFAULT_COPY.maintenanceChecks`); each names its
 *  steps by file, and `n` turns a file into its number. */
export const CHECK_PROOF: Record<string, (n: (file: string) => number) => string> = {
  "Deploy & Function Health": (n) =>
    `Step ${n(LIGHTHOUSE_STEP)} reads the latest production deploy and calls the site's server functions.`,
  "CMS Checked": (n) =>
    `Step ${n(LIGHTHOUSE_STEP)} checks the CMS answers; step ${n("fleet-prismic-drift.yml")} checks its content models match the site's code.`,
  "Domain, DNS & SSL": (n) =>
    `Step ${n(LIGHTHOUSE_STEP)} resolves the domain and reads the security certificate's days left.`,
  "Google Indexed": (n) =>
    `Step ${n("daily-reports.yml")} asks Google Search Console (Google's report on which pages it has indexed) whether the home page is in the index, when it drafts the report.`,
  "Security Updates": (n) =>
    `Step ${n("fleet-security.yml")} lists known vulnerabilities. Automatic updates open the fixes; a direct one that waits too long comes to us, and a deeper one moves to Watch.`,
  "Uptime Checked": (n) =>
    `Step ${n(LIGHTHOUSE_STEP)} checks, once a night, that the address resolves and its pages answer. It is not a minute-by-minute monitor.`,
};

export type ReportsView = {
  checks: Array<{ name: string; proof: string }>;
  /** Four separate medians over maintained sites with a score, one per category. */
  /** `measured` is false for "not yet collected", which the page sets at the small size (#2077). */
  lighthouse: Array<{ label: string; median: string; measured: boolean }>;
  /** The oldest Lighthouse audit behind the medians, "Oct 20"; null with none dated. */
  lighthouseAsOf: string | null;
  /** Null when the reports read failed. */
  sent: { real: number; approvedFirst: number; aroundGate: number; testSends: number } | null;
  /** Real sends whose email bounced (#1852): not in `sent`, counted apart. Null when unread. */
  bounced: number | null;
  /** `waiting` is a count as text: "not readable" when the reports read failed. */
  perSite: Array<{ siteId: string; siteName: string; nextDue: string; waiting: string }>;
};

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : Math.round((s[mid - 1]! + s[mid]!) / 2);
}

const SHORT_DATE = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
});

/** The instant a type sorts by: its due instant when it has a base date, else the start of
 *  today's Pacific day, so an unbased type due today ties with the day, not a day later. */
function dueSortKey(due: { at: Date; based: boolean }, now: Date): number {
  return due.based ? due.at.getTime() : Date.parse(`${pacificYmd(now)}T00:00:00Z`);
}

/** "Maintenance, Nov 2" when upcoming; past its day, "overdue since Oct 20 (7 days)"; on
 *  its day, "due today" (#1853). The due day is the UTC day it is stored as. With no base
 *  date the next report is due now, whatever the hour, so it reads "due today" (#1853). */
function nextDueWords(due: { type: string; at: Date; based: boolean }, now: Date): string {
  if (!due.based) return `${due.type}, due today`;
  const dueDay = due.at.toISOString().slice(0, 10);
  const days = Math.round(
    (Date.parse(`${pacificYmd(now)}T00:00:00Z`) - Date.parse(`${dueDay}T00:00:00Z`)) / DAY_MS,
  );
  if (days === 0) return `${due.type}, due today`;
  if (days > 0)
    return `${due.type}, overdue since ${SHORT_DATE.format(due.at)} (${count(days, "day", "days")})`;
  return `${due.type}, ${SHORT_DATE.format(due.at)}`;
}

function reportsView(model: CockpitModel, reports: ReportRow[] | null, now: Date): ReportsView {
  const maintained = model.cards.map((c) => c.site).filter((s) => s.status === "maintained");
  const scores: Array<[string, (s: WebsiteRow) => number | null]> = [
    ["Performance", (s) => s.pScore],
    ["Accessibility", (s) => s.rScore],
    ["Best practices", (s) => s.bpScore],
    ["SEO", (s) => s.seoScore],
  ];
  const sentRows = (reports ?? []).filter((r) => r.sentAt !== null);
  const nonTest = sentRows.filter((r) => !isTestSend(r));
  // A bounce never reached the client, so it is not a send (#1852).
  const real = nonTest.filter((r) => r.deliveryStatus !== "bounced");
  // Compared as instants: "…:00Z" and "…:00.000Z" are one moment but not one string.
  const approvedFirst = real.filter(
    (r) =>
      r.approvedAt !== null &&
      r.approvedBy !== UNATTENDED_BY &&
      Date.parse(r.approvedAt) <= Date.parse(r.sentAt!),
  );
  return {
    checks: DEFAULT_COPY.maintenanceChecks.map((name) => {
      const proof = CHECK_PROOF[name];
      if (proof === undefined) throw new Error(`overview: no nightly proof for "${name}"`);
      return { name, proof: proof(stepNumber) };
    }),
    // A score enters the medians only from a fresh audit (#1844): a stale one is left out.
    lighthouse: scores.map(([label, get]) => {
      if (!maintained.some((x) => get(x) !== null))
        return { label, median: NOT_YET, measured: false };
      const fresh = maintained.filter(
        (x) => get(x) !== null && freshWithin(x.lastLighthouseAuditAt, PRODUCTION_STALE_DAYS, now),
      );
      const m = median(fresh.map(get).filter((v): v is number => v !== null));
      return { label, median: m === null ? "Not checked lately" : String(m), measured: m !== null };
    }),
    lighthouseAsOf: (() => {
      const scored = maintained.filter(
        (x) =>
          scores.some(([, get]) => get(x) !== null) &&
          freshWithin(x.lastLighthouseAuditAt, PRODUCTION_STALE_DAYS, now),
      );
      const oldest = olderOf(scored.map((x) => x.lastLighthouseAuditAt));
      return oldest === null ? null : pacificDay(new Date(oldest));
    })(),
    sent:
      reports === null
        ? null
        : {
            real: real.length,
            approvedFirst: approvedFirst.length,
            aroundGate: real.length - approvedFirst.length,
            testSends: sentRows.length - nonTest.length,
          },
    bounced: reports === null ? null : nonTest.length - real.length,
    perSite: [...maintained]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((site) => {
        // With no reports read, nothing is known: never a schedule worked out from none.
        if (reports === null)
          return { siteId: site.id, siteName: site.name, nextDue: UNREADABLE, waiting: UNREADABLE };
        const due = (["Maintenance", "Testing"] as const)
          .map((type) => ({
            type,
            at: nextDueDate(site, reports, type, now),
            based: cycleBase(site, reports, type) !== null,
          }))
          .filter(
            (d): d is { type: "Maintenance" | "Testing"; at: Date; based: boolean } =>
              d.at !== null && Number.isFinite(d.at.getTime()),
          )
          // A type with no base date is due today, so it sorts by today's Pacific day, not by
          // its instant: at 00:30 UTC the Pacific day is still the 26th (#1853).
          .sort((a, b) => dueSortKey(a, now) - dueSortKey(b, now))[0];
        return {
          siteId: site.id,
          siteName: site.name,
          nextDue: due ? nextDueWords(due, now) : "none scheduled",
          waiting: String(
            reports.filter((r) => r.siteId === site.id && isPendingApproval(r)).length,
          ),
        };
      }),
  };
}

// ---- fleet_daily helpers ----

type Counts = OverviewNight["counts"];
type MeasuredOf<T> = { value: T; reason?: undefined } | { value: null; reason: string };

/** The newest night whose `pick` was measured, with its value. */
function newestMeasured<T>(
  nights: OverviewNight[] | null,
  pick: (c: Counts) => MeasuredOf<T> | undefined,
): { night: string; value: T } | null {
  for (const n of nights ?? []) {
    const m = pick(n.counts);
    if (m && m.value !== null) return { night: n.night, value: m.value };
  }
  return null;
}

const DAY_MS = 86_400_000;
const nightsBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

/** A running total's growth over the last K nights, K up to `WINDOW_NIGHTS`: the
 *  newest measured night less the oldest measured one inside the window. One night
 *  alone has nothing to subtract, so it is "not yet collected", never 0. K counts
 *  calendar nights, as every "the last K nights" on the page does. */
export function windowed(
  nights: OverviewNight[] | null,
  pick: (c: Counts) => number | null | undefined,
): { value: number; nights: number } | null {
  const measured = (nights ?? [])
    .map((n) => ({ night: n.night, v: pick(n.counts) }))
    .filter((x): x is { night: string; v: number } => typeof x.v === "number");
  const newest = measured[0];
  if (newest === undefined) return null;
  const base = measured
    .filter((x) => x.night < newest.night && nightsBetween(x.night, newest.night) <= WINDOW_NIGHTS)
    .at(-1);
  if (base === undefined) return null;
  return { value: newest.v - base.v, nights: nightsBetween(base.night, newest.night) };
}

/** The newest night whose row should be written by now, as the writer dates its rows
 *  (`nightOf`, src/fleet-daily/core.ts), read on the Pacific clock: the night that started yesterday evening,
 *  Pacific time, from 6am the morning after it. Before 6am, the night before that,
 *  so a run still going is never counted as missing. */
export function expectedNight(now: Date): string {
  // By the Pacific clock, not 24 fixed hours: a day the clock changes is 23 or 25
  // hours long, and 6am is 6am on it too (review round 5, R5-6).
  const p = pacificParts(now.getTime());
  const today = Date.UTC(p.year!, p.month! - 1, p.day!);
  return new Date(today - (p.hour! < 6 ? 2 : 1) * DAY_MS).toISOString().slice(0, 10);
}

/** How many nights after `night` up to the expected one have no count: 0 when
 *  `night` is the expected night (or later). */
function nightsSince(night: string, now: Date): number {
  return Math.max(0, nightsBetween(night, expectedNight(now)));
}

/** A window as the page says it; a failed read of the nights is "not readable".
 *  When the newest count is older than the night expected by now, the window is
 *  dated by its newest night and the nights since are said, so a nightly that
 *  stops writing never reads as "the last K nights" (review round 3, C1). */
function overNights(
  nights: OverviewNight[] | null,
  pick: (c: Counts) => number | null | undefined,
  now: Date,
): string {
  // The nights end at the one expected by now (`nightsToExpected`), so no bound is given.
  const f = windowFigure(nights, pick, now);
  if (f.context === null) return f.value;
  return f.value === NOT_YET ? f.context : `${f.value} ${f.context}`;
}

/** A window's figure and its context, shared by the page's windows and the first
 *  screen's tiles: the value is digits, or NOT_YET / UNREADABLE with the context (if
 *  any) saying why. When the newest count is older than the night expected by now,
 *  the context dates the window by its newest night and says the nights since.
 *  `lastNight`, when given, bounds the nights: the first screen passes the night
 *  expected by now, so a row written before 6am is outside its tiles (review round 3,
 *  M1; round 4, M2). `nightsToExpected` leaves that row out for every reader (#2066). */
function windowFigure(
  nights: OverviewNight[] | null,
  pick: (c: Counts) => number | null | undefined,
  now: Date,
  lastNight?: string,
): { value: string; context: string | null } {
  if (nights === null) return { value: UNREADABLE, context: null };
  const dated = lastNight === undefined ? nights : nights.filter((n) => n.night <= lastNight);
  const measured = dated.filter((n) => typeof pick(n.counts) === "number");
  const newest = measured[0];
  if (newest === undefined) return { value: NOT_YET, context: null };
  const lag = nightsSince(newest.night, now);
  const since = lag > 0 ? `; no count in the ${count(lag, "night", "nights")} since` : "";
  const w = windowed(dated, pick);
  // One night has nothing to subtract: say when counting started (review round 3, O4).
  if (w === null)
    return {
      value: NOT_YET,
      context:
        measured.length === 1
          ? `counting started on the night of ${nightLabel(newest.night)}; the first figure comes after a second night${since}`
          : null,
    };
  if (lag > 0)
    return {
      value: String(w.value),
      context:
        w.nights === 1
          ? `over the night of ${nightLabel(newest.night)}${since}`
          : `over the ${w.nights} nights to the night of ${nightLabel(newest.night)}${since}`,
    };
  return {
    value: String(w.value),
    context: `over the last ${w.nights === 1 ? "night" : `${w.nights} nights`}`,
  };
}

/** A running total of one event type. A type missing from a measured total did not
 *  happen yet: 0, not unmeasured. */
const eventTotal =
  (type: string) =>
  (c: Counts): number | null =>
    c.events.value === null ? null : (c.events.value[type] ?? 0);

// ---- section 5: what runs every night ----

type StampField = keyof Pick<
  WebsiteRow,
  | "prismicModelsCheckedAt"
  | "lastSecurityAuditAt"
  | "lastLighthouseAuditAt"
  | "domainCheckedAt"
  | "browserCheckedAt"
  | "deployCheckedAt"
  | "functionHealthCheckedAt"
  | "urlCheckedAt"
  | "registrationCheckedAt"
  | "lastSmokeAt"
  | "formE2eCheckedAt"
>;

/** The conductor's eight steps, in its order (`scripts/nightly-conductor.mjs`
 *  NIGHTLIES; a test holds the two in step). `coverage` names the `fleet_daily`
 *  coverage columns a step stamps; `stamps`, the site row's own stamps. A step that
 *  stamps no site says what it reaches in `reach` instead. */
export const NIGHTLY_STEPS: ReadonlyArray<{
  file: string;
  /** How long the conductor waits for the step before it moves on (its NIGHTLIES
   *  `waitMinutes`; P1-87 PR 5a, the nightly audit bar). */
  waitMinutes: number;
  /** The step's name in two words, for a diagram (P1-87, How this works). */
  short: string;
  label: string;
  coverage: readonly string[];
  stamps: readonly StampField[];
  reach?: string;
}> = [
  {
    file: "fleet-db-backup.yml",
    waitMinutes: 15,
    short: "Backup",
    label: "Backup, with a restore rehearsal (the copy is restored to prove it works)",
    coverage: [],
    stamps: [],
    reach: "the whole database, every site's records in one copy",
  },
  {
    file: "fleet-prismic-drift.yml",
    waitMinutes: 20,
    short: "CMS check",
    label: "Prismic (the CMS, where content is edited) check: its content models match the code",
    coverage: ["prismic_models_checked_at"],
    stamps: ["prismicModelsCheckedAt"],
  },
  {
    file: "fleet-prismic-sync.yml",
    waitMinutes: 20,
    short: "CMS sync",
    label: "Prismic (the CMS) sync: a change made there comes back to the site's code for review",
    coverage: [],
    stamps: [],
    reach: "sites on Prismic, with a pull request only where something changed",
  },
  {
    file: "fleet-security.yml",
    waitMinutes: 30,
    short: "Security",
    label: "Security (known vulnerabilities, and packages behind)",
    coverage: ["security_audit_at", "deps_behind_packages_at"],
    stamps: ["lastSecurityAuditAt"],
  },
  {
    file: "fleet-lighthouse.yml",
    waitMinutes: 50,
    short: "Site checks",
    label:
      "Site checks: Lighthouse (Google's speed and quality audit), the domain and certificate, browsers (each site opened in a real browser), the deploy, server functions, the URL probe (does the address answer), and when each domain registration expires",
    coverage: [
      "lighthouse_at",
      "domain_checked_at",
      "browser_checked_at",
      "deploy_checked_at",
      "function_health_checked_at",
      "url_checked_at",
      "registration_checked_at",
    ],
    stamps: [
      "lastLighthouseAuditAt",
      "domainCheckedAt",
      "browserCheckedAt",
      "deployCheckedAt",
      "functionHealthCheckedAt",
      "urlCheckedAt",
      "registrationCheckedAt",
    ],
  },
  {
    file: "fleet-smoke.yml",
    waitMinutes: 50,
    short: "Build and tests",
    label: "Smoke (the site's own tests on a fresh build)",
    coverage: ["last_smoke_at"],
    stamps: ["lastSmokeAt"],
  },
  {
    file: "fleet-form-e2e.yml",
    waitMinutes: 40,
    short: "Live forms",
    label: "The live form test",
    coverage: ["form_e2e_checked_at"],
    stamps: ["formE2eCheckedAt"],
  },
  {
    file: "daily-reports.yml",
    waitMinutes: 30,
    short: "Report drafts",
    label: "Report drafts",
    coverage: [],
    stamps: [],
    reach: "sites with a report due",
  },
];

export type StepView = { label: string; outcome: string; lastFinished: string; sites: string };

export type NightlyView = {
  /** Which night the step results are from: "Night of Oct 26", or "Newest night"
   *  with none, so a nightly that stops writing never reads green forever. */
  nightOf: string;
  startsAt: string;
  sendsAt: string;
  steps: StepView[];
  /** "11 kinds of check ran on the night of Oct 26, reaching up to 17 sites". */
  scale: string;
  /** "N of M nightly steps ran to the end over the last K nights". */
  reliability: string;
  /** The nights were read and none is recorded yet (#1855): the page says so once, and
   *  the step cells that would read "not yet collected" are blank. */
  noNight: boolean;
};

/** GitHub's conclusions, in plain words. */
const CONCLUSION_TEXT: Record<string, string> = {
  // Only that the job ran to the end: what it found is in the tables (round 4, O1).
  success: "ran to the end",
  failure: "failed",
  cancelled: "cancelled",
  timed_out: "ran out of time",
  skipped: "skipped",
  action_required: "waiting for a person to approve it",
  neutral: "finished with no verdict",
  stale: "too old to count",
  startup_failure: "could not start",
};

export function outcomeText(r: StepResult | null | undefined): string {
  if (r === undefined || r === null) return "not recorded";
  if (r.outcome === "completed") return CONCLUSION_TEXT[r.conclusion] ?? "did not succeed";
  if (r.outcome === "running") return "still running when the night was written";
  if (r.outcome === "skipped") return "already run that night";
  return "could not start";
}

/** A `fleet_daily` night ("2026-10-26", the night that starts that evening in
 *  Pacific time) as the page says it: "Oct 26". */
export const nightLabel = (night: string): string => pacificDay(new Date(`${night}T12:00:00Z`));

const ranToEnd = (r: StepResult | null | undefined): boolean =>
  r?.outcome === "completed" && r.conclusion === "success";
const finished = (r: StepResult | null | undefined): boolean =>
  r?.outcome === "completed" || r?.outcome === "failed";

function nightlyView(s: CockpitSnapshot, now: Date): NightlyView {
  const unread = s.nights === null;
  const nights = s.nights ?? [];
  const noNight = !unread && nights.length === 0;
  const newest = nights[0];
  // Coverage from the newest night that measured it, said with that night's date:
  // an older night's reach is never passed off as the newest night's.
  const coverage = newestMeasured(s.nights, (c) => c.coverage);
  const coverageNight =
    coverage === null
      ? ""
      : coverage.night === newest?.night
        ? " that night"
        : ` on the night of ${nightLabel(coverage.night)}`;
  const covered = (col: string): number | null => {
    const m = coverage?.value[col];
    return m && m.value !== null ? m.value : null;
  };
  const maintained = (s.sites ?? []).filter((x) => x.status === "maintained");
  const stepRows = NIGHTLY_STEPS.map((step) => {
    const stamps = maintained
      .flatMap((site) => step.stamps.map((f) => site[f]))
      .filter((v): v is string => typeof v === "string" && Number.isFinite(Date.parse(v)))
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    // A step that stamps no site: the newest night it finished in, and how.
    const lastRun = nights.find((n) => finished(n.counts.steps[step.file]));
    const sites = step.coverage.map(covered).filter((v): v is number => v !== null);
    return {
      label: step.label,
      outcome: unread ? UNREADABLE : newest ? outcomeText(newest.counts.steps[step.file]) : NOT_YET,
      lastFinished:
        stamps.length > 0
          ? pacificStamp(stamps.at(-1)!)
          : step.stamps.length > 0
            ? "no site stamped yet"
            : unread
              ? UNREADABLE
              : lastRun === undefined
                ? NOT_YET
                : isTime(lastRun.counts.run?.startedAt)
                  ? `in the run that started ${pacificStamp(lastRun.counts.run.startedAt)}`
                  : `on the night of ${nightLabel(lastRun.night)}`,
      sites:
        step.reach ??
        (unread
          ? UNREADABLE
          : sites.length === 0
            ? NOT_YET
            : `${count(Math.max(...sites), "site", "sites")}${coverageNight}`),
    };
  });
  const blank = (x: string): string => (noNight && x === NOT_YET ? "" : x);
  const steps = stepRows.map((st) => ({
    ...st,
    outcome: blank(st.outcome),
    lastFinished: blank(st.lastFinished),
    sites: blank(st.sites),
  }));
  // A hand-written null column is not a count (P1-78h review round 3).
  const values = Object.values(coverage?.value ?? {})
    .map((m) => m?.value)
    .filter((v): v is number => typeof v === "number");
  const ran = values.filter((v) => v > 0);
  const scale = unread
    ? UNREADABLE
    : ran.length === 0
      ? NOT_YET
      : `${count(ran.length, "kind of check", "kinds of check")} ran on the night of ${nightLabel(coverage!.night)}, reaching up to ${count(Math.max(...ran), "site", "sites")}`;
  // One idea of a recorded night: a row with at least one step result. A row with
  // none (no block, or every step null) is a night not recorded, like a missing one,
  // and the lag, the "none since" night and the empty case all come from the newest
  // recorded night, never the newest row (review rounds 6 and 7, R6-1, R7-1, R7-2).
  const recorded = nights.filter((n) => Object.values(n.counts.steps).some((r) => r != null));
  const newestRecorded = recorded[0];
  // The window ends at the night expected by now, or the newest recorded night if
  // later: nights not recorded after it count as such (round 3, C1).
  const lag = newestRecorded === undefined ? 0 : nightsSince(newestRecorded.night, now);
  const end =
    newestRecorded === undefined ? undefined : lag > 0 ? expectedNight(now) : newestRecorded.night;
  const window = recorded.filter(
    (n) => end !== undefined && nightsBetween(n.night, end) < WINDOW_NIGHTS,
  );
  const results = window.flatMap((n) => Object.values(n.counts.steps)).filter(finished);
  // A night written while every step was still running holds no result yet: said on
  // its own, never counted as measured (review round 7, R7-4).
  const stillRunning = window.filter((n) => !Object.values(n.counts.steps).some(finished)).length;
  // Calendar nights, the window's end back to the oldest recorded one; any not
  // recorded are said.
  const span = window.length === 0 ? 0 : nightsBetween(window.at(-1)!.night, end!) + 1;
  const missing = span - window.length;
  const newestSaid =
    lag > 0 && newestRecorded !== undefined
      ? `, none since the night of ${nightLabel(newestRecorded.night)}`
      : "";
  // Exactly one missing night is named, so a reader can match it to the scale's night (#1859).
  const missingNight =
    missing !== 1 || window.length === 0
      ? null
      : (() => {
          const seen = new Set(window.map((n) => n.night));
          const first = Date.parse(`${window.at(-1)!.night}T00:00:00Z`);
          for (let k = 0; k < span; k++) {
            const day = new Date(first + k * DAY_MS).toISOString().slice(0, 10);
            if (!seen.has(day)) return day;
          }
          return null;
        })();
  const notes = [
    ...(missing > 0
      ? [
          missingNight !== null
            ? `the night of ${nightLabel(missingNight)} not recorded${newestSaid}`
            : `${count(missing, "night", "nights")} not recorded${newestSaid}`,
        ]
      : []),
    ...(stillRunning > 0 && results.length > 0
      ? [`${count(stillRunning, "night", "nights")} still running when written`]
      : []),
  ];
  return {
    nightOf: newest === undefined ? "Newest night" : `Night of ${nightLabel(newest.night)}`,
    startsAt: pacificTimeOfCron(NIGHTLY_CRON, now),
    sendsAt: pacificTimeOfCron(SEND_CRON, now),
    steps,
    scale,
    noNight,
    reliability: unread
      ? UNREADABLE
      : newest === undefined
        ? NOT_YET
        : newestRecorded === undefined
          ? // Rows, but none with a step result: new only while the newest row is fresh.
            nightsSince(newest.night, now) > 0
            ? `no night has recorded how its steps went; the nightly last wrote on the night of ${nightLabel(newest.night)}, and nothing since`
            : NOT_YET
          : window.length === 0
            ? `no night recorded in the last ${WINDOW_NIGHTS}; the newest recorded was the night of ${nightLabel(newestRecorded.night)}`
            : `${
                // Steps written while still running: none had finished, never "0 of 0"
                // (review round 5, R5-5).
                results.length === 0
                  ? "no nightly step had finished"
                  : `${results.filter(ranToEnd).length} of ${count(results.length, "nightly step", "nightly steps")} ran to the end`
              } ${span === 1 ? "on the 1 night counted so far" : `over the last ${span} nights`}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`,
  };
}

// ---- section 6: upkeep ----

export type UpkeepView = {
  automerged: string;
  vulnsCleared: string;
  open: Array<{ siteId: string; siteName: string; text: string }>;
  depsBehind: string;
};

/** What is fixing a site's open vulnerabilities, from the item itself: the one wait
 *  rule that applies (markWaiting, src/alerts/waiting.ts) and its date, or that the
 *  wait is over. Plain words; the How-we-count line glosses the two rules. */
function openText(item: AttentionItem | undefined, waiting: boolean, n: number, now: Date): string {
  const it = n === 1 ? "it is" : "they are";
  if (item === undefined)
    return `no alert is open for ${n === 1 ? "it" : "them"}, so see the site's own page`;
  if (item.autoFixExhausted === true)
    return `the automatic update tried and gave up, so ${it} ours to fix by hand`;
  const since = item.firstFlaggedAt;
  const at =
    since === undefined
      ? null
      : item.transitiveOnly === true
        ? transitiveVulnEscalatesAt(since)
        : directVulnEscalatesAt(since);
  // A claim about our wait, never a promise that the update will clear it. A deeper
  // (transitive) one moves to Watch, not to us (the operator, 2026-10-29:
  // "transitives should be watch not attention").
  const deep = item.transitiveOnly === true;
  const then = `if ${n === 1 ? "it is" : "they are"} still open then, ${
    deep
      ? `${n === 1 ? "it moves" : "they move"} to Watch`
      : `${n === 1 ? "it comes" : "they come"} to us`
  }`;
  if (waiting && at !== null)
    return item.transitiveOnly === true
      ? `${n === 1 ? "it sits" : "they sit"} deeper in the site's packages, so ${n === 1 ? "it waits" : "they wait"} for Monday's weekly package refresh and ${count(LOCKFILE_SETTLE_DAYS, "day", "days")} after it, until ${pacificDay(at)}; ${then}`
      : `we are waiting until ${pacificDay(at)} for an automatic update to fix ${n === 1 ? "it" : "them"}; ${then}`;
  // Not held, yet inside its wait: the digest's first sighting could not be read, and
  // missing data never mutes (markWaiting), so it is ours to look at (a deeper one: on Watch).
  if (at === null || now.getTime() < at.getTime())
    return `we could not confirm when ${n === 1 ? "it was" : "they were"} first seen, so ${it} ${deep ? "on Watch" : "ours to look at this week"}`;
  const them = n === 1 ? "it" : "them";
  // The operator, 2026-11-03: still present after TRANSITIVE_ATTENTION_WINDOWS windows,
  // a deeper one is Attention again (markWaiting sets transitiveStuck).
  if (deep && item.transitiveStuck === true) {
    const stuckAt = since === undefined ? null : transitiveVulnAttentionAt(since);
    if (stuckAt !== null)
      return `${TRANSITIVE_ATTENTION_WINDOWS} weekly package refreshes have not cleared ${them} by ${pacificDay(stuckAt)}, so ${it} ours to fix this week`;
  }
  return deep
    ? `Monday's weekly package refresh did not clear ${them} by ${pacificDay(at)}, so ${it} on Watch; the weekly refresh keeps trying`
    : `the automatic update did not clear ${them} by ${pacificDay(at)}, so ${it} ours to fix this week`;
}

/** A vulnerability `markWaiting` holds never reaches the card, so it is rebuilt here
 *  through the model's own steps for that one item (the collector, the digest's
 *  first sighting, markWaiting), never a second copy of the rule. Undefined when it
 *  is not held. */
function heldVuln(site: WebsiteRow, s: CockpitSnapshot, now: Date): AttentionItem | undefined {
  const raw = collectVulnAlerts([site], s.baseUrl);
  const { next } = diffAttention(raw, s.digest, now.toISOString().slice(0, 10));
  const [it] = markWaiting(raw, next, now, Object.keys(s.digest).length > 0);
  const firstFlaggedAt = it === undefined ? undefined : next[it.key]?.firstFlaggedAt;
  return it?.waiting === true && firstFlaggedAt !== undefined
    ? { ...it, firstFlaggedAt }
    : undefined;
}

/** A site whose security check is stale or missing: what it last read, if anything. */
function staleText(site: WebsiteRow, n: number): string {
  const at = site.lastSecurityAuditAt;
  const when = at !== null && Number.isFinite(Date.parse(at)) ? pacificDay(new Date(at)) : null;
  if (when === null || (site.securityVulnsCritical === null && site.securityVulnsHigh === null))
    return "has no security check on record, so we cannot say what is open now";
  const had =
    n === 0
      ? "no critical or high vulnerability"
      : count(n, "critical or high vulnerability", "critical or high vulnerabilities");
  return `had ${had} at the last security check, ${when}; not checked lately, so we cannot say what is open now`;
}

function upkeepView(model: CockpitModel, s: CockpitSnapshot, now: Date): UpkeepView {
  const open = model.cards
    .filter((c) => c.site.status === "maintained")
    .map((c) => {
      // Freshness first (review round 4, C2): a count from an audit older than the
      // freshness window, or none at all, is not "none open", whatever it reads.
      const critical = c.site.securityVulnsCritical;
      const high = c.site.securityVulnsHigh;
      const fresh =
        freshWithin(c.site.lastSecurityAuditAt, PRODUCTION_STALE_DAYS, now) &&
        (critical !== null || high !== null);
      const onCard = c.items.find((i) => i.kind === "vuln");
      const held = onCard === undefined ? heldVuln(c.site, s, now) : undefined;
      return {
        card: c,
        fresh,
        n: (critical ?? 0) + (high ?? 0),
        item: onCard ?? held,
        waiting: onCard === undefined && held !== undefined,
      };
    })
    .filter((x) => !x.fresh || x.n > 0)
    .sort((a, b) => a.card.site.name.localeCompare(b.card.site.name));
  const deps = newestMeasured(s.nights, (c) => c.deps);
  return {
    automerged: overNights(s.nights, eventTotal("pr_automerged"), now),
    vulnsCleared: overNights(s.nights, eventTotal("vuln_cleared"), now),
    open: open.map(({ card, n, item, waiting, fresh }) => ({
      siteId: card.site.id,
      siteName: card.site.name,
      // Read after the site's name: "Delta has 2 critical or high vulnerabilities; …".
      text: fresh
        ? `has ${count(n, "critical or high vulnerability", "critical or high vulnerabilities")}; ${openText(item, waiting, n, now)}`
        : staleText(card.site, n),
    })),
    depsBehind:
      s.nights === null
        ? UNREADABLE
        : deps === null
          ? NOT_YET
          : `${deps.value.behind}, added up across the ${count(deps.value.sitesRead, "site", "sites")} read on the night of ${nightLabel(deps.night)} (one package behind on three sites counts three times)`,
  };
}

// ---- section 8: trends ----

/** How many `fleet_daily` nights the charts wait for; until then the section says
 *  how many it has collected. */
export const TREND_NIGHTS = 14;

/** The nights a trend axis spans, to the night expected by now (P1-87 PR 7b: 31, so the
 *  30 days a traffic tile counts both have a column, the newest day's as well). The 30-night
 *  counts elsewhere (WINDOW_NIGHTS) do not move. */
export const TREND_AXIS_NIGHTS = 31;

/** One night on a chart: its value, or null and why. Never 0 for a night with no count. */
export type TrendPoint = {
  value: number | null;
  note: string | null;
  /** Counted on an earlier ladder version: shaded as a break, never drawn. */
  earlier: boolean;
  /** The newest day of a traffic column, still being counted: drawn in outline. Set only on
   *  the traffic charts' points; absent (read as false) on the others. */
  partial?: boolean;
  /** A traffic day Search Console has no data for yet: hatched, never drawn. Set only on
   *  the traffic charts' points. */
  lag?: boolean;
};

export type TrendSeries = {
  name: string;
  /** Columns rather than a line: a night's own count, not a level carried over. */
  bars: boolean;
  /** Drawn in the Broken colour, the one series red is for. */
  broken: boolean;
  points: TrendPoint[];
};

export type TrendChart = {
  title: string;
  /** Its line in How we count. */
  term: string;
  /** Each night of the window, oldest first, as the page says it: "Oct 26". */
  nights: string[];
  series: TrendSeries[];
  /** The axis: 0 to a round number at or above the highest value. */
  low: number;
  high: number;
  /** A tick halfway up when that is a whole number, so a small level reads off the axis
   *  on a phone, where there is no hover (review round 2); null otherwise. */
  mid: number | null;
  /** The table's first column's heading: "Night", or "Day" for the traffic charts. */
  slotHeading: string;
  /** For screen readers, and anyone not reading the marks. */
  summary: string;
  /** Said under the chart: what its marks count, and any break or blank nights. */
  note: string;
};

export type TrendsView = {
  /** "Collecting: 3 of 14 nights", or the span the charts cover. */
  status: string;
  charts: TrendChart[] | null;
};

const NO_COUNT = "no count that night";
const UNREAD_NIGHT = "could not be read that night";
const NO_BASE = "no count the night before, so nothing to subtract";
const UNREAD_BASE = "the night before could not be read, so nothing to subtract";
const EARLIER = "sorted into levels by earlier rules";
/** A night on a ladder version above the newest night's (a rollback), not an earlier one (#1867). */
const OTHER = "sorted into levels by other rules";
/** A stored reason of a check that did not finish, in plain words (#1869): the reasons
 *  explainCoverage (src/fleet-daily/core.ts) writes, matched whole; any other text is not said. */
const COVERAGE_WORDS: Array<[RegExp, string]> = [
  [
    /^run \S+ was still running when this row was written$/,
    "still running when the night was written",
  ],
  [
    /^skipped by the guard: run \S+ ran it before this night's run began$/,
    "skipped by the guard, as it ran before this night's run began",
  ],
];
const NO_VERSION = "the nightly did not record which ladder rules it used";

const shiftNight = (night: string, days: number): string =>
  new Date(Date.parse(`${night}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** The smallest of 1, 2, 4, 6, 10, 20, 40, 60, 100, … at or above `n`: each but 1 is
 *  even, so the axis has a whole halfway tick, and a small fleet's 3 reads off a 0-4
 *  axis on a phone, where there is no hover (review round 3). */
function roundUp(n: number): number {
  if (!Number.isFinite(n) || n <= 1) return 1;
  for (let step = 1; ; step *= 10)
    for (const m of [2, 4, 6, 10]) if (m * step >= n) return m * step;
}

/** A short tick: 1000 and up in thousands (k), millions (M) or billions (B). Up to 999k it
 *  fits left of the plot in the shipped font (600k measured 22.02 units, 26.65 at
 *  Pragmatica's 21% extra, against 27); three-digit M and B labels would not, and no fleet
 *  count reaches them. roundUp makes every high a 2, 4, 6 or 10 times a power of ten, so
 *  the short form is exact; each chart's table keeps the full counts. */
export function tickLabel(n: number): string {
  if (n >= 1e9) return `${n / 1e9}B`;
  if (n >= 1e6) return `${n / 1e6}M`;
  if (n >= 1e3) return `${n / 1e3}k`;
  return String(n);
}

/** A count as stored, or null: a field missing or malformed in a hand-written or
 *  older row reads as unread, never as a number (review round 1), and so does a
 *  count below 0, which no night can have (review round 4). */
const finite = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
/** A block's value as a keyed object, or null: a malformed block reads as unread,
 *  never as an empty one whose every key is 0 (review round 4). */
const keyed = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
/** A key of a well-formed block: absent is 0, present must be a count. */
const keyOf = (block: unknown, key: string): number | null => {
  const o = keyed(block);
  if (o === null) return null;
  return key in o ? finite(o[key]) : 0;
};

type Reading = { value: number } | { value: null; note: string };
const point = (r: Reading, earlier = false): TrendPoint => ({
  value: r.value,
  note: r.value === null ? r.note : null,
  earlier,
});

/** Every check's sites on one night, summed over the checks; unread if any one check's
 *  count is. Shared by the trends' "Checks run" chart and the first screen's tile. */
export function checksRun(c: Counts): number | null {
  const columns = keyed(c.coverage.value);
  if (columns === null) return null;
  const all = Object.values(columns).map((m) => finite(keyed(m)?.["value"]));
  return all.some((v) => v === null) ? null : all.reduce<number>((a, v) => a + v!, 0);
}

/** Section 8 from the `fleet_daily` nights (newest first, as the reader returns them).
 *  Every night of the window is a slot: a night with no row, or a count that could
 *  not be read, is a gap with its reason, never 0. A running total's night is its
 *  rise over the calendar night before, so a gap also gaps the night after it. The
 *  level chart reads only nights counted on the newest night's ladder version; the
 *  others are marked as a break, never joined to its lines. */
export function trendsFromDaily(nights: OverviewNight[] | null, now: Date): TrendsView {
  if (nights === null) return { status: UNREADABLE, charts: null };
  /** The collecting line; it says when the nightly has stopped, as the charts' does. */
  const collecting = (n: number, older: boolean, since: string | null): TrendsView => ({
    status: `Collecting: ${n} of ${TREND_NIGHTS} nights${older ? ` in the last ${TREND_AXIS_NIGHTS}` : ""}; the charts start once all ${TREND_NIGHTS} are in${since === null ? "" : `; none counted since the night of ${nightLabel(since)}`}`,
    charts: null,
  });
  if (nights.length === 0) return collecting(0, false, null);
  const sorted = [...nights].sort((a, b) => b.night.localeCompare(a.night));
  const byNight = new Map(sorted.map((n) => [n.night, n.counts]));
  const newest = sorted[0]!.night;
  const expected = expectedNight(now);
  // To the night expected by now, so a nightly that stops shows as gaps at the end.
  const end = newest > expected ? newest : expected;
  const span = Math.min(TREND_AXIS_NIGHTS, nightsBetween(sorted.at(-1)!.night, end) + 1);
  const days = Array.from({ length: span }, (_, i) => shiftNight(end, i - span + 1));
  // The nights the charts would show, not every row: a nightly stopped for weeks has
  // rows older than the window, and they draw nothing (review round 2).
  const shown = days.filter((d) => byNight.has(d)).length;
  if (shown < TREND_NIGHTS)
    return collecting(shown, shown < nights.length, newest < expected ? newest : null);
  // The newest night that records its ladder version names the current one.
  const ladder = sorted.find((n) => typeof n.counts.ladderVersion === "number")?.counts
    .ladderVersion;

  const unread: TrendPoint = point({ value: null, note: UNREAD_NIGHT });
  /** The first null coverage column whose stored reason is one of the plain words (#1869). */
  const coverageWhy = (c: Counts): string | null => {
    for (const m of Object.values(keyed(c.coverage.value) ?? {})) {
      const col = keyed(m);
      if (col === null || col["value"] !== null || typeof col["reason"] !== "string") continue;
      const hit = COVERAGE_WORDS.find(([re]) => re.test(col["reason"] as string));
      if (hit !== undefined) return hit[1];
    }
    return null;
  };
  const noCount: TrendPoint = point({ value: null, note: NO_COUNT });
  /** A count read off one night's own row; `levels` reads only the current ladder. */
  const own = (read: (c: Counts) => unknown, levels = false) =>
    days.map((d) => {
      const c = byNight.get(d);
      if (c === undefined) return noCount;
      if (levels && typeof c.ladderVersion !== "number")
        return point({ value: null, note: NO_VERSION });
      if (levels && c.ladderVersion !== ladder)
        return point(
          {
            value: null,
            note:
              ladder !== undefined &&
              typeof c.ladderVersion === "number" &&
              c.ladderVersion > ladder
                ? OTHER
                : EARLIER,
          },
          true,
        );
      const v = finite(read(c));
      return v === null ? unread : point({ value: v });
    });
  /** A running total's rise over the calendar night before. A fall is not a night's
   *  count of anything (a lead later marked spam leaves the sent-on total), so it is
   *  a gap that says so, never a column below the axis (review round 1). */
  const riseOf = (pick: (c: Counts, p: Counts) => [unknown, unknown], fell: string) =>
    days.map((d) => {
      const c = byNight.get(d);
      if (c === undefined) return noCount;
      const p = byNight.get(shiftNight(d, -1));
      if (p === undefined) {
        return finite(pick(c, c)[0]) === null ? unread : point({ value: null, note: NO_BASE });
      }
      const [now, before] = pick(c, p);
      const v = finite(now);
      if (v === null) return unread;
      const base = finite(before);
      if (base === null) return point({ value: null, note: UNREAD_BASE });
      return point(v < base ? { value: null, note: fell } : { value: v - base });
    });
  const rise = (read: (c: Counts) => unknown, fell: string) =>
    riseOf((c, p) => [read(c), read(p)], fell);

  const tier = (t: Tier) => (c: Counts) => keyOf(keyed(c.sites.value)?.["tiers"], t);
  const checks = checksRun;
  /** The checks column: its sum, or the night's blank with a plain reason when one is stored (#1869). */
  const checksOwn = days.map((d) => {
    const c = byNight.get(d);
    if (c === undefined) return noCount;
    const v = checks(c);
    if (v !== null) return point({ value: v });
    const why = coverageWhy(c);
    return why === null ? unread : point({ value: null, note: `a check had no count: ${why}` });
  });
  const sentOn = (c: Counts) => keyed(c.leads.value)?.["notified"];
  /** The sent-on total on both nights when both hold `notifiedEver` (#1865), else `notified` on
   *  both: the two are never mixed in one difference. */
  const sentEver = (c: Counts) => keyed(c.leads.value)?.["notifiedEver"];
  const sentPick = (c: Counts, p: Counts): [unknown, unknown] =>
    finite(sentEver(c)) !== null && finite(sentEver(p)) !== null
      ? [sentEver(c), sentEver(p)]
      : [sentOn(c), sentOn(p)];
  const cleared = (c: Counts) => keyOf(c.events.value, "vuln_cleared");
  const vulnOpen = (c: Counts) => keyOf(c.signals.value, "vuln");

  const series = (name: string, points: TrendPoint[], bars = false, broken = false) => ({
    name,
    bars,
    broken,
    points,
  });
  const labels = days.map(nightLabel);
  const make = (
    title: string,
    s: TrendSeries[],
    note: string,
    o: { term?: string; slot?: "night" | "day"; extra?: string | null } = {},
  ): TrendChart => {
    const one = o.slot ?? "night";
    const many = one === "day" ? "days" : "nights";
    const vals = s
      .flatMap((x) => x.points.map((p) => p.value))
      .filter((v): v is number => v !== null);
    const said = s.map((x) => {
      const drawn = x.points.flatMap((p) => (p.value === null ? [] : [p.value]));
      if (drawn.length === 0) return `${x.name}: no ${one} drawn`;
      const at = x.points.map((p) => p.value !== null).lastIndexOf(true);
      const lo = Math.min(...drawn);
      const hi = Math.max(...drawn);
      const over = count(drawn.length, `${one} drawn`, `${many} drawn`);
      // One day drawn reads "on the 1 day drawn", not "on each of the 1 day drawn" (#2143).
      const flat = drawn.length === 1 ? `${lo} on the ${over}` : `${lo} on each of the ${over}`;
      return `${x.name}: ${lo === hi ? flat : `from ${lo} to ${hi} over the ${over}`}, ${x.points[at]!.value} on ${labels[at]}`;
    });
    const gaps = days.filter((_, i) => s.every((x) => x.points[i]!.value === null)).length;
    const earlier = s.some((x) => x.points.some((p) => p.earlier));
    const other = s.some((x) => x.points.some((p) => p.note === OTHER));
    const unversioned = s.some((x) => x.points.some((p) => p.note === NO_VERSION));
    // Any blank night that is not shaded, whatever its reason, is said under the chart (#1867).
    // A hatched day is not blank: it is drawn as a lag mark, and its words are said elsewhere.
    const blank = s.some((x) => x.points.some((p) => p.value === null && !p.earlier && !p.lag));
    const high = roundUp(Math.max(1, ...vals));
    return {
      title,
      term: o.term ?? "Trends",
      nights: labels,
      series: s,
      low: 0,
      high,
      mid: high >= 2 && high % 2 === 0 ? high / 2 : null,
      slotHeading: one === "day" ? "Day" : "Night",
      summary: `${said.join(". ")}. ${gaps === 0 ? `Every ${one} is drawn` : `${count(gaps, `${one} has`, `${many} have`)} no point; the table gives why`}.${o.extra ? ` ${o.extra}` : ""}`,
      note: [
        note,
        ...(earlier
          ? [
              `On the shaded nights, sites were sorted into levels by ${other ? "earlier or other" : "earlier"} rules, so those nights are left out rather than compared.`,
            ]
          : []),
        ...(blank
          ? [
              one === "day"
                ? "A blank day has no column; the table says why."
                : unversioned
                  ? `A blank ${one} has no count or could not be read, or did not record its rules; the table says why.`
                  : `A blank ${one} has no count or could not be read; the table says why.`,
            ]
          : []),
      ].join(" "),
    };
  };

  /** The three traffic charts, one column a day, each from its own guarded series (traffic.ts).
   *  The 14-night gate above applies to them too; a series that is not shown draws its days
   *  as blanks with their words, never as an absent chart. */
  const trafficCharts = (): TrendChart[] => {
    const words = (source: "visits" | "search"): TrafficWords => ({
      after: (night) => `no traffic reading since the night of ${nightLabel(night)}`,
      reason: (r) => trafficReasonWords(r, source),
    });
    const vr = readVisits(sorted);
    const sr = readSearch(sorted);
    const vis = visitsSlots(vr, days, words("visits"), expected);
    const imp = searchSlots(sr, days, words("search"), "impressions", expected);
    const clk = searchSlots(sr, days, words("search"), "clicks", expected);
    // A reading from an older night than the one expected by now: its last day was not
    // finished when it was taken, and the days after it have no count (#2141).
    const stale = (night: string | undefined): string =>
      night !== undefined && night < expected
        ? ` This reading is from the night of ${nightLabel(night)}, so the later days have no count.`
        : "";
    const asPoints = (slots: TrafficSlot[]): TrendPoint[] =>
      slots.map((x) => ({
        value: x.value,
        note: x.note,
        earlier: false,
        partial: x.partial,
        lag: x.lag,
      }));
    const first = nightLabel(days[0]!);
    /** What a traffic note says of its tile's sum. Whole when the axis shows the tile's
     *  window; when the axis starts after some of its days, it says where the axis starts,
     *  and does not blame the reading's date (PR 7b review round 1, correctness M1 and M2). */
    const tally = (dropped: number, droppedSum: number, tile: number, total: string) =>
      dropped === 0
        ? `; the ${tile} columns add up to the tile's ${total}.`
        : dropped >= tile
          ? `. All ${tile} of the tile's days fall before this chart starts on ${first}, so no column is drawn.`
          : droppedSum > 0
            ? `. The chart starts on ${first}, so ${dropped} of the tile's ${tile} days ${dropped === 1 ? "falls" : "fall"} before it, and the columns add up to less than the tile's ${total}.`
            : `. The chart starts on ${first}, so ${dropped} of the tile's ${tile} days ${dropped === 1 ? "falls" : "fall"} before it; ${dropped === 1 ? "that day" : "they"} counted none, so the columns still add up to the tile's ${total}.`;
    const visitsNote =
      vr.value === null
        ? "Each column is that day's engaged visits. A day with no reading says why in the table."
        : `Each column is that day's engaged visits across ${count(vr.value.sitesRead, "site", "sites")}${tally(vis.dropped, vis.droppedSum, 30, WHOLE.format(vr.value.current))}${vis.slots.some((s) => s.partial) ? ` The night of ${nightLabel(vr.value.night)} is still being counted, so its column is drawn in outline.` : ""}${stale(vr.value.night)}`;
    // The lag sentence names the hatch only when a hatch is drawn: some series sit on a row
    // older than the axis, so no lag day is on it (PR 7b review round 2, correctness minor 2).
    const searchNote = (
      what: string,
      total: (r: SearchReading) => number,
      read: { slots: TrafficSlot[]; dropped: number; droppedSum: number },
    ) =>
      sr.value === null
        ? `Each column is that day's ${what}. A day with no reading says why in the table.`
        : `Each column is that day's ${what} across ${count(sr.value.sitesRead, "site", "sites")}${tally(read.dropped, read.droppedSum, 28, WHOLE.format(total(sr.value)))}${read.slots.some((x) => x.lag) ? " Google's data lags about 3 days: the hatched days have none yet." : ""}${stale(sr.value.night)}`;
    // The summary (the chart's description, for a screen reader) names the partial day and
    // the lag days too, so it says what the marks do not (PR 7b review round 1, E).
    const partialSaid = (slots: TrafficSlot[]) => {
      const i = slots.findIndex((x) => x.partial);
      return i < 0 ? null : `${nightLabel(days[i]!)} is still being counted.`;
    };
    const lagSaid = (slots: TrafficSlot[]) => {
      const lagDays = days.filter((_, i) => slots[i]!.lag).map(nightLabel);
      // Never one day: only a current series has lag days, and it has all three (#2141).
      return lagDays.length === 0
        ? null
        : `Google has no data yet for ${lagDays.length} days, ${lagDays[0]} to ${lagDays.at(-1)}.`;
    };
    return [
      make(
        "Engaged visits, each day",
        [series("Engaged visits", asPoints(vis.slots), true)],
        visitsNote,
        { term: "Engaged visits", slot: "day", extra: partialSaid(vis.slots) },
      ),
      make(
        "Times shown in Google, each day",
        [series("Times shown in Google", asPoints(imp.slots), true)],
        searchNote("times shown in Google", (r) => r.impressions, imp),
        { term: "Times shown in Google", slot: "day", extra: lagSaid(imp.slots) },
      ),
      make(
        "Clicks through from Google, each day",
        [series("Clicks through from Google", asPoints(clk.slots), true)],
        searchNote("clicks through from Google", (r) => r.clicks, clk),
        { term: "Times shown in Google", slot: "day", extra: lagSaid(clk.slots) },
      ),
    ];
  };
  const lag = nightsBetween(newest, end);
  const missing = days.filter((d) => !byNight.has(d)).length;
  return {
    status: `The ${span} nights from ${nightLabel(days[0]!)} to ${nightLabel(end)}${missing > 0 ? `, ${missing} with no count (and the night after each on the charts of totals)` : ""}${lag > 0 ? `; none counted since the night of ${nightLabel(newest)}` : ""}`,
    charts: [
      // Each chart's note is the one place its marks are defined (review round 3: a
      // definition kept both here and in How we count drifted apart twice).
      make(
        "Broken and Attention sites, each night",
        [
          series("Broken", own(tier("broken"), true), false, true),
          series("Attention", own(tier("attention"), true)),
        ],
        "Each line is the number of sites at that level that night, by each site's worst open item.",
      ),
      make(
        "Checks run on sites, each night",
        [series("Checks run", checksOwn, true)],
        "Each column adds up, for each kind of check, the sites it checked that night: five checks on seven sites count 35.",
      ),
      make(
        "Submissions the client was emailed about, RSVPs included, each night",
        [
          series(
            "Client notified",
            riseOf(
              sentPick,
              "fewer than the night before: at least one the client was emailed about bounced, or was marked spam on a night counted the older way, so not drawn",
            ),
            true,
          ),
        ],
        "Each column is the night's change in the all-time count of submissions (leads, signups and RSVPs together) the client was emailed about, spam found later included. One whose email bounced takes one off the night that happened, and so does one later marked spam on nights counted the older way; a night that falls is left blank.",
      ),
      make(
        "Vulnerabilities: sites with an alert open, and sites cleared",
        [
          series("Sites cleared", rise(cleared, "lower than the night before, so not drawn"), true),
          series("Sites with an alert open", own(vulnOpen)),
        ],
        "The nightly does not count new vulnerabilities found, so the line shows sites whose vulnerability alert was on the Triage page that night. That leaves out a site whose alert is waiting on an automatic update and takes in sites still launching, so it need not match Open now. The columns are sites cleared that night: from one or more critical or high vulnerabilities to none.",
      ),
      ...trafficCharts(),
    ],
  };
}

/** Where a chart's marks go, in its own viewBox units: pure, so the page only draws. */
export type TrendGeometry = {
  width: number;
  height: number;
  /** The y of the axis's low and high ends. */
  baseline: number;
  top: number;
  /** The y of 0, where columns stand. */
  zero: number;
  /** The y of the chart's halfway tick, or null when it has none. */
  midY: number | null;
  plotLeft: number;
  plotRight: number;
  /** Each run in the order it is drawn (the last series first, so Broken is on top): its path, if
   *  it is a line, and its dots, together (#1866). A line is each unbroken run of a line series (a
   *  gap or an earlier night ends it); a night alone between gaps, and each line's newest point, is
   *  a dot. */
  marks: Array<{
    series: number;
    broken: boolean;
    d: string | null;
    dots: Array<{ x: number; y: number }>;
  }>;
  /** The middle night's label and the x it is centred on, or null with fewer than nine (#1869). */
  midNight: { x: number; label: string } | null;
  /** A column per night with a value; a 0 is a low column, so it never reads as a gap. */
  bars: Array<{ series: number; x: number; height: number; d: string; partial: boolean }>;
  /** Shaded bands over the nights of an earlier ladder version: the break. */
  earlier: Array<{ x: number; width: number }>;
  /** Hatched bands over the days Search Console has no data for yet (the traffic charts). */
  lag: Array<{ x: number; width: number }>;
  /** A rule at each edge of a band inside the plot, so the break shows where the band's
   *  shade is faint against the page (review round 1). */
  breaks: number[];
  /** One per night: its slot and what its hover target says. */
  slots: Array<{ left: number; width: number; x: number; title: string }>;
};

const r1 = (n: number): number => Math.round(n * 10) / 10;

/** The least height a column is drawn at, so a night of 0 shows as a low mark and
 *  only a night with no value is empty (review round 1). */
export const MIN_COLUMN = 2;
/** How far above the axis a line's 0 is drawn, so it reads apart from the axis (#1867). The value
 *  stays 0; only the geometry moves. */
export const MIN_LINE = 2;

/** A column from the zero line up to `top`: rounded at the data end, square at the base. */
function column(left: number, w: number, zero: number, top: number): string {
  const r = Math.min(4, w / 2, zero - top);
  const right = r1(left + w);
  return `M${left},${zero}V${r1(top + r)}Q${left},${top} ${r1(left + r)},${top}H${r1(right - r)}Q${right},${top} ${right},${r1(top + r)}V${zero}Z`;
}

export function trendGeometry(chart: TrendChart, width = 320, height = 132): TrendGeometry {
  const plotLeft = 31;
  const plotRight = width - 6;
  const top = 8;
  const baseline = height - 22;
  const first = chart.series[0]!.points;
  const n = first.length;
  const slot = (plotRight - plotLeft) / n;
  const xAt = (i: number) => r1(plotLeft + (i + 0.5) * slot);
  const range = chart.high - chart.low || 1;
  const yAt = (v: number) => r1(baseline - ((v - chart.low) / range) * (baseline - top));
  const zero = yAt(0);
  const marks: TrendGeometry["marks"] = [];
  const bars: TrendGeometry["bars"] = [];
  const barW = r1(Math.max(1, Math.min(24, slot - 2)));
  // The last series first, so the first (Broken, on the level chart) is drawn on top
  // where two lines meet (review round 1).
  [...chart.series.entries()].reverse().forEach(([si, s]) => {
    if (s.bars) {
      s.points.forEach((p, i) => {
        if (p.value === null) return;
        const top = r1(Math.min(yAt(p.value), zero - MIN_COLUMN));
        bars.push({
          series: si,
          x: xAt(i),
          height: r1(zero - top),
          d: column(r1(xAt(i) - barW / 2), barW, zero, top),
          partial: p.partial === true,
        });
      });
      return;
    }
    let run: Array<{ x: number; y: number; value: number }> = [];
    const close = () => {
      if (run.length === 1) {
        const only = { x: run[0]!.x, y: run[0]!.y };
        marks.push({ series: si, broken: s.broken, d: null, dots: [only] });
      } else if (run.length > 1) {
        const d = run.map((p, k) => `${k === 0 ? "M" : "L"}${p.x},${p.y}`).join("");
        // A run gets an end dot only when it holds the axis's newest night (#1867): a run that
        // stops before a gap is not "the latest".
        const end = run.at(-1)!;
        const newest = end.x === xAt(n - 1) ? [{ x: end.x, y: end.y }] : [];
        marks.push({ series: si, broken: s.broken, d, dots: newest });
      }
      run = [];
    };
    s.points.forEach((p, i) => {
      if (p.value === null) close();
      // A line at 0 is drawn MIN_LINE above the axis, so it is not lost in it (#1867); a
      // low value is lifted the same way, so no value reads below a 0 (review minors).
      else
        run.push({
          x: xAt(i),
          y: Math.min(yAt(p.value), zero - MIN_LINE),
          value: p.value,
        });
    });
    close();
  });
  const leftOf = (i: number) => r1(plotLeft + i * slot);
  const earlier: TrendGeometry["earlier"] = [];
  for (let i = 0; i < n; i++) {
    if (!first[i]!.earlier) continue;
    let j = i;
    while (j + 1 < n && first[j + 1]!.earlier) j++;
    earlier.push({ x: leftOf(i), width: r1(leftOf(j + 1) - leftOf(i)) });
    i = j;
  }
  const lag: TrendGeometry["lag"] = [];
  for (let i = 0; i < n; i++) {
    if (!first[i]!.lag) continue;
    let j = i;
    while (j + 1 < n && first[j + 1]!.lag) j++;
    // Rounded like every other coordinate: a difference of two rounded positions carries
    // float noise (27.399999999999977 reached the SVG, review round 1, N1).
    lag.push({ x: leftOf(i), width: r1(leftOf(j + 1) - leftOf(i)) });
    i = j;
  }
  const breaks = earlier
    .flatMap((e) => [e.x, r1(e.x + e.width)])
    .filter((x) => x > plotLeft && x < r1(plotRight));
  const say = (q: TrendPoint) =>
    q.value === null ? q.note! : q.note ? `${q.value}, ${q.note}` : String(q.value);
  const slots = first.map((p, i) => ({
    left: leftOf(i),
    width: r1(leftOf(i + 1) - leftOf(i)),
    x: xAt(i),
    // One reason said once when no series has a value that night.
    title: `${chart.nights[i]}: ${
      chart.series.every((s) => s.points[i]!.value === null && s.points[i]!.note === p.note)
        ? say(p)
        : chart.series.map((s) => `${s.name}: ${say(s.points[i]!)}`).join("; ")
    }`,
  }));
  // The middle night is labelled as well as the two ends, so a phone can place a column (#1869).
  const mid = n >= 9 ? Math.floor((n - 1) / 2) : -1;
  return {
    width,
    height,
    baseline,
    top,
    zero,
    midY: chart.mid === null ? null : yAt(chart.mid),
    plotLeft,
    plotRight,
    marks,
    midNight: mid < 0 ? null : { x: xAt(mid), label: chart.nights[mid]! },
    bars,
    earlier,
    lag,
    breaks,
    slots,
  };
}

// ---- the page ----

// ---- P1-87 PR 3: the first screen ----

export type HealthCheck = {
  name: HealthCheckName;
  pass: number;
  fail: number;
  /** The three kinds of unknown below, summed (the grey part of the bar). */
  unknown: number;
  notChecked: number;
  testFailed: number;
  noVerdict: number;
  total: number;
};
export type HealthView = {
  /** Maintained sites: the only ones the first screen counts. */
  sites: number;
  tiers: { ok: number; watch: number; attention: number; broken: number };
  /** In the sketch's order; each counts over the maintained sites. */
  checks: HealthCheck[];
  /** Entries the status line counts at a level that the bar does not (the field keeps its
   *  name; it carries off-care entries too), one per level and kind: `launching` (a site
   *  still launching) or `other` (a site not marked maintained). Empty when the bar counts
   *  every entry the status line does. */
  launching: Array<{ level: "broken" | "attention" | "watch"; count: number; kind: keyof OffCare }>;
};
export type NumberTile = {
  key: "visits" | "search" | "leads" | "spam" | "checks" | "deps" | "reports" | "shipped";
  /** Digits, or the model's NOT_YET / UNREADABLE words; never a 0 for a missing count. */
  value: string;
  measured: boolean;
  label: string;
  context: string | null;
  /** One point per night, oldest first; null is a night with no value (a gap). */
  spark: Array<number | null> | null;
};

/** Three kinds of unknown, never a pass: not checked lately (a stale or unstamped check),
 *  the Contact form test ran fresh and failed (not yet a verdict), and checked fresh with
 *  no verdict (no form, a partial scan, a deploy in progress, no deploy recorded...). */
export type UnknownKind = "notChecked" | "testFailed" | "noVerdict";
/** A check's verdict for one site: pass (true), fail (false), or the kind of unknown. */
export type Verdict = boolean | UnknownKind;

/** One maintained site's verdict on each of the seven checks (P1-87 PR 8b). */
export type SiteVerdicts = { siteId: string; verdicts: Record<HealthCheckName, Verdict> };

/** Maintained sites only (launching, pre-launch and archived sites never count). Live,
 *  Certificate, Deploy and Contact form read the cells the Live columns showed; the
 *  rest read the same fields and freshness rules their own alarms read. The health bars
 *  count from these verdicts, and `/fleet?check=` lists from them, so the two cannot
 *  disagree (P1-87 PR 8b). */
export function checkVerdicts(model: CockpitModel, live: LiveRow[], now: Date): SiteVerdicts[] {
  const sites = model.cards.filter((c) => c.site.status === "maintained").map((c) => c.site);
  const row = (s: WebsiteRow) => live.find((r) => r.siteId === s.id);
  // Security: a fresh audit with a count; none of critical or high is a pass.
  const security = (s: WebsiteRow): Verdict => {
    if (!freshWithin(s.lastSecurityAuditAt, PRODUCTION_STALE_DAYS, now)) return "notChecked";
    if (s.securityVulnsCritical === null && s.securityVulnsHigh === null) return "noVerdict";
    return (s.securityVulnsCritical ?? 0) + (s.securityVulnsHigh ?? 0) === 0;
  };
  // Accessibility: a pass needs a complete fresh scan (the alarm's rule, production-
  // signals.ts): every route scanned, both counts read, and the scan inside A11Y_STALE_DAYS.
  // A partial scan is unknown, whatever its count (the alarm raises coverage instead), and so
  // is a run that scanned no route (#1814).
  const a11y = (s: WebsiteRow): Verdict => {
    if (!freshWithin(s.a11yCheckedAt, A11Y_STALE_DAYS, now)) return "notChecked";
    if (
      s.a11yViolations === null ||
      s.a11yRoutesScanned === null ||
      s.a11yRoutesTotal === null ||
      s.a11yRoutesScanned < s.a11yRoutesTotal ||
      a11yRunScannedNoRoute(s.a11yRoutesTotal)
    )
      return "noVerdict";
    return s.a11yViolations === 0;
  };
  // Build and tests: the nightly smoke run, read within the production window.
  const build = (s: WebsiteRow): Verdict => {
    if (!freshWithin(s.lastSmokeAt, PRODUCTION_STALE_DAYS, now)) return "notChecked";
    if (s.smokeOk === null) return "noVerdict";
    return s.smokeOk === "pass";
  };
  // The Live, Certificate, Deploy and Contact form cells carry the same verdict; a
  // cell with no verdict is "not checked" unless its check was fresh (then "no verdict").
  const liveV = (s: WebsiteRow): Verdict => {
    const c = row(s)?.live;
    if (c === undefined) return "notChecked";
    if (c.ok !== null) return c.ok;
    return c.unsampled ? "noVerdict" : "notChecked";
  };
  const domain = (s: WebsiteRow): Verdict => row(s)?.domain.ok ?? "notChecked";
  const deploy = (s: WebsiteRow): Verdict => {
    const c = row(s)?.deploy;
    if (c === undefined) return "notChecked";
    if (c.ok !== null) return c.ok;
    return c.fresh ? "noVerdict" : "notChecked";
  };
  const form = (s: WebsiteRow): Verdict => {
    const c = row(s)?.forms;
    if (c === undefined) return "notChecked";
    if (c.ok !== null) return c.ok;
    if (!c.fresh) return "notChecked";
    return c.testFailed ? "testFailed" : "noVerdict";
  };
  return sites.map((s) => ({
    siteId: s.id,
    verdicts: {
      Live: liveV(s),
      Certificate: domain(s),
      Deploy: deploy(s),
      "Contact form": form(s),
      Security: security(s),
      Accessibility: a11y(s),
      "Build + tests": build(s),
    },
  }));
}

/** The health bars: each check's pass, fail and unknown counts over the maintained sites. */
export function healthView(
  model: CockpitModel,
  live: LiveRow[],
  now: Date,
  status?: StatusView,
): HealthView {
  const maintained = model.cards.filter((c) => c.site.status === "maintained");
  const tiers = { ok: 0, watch: 0, attention: 0, broken: 0 };
  for (const c of maintained) {
    if (c.tier === "healthy") tiers.ok++;
    else if (c.tier === "watch") tiers.watch++;
    else if (c.tier === "attention") tiers.attention++;
    else if (c.tier === "broken") tiers.broken++;
  }
  const sites = maintained.map((c) => c.site);
  const verdictRows = checkVerdicts(model, live, now);
  const checks = HEALTH_CHECK_NAMES.map((name) => {
    const v = verdictRows.map((r) => r.verdicts[name]);
    const count = (k: UnknownKind) => v.filter((x) => x === k).length;
    const notChecked = count("notChecked");
    const testFailed = count("testFailed");
    const noVerdict = count("noVerdict");
    return {
      name,
      total: v.length,
      pass: v.filter((x) => x === true).length,
      fail: v.filter((x) => x === false).length,
      unknown: notChecked + testFailed + noVerdict,
      notChecked,
      testFailed,
      noVerdict,
    };
  });
  // Built from the status line's own entries that are not maintained sites, so a misspelt
  // status is never named "launching" (review round 2, M4).
  const launching = status
    ? (["broken", "attention", "watch"] as const).flatMap((level) => {
        const o = status.counts.offCare[level];
        return [
          ...(o.launching > 0 ? [{ level, count: o.launching, kind: "launching" as const }] : []),
          ...(o.other > 0 ? [{ level, count: o.other, kind: "other" as const }] : []),
        ];
      })
    : [];
  return { sites: sites.length, tiers, checks, launching };
}

/** The status line's off-care entries the bar does not count (its launching sites and its
 *  sites not marked maintained, carried in `HealthView.launching`), in words: "plus 1
 *  launching site at Attention" or "plus 2 sites not marked maintained at Watch"; null
 *  when the bar and the status line agree. */
export function launchingClauses(
  launching: HealthView["launching"],
): Array<{ text: string; term: string }> {
  const LEVEL_NAME = { broken: "Broken", attention: "Attention", watch: "Watch" } as const;
  const KIND = {
    launching: { words: ["launching site", "launching sites"], term: "Launching sites" },
    other: {
      words: ["site not marked maintained", "sites not marked maintained"],
      term: "Sites not marked maintained",
    },
  } as const;
  // Each clause carries the How-we-count term for its own kind (review round 4, correctness n1).
  return launching.map((l) => {
    const { words, term } = KIND[l.kind];
    return { text: `${count(l.count, words[0], words[1])} at ${LEVEL_NAME[l.level]}`, term };
  });
}

/** The first screen's checks, in the sketch's order. */
export const HEALTH_CHECK_NAMES = [
  "Live",
  "Certificate",
  "Deploy",
  "Contact form",
  "Security",
  "Accessibility",
  "Build + tests",
] as const;
export type HealthCheckName = (typeof HEALTH_CHECK_NAMES)[number];

/** Each check's slug in `/fleet?check=<slug>` (P1-87 PR 8b). Typed over every name, so a
 *  check cannot lack one; distinctness is pinned by the tests. */
export const CHECK_SLUGS: Record<HealthCheckName, string> = {
  Live: "live",
  Certificate: "certificate",
  Deploy: "deploy",
  "Contact form": "contact-form",
  Security: "security",
  Accessibility: "accessibility",
  "Build + tests": "build-tests",
};

/** The check a `?check=` slug names, or null for any slug no check has (an inherited key
 *  such as "constructor" is none). */
export function checkNameForSlug(slug: string): HealthCheckName | null {
  for (const name of HEALTH_CHECK_NAMES) if (CHECK_SLUGS[name] === slug) return name;
  return null;
}

/** The six number tiles: this month's leads, the spam stopped, last night's checks, the
 *  dependency updates merged, the client reports sent, and the changes shipped. Each
 *  unmeasured tile reads its model words; a sparkline is a gap for a night with no value. */
/** The checks tile's words when last night has no count (its value is never an older night's). */
const NO_LAST_NIGHT_COUNT = "no count for last night";

/** The checks tile's sparkline: the last 14 calendar nights ending at `end`, oldest first,
 *  built from the nights themselves (not the trends charts, which wait for all 14), with
 *  null for a night that has no row or no count (a gap, never 0). Null when no night in
 *  the 14 has a count at all. */
function nightSpark(
  counted: Array<{ night: string; v: number | null }>,
  end: string,
): Array<number | null> | null {
  const days = Array.from({ length: TREND_NIGHTS }, (_, i) => {
    const d = new Date(`${end}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - (TREND_NIGHTS - 1 - i));
    return d.toISOString().slice(0, 10);
  });
  const series = days.map((day) => counted.find((x) => x.night === day)?.v ?? null);
  return series.some((v) => v !== null) ? series : null;
}

/** The checks summed over the last `WINDOW_NIGHTS` calendar nights ending at `end`:
 *  K is calendar nights from the oldest summed row to `end`, and a night inside that
 *  span with no count is said, never counted as 0. */
function checksOverWindow(
  counted: Array<{ night: string; v: number | null }>,
  end: string,
): string | null {
  // A night newer than `end` (a row written before 6am Pacific, while `end` is still
  // yesterday) is outside the window, so it is neither summed nor counted in the span.
  const summed = counted.filter(
    (x): x is { night: string; v: number } =>
      x.v !== null &&
      nightsBetween(x.night, end) >= 0 &&
      nightsBetween(x.night, end) < WINDOW_NIGHTS,
  );
  const total = summed.reduce((a, x) => a + x.v, 0);
  const oldest = summed.reduce((a, x) => (x.night < a ? x.night : a), end);
  const span = nightsBetween(oldest, end) + 1;
  const missing = span - summed.length;
  // One night with no gap is the value itself: a context that repeats it says nothing.
  if (span === 1 && missing === 0) return null;
  return `${WHOLE.format(total)} over the last ${WHOLE.format(span)} nights${missing > 0 ? `; ${WHOLE.format(missing)} with no count` : ""}`;
}

/** P1-87 PR 7a: what a traffic tile says when its series is not shown (a stored reason is
 *  never printed: a Google error's text can carry an account, so it maps to words or none). */
const TRAFFIC_UNMEASURED: Record<TrafficReason, { value: string; context: string | null }> = {
  "not collected": { value: NOT_YET, context: null },
  "not readable": { value: UNREADABLE, context: null },
  "not configured": {
    value: UNREADABLE,
    context: "Google Analytics is not set up for the nightly",
  },
  "no site read": { value: UNREADABLE, context: "no site could be read" },
  malformed: { value: UNREADABLE, context: "the stored reading is not in the expected shape" },
};

const WHOLE = new Intl.NumberFormat("en-US");

/** A traffic chart's word for a day with no count: the tile's words, in lower case. The
 *  search chart's "not configured" names Google, not Analytics (as its tile does). */
function trafficReasonWords(r: TrafficReason, source: "visits" | "search"): string {
  const u = TRAFFIC_UNMEASURED[r];
  const context =
    source === "search" && r === "not configured"
      ? "Google is not set up for the nightly"
      : u.context;
  const head = u.value.toLowerCase();
  return context === null ? head : `${head}: ${context}`;
}

/** The engaged visits' comparison with the 30 days before, in words: "up 9%", "down 8%",
 *  "about the same" at 0% after rounding, and "none" when the 30 days before had none. */
function againstBefore(current: number, previous: number): string {
  if (previous === 0) return "none in the 30 days before";
  // Multiply before dividing: (x / y) * 100 can land just under a half (14.499…), which rounds
  // down, where (x * 100) / y is exact (P1-87 PR 7a, review round 1).
  const p = Math.round((Math.abs(current - previous) * 100) / previous);
  if (p === 0) return "about the same as the 30 days before";
  return `${current > previous ? "up" : "down"} ${WHOLE.format(p)}% on the 30 days before`;
}

/** The night a traffic series is as of, said only when it is older than the expected night. */
const asOfClause = (night: string, expected: string): string =>
  night < expected ? `; as of the night of ${nightLabel(night)}` : "";

/** The two traffic tiles, from the guarded reads (traffic.ts), each from its own series. */
function trafficTiles(nights: OverviewNight[] | null, now: Date): [NumberTile, NumberTile] {
  const expected = expectedNight(now);
  const visits = readVisits(nights);
  const search = readSearch(nights);
  const visitsTile: NumberTile =
    visits.value === null
      ? {
          key: "visits",
          label: "engaged visits, last 30 days",
          measured: false,
          spark: null,
          ...TRAFFIC_UNMEASURED[visits.reason],
        }
      : {
          key: "visits",
          label: "engaged visits, last 30 days",
          measured: true,
          value: WHOLE.format(visits.value.current),
          context: `${againstBefore(visits.value.current, visits.value.previous)} · ${count(visits.value.sitesRead, "site", "sites")}${asOfClause(visits.value.night, expected)} · our nightly included`,
          spark: null,
        };
  const searchTile: NumberTile =
    search.value === null
      ? {
          key: "search",
          label: "times shown in Google, 28 days",
          measured: false,
          spark: null,
          // This tile is Search Console, not Analytics: the GA words would name the wrong source.
          ...TRAFFIC_UNMEASURED[search.reason],
          ...(search.reason === "not configured"
            ? { context: "Google is not set up for the nightly" }
            : {}),
        }
      : {
          key: "search",
          label: "times shown in Google, 28 days",
          measured: true,
          value: WHOLE.format(search.value.impressions),
          context: `${WHOLE.format(search.value.clicks)} clicks through · ${count(search.value.sitesRead, "site", "sites")}${asOfClause(search.value.night, expected)}`,
          spark: null,
        };
  return [visitsTile, searchTile];
}

export function numbersView(
  s: CockpitSnapshot,
  leads: LeadsView,
  reports: ReportsView,
  now: Date,
): NumberTile[] {
  const leadsTile: NumberTile = {
    key: "leads",
    label: "leads sent to clients this month",
    measured: leads.leadsSent.thisMonth !== null,
    value:
      leads.leadsSent.thisMonth === null ? UNREADABLE : WHOLE.format(leads.leadsSent.thisMonth),
    context:
      leads.leadsSent.allTime === null
        ? null
        : leads.since === null
          ? `${WHOLE.format(leads.leadsSent.allTime)} all time`
          : `${WHOLE.format(leads.leadsSent.allTime)} since ${leads.since}`,
    spark: null,
  };
  // Never added to the screened count (How we count, "Stopped before storage"): the
  // stopped count is as of the newest night and the screened count is live, so a sum
  // would mix two clocks. The tile is the stopped count; screened is said beside it.
  const stopped = leads.stoppedAllTime;
  // The count is whole-formatted with commas (#2111), so a measured count is digits and commas.
  const stoppedMeasured = /^[\d,]+$/.test(stopped);
  const spamTile: NumberTile = {
    key: "spam",
    label: "spam submissions stopped before storage, all time",
    measured: stoppedMeasured,
    value: stopped,
    context:
      [
        ...(stoppedMeasured && leads.stoppedAsOf !== null ? [`as of ${leads.stoppedAsOf}`] : []),
        // "More" needs a stopped count to add to: unmeasured, the clause is left out.
        ...(stoppedMeasured && leads.allTime !== null
          ? [`${WHOLE.format(leads.allTime.screened)} more screened after arriving`]
          : []),
      ].join("; ") || null,
    spark: null,
  };
  // "Last night" is the expected night only: an older night's count never stands in
  // for it (the newest counted night is said in the context instead).
  const lastNight = expectedNight(now);
  const counted = (s.nights ?? []).map((n) => ({ night: n.night, v: checksRun(n.counts) }));
  const lastValue = counted.find((x) => x.night === lastNight)?.v ?? null;
  // Only a night up to last night: a newer row (before 6am Pacific) is not "the newest
  // counted" in one tile while the others leave it out (review round 3, M1).
  const newestCounted = counted.find(
    (x): x is { night: string; v: number } => x.v !== null && x.night <= lastNight,
  );
  const checksTile: NumberTile = {
    key: "checks",
    label: "checks run last night",
    measured: lastValue !== null,
    value:
      s.nights === null
        ? UNREADABLE
        : lastValue !== null
          ? WHOLE.format(lastValue)
          : newestCounted === undefined
            ? NOT_YET
            : NO_LAST_NIGHT_COUNT,
    context:
      lastValue !== null
        ? checksOverWindow(counted, lastNight)
        : newestCounted === undefined
          ? null
          : `${WHOLE.format(newestCounted.v)} on the night of ${nightLabel(newestCounted.night)}`,
    spark: nightSpark(counted, lastNight),
  };
  const deps = windowFigure(s.nights, eventTotal("pr_automerged"), now, lastNight);
  const depsTile: NumberTile = {
    key: "deps",
    label: "dependency updates merged",
    measured: deps.value !== NOT_YET && deps.value !== UNREADABLE,
    value: deps.value,
    context: deps.context,
    spark: null,
  };
  const reportsTile: NumberTile = {
    key: "reports",
    label: "client reports sent",
    measured: reports.sent !== null,
    value: reports.sent === null ? UNREADABLE : WHOLE.format(reports.sent.real),
    context:
      reports.sent === null
        ? null
        : `${WHOLE.format(reports.sent.approvedFirst)} approved by one of us first`,
    spark: null,
  };
  const shipped = windowFigure(s.nights, (c) => c.prsMerged.value, now, lastNight);
  const shippedTile: NumberTile = {
    key: "shipped",
    label: "changes shipped to the maintenance stack",
    measured: shipped.value !== NOT_YET && shipped.value !== UNREADABLE,
    value: shipped.value,
    context: shipped.context,
    spark: null,
  };
  return [
    ...trafficTiles(s.nights, now),
    leadsTile,
    spamTile,
    checksTile,
    depsTile,
    reportsTile,
    shippedTile,
  ];
}

/** A sparkline's marks, in its own viewBox units: one polyline per run of nights with a
 *  value, a dot for a lone night, and nothing for a gap. Zero is the axis. */
export function sparkGeometry(
  spark: Array<number | null>,
  width = 120,
  height = 24,
): { lines: string[]; dots: Array<{ x: number; y: number }> } {
  const values = spark.filter((v): v is number => v !== null);
  const top = Math.max(1, ...values);
  // A flat series (every value equal, zero included) is drawn at the middle: at the top
  // it reads as an underline on the text above it (review round 2, nit 9).
  const flat = values.every((v) => v === values[0]);
  const step = spark.length > 1 ? width / (spark.length - 1) : 0;
  const lines: string[] = [];
  const dots: Array<{ x: number; y: number }> = [];
  let run: Array<{ x: number; y: number }> = [];
  const flush = () => {
    if (run.length === 1) dots.push(run[0]!);
    else if (run.length > 1) lines.push(run.map((p) => `${p.x},${p.y}`).join(" "));
    run = [];
  };
  spark.forEach((v, i) => {
    if (v === null) return flush();
    const p = {
      x: Math.round(i * step * 10) / 10,
      y: flat ? height / 2 : Math.round((height - (v / top) * height) * 10) / 10,
    };
    run.push(p);
  });
  flush();
  // A flat line reads as a rule between sections; a dot on its last night marks it as data
  // (P1-87 minors, #2062). A line that already ends in a dot (a lone point) gets no second.
  const lastIndex = spark.reduce<number>((at, v, i) => (v === null ? at : i), -1);
  if (flat && lastIndex >= 0) {
    const end = { x: Math.round(lastIndex * step * 10) / 10, y: height / 2 };
    if (!dots.some((d) => d.x === end.x && d.y === end.y)) dots.push(end);
  }
  return { lines, dots };
}

/** P1-87 PR 4: the Lately feed. One line: `text`, then the site when one is named. */
export type LatelyLine = {
  /** P1-87 PR 8a, item 7: the line's identity in the list, so a refresh animates only a new line.
   *  Made from the rank, the stamp, the site and the text; a repeat in the same list gets `#2`. A
   *  line whose words can change while it is the same line (a site's leads that day, a night's
   *  run) is keyed by the rank and what it is instead (P1-87 minors, #2167). */
  key: string;
  atIso: string;
  /** The stamp whole: `whenDate` then `whenTime`, one space apart. */
  when: string;
  /** "Mon", or "Mon Oct 20," from six Pacific days back: the column's first line. */
  whenDate: string;
  /** "12:00pm", Pacific. */
  whenTime: string;
  text: string;
  site: string | null;
};

/** The feed's cap: the newest this many lines (sketch 3). */
export const LATELY_LINES = 8;

/** The feed's plain words for a recorded event; any other type shows its own summary. */
const PLAIN_EVENT: Partial<Record<FleetEvent["type"], string>> = {
  pr_automerged: "Dependency update merged",
  vuln_cleared: "Vulnerability cleared",
  cert_renewed: "Certificate renewed",
  ci_recovered: "Build + tests back to passing",
  site_launched: "Site launched, now in our care",
  report_sent_with_override: "Report sent with an override",
  site_deployed: "Deploy published",
  prismic_sync_opened: "Prismic sync PR opened",
};

/** The backup line, formatted from the event's own counts (P1-87 PR 9), so it never
 *  depends on the stored summary. A data shape that does not hold two whole numbers
 *  drops the counts rather than printing a guess. */
function backupText(data: unknown): string {
  const d = (data ?? null) as { tables?: unknown; rows?: unknown } | null;
  const whole = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0;
  if (d && whole(d.tables) && whole(d.rows))
    return `Backup restored in rehearsal: ${WHOLE.format(d.tables)} ${plural(d.tables, "table", "tables")}, ${WHOLE.format(d.rows)} ${plural(d.rows, "row", "rows")}`;
  return "Backup restored in rehearsal";
}

const LATELY_WHEN = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  weekday: "short",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

/** "Nov 9", for a line old enough that its weekday alone would repeat within the feed. */
const LATELY_DATE = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  month: "short",
  day: "numeric",
});

/** Lines this many Pacific days old or more carry their date: a 7-day window holds two
 *  days with each weekday, so "Mon" alone reads the same at both ends. */
const LATELY_DATED_DAYS = 6;

/** "Sun 11:45pm": the weekday and the time, Pacific, as the sketch has it; from
 *  `LATELY_DATED_DAYS` before `now`, "Mon Nov 9, 6:07pm". Split into its date and its
 *  time, so the page can wrap the column after the date. */
/** The zone's short name ("PDT" or "PST") for the instant. */
const LATELY_ZONE = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  timeZoneName: "short",
});

function latelyWhen(iso: string, now: Date): { whenDate: string; whenTime: string } {
  const at = new Date(iso);
  const parts = LATELY_WHEN.formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  // On the night the clocks go back, the repeated hour reads the same twice: the instant an hour
  // either side has the same wall time, so both stamps end with the zone (#2072). Found by the
  // wall time, not the date, so no other stamp changes.
  const wall = LATELY_WHEN.format(at);
  const repeated = [-1, 1].some(
    (h) => LATELY_WHEN.format(new Date(at.getTime() + h * 60 * 60 * 1000)) === wall,
  );
  const zone = repeated
    ? ` ${LATELY_ZONE.formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? ""}`
    : "";
  const time = `${get("hour")}:${get("minute")}${get("dayPeriod").toLowerCase()}${zone}`;
  const days = Math.round(
    (Date.parse(`${pacificYmd(now)}T00:00:00Z`) - Date.parse(`${pacificYmd(at)}T00:00:00Z`)) /
      DAY_MS,
  );
  if (days < LATELY_DATED_DAYS) return { whenDate: get("weekday"), whenTime: time };
  const date = LATELY_DATE.formatToParts(at)
    .map((p) => p.value)
    .join("");
  return { whenDate: `${get("weekday")} ${date},`, whenTime: time };
}

/** The `reportId` an event names in its detail, when it names one. */
function eventReportId(e: FleetEvent): string | null {
  const d = e.data as { reportId?: unknown } | null;
  return d !== null && typeof d === "object" && typeof d.reportId === "string" ? d.reportId : null;
}

/** "a, b and c" for a short list of words. */
export const listWords = (xs: readonly string[]): string =>
  xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

/** The Lately feed as the page reads it: the lines, and the sources whose read failed,
 *  named in the order the page says them ("events", "reports", "leads", "the nightly"). */
export type Lately = {
  lines: LatelyLine[];
  unreadable: string[];
  /** One line for the panel's heading when no backup rehearsal is recorded lately, else null
   *  (#2205). Never set while the events read failed: the unreadable line says that instead. */
  backupNote: string | null;
};

/** The site a feed line names when the site is no longer listed. */
const GONE_SITE = "A site no longer listed";

/** The panel's line when the newest backup rehearsal (`ts`, or none in the window) is more than
 *  two nights before the expected night; null while it is recent enough. */
function backupRehearsalNote(ts: string | null, now: Date): string | null {
  if (ts === null) return "No backup rehearsal recorded in the last 7 days.";
  // The night the writer dates the rehearsal by (nightOf), not the expected night of its
  // time: a real one at 10pm PT is that night, not the one before (#2205).
  let night: string;
  try {
    night = nightOf(ts);
  } catch {
    return "No backup rehearsal recorded in the last 7 days.";
  }
  if (night >= shiftNight(expectedNight(now), -2)) return null;
  return `No backup rehearsal recorded since ${nightLabel(night)}.`;
}

/** P1-87 PR 4: the Lately feed, the newest `LATELY_LINES` of the last
 *  `RECENT_EVENTS_DAYS` days, from the events, the reports sent, the leads delivered
 *  and the newest night's step results. A lead line names the site and counts; it
 *  never reads a visitor's name, email, phone, message, extra fields, source or utm.
 *  A sweep is not an event line: the nightly shows its steps. A failed read is named
 *  in `unreadable`, never shown as nothing recorded. Pure. */
export function latelyView(
  s: CockpitSnapshot,
  siteName: (id: string) => string | null,
  now: Date,
): Lately {
  const unreadable: string[] = [];
  if (s.gaps.includes("feed events")) unreadable.push("events");
  if (s.reports === null) unreadable.push("reports");
  if (s.submissions === null) unreadable.push("leads");
  if (s.nights === null) unreadable.push("the nightly");
  const since = now.getTime() - RECENT_EVENTS_DAYS * DAY_MS;
  // A report or lead names its site as the leads panel does: a site no longer listed.
  // A blank current name is no name (P1-87 minors, #2079): it falls back as a site gone does.
  const known = (id: string): string | null => {
    const n = siteName(id);
    return n === null || n.trim() === "" ? null : n;
  };
  const siteOf = (id: string): string => known(id) ?? GONE_SITE;
  const found: Array<{
    t: number;
    rank: number;
    id: string | null;
    line: Omit<LatelyLine, "key">;
  }> = [];
  // `id` names a line whose words (and time) can change while it stays the same line: a site's
  // leads that day, a night's run. Its key is then the id alone, so a refresh that changes its
  // count does not slide it in as new (P1-87 minors, #2167). A line without one is keyed by
  // its words, so a report that bounces after it was sent slides in as new: that is news.
  const push = (iso: string, text: string, site: string | null, rank: number, id?: string) => {
    const t = Date.parse(iso);
    if (!Number.isFinite(t) || t < since) return;
    const w = latelyWhen(iso, now);
    found.push({
      t,
      rank,
      id: id ?? null,
      line: { atIso: iso, when: `${w.whenDate} ${w.whenTime}`, ...w, text, site },
    });
  };
  // Events (rank 0). An override's report is said by its event alone (rank 1 skips it).
  // The deploys come from their own read (P1-87 PR 9), so they sit beside the other events.
  const events = [...(s.feedEvents ?? []), ...(s.feedDeploys ?? [])].filter(
    (e) => e.type !== "fleet_swept",
  );
  // An event names its site as stored when the site is gone; a blank stored name reads as
  // "A site no longer listed", as a report does. The stored name is trimmed before it is
  // tested, so a name of spaces is no name.
  const eventSite = (e: FleetEvent): string | null => {
    const stored = e.siteName?.trim() || null;
    return e.siteId === null ? stored : (known(e.siteId) ?? stored ?? GONE_SITE);
  };
  // An override's event outlives a bounce, so its line says the report bounced too (#1852).
  const bounced = new Set(
    (s.reports ?? []).filter((r) => r.deliveryStatus === "bounced").map((r) => r.reportId),
  );
  const eventText = (e: FleetEvent): string => {
    if (e.type === "backup_verified") return backupText(e.data);
    const text = PLAIN_EVENT[e.type] ?? e.summary;
    const reportId = eventReportId(e);
    return e.type === "report_sent_with_override" && reportId !== null && bounced.has(reportId)
      ? `${text}, then bounced`
      : text;
  };
  const named = new Set(events.map(eventReportId).filter((x): x is string => x !== null));
  // A launch (#2071): a site_launched event and the Launch report sent for the same site on the
  // same Pacific day are one line, at the later of the two. With two such reports, the launch's
  // own is the one sent nearest to it. The line then says the report, so the report's own
  // line and its override event's are both skipped.
  const launchReports = (s.reports ?? []).filter(
    (r) =>
      r.reportType === "Launch" &&
      r.sentAt !== null &&
      isTime(r.sentAt) &&
      r.withdrawnAt === null &&
      !isTestSend(r),
  );
  const overridden = new Set(
    events.filter((e) => e.type === "report_sent_with_override").map(eventReportId),
  );
  const launchWords = (r: ReportRow): string => {
    const how = r.sendOverride || overridden.has(r.reportId) ? "sent with an override" : "sent";
    return `${r.reportType.toLowerCase()} report ${how}${r.deliveryStatus === "bounced" ? ", then bounced" : ""}`;
  };
  const launchOf = new Map<FleetEvent, ReportRow>();
  const folded = new Set<string>();
  for (const e of events) {
    if (e.type !== "site_launched" || e.siteId === null || !isTime(e.ts)) continue;
    const away = (r: ReportRow) => Math.abs(Date.parse(r.sentAt!) - Date.parse(e.ts));
    const launch = launchReports
      .filter(
        (r) =>
          !folded.has(r.reportId) &&
          r.siteId === e.siteId &&
          pacificYmd(new Date(r.sentAt!)) === pacificYmd(new Date(e.ts)),
      )
      .sort((a, b) => away(a) - away(b))[0];
    if (launch === undefined) continue;
    launchOf.set(e, launch);
    folded.add(launch.reportId);
    named.add(launch.reportId);
  }
  for (const e of events) {
    const launch = launchOf.get(e);
    if (launch === undefined) {
      const reportId = e.type === "report_sent_with_override" ? eventReportId(e) : null;
      if (reportId !== null && folded.has(reportId)) continue;
      push(e.ts, eventText(e), eventSite(e), 0);
      continue;
    }
    const later = Date.parse(launch.sentAt!) > Date.parse(e.ts) ? launch.sentAt! : e.ts;
    push(later, `${eventText(e)}; ${launchWords(launch)}`, eventSite(e), 0);
  }
  // The newest rehearsal in the window, and whether it is stale: its night is more than two
  // before the expected one (#2205). The feed read keeps the newest one, so the cap cannot hide it.
  const rehearsed = events
    .filter((e) => e.type === "backup_verified" && isTime(e.ts) && Date.parse(e.ts) >= since)
    .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))[0];
  const backupNote = unreadable.includes("events")
    ? null
    : backupRehearsalNote(rehearsed?.ts ?? null, now);
  // Reports sent (rank 1): not a test send, not withdrawn. A bounced one never reached the
  // client, so its line says so (#1852).
  for (const r of s.reports ?? []) {
    if (r.sentAt === null || r.withdrawnAt !== null || isTestSend(r)) continue;
    if (named.has(r.reportId)) continue;
    const back = r.deliveryStatus === "bounced";
    const how = r.sendOverride
      ? `sent with an override${back ? ", then bounced" : ""}`
      : back
        ? "bounced"
        : "sent";
    // A report whose override event is not in the feed says so, so the override is not lost (#2075).
    push(r.sentAt, `${r.reportType} report ${how}`, siteOf(r.siteId), 1);
  }
  // Leads delivered (rank 2): one line per site per Pacific day, at its newest. A lead
  // outside the window is dropped before it is grouped, and the day is dated, so a
  // lead on the same day of an earlier year never joins this one's line.
  const delivered = new Map<string, { key: string; siteId: string; n: number; newest: string }>();
  for (const r of s.submissions ?? []) {
    if (
      r.submittedAt === null ||
      Date.parse(r.submittedAt) < since ||
      !isLeadFormType(r.formType) ||
      !ACCEPTED.has(storedStatus(s, r)) ||
      r.notifyStatus !== "sent"
    )
      continue;
    const key = `${r.siteId}|${pacificYmd(new Date(r.submittedAt))}`;
    const g = delivered.get(key) ?? { key, siteId: r.siteId, n: 0, newest: r.submittedAt };
    g.n += 1;
    if (Date.parse(r.submittedAt) > Date.parse(g.newest)) g.newest = r.submittedAt;
    delivered.set(key, g);
  }
  for (const g of delivered.values())
    push(
      g.newest,
      g.n === 1 ? "Lead delivered" : `${g.n} leads delivered`,
      siteOf(g.siteId),
      2,
      `leads|${g.key}`,
    );
  // The nightly (rank 3): the newest night expected by now, one line per step with a result.
  const expected = expectedNight(now);
  const night = (s.nights ?? []).find((n) => n.night <= expected);
  if (night !== undefined) {
    const at = night.counts.run?.startedAt;
    // A step with no result is counted in neither figure and makes no line.
    const results = NIGHTLY_STEPS.flatMap((step) => {
      const r = night.counts.steps[step.file];
      return r === undefined || r === null ? [] : [{ step, r }];
    });
    if (at !== undefined && results.length > 0) {
      const ran = results.filter((x) => ranToEnd(x.r)).length;
      // The night is always one line: its first two steps that did not run to the end,
      // named in step order, and a count of any more. Never one line per step.
      const notRan = results.filter((x) => !ranToEnd(x.r));
      const named = notRan.slice(0, 2).map(({ step, r }) => `${step.short}: ${outcomeText(r)}`);
      const more = notRan.length - named.length;
      if (more > 0) named.push(`${more} more did not`);
      const tail = named.length === 0 ? "" : ` (${named.join("; ")})`;
      push(
        at,
        `Nightly run: ${ran} of ${count(results.length, "step", "steps")} ran to the end${tail}`,
        null,
        3,
        `nightly|${night.night}`,
      );
    }
  }
  const used = new Set<string>();
  const lines = found
    .sort((a, b) => b.t - a.t || a.rank - b.rank)
    .slice(0, LATELY_LINES)
    .map((x) => {
      const base =
        x.id !== null
          ? `${x.rank}|${x.id}`
          : `${x.rank}|${x.line.atIso}|${x.line.site ?? ""}|${x.line.text}`;
      let key = base;
      for (let n = 2; used.has(key); n++) key = `${base}#${n}`;
      used.add(key);
      return { ...x.line, key };
    });
  return { lines, unreadable, backupNote };
}

export type OverviewView = {
  status: StatusView;
  /** P1-87 PR 3: the first screen's fleet health and number tiles. */
  health: HealthView;
  numbers: NumberTile[];
  live: LiveRow[];
  leads: LeadsView;
  reports: ReportsView;
  nightly: NightlyView;
  upkeep: UpkeepView;
  /** Section 7: PRs merged in the stack's own repo. */
  prsMerged: string;
  /** Section 8: the charts from `fleet_daily`, or how many nights are collected. */
  trends: TrendsView;
  /** P1-87 PR 4: the first screen's third panel, the Lately feed. */
  lately: Lately;
  /** P1-87 PR 5b: the site ticker, one entry per maintained site, worst first. */
  ticker: TickerEntry[];
  /** P1-87 PR 5a: the first screen's "The nightly audit" bar (cycle.ts). */
  cycle: CycleView;
  /** How many `fleet_daily` nights the page has, in words ("1 night", "at least 33
   *  nights" once the reader's cap is reached); null when they could not be read. */
  nightsCollected: string | null;
};

/** The snapshot with its nightly rows only up to the night expected by now (#2066). A row
 *  for a later night (before 6am Pacific, the night after the expected one) is left out
 *  until 6am, so every reader on the page names the same newest night. */
export function nightsToExpected(snapshot: CockpitSnapshot, now: Date): CockpitSnapshot {
  if (snapshot.nights === null) return snapshot;
  const expected = expectedNight(now);
  return { ...snapshot, nights: snapshot.nights.filter((n) => n.night <= expected) };
}

/** The overview from the snapshot. Pure: every number is a test against fixture rows. */
export function overviewFromSnapshot(snapshot: CockpitSnapshot, now: Date): OverviewView {
  const s = nightsToExpected(snapshot, now);
  const model = cockpitModelFromSnapshot(s, now);
  const names = new Map((s.sites ?? []).map((x) => [x.id, x.name]));
  const status = (r: SubmissionRow) => storedStatus(s, r);
  const live = liveRows(model, s.submissions, status, now);
  // A blank name is no name, here as in the Lately feed (P1-87 minors, #2079).
  const nameOf = (id: string): string | null => {
    const n = names.get(id);
    return n === undefined || n.trim() === "" ? null : n;
  };
  const leads = leadsView(s, (id) => nameOf(id) ?? "A site no longer listed", status, now);
  const reports = reportsView(model, s.reports, now);
  const trends = trendsFromDaily(s.nights, now);
  const statusV = statusView(model, live, s.reports !== null, now);
  return {
    status: statusV,
    health: healthView(model, live, now, statusV),
    numbers: numbersView(s, leads, reports, now),
    live,
    leads,
    reports,
    nightly: nightlyView(s, now),
    upkeep: upkeepView(model, s, now),
    prsMerged: overNights(s.nights, (c) => c.prsMerged.value, now),
    trends,
    lately: latelyView(s, nameOf, now),
    ticker: tickerView(model, s.slugById, now),
    // The bar reads its own run's night, which can be the newest row before 6am (the run
    // is written at 6:07am UTC), so it takes the snapshot as it is, not the filtered nights.
    cycle: cycleView(snapshot, now, NIGHTLY_STEPS, outcomeText),
    // Every night written, tonight's too: a count of rows, not a reading of the newest one. The
    // reader takes the newest OVERVIEW_NIGHTS rows, so a full read is a floor.
    nightsCollected:
      snapshot.nights === null
        ? null
        : snapshot.nights.length >= OVERVIEW_NIGHTS
          ? `at least ${OVERVIEW_NIGHTS} nights`
          : count(snapshot.nights.length, "night", "nights"),
  };
}

/** The verdicts from the snapshot, built the way `overviewFromSnapshot` builds its bars'
 *  live rows, so `/fleet?check=` and the overview's bar read the same verdicts (P1-87 PR 8b). */
export function checkVerdictsFromSnapshot(
  s: CockpitSnapshot,
  model: CockpitModel,
  now: Date,
): SiteVerdicts[] {
  const live = liveRows(model, s.submissions, (r) => storedStatus(s, r), now);
  return checkVerdicts(model, live, now);
}

/** The ladder, in four lines (section 6). */
export const LADDER_LINES: readonly string[] = [
  "Broken: a visitor or a client is affected now, such as a site that does not answer, or leads not reaching the client.",
  "Attention: fix this week. Nobody outside is affected yet, but someone will be if it waits.",
  "Watch: we keep an eye on it. Nothing to do yet.",
  'OK: nothing for us to act on at the last checks. A vulnerability waiting on an automatic update is listed on the overview under Open now, and a cell that reads "not checked lately" says what we could not confirm.',
];

const STALE = `A result more than ${count(PRODUCTION_STALE_DAYS, "day", "days")} old`;

/** The page's own "How we count": one line for every number it shows. The page marks
 *  each number's label with `data-term`, and a test holds the two sets equal. */
export const HOW_WE_COUNT: ReadonlyArray<{ term: string; text: string }> = [
  {
    term: "Sites in our care",
    text: "Sites on a maintenance plan. Sites still launching are not counted until they go live.",
  },
  {
    term: "Broken, attention, watch",
    text: "How many sites sit at each level of the ladder (explained on How this works), by each site's worst open item; each count opens that group on the Triage page. These are the Triage page's counts, so they include any row it lists that is not among the sites in our care (a site whose plan status is misspelt, say). A Broken one is named with how long ago its oldest open Broken item was first flagged. Items not tied to one site are counted on their own, and open the Triage page's list of them.",
  },
  {
    term: "Waiting for your yes",
    text: "Every report draft ready for your approval on a site in our care, however many one site has: the same drafts as the Waiting column in Client reports. The count opens the Triage page's approval group when there is one. A site that also has something worse shows its drafts under that level instead, so when every draft is on such a site the count opens the table in the overview's Client reports.",
  },
  {
    term: "Live",
    text: `The address resolves (the URL probe) and its pages answer (the browser check, which opens pages on the site). The time beside it is the older of the two checks; in the status line, the oldest across our sites. ${STALE} reads "not checked lately". "No page sampled" means the address answers and the browser check ran but found no page to try, so whether pages answer is not measured.`,
  },
  {
    term: "Certificate",
    text: `Days left on the site's security certificate (the padlock), from the nightly domain check: the days it counted, less the whole days since it ran. Not the domain registration. ${CERT_ATTENTION_DAYS} days or fewer is shown in bold and puts the site at Attention; ${CERT_BROKEN_DAYS} or fewer is Broken. Certificates renew on their own at about 30 days left, sometimes a few days later, so a count above Attention is renewal within its usual lag, not an alarm; at Attention renewal is late, and we find out why. "Domain does not answer, or no working certificate" means a fresh check found no address or no working certificate: Broken.`,
  },
  {
    term: "Deploy",
    text: `The latest production deploy (the newest version published to the live site), from the nightly deploy check. ${STALE} reads "not checked lately".`,
  },
  {
    term: "Forms",
    text: `The nightly live form test sends a real test entry through the form. ${STALE} reads "not tested lately", never "passed". The test itself is being fixed: until it is, a failure is shown but is not a verdict, and it does not change the site's level. "No result" means the test gave no verdict: the site has no form, or the test skipped it. "Last real lead" is the newest submission accepted as real; for an RSVP or signup form it says "submission", since those are not leads.`,
  },
  {
    term: "Level",
    text: "The site's place on the ladder, explained on How this works.",
  },
  {
    term: "Sites passing each check",
    text: "On the first screen, each check's bar shows how many of the sites in our care pass it, out of how many. The solid part, from the left, is the sites that pass. The grey part after it (dotted in high-contrast mode) is the sites that neither pass nor fail: the sum of the three kinds below, test failed, no verdict and not checked. A site that fails is in neither part; the count says how many fail.",
  },
  {
    term: "Failing",
    text: "A site fails a check when a fresh result is a fault: an address or page not answering (Live), a certificate at Attention or Broken (Certificate), a latest deploy that failed (Deploy), a critical or high vulnerability in a fresh audit (Security), a failed build or smoke run (Build + tests), or violations in a complete accessibility scan (Accessibility). A failed form test is not failing; it is the next entry.",
  },
  {
    term: "Test failed, not yet a verdict",
    text: "The nightly form test failed on a fresh run. The test itself is being fixed, so the failure is shown but does not count as a site failing, and it does not change the site's level. Only the Contact form check has this kind.",
  },
  {
    term: "No verdict",
    text: "A fresh check ran and gave no answer, so it neither passes nor fails: no page sampled (Live); a deploy in progress or with no deploy recorded (Deploy); no form result, because the site has no form or the test skipped it (Contact form); a partial accessibility scan, or a scan with a count unread (Accessibility); an audit with both counts unread (Security); a smoke run with no result (Build + tests).",
  },
  {
    term: "Not checked",
    text: `A check older than its window, so it is not known now: ${count(PRODUCTION_STALE_DAYS, "day", "days")} for most checks, and ${count(A11Y_STALE_DAYS, "day", "days")} for the accessibility scan. A result older than that reads "not checked lately" (or "not tested lately" for the form). A check that never ran is not checked too.`,
  },
  {
    term: "Launching sites",
    text: "Sites still launching are not in our care until they go live, so the bar does not count them. The status line counts them at the level they sit at, and the note under the bar says how many, for each level.",
  },
  {
    term: "Sites not marked maintained",
    text: "Sites whose plan status is not marked maintained (a misspelt status, say). They are not in our care, so the bar does not count them. The status line counts them at the level they sit at, and the note under the bar says how many, for each level.",
  },
  {
    term: "Submissions",
    text: "Everything a site's forms received and stored. This month counts from the 1st, Pacific time. The tables by site count all time.",
  },
  {
    term: "Site with the most submissions",
    text: "The site with the most submissions, and its share of all submissions, all time. One site can hold far more than the rest (an RSVP form, say), so every site's own count sits in the overview's table.",
  },
  {
    term: "Accepted as real",
    text: "Leads, signups and RSVPs kept as real: new, read or archived. Only contact, inquiry and reservation forms bring leads; a newsletter signup or an RSVP is not one.",
  },
  { term: "Client notified", text: "Of those, how many the client was emailed about." },
  { term: "Screened as spam", text: "Caught automatically after it arrived." },
  { term: "Marked spam by hand", text: "Marked spam by one of us." },
  {
    term: "Stopped before storage",
    text: "Submissions stopped by the hidden field and the timing check, never stored. All time is from the newest nightly count, dated beside it; it is never added to the spam counts. This month is kept in whole days by UTC time, not Pacific, so it starts at 4 or 5pm Pacific on the last day of the month before.",
  },
  {
    term: "Per site",
    text: "The same counts for each site, all time, the biggest first.",
  },
  {
    term: "Reports sent",
    text: 'Reports that went out to clients, less every test send (one whose approval is marked "test send", as the August ones were) and every report whose email bounced; those are counted apart as bounced, since they never reached the client. Approved first means one of us said yes before it went; the rest went without that yes, as a Maintenance report with nothing wrong does on its due date.',
  },
  {
    term: "Checks per report",
    text: "The checks a Maintenance report lists, from the report's own wording, each with the nightly step that proves it. A check that does not apply to a site (the CMS check, on a site without one) is left out of that site's report, and Google Indexed shows only when it passed.",
  },
  {
    term: "Lighthouse",
    text: `Google's Lighthouse audit scores each site out of 100 in four areas. Each figure is the middle score for that area across our sites on a maintenance plan (half score higher, half lower), worked out for each area on its own. The date is the oldest audit behind them. ${STALE} is left out of the middle score; when no score is that recent, the middle reads "not checked lately".`,
  },
  {
    term: "Next report due",
    text: "The earlier of the next Maintenance and Testing report, from each site's schedule. A report past its due day reads as overdue, with how many days it has waited; one due today reads as due today.",
  },
  {
    term: "When the nightly runs",
    text: "Worked out from the schedule the nightly runs on, in Pacific time, so they move with daylight saving.",
  },
  {
    term: "Steps",
    text: "Each step's result on the night named, when it last finished, and how many sites it reached. A step that runs to the end can still find problems; what it found is in the overview's tables. Last finished is the last time it stamped a site; for a step that stamps none, the nightly run it last finished in. Reached is the most sites one of its checks stamped, dated by the night it was counted; the backup, the Prismic sync and the report drafts keep no count of sites, so they say what they reach instead.",
  },
  {
    term: "Scale",
    text: "How many kinds of check ran on the night named (each stamps the sites it reached), and the most sites any one of them reached.",
  },
  {
    term: "Runs completed",
    text: `Of the nightly steps that finished on the nights we have counted within the last ${WINDOW_NIGHTS}, how many ran to the end. A step that runs to the end can still find problems; what it found is in the overview's tables. "The last K nights" counts calendar nights back from the newest, here and in every window on these pages; a night with no count, or a row with no step result, is said as not recorded, and a night written while every step was still running is said as such. Last night's count is expected from 6am Pacific: when the newest count is older than that, this line counts the nights since as not recorded, and each window is dated by the night it ends on. Every count ends on the night expected by now, so before 6am Pacific last night's row is left out even if it is already written; the nightly audit's bar, "Nights counted", and "Last finished" for a step that stamps sites include that run before then.`,
  },
  {
    term: "Dependency updates merged",
    text: "Dependency updates opened by Renovate, our update bot, and merged, whether it merged one itself or one of us did, counted each night. A window needs two nights to subtract, so with one night it says when counting started.",
  },
  {
    term: "Sites cleared of vulnerabilities",
    text: "Counted once each time a site goes from one or more critical or high vulnerabilities to none, however many it cleared; counted the same way, over the nights.",
  },
  {
    term: "Open now",
    text: `Critical and high vulnerabilities on each site, and what is fixing them. One in a package the site uses directly waits up to ${count(DIRECT_VULN_WAIT_DAYS, "day", "days")} for an automatic update; one deeper in the packages waits for Monday's weekly package refresh, plus ${count(LOCKFILE_SETTLE_DAYS, "day", "days")}. After its date, a direct one comes to us and a deeper one moves to Watch, and comes back to us once ${TRANSITIVE_ATTENTION_WINDOWS} weekly refreshes have passed with the site still flagged. A count from a security check more than ${count(PRODUCTION_STALE_DAYS, "day", "days")} old reads "not checked lately".`,
  },
  {
    term: "Major-version upgrades waiting",
    text: "Packages a major version behind (a release that may need changes to adopt), added up across the sites whose packages were read that night, from the newest nightly count, dated beside it: one package behind on three sites counts three times.",
  },
  {
    term: "PRs merged",
    text: "PRs (pull requests: proposed code changes) merged into the maintenance stack (the code that runs these checks and sends the reports), counted each night.",
  },
  {
    term: "Trends",
    text: `Drawn from the nightly counts once ${TREND_NIGHTS} of the last ${TREND_AXIS_NIGHTS} nights have them; until then the section says how many it has, and when the nightly last counted if it has stopped. Each chart covers up to the last ${TREND_AXIS_NIGHTS} calendar nights, to the night expected by now, and the note under it says what its marks count. Google's data lags about three days, so each search chart's 28 days end three days before the night, and the days Google has no data for yet are hatched. A night with no count, or a count that could not be read, is blank, never a zero, and the table under each chart says why; a column at the axis is a real 0. A count kept as an all-time total is drawn as its change over the night before, so the night after a blank night is blank too. The rules that sort sites into levels have changed twice (the ladder in October, then the live-site checks), so on the level chart a night sorted by earlier rules is shaded and left out rather than compared.`,
  },
  {
    term: "Engaged visits",
    text: "The engaged sessions Google Analytics counts on each site, for each day, as the nightly writes them and added across the sites it could read (the first screen's tile says how many). Our own nightly's visits are included. The tile counts the last 30 days and sets them against the 30 before; each column is one day, and the newest day is still being counted, so its column is drawn in outline.",
  },
  {
    term: "Times shown in Google",
    text: "Search Console's impressions (how often a page of a site was shown in Google's search results) and clicks (how often a visitor clicked through from them), for each day, as the nightly writes them and added across the sites it could read. The tile and the charts count the 28 days that end three days before the night, because Google's data lags about three days; the days Google has no data for yet are hatched.",
  },
  {
    term: "Nights counted",
    text: `How many nights the nightly has written its counts for; the page reads the newest ${OVERVIEW_NIGHTS}, so past that it says "at least". The counts over a window (dependency updates merged, sites cleared, PRs merged) need two nights to subtract; the rest read one night.`,
  },
  {
    term: "Lately",
    text: "The newest 8 lines from the last 7 days, Pacific time: fleet events (a dependency update merged, a vulnerability cleared, a certificate renewed, and the like; a deploy is listed only when no dependency update merged on its site in the hour before it, since that merge's line already says the site changed), reports sent (or bounced, when the email never reached the client), leads delivered, and the night the tiles count (before 6am, the night before last). A lead line names its site and how many, never who sent it. The nightly is one line saying how many of its steps ran to the end, naming up to two steps that did not run to the end and how many more did not; a sweep is shown only as those steps. A line from six Pacific calendar days back carries its date (Wed Oct 21, 12:00pm), so two days with the same weekday never read alike. A test send and a withdrawn report are not listed. A report sent with an override says so. Under the heading, one line says when no backup rehearsal is recorded: since the night of the newest one, when that is more than two nights back, or in the last 7 days when none is. When a source could not be read, the panel says so, and does not read as nothing recorded.",
  },
  {
    term: "The nightly audit bar",
    text: "The nightly audit's eight steps, in the order they run: Backup, CMS check, CMS sync, Security, Site checks, Build and tests, Live forms, Report drafts. Once the night is recorded, a filled step ran to the end, and any other step says how it ended. Before that, a filled step is shown as finished, from the sites' stamps, because a stamp proves a step finished, not that it passed. Mid-run, a step counts as finished once at least two maintained sites carry its stamp from tonight, or one when the last night that counted it reached only one site, or when only one site is in our care, so a single site re-tested by hand does not move the bar. A step with a time is one that stamps the sites, and it shows a time only when a stamp from that night is in; Backup, CMS sync and Report drafts leave no time. The striped span is the step running now, or one of two steps when a step that leaves no time sits before the next. During the run the page re-reads every 2 minutes while the tab is visible, and again once the run's five hours are up or the next start has come, so a page left open shows the result. A run that starts late is timed from when it really began, once that is recorded; until then, or if it could not be recorded, its usual start time stands in. Five hours after the run started, with no record for its night, the bar says the run was not recorded, unless the next start comes first.",
  },
  {
    term: "Every site (the ticker)",
    text: "Every site in our care, worst first: a site that is not OK says why, and an OK site gives its Google Lighthouse performance score, or its last deploy when it has no score. It moves slowly, stops while you point at it, and has a pause button. While you move through it with the keyboard it stands still as a list. For anyone whose device asks for less motion it stands still, and the sites are listed one after another.",
  },
];
