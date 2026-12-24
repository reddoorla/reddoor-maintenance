#!/usr/bin/env -S pnpm tsx
/**
 * R5 and R8 of the Reddoor-wide review. The morning report's lists that no nightly
 * holds: open Prismic releases, offers out, asks waiting on a client, launching sites
 * with no next date, and the closing lines still in `closing-lines/`.
 *
 *   pnpm tsx scripts/pm-lists.mts --home $WS --releases <file.json>
 *
 * The offers, the waiting clients and the holds are Markdown tables in the home base's
 * `pm-lists.md`; the closing lines are its `closing-lines/*.md`. The releases are read
 * by the pass through the Prismic connector (this process has no access to it) and
 * handed over as JSON:
 *
 *   { "repositories": { "<domain>": [ { "id", "label", "documents": [{ "id", "title" }],
 *                                       "publishedAt": "<iso>" | null } ] | "<read error>" } }
 *
 * A list that could not be read says so. It is never printed as empty.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readDbConfig } from "../src/db/client.js";
import { daysBetween } from "../src/alerts/digest-send.js";
import { listSites } from "../src/db/fleet-state.js";
import { siteSlug } from "../src/fleet/site-row.js";
import { loadCredentialsIntoEnv } from "../src/util/credentials.js";
import { pacificYmd } from "../src/util/date.js";
import { assertReadOnly, openReadOnlyDb } from "./pm-cockpit.mjs";
import { isMain } from "./lib/cli.mjs";

const USAGE = "usage: pnpm tsx scripts/pm-lists.mts --home <home base> [--releases <file.json>]";

type Args = { home: string; releases?: string };

export function parseArgs(argv: string[]): Args {
  const o: Partial<Args> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a !== "--home" && a !== "--releases") throw new Error(`unknown argument: ${a}`);
    const v = argv[++i];
    if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a path`);
    o[a === "--home" ? "home" : "releases"] = v;
  }
  if (o.home === undefined) throw new Error("--home is required");
  return o as Args;
}

// ---- pm-lists.md

const HOLDS = "Holds";
const OFFERS = "Offers out";
const WAITING = "Waiting on a client";
export const TABLES: Record<string, readonly string[]> = {
  [HOLDS]: ["Name", "Prismic repository", "State", "Since", "Why"],
  [OFFERS]: ["Offer", "Held by", "Sent", "Next date", "Where"],
  [WAITING]: ["Client", "Asked for", "Asked", "Last nudge", "Next nudge", "Nudge by", "Where"],
};

type Hold = {
  name: string;
  repository: string | null;
  state: "parked" | "billing hold";
  since: string;
};
type Offer = { offer: string; heldBy: string; sent: string; next: string; where: string };
type Waiting = {
  client: string;
  ask: string;
  asked: string;
  lastNudge: string;
  nextNudge: string;
  by: string;
  where: string;
};
type PmFile = { holds: Hold[]; offers: Offer[]; waiting: Waiting[] };

const isDay = (v: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  !Number.isNaN(Date.parse(v)) &&
  new Date(v).toISOString().startsWith(v);

const cells = (line: string): string[] =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());

function readTable(text: string, heading: string): string[][] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const at = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (at === -1) throw new Error(`pm-lists.md has no "## ${heading}" section`);
  const end = lines.findIndex((l, i) => i > at && /^##\s/.test(l));
  const part = lines.slice(at + 1, end === -1 ? undefined : end);
  const isRow = (l: string | undefined): boolean => l?.trim().startsWith("|") ?? false;
  // GitHub draws a row with no leading pipe as part of the table, so it is an error here.
  const loose = part.find((l, i) => l.trim() !== "" && !isRow(l) && isRow(part[i - 1]));
  if (loose !== undefined)
    throw new Error(`"## ${heading}": a row must start with "|": ${loose.trim()}`);
  const rows = part.filter(isRow);
  const want = TABLES[heading]!;
  if (cells(rows[0] ?? "").join("|") !== want.join("|"))
    throw new Error(`"## ${heading}" needs the columns ${want.join(" | ")}`);
  if (!cells(rows[1] ?? "").every((c) => /^:?-+:?$/.test(c)))
    throw new Error(`"## ${heading}" has no divider row under its columns`);
  return rows.slice(2).map((r) => {
    const c = cells(r);
    if (c.length !== want.length || c.some((v) => v === ""))
      throw new Error(`"## ${heading}": needs ${want.length} filled cells: ${r.trim()}`);
    return c;
  });
}

function day(v: string, row: string, words: readonly string[] = []): string {
  if (isDay(v) || words.includes(v)) return v;
  const or = words.length > 0 ? ` or ${words.join(" or ")}` : "";
  throw new Error(`${row}: "${v}" is not a YYYY-MM-DD day${or}`);
}

export function parsePmFile(text: string): PmFile {
  return {
    holds: readTable(text, HOLDS).map(([name, repo, state, since]) => {
      if (state !== "parked" && state !== "billing hold")
        throw new Error(`${name}: state is "${state}", not parked or billing hold`);
      return {
        name: name!,
        repository: repo === "none" ? null : repo!,
        state,
        since: day(since!, name!),
      };
    }),
    offers: readTable(text, OFFERS).map(([offer, heldBy, sent, next, where]) => ({
      offer: offer!,
      heldBy: heldBy!,
      sent: day(sent!, offer!, ["not sent", "not recorded"]),
      next: day(next!, offer!, ["none"]),
      where: where!,
    })),
    waiting: readTable(text, WAITING).map(([client, ask, asked, last, next, by, where]) => ({
      client: client!,
      ask: ask!,
      asked: day(asked!, client!, ["not recorded"]),
      lastNudge: day(last!, client!, ["none"]),
      nextNudge: day(next!, client!, ["none"]),
      by: by!,
      where: where!,
    })),
  };
}

/** Two names for one client. "Vida" and "Vida Legacy Foundation" match: the shorter is
 *  the whole start of the longer. A missed match would chase a client he parked. */
