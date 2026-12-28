import type { Db } from "../db/client.js";
import { listSites, listSiteSlugs, listAllReports } from "../db/fleet-state.js";
import {
  countUnreplayedDeadLettersBySlug,
  oldestUnreplayedDeadLetterBySlug,
} from "../db/deadletter.js";
import { listAllSubmissions } from "../db/submissions.js";
import { listFleetEvents, type FleetEventType } from "../db/fleet-events.js";
import { listScreenOutBucketsSince, screenOutsSince } from "../db/screenouts.js";
import { readDigestState, readCockpitRollup } from "../db/digest-state.js";
import { listRecentProspectAudits } from "../db/prospect-audits.js";
import { readCockpitVersion } from "../db/cockpit-version.js";
import { orElse } from "./or-else.js";
import { prismicAckNamesReport } from "../alerts/digest-collectors.js";
import { readLatestDeps, readOverviewNights } from "../fleet-daily/read.js";
import { readNightlyStart } from "../fleet-daily/start.js";
import type { SubmissionRow } from "../reports/submission-row.js";
import { isTestSender } from "../reports/lead-source.js";
import { SNAPSHOT_FIELD_MAX } from "./submission-rules.js";
import {
  DEPLOY_AFTER_MERGE_MS,
  RECENT_AUDITS_LIMIT,
  RECENT_EVENTS_DAYS,
  RECENT_EXCLUDED_TYPES,
  RECENT_EVENTS_LIMIT,
  SNAPSHOT_SCREENOUT_DAYS,
  deploysToShow,
  type CockpitSnapshot,
} from "./snapshot-views.js";

/**
 * The cockpit's working set, read once per session (the root layout's load) and
 * kept in the browser, so navigating between its pages needs no server round trip
 * (home base `briefs/2026-10-21-cockpit-one-snapshot.md`). Every page derives its
 * view from this in `snapshot-views.ts`, which mirrors what the per-page loaders in
 * `page-data.ts` read; a parity test runs both against the same database.
 *
 * Every read starts at once, so on a `Db` opened with `batchReads` the whole
 * snapshot is ONE `client.batch` to Turso. Never selected: `sites.header_image`
 * (not in `SITE_COLUMNS`), `prospect_audits.result_json` (the listing's own select)
 * and `reports.rendered_html` (the list reads select only whether one exists).
 *
 * Failures degrade as the page loaders' do, page by page, and none fails the whole
 * snapshot. A read that some page cannot do without (the sites everywhere but
 * `/audits`, the reports on `/s/:slug`, the submissions on `/submissions`, the
 * audits list) becomes null here, so that page answers 502 while the pages that
 * do without it still render. Every read that fell back is named in `gaps`, and
 * the cockpit then makes the next navigation a full load, which reads again, as
 * every navigation did before the snapshot.
 */