export function sameClient(x: string, y: string): boolean {
  const [a, b] = [siteSlug(x), siteSlug(y)];
  return a === b || a.startsWith(`${b}-`) || b.startsWith(`${a}-`);
}

// ---- releases

type Release = {
  repository: string;
  id: string;
  label: string;
  documents: Array<{ id: string; title: string }>;
  /** When its last publication went live, or null: Prismic keeps a published release
   *  in the list, empty and editable, so only this tells a shell from an unused one. */
  publishedAt: string | null;
};
type Releases = {
  read: number;
  unread: Array<{ repository: string; why: string }>;
  releases: Release[];
};

const obj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function parseReleases(json: unknown): Releases {
  const repos = obj(json) ? json["repositories"] : undefined;
  if (!obj(repos) || Object.keys(repos).length === 0)
    throw new Error("the releases file names no repository");
  const out: Releases = { read: 0, unread: [], releases: [] };
  for (const [repository, v] of Object.entries(repos)) {
    if (!/^[a-z0-9-]+$/.test(repository)) throw new Error(`not a repository: ${repository}`);
    if (typeof v === "string") {
      out.unread.push({ repository, why: v });
      continue;
    }
    if (!Array.isArray(v)) throw new Error(`${repository}: neither a list nor an error`);
    out.read++;
    for (const r of v as unknown[]) {
      if (
        !obj(r) ||
        typeof r["id"] !== "string" ||
        !/^[A-Za-z0-9_-]+$/.test(r["id"]) ||
        typeof r["label"] !== "string" ||
        !Array.isArray(r["documents"]) ||
        !r["documents"].every(
          (d) => obj(d) && typeof d["id"] === "string" && typeof d["title"] === "string",
        ) ||
        !(
          r["publishedAt"] === null ||
          (typeof r["publishedAt"] === "string" && !Number.isNaN(Date.parse(r["publishedAt"])))
        )
      )
        throw new Error(`${repository}: a release needs id, label, documents and publishedAt`);
      out.releases.push({
        repository,
        id: r["id"],
        label: r["label"],
        documents: r["documents"] as Release["documents"],
        publishedAt: r["publishedAt"],
      });
    }
  }
  if (out.read === 0)
    throw new Error(
      `no repository could be read: ${out.unread.map((u) => `${u.repository} (${u.why})`).join(", ")}`,
    );
  return out;
}

/** Documents of `r` that a later release in the list also holds, so each pair of
 *  releases is named once. */
function sharedDocuments(r: Release, all: readonly Release[]): string[] {
  return all
    .slice(all.indexOf(r) + 1)
    .filter((o) => o.repository === r.repository)
    .flatMap((o) => {
      const both = r.documents.filter((d) => o.documents.some((x) => x.id === d.id));
      return both.length > 0
        ? [
            `${both.map((d) => d.title).join(", ")} also in "${o.label}": whichever is published last wins`,
          ]
        : [];
    });
}

// ---- the lists

export type Inputs = {
  file: PmFile;
  releases: Releases | { error: string };
  /** Names of the `launching` rows in Turso. */
  launching: string[] | { error: string };
  /** `read` is false for a line that is not a bullet, a continuation or a heading. */
  closing: Array<{ file: string; line: string; read: boolean }>;
  now: Date;
};

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

export function formatPmLists(i: Inputs): string {
  const today = pacificYmd(i.now);
  const age = (d: string): string => plural(daysBetween(d, today), "day");
  const next = (d: string): string =>
    d === "none" ? "no next date" : `next ${d}${d <= today ? " (DUE)" : ""}`;
  const link = (r: Release): string =>
    `[${r.label}](https://${r.repository}.prismic.io/builder/upcoming/${r.id}) · ${r.repository}`;
  const section = (title: string, lines: string[]): string[] => [
    "",
    `## ${title} (${lines.length})`,
    ...(lines.length === 0 ? ["(none)"] : lines),
  ];

  const { holds, offers } = i.file;
  const parked = holds.filter((h) => h.state === "parked");
  const billing = holds.filter((h) => h.state === "billing hold");
  const isHeld = (client: string): boolean => holds.some((h) => sameClient(h.name, client));
  const body: string[] = [];
  let released = "unread";
  let empty = "unread";
  let reposUnread = "all";
  if ("error" in i.releases) {
    body.push("", "## Open Prismic releases", `Releases not read: ${i.releases.error}`);
  } else {
    const all = i.releases.releases;
    const heldRepo = (r: Release): boolean => billing.some((h) => h.repository === r.repository);
    const shown = all.filter((r) => !heldRepo(r));
    const open = shown.filter((r) => r.documents.length > 0);
    const shells = shown.filter((r) => r.documents.length === 0);
    released = String(open.length);
    empty = String(shells.length);
    reposUnread = String(i.releases.unread.length);
    body.push(
      ...section(
        "Open Prismic releases",
        open.map((r) =>
          [
            `- ${link(r)} · ${plural(r.documents.length, "document")}`,
            ...sharedDocuments(r, all).map((s) => `  - ${s}`),
          ].join("\n"),
        ),
      ),
      ...section(
        "Empty releases, nothing waiting in them",
        shells.map((r) =>
          r.publishedAt === null
            ? `- ${link(r)} · empty, no publication on record`
            : `- ${link(r)} · empty, published ${pacificYmd(new Date(r.publishedAt))}`,
        ),
      ),
      "",
      `Repositories read: ${i.releases.read}.`,
      ...i.releases.unread.map((u) => `Releases not read in ${u.repository}: ${u.why}`),
    );
  }

  body.push(
    ...section(
      "Offers out",
      offers.map((o) => {
        const sent = isDay(o.sent)
          ? `sent ${o.sent} (${age(o.sent)}), no answer recorded`
          : o.sent === "not sent"
            ? "not sent"
            : "whether it was sent is not recorded";
        return `- ${o.offer} · with ${o.heldBy} · ${sent} · ${next(o.next)} · ${o.where}`;
      }),
    ),
  );

  const chase = i.file.waiting.filter((w) => !isHeld(w.client));
  body.push(
    ...section(
      "Waiting on a client",
      chase
        .sort((a, b) => a.asked.localeCompare(b.asked))
        .map(
          (w) =>
            `- ${w.client} · ${w.ask} · ${
              isDay(w.asked) ? `asked ${w.asked} (${age(w.asked)})` : "ask date not recorded"
            } · ${
              w.lastNudge === "none" ? "no nudge recorded" : `last nudge ${w.lastNudge}`
            } · ${w.by} to nudge, ${
              w.nextNudge === "none"
                ? "no date set"
                : `${w.nextNudge <= today ? "DUE" : "next"} ${w.nextNudge}`
            } · ${w.where}`,
        ),
    ),
  );
  if (parked.length > 0)
    body.push(
      "",
      `Parked, not chased: ${parked.map((h) => `${h.name} (since ${h.since})`).join(", ")}.`,
    );

  // The pass leaves this line out of the report unless something of theirs moved.
  for (const h of billing) {
    const n =
      "error" in i.releases
        ? "releases not read"
        : plural(
            i.releases.releases.filter((r) => r.repository === h.repository).length,
            "release",
          );
    body.push("", `On billing hold, not listed: ${h.name} (since ${h.since}, ${n}).`);
  }

  let undated = "unread";
  if (Array.isArray(i.launching)) {
    const none = i.launching.filter(
      (n) =>
        !isHeld(n) &&
        !i.file.waiting.some((w) => w.nextNudge !== "none" && sameClient(w.client, n)),
    );
    undated = String(none.length);
    body.push(
      "",
      none.length === 0
        ? "Launching with no next date: none."
        : `Launching with no next date: ${none.join(", ")}.`,
    );
  } else body.push("", `Launching sites not read: ${i.launching.error}`);

  body.push(
    ...section(
      "Closing lines to post",
      i.closing.map((c) =>
        !c.read
          ? `- NOT READ, not a "- " bullet: ${c.line} · closing-lines/${c.file}`
          : `- ${c.line}${/https:\/\/\S/.test(c.line) ? "" : " (NO URL)"} · closing-lines/${c.file}`,
      ),
    ),
  );
  if (i.closing.length > 0)
    body.push(
      "",
      "The session that wrote each line checked its URL, not this report. Delete a line from its file once it is posted.",
    );

  return (
    [
      `PM_LISTS_SUMMARY releases=${released} empty=${empty} repos_unread=${reposUnread} offers=${offers.length} waiting=${chase.length} parked=${parked.length} launching_undated=${undated} closing=${i.closing.length}`,
      ...body,
    ].join("\n") + "\n"
  );
}