export async function loadCockpitSnapshot(
  db: Db,
  now: Date,
  baseUrl: string,
): Promise<CockpitSnapshot> {
  const gaps: string[] = [];
  /** `orElse`, and the read's name in `gaps` when it fell back. */
  const read = <T>(name: string, f: () => Promise<T>, fallback: T): Promise<T> =>
    orElse(f, GAP as T).then((v) => {
      if (v !== (GAP as T)) return v;
      gaps.push(name);
      return fallback;
    });
  const [
    version,
    sites,
    slugs,
    reports,
    digest,
    rollup,
    recentEvents,
    feedEvents,
    feedDeploys,
    deadLetters,
    deadLetterOldest,
    submissions,
    screenOuts,
    audits,
    deps,
    nights,
    nightlyStart,
  ] = await Promise.all([
    // First, in the same read batch as the rest, so it is the version of exactly
    // these rows. Should the batch fail and its reads run one by one, first still
    // means the version is never newer than a row (client.ts): a write between
    // them reads as a change on the next check, never as "unchanged".
    read<number | null>("version", () => readCockpitVersion(db), null),
    read("sites", () => listSites(db), null),
    read("sites", () => listSiteSlugs(db), null),
    read<CockpitSnapshot["reports"]>("reports", () => listAllReports(db), null),
    read("digest", () => readDigestState(db), {}),
    read("rollup", () => readCockpitRollup(db), null),
    // P1-87 PR 9, review C1: no deploys here either. `/fleet`'s Recently lane folds the
    // deploys in from `feedDeploys` under the same rule as the overview's feed.
    read(
      "events",
      () =>
        listFleetEvents(db, {
          sinceIso: new Date(now.getTime() - RECENT_EVENTS_DAYS * 86_400_000).toISOString(),
          limit: RECENT_EVENTS_LIMIT,
          excludeTypes: RECENT_EXCLUDED_TYPES,
        }),
      [],
    ),
    // P1-87 PR 4: the same week, without the sweeps, which can fill `recentEvents`' cap.
    read(
      "feed events",
      async () => {
        const sinceIso = new Date(now.getTime() - RECENT_EVENTS_DAYS * 86_400_000).toISOString();
        // #2205: the newest backup rehearsal is read on its own, so a busy week cannot push it
        // past the cap and the feed's backup line (or its "no rehearsal" note) lies. Both reads
        // start together, so they share one batch to the store.
        const [recent, rehearsal] = await Promise.all([
          listFleetEvents(db, {
            sinceIso,
            limit: RECENT_EVENTS_LIMIT,
            excludeTypes: LATELY_EXCLUDED_TYPES,
          }),
          listFleetEvents(db, { sinceIso, limit: 1, types: ["backup_verified"] }),
        ]);
        return [...recent, ...rehearsal.filter((e) => !recent.some((r) => r.id === e.id))];
      },
      [],
    ),
    // P1-87 PR 9: the same week's deploys, read on their own (so they cannot fill the
    // feed's read above), then left out where a dependency merge on their site came
    // first (`deploysToShow`). Under the same gap name, so an unread feed still says so.
    // #2193: read from an hour before the week, so a merge just before the week's start
    // still hides the deploy just after it; `deploysToShow` lists the week's deploys only.
    read(
      "feed events",
      async () => {
        const since = now.getTime() - RECENT_EVENTS_DAYS * 86_400_000;
        return deploysToShow(
          await listFleetEvents(db, {
            sinceIso: new Date(since - DEPLOY_AFTER_MERGE_MS).toISOString(),
            limit: 500,
            types: ["site_deployed", "pr_automerged"],
          }),
          new Date(since).toISOString(),
        );
      },
      [],
    ),
    read<ReadonlyMap<string, number>>(
      "dead letters",
      () => countUnreplayedDeadLettersBySlug(db),
      new Map(),
    ),
    read<ReadonlyMap<string, string>>(
      "dead letter ages",
      () => oldestUnreplayedDeadLetterBySlug(db),
      new Map(),
    ),
    read("submissions", () => listAllSubmissions(db), null),
    read<CockpitSnapshot["screenOuts"]>(
      "screen-outs",
      () => listScreenOutBucketsSince(db, screenOutsSince(now, SNAPSHOT_SCREENOUT_DAYS)),
      null,
    ),
    read<CockpitSnapshot["audits"]>(
      "audits",
      () => listRecentProspectAudits(db, RECENT_AUDITS_LIMIT),
      null,
    ),
    // P1-78c: a week of fleet_daily rows by primary key; absent, the dependency alarm is.
    read<CockpitSnapshot["deps"]>("fleet-daily", () => readLatestDeps(db), null),
    // P1-78g: a month of fleet_daily nights for the overview; absent, its counts say so.
    read<CockpitSnapshot["nights"]>("fleet-daily", () => readOverviewNights(db), null),
    // #2087: the newest night's run start, so the bar times a late fallback run from when it began.
    read<CockpitSnapshot["nightlyStart"]>("fleet-daily", () => readNightlyStart(db), null),
  ]);
  return {
    takenAt: now.toISOString(),
    version,
    baseUrl,
    gaps: [...new Set(gaps)],
    // Both reads or neither: a slug map without its sites (or the reverse) would
    // 404 a site that exists.
    sites:
      sites === null || slugs === null
        ? null
        : sites.map((site) => ({
            // The editor shows only whether a key is set ("The stored key never
            // reaches the page", lib/site/view.ts), so the key never enters the
            // snapshot.
            ...site,
            mailchimpApiKey: site.mailchimpApiKey === null ? null : MAILCHIMP_KEY_REDACTED,
            // The acked drift report only answers "is this tonight's report?", so
            // the server answers it and the text stays here (#1679). The ack's
            // expiry is still read in the browser, against the browser's clock.
            prismicAckDrift: null,
            prismicAckNamesReport: prismicAckNamesReport(site),
          })),
    slugById: new Map((slugs ?? []).map((r) => [r.id, r.slug])),
    reports,
    digest,
    rollup,
    recentEvents,
    feedEvents,
    feedDeploys,
    deadLetters,
    deadLetterOldest,
    submissions: submissions === null ? null : boundLeadText(submissions.rows),
    rawSubmissionEnums: submissions?.raw ?? new Map(),
    screenOuts,
    audits,
    deps,
    nights,
    nightlyStart,
  };
}

/** The Lately feed's read leaves out the nightly's sweeps: they are the nightly's own
 *  steps, shown there, and up to three a night would fill the feed's cap. It leaves out
 *  deploys too: they are read on their own (`feedDeploys`, P1-87 PR 9), so a burst of
 *  them cannot push the week's other events out of this read. */
const LATELY_EXCLUDED_TYPES: readonly FleetEventType[] = ["fleet_swept", "site_deployed"];

/** `read`'s marker for a read that fell back. */
const GAP = Symbol("gap");

/** How much lead text the snapshot may carry. Visitors write these fields, through
 *  every client site's public form, nothing at ingest bounds them, and the snapshot
 *  rides in every cockpit page, so a few crafted posts must not be able to push
 *  every page past the function's response limit (6 MB).
 *
 *  - One field: at most `SNAPSHOT_FIELD_MAX` characters. The longest real message
 *    on 2026-10-21 was 7,924 characters (681 rows).
 *  - All of them: at most `SNAPSHOT_TEXT_BUDGET`, counted as the bytes SvelteKit's
 *    serialiser writes (`charCost`), newest lead first. A lead past it keeps its
 *    row, its status, its reasons, the first 80 characters of its name, email
 *    and phone, and what the lead rule reads of its email and source page
 *    (`emailPastBudget`, `originPastBudget`), so every count
 *    (leads included, #2296), status and reason filter holds and a search by
 *    sender still finds it; its message and other text become one constant
 *    marker, which the serialiser writes once however many rows hold it. A search
 *    for words in an older lead's message misses it while the budget is spent.
 *    All 681 rows' text came to about 0.2 MB on 2026-10-21.
 *
 *  Neither has cut a real lead yet; when one does, the marker says so, and the
 *  whole lead is still in Turso. */
export { SNAPSHOT_FIELD_MAX };
export const SNAPSHOT_TEXT_BUDGET = 1_500_000;
export const TEXT_PAST_BUDGET =
  "[cut by the cockpit: too much lead text to send; the whole lead is in Turso]";

const FREE_TEXT = [
  "name",
  "email",
  "phone",
  "message",
  "extraFields",
  "sourceUrl",
  "utm",
  "spamReason",
  "bounceMessage",
] as const satisfies readonly (keyof SubmissionRow)[];
export const SNAPSHOT_FREE_TEXT: readonly string[] = FREE_TEXT;

/** What one character costs once serialised (devalue, then UTF-8): `<`, the
 *  control characters and the line separators are written as `\uXXXX`, a quote or
 *  backslash is escaped, and anything past ASCII takes up to four bytes. */
function charCost(code: number): number {
  if (code === 0x3c || code < 0x20 || code === 0x2028 || code === 0x2029) return 6;
  if (code === 0x22 || code === 0x5c) return 2;
  return code > 0x7f ? 4 : 1;
}

/** What a string costs once serialised, as `charCost` counts it. */
function costOf(value: string): number {
  let cost = 0;
  for (let i = 0; i < value.length; i++) cost += charCost(value.charCodeAt(i));
  return cost;
}

/** `value` cut to at most `max` characters, never between the halves of a
 *  surrogate pair, and what the kept part costs serialised. */
function cutTo(value: string, max: number): { text: string; cost: number; cut: boolean } {
  let end = Math.min(value.length, max);
  if (end < value.length) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
  }
  const text = value.slice(0, end);
  let cost = 0;
  for (let i = 0; i < text.length; i++) cost += charCost(text.charCodeAt(i));
  return { text, cost, cut: end < value.length };
}

/** The fields a row past the budget keeps a short prefix of, so a search by who
 *  wrote still finds a real lead (real ones are far shorter), and the most of them
 *  it keeps. `spamReason` is the classifier's tokens, not a visitor's text: it is
 *  never budgeted, so the reason filters and facets hold. */
const KEPT_PAST_BUDGET = ["name", "email", "phone"] as const;
const PREFIX_PAST_BUDGET = 80;

/** A plain ASCII host name: what a lead's page or address domain keeps past the
 *  budget. Each character serialises to one byte, so a kept host costs at most
 *  253 bytes however the field was crafted. `_` is allowed because the URL parser
 *  accepts it in a host. */
const PLAIN_HOST = /^[a-z0-9._-]{1,253}$/i;

/** The note a cut field carries: the kept text, then how many characters were left out. */
function withCutNote(text: string, cutCount: number): string {
  return `${text} … [${cutCount} more characters cut by the cockpit; the whole lead is in Turso]`;
}

/** A `sourceUrl` past the budget: `https://<host>` for an http(s) page on a plain
 *  host, else the marker. `isProductionSource` reads only that (an http(s) page
 *  and its host, compared with the site's own plain hosts), so the snapshot counts
 *  exactly the leads Turso does (reddoorla/reddoor-maintenance#2296). */