/** One `- ` bullet per ask, in one file per session, deleted once it is posted. An
 *  indented line continues the bullet above it. Any other line but a heading is
 *  returned as unread, never skipped. The folder may not exist yet. */
export function readClosingLines(dir: string): Inputs["closing"] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md") && f !== "README.md")
    .sort()
    .flatMap((file) =>
      readFileSync(join(dir, file), "utf-8")
        .replace(/\r\n/g, "\n")
        .replace(/\n[ \t]+(?![-*+] |\d+\. )(?=\S)/g, " ")
        .split("\n")
        .filter((l) => l.trim() !== "" && !l.startsWith("#"))
        .map((l) =>
          l.startsWith("- ")
            ? { file, line: l.slice(2).trim(), read: true }
            : { file, line: l.trim(), read: false },
        ),
    );
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function readLaunching(): Promise<string[]> {
  loadCredentialsIntoEnv();
  const db = await openReadOnlyDb(readDbConfig());
  try {
    await assertReadOnly(db);
    return (await listSites(db)).filter((s) => s.status === "launching").map((s) => s.name);
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`pm-lists: ${message(e)}\n${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  const file = parsePmFile(readFileSync(join(args.home, "pm-lists.md"), "utf-8"));
  let releases: Inputs["releases"] = { error: "no --releases file was given" };
  if (args.releases !== undefined)
    try {
      releases = parseReleases(JSON.parse(readFileSync(args.releases, "utf-8")));
    } catch (e) {
      releases = { error: message(e) };
    }
  const launching = await readLaunching().catch((e: unknown) => ({ error: message(e) }));
  const closing = readClosingLines(join(args.home, "closing-lines"));
  process.stdout.write(formatPmLists({ file, releases, launching, closing, now: new Date() }));
  if ("error" in releases || releases.unread.length > 0 || "error" in launching)
    process.exitCode = 1;
}

if (isMain(import.meta.url)) {
  main().catch((e: unknown) => {
    process.stderr.write(`pm-lists: ${message(e)}\n`);
    process.exitCode = 1;
  });
}