function originPastBudget(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return TEXT_PAST_BUDGET;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return TEXT_PAST_BUDGET;
  return PLAIN_HOST.test(url.hostname) ? `https://${url.hostname}` : TEXT_PAST_BUDGET;
}

/** A `sourceUrl` over the cap but inside the budget: the page cut to `text` with its
 *  note, when that still parses to the same protocol and host as the page. A cut
 *  that lands in the authority (a crafted userinfo) breaks the parse, so it keeps
 *  the origin, which is what the lead rule reads. */
function pageWithCutNote(value: string, text: string): string {
  const origin = originPastBudget(value);
  if (origin === TEXT_PAST_BUDGET) return origin;
  const candidate = withCutNote(text, value.length - text.length);
  try {
    const kept = new URL(candidate);
    const whole = new URL(value);
    if (kept.protocol === whole.protocol && kept.hostname === whole.hostname) return candidate;
  } catch {
    /* the cut broke the URL: keep the origin below */
  }
  return origin;
}

/** An `email`, bounded: its local part's first `max` characters, then what
 *  `isTestSender` reads. That is its domain when the domain is a plain host.
 *  Otherwise it is a stand-in with the same verdict: `invalid` (a reserved TLD)
 *  for a test sender, or an empty domain (a trailing `@`) for a real one. The `@`
 *  is kept even then, so a local part that itself holds an `@` is never read as
 *  the address. So the snapshot counts exactly the leads Turso does (#2296), and
 *  the kept text stays bounded. Past the budget `max` is `PREFIX_PAST_BUDGET` and
 *  the local part's cut has the `…` mark; inside it, `max` is the field cap and the
 *  cut carries the note, which counts the characters cut from the local part. */
function emailKept(value: string, max: number, withNote: boolean): string {
  const at = value.lastIndexOf("@");
  const local = at < 0 ? value : value.slice(0, at);
  const { text, cut } = cutTo(local, max);
  const keptLocal = !cut
    ? text
    : withNote
      ? withCutNote(text, local.length - text.length)
      : `${text}…`;
  if (at < 0) return keptLocal;
  const domain = value.slice(at + 1);
  const keptDomain = PLAIN_HOST.test(domain) ? domain : isTestSender(value) ? "invalid" : "";
  return `${keptLocal}@${keptDomain}`;
}

function emailPastBudget(value: string): string {
  return emailKept(value, PREFIX_PAST_BUDGET, false);
}

/** Apply both bounds to the rows, newest first (the order they are read in). */
function boundLeadText(rows: SubmissionRow[]): SubmissionRow[] {
  let spent = 0;
  return rows.map((row) => {
    let out = row;
    const set = (field: string, value: string) => {
      if (out === row) out = { ...row };
      (out as Record<string, unknown>)[field] = value;
    };
    const past = spent > SNAPSHOT_TEXT_BUDGET;
    for (const field of FREE_TEXT) {
      const value = row[field];
      if (typeof value !== "string" || value === "") continue;
      const budgeted = field !== "spamReason";
      if (past && budgeted) {
        if (field === "sourceUrl") {
          // The lead rule reads the page's scheme and host (#2296): keep `https://<host>`.
          const page = originPastBudget(value);
          if (page !== value) set(field, page);
        } else if (field === "email") {
          const kept = emailPastBudget(value);
          if (kept !== value) set(field, kept);
        } else if ((KEPT_PAST_BUDGET as readonly string[]).includes(field)) {
          const { text, cut } = cutTo(value, PREFIX_PAST_BUDGET);
          if (cut) set(field, `${text}…`);
        } else {
          set(field, TEXT_PAST_BUDGET);
        }
        continue;
      }
      const { text, cost, cut } = cutTo(value, SNAPSHOT_FIELD_MAX);
      if (cut && (field === "sourceUrl" || field === "email")) {
        // A plain cut here would lose the host or the `@`, and the lead rule reads
        // both (#2296): keep the page or address with its note, and charge what is kept.
        const kept =
          field === "sourceUrl"
            ? pageWithCutNote(value, text)
            : emailKept(value, SNAPSHOT_FIELD_MAX, true);
        set(field, kept);
        if (budgeted) spent += costOf(kept);
      } else {
        if (budgeted) spent += cost;
        if (cut) set(field, withCutNote(text, value.length - text.length));
      }
    }
    return out;
  });
}

/** What a set Mailchimp key reads as in the snapshot. */
export const MAILCHIMP_KEY_REDACTED = "(set)";
