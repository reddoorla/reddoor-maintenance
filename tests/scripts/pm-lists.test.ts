/**
 * R5 and R8 of the Reddoor-wide review: the lists the morning report prints from
 * `scripts/pm-lists.mts`. Each list has a filled case and an empty one, and a list
 * that could not be read never prints as empty.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/db/client.js";
import {
  formatPmLists,
  parseArgs,
  parsePmFile,
  parseReleases,
  readClosingLines,
  sameClient,
  TABLES,
  type Inputs,
} from "../../scripts/pm-lists.mjs";

const NOW = new Date("2026-12-24T16:00:00Z");

const md = (rows: Record<string, string[]>) =>
  Object.entries(TABLES)
    .map(([h, cols]) =>
      [
        `## ${h}`,
        "",
        "Prose above the table is ignored.",
        "",
        `| ${cols.join(" | ")} |`,
        `| ${cols.map(() => "---").join(" | ")} |`,
        ...(rows[h] ?? []),
        "",
      ].join("\n"),
    )
    .join("\n");

const HOLDS = [
  "| Hedloc | hedloc | parked | 2026-12-23 | his word |",
  "| Vida | vida-legacy | parked | 2026-12-23 | his word |",
  "| Sonder | gallerysonder | billing hold | 2026-12-17 | not paying |",
];
const doc = (id: string, title = id) => ({ id, title });
const rel = (id: string, documents: unknown[] = [], publishedAt: string | null = null) => ({
  id,
  label: `Release ${id}`,
  documents,
  publishedAt,
});

const run = (over: Partial<Inputs> & { md?: string; repos?: Record<string, unknown> } = {}) =>
  formatPmLists({
    file: parsePmFile(over.md ?? md({})),
    releases: parseReleases({ repositories: over.repos ?? { acme: [] } }),
    launching: [],
    closing: [],
    now: NOW,
    ...over,
  });

/** The lines under one `## ` heading, up to the next blank line. */
const under = (out: string, heading: string) => {
  const lines = out.split("\n");
  const at = lines.findIndex((l) => l.startsWith(`## ${heading}`));
  expect(at, heading).toBeGreaterThan(-1);
  return lines.slice(at + 1, lines.indexOf("", at));
};

describe("empty lists", () => {
  it("prints every list as none, with a zero count", () => {
    const out = run();
    expect(out.split("\n")[0]).toBe(
      "PM_LISTS_SUMMARY releases=0 empty=0 repos_unread=0 offers=0 waiting=0 parked=0 launching_undated=0 closing=0",
    );
    for (const h of [
      "Open Prismic releases",
      "Empty releases",
      "Offers out",
      "Waiting on a client",
      "Closing lines to post",
    ])
      expect(under(out, h)).toEqual(["(none)"]);
    expect(out).toContain("Launching with no next date: none.");
    expect(out).not.toContain("Parked");
  });
});

describe("open Prismic releases", () => {
  const repos = {
    msot: [
      rel("new1", [doc("p", "Process"), doc("a", "About")]),
      // Another page that only shares a title.
      rel("old1", [doc("p", "Process"), doc("a2", "About")]),
    ],
    hedloc: [rel("never1")],
    vineyard: [rel("shell1", [], "2026-11-21T02:00:00Z")],
    gallerysonder: [rel("s1", [doc("x")]), rel("s2")],
    broken: "HTTP 500",
  };

  it("lists each open release with its link, and flags a document in two of them", () => {
    const out = run({ md: md({ Holds: HOLDS }), repos });
    expect(under(out, "Open Prismic releases")).toEqual([
      "- [Release new1](https://msot.prismic.io/builder/upcoming/new1) · msot · 2 documents",
      '  - Process also in "Release old1": whichever is published last wins',
      "- [Release old1](https://msot.prismic.io/builder/upcoming/old1) · msot · 2 documents",
    ]);
  });

  it("keeps an empty release, apart from the open ones, and says if it was published", () => {
    const out = run({ md: md({ Holds: HOLDS }), repos });
    expect(under(out, "Empty releases")).toEqual([
      "- [Release never1](https://hedloc.prismic.io/builder/upcoming/never1) · hedloc · empty, no publication on record",
      "- [Release shell1](https://vineyard.prismic.io/builder/upcoming/shell1) · vineyard · empty, published 2026-11-20",
    ]);
    expect(out.split("\n")[0]).toContain("releases=2 empty=2 repos_unread=1 ");
  });

  it("calls a published release that holds documents again open", () => {
    const out = run({ repos: { acme: [rel("r1", [doc("d")], "2026-12-01T00:00:00Z")] } });
    expect(under(out, "Open Prismic releases")[0]).toContain("/r1)");
  });

  it("names a repository it could not read, and counts a billing-hold client's only", () => {
    const out = run({ md: md({ Holds: HOLDS }), repos });
    expect(out).toContain("Repositories read: 4.");
    expect(out).toContain("Releases not read in broken: HTTP 500");
    expect(out).toContain("On billing hold, not listed: Sonder (since 2026-12-17, 2 releases).");
    expect(out).not.toContain("gallerysonder.prismic.io");
  });

  it("says the releases were not read, never none", () => {
    const out = run({ releases: { error: "no --releases file was given" } });
    expect(out).toContain("Releases not read: no --releases file was given");
    expect(out.split("\n")[0]).toContain("releases=unread empty=unread repos_unread=all ");
  });

  it("is an error, never an empty list, when every repository failed", () => {
    expect(() => parseReleases({ repositories: { a: "HTTP 500", b: "timeout" } })).toThrow(
      "no repository could be read: a (HTTP 500), b (timeout)",
    );
  });

  it("refuses a file that names no repository, or a release with a missing field", () => {
    expect(() => parseReleases({ repositories: {} })).toThrow(/no repository/);
    expect(() => parseReleases([])).toThrow(/no repository/);
    for (const k of ["id", "label", "documents", "publishedAt"]) {
      const r: Record<string, unknown> = rel("r1");
      delete r[k];
      expect(() => parseReleases({ repositories: { acme: [r] } }), k).toThrow(/acme: a release/);
    }
  });

  it("refuses an id or a date it cannot use, a bad repository name, and a value that is no list", () => {
    const parse = (repositories: Record<string, unknown>) => () => parseReleases({ repositories });
    expect(parse({ acme: [{ ...rel("r1"), id: "x)(y" }] })).toThrow(/acme: a release/);
    expect(parse({ acme: [{ ...rel("r1"), publishedAt: "soon" }] })).toThrow(/acme: a release/);
    expect(parse({ "Acme Site": [] })).toThrow(/not a repository/);
    expect(parse({ acme: null, other: [] })).toThrow(/acme: neither a list nor an error/);
  });
});

describe("offers out", () => {
  it("says who holds each, whether it was sent, and what is due", () => {
    const out = run({
      md: md({
        "Offers out": [
          "| Bid | Erik | 2026-12-14 | 2026-12-24 | proposals/bid |",
          "| Pitch | Tim | not sent | 2026-12-25 | proposals/pitch |",
          "| Scope | Erik | not recorded | none | proposals/scope |",
        ],
      }),
    });
    expect(under(out, "Offers out")).toEqual([
      "- Bid · with Erik · sent 2026-12-14 (10 days), no answer recorded · next 2026-12-24 (DUE) · proposals/bid",
      "- Pitch · with Tim · not sent · next 2026-12-25 · proposals/pitch",
      "- Scope · with Erik · whether it was sent is not recorded · no next date · proposals/scope",
    ]);
  });
});

it("counts days in Pacific time: a date is not due the evening before", () => {
  const out = run({
    now: new Date("2026-12-25T02:00:00Z"),
    md: md({ "Offers out": ["| Bid | Erik | 2026-12-23 | 2026-12-25 | x |"] }),
  });
  expect(under(out, "Offers out")[0]).toContain(
    "(1 day), no answer recorded · next 2026-12-25 · x",
  );
});

describe("waiting on a client (quiet clients)", () => {
  const waiting = [
    "| Evolution | the estimate | 2026-11-01 | none | none | Erik | C02-06 |",
    "| Hedloc | launch approval | 2026-10-20 | 2026-12-17 | none | Erik | C02-06 |",
    "| Vida Legacy Foundation | access details | 2026-09-22 | none | none | Tim | C02-06 |",
    "| GOLA | the proposal | 2026-10-01 | 2026-10-19 | 2026-12-23 | Erik | C02-06 |",
  ];

  it("lists them oldest ask first, with the next nudge and whose it is", () => {
    const undated = "| Alamo | the domain | not recorded | none | 2027-01-05 | Tim | R85 |";
    const out = run({ md: md({ "Waiting on a client": [undated, waiting[0]!, waiting[3]!] }) });
    expect(under(out, "Waiting on a client")).toEqual([
      "- GOLA · the proposal · asked 2026-10-01 (84 days) · last nudge 2026-10-19 · Erik to nudge, DUE 2026-12-23 · C02-06",
      "- Evolution · the estimate · asked 2026-11-01 (53 days) · no nudge recorded · Erik to nudge, no date set · C02-06",
      "- Alamo · the domain · ask date not recorded · no nudge recorded · Tim to nudge, next 2027-01-05 · R85",
    ]);
  });

  it("never chases a parked client, under its short name or its full one", () => {
    const out = run({ md: md({ Holds: HOLDS, "Waiting on a client": waiting }) });
    expect(under(out, "Waiting on a client").join("\n")).not.toMatch(/Hedloc|Vida/);
    expect(out).toContain(
      "Parked, not chased: Hedloc (since 2026-12-23), Vida (since 2026-12-23).",
    );
    expect(out.split("\n")[0]).toContain("waiting=2 parked=2 ");
  });

  it("never chases a client on billing hold, and still says it is held", () => {
    const out = run({
      md: md({
        Holds: HOLDS,
        "Waiting on a client": ["| Sonder | payment | 2026-12-01 | none | none | Erik | x |"],
      }),
      launching: ["Sonder"],
      releases: { error: "x" },
    });
    expect(under(out, "Waiting on a client")).toEqual(["(none)"]);
    expect(out).toContain("Launching with no next date: none.");
    expect(out).toContain(
      "On billing hold, not listed: Sonder (since 2026-12-17, releases not read).",
    );
  });

  it("matches a name only on whole words", () => {
    expect(sameClient("Vida", "Vida Legacy Foundation")).toBe(true);
    expect(sameClient("Vida Legacy Foundation", "Vida")).toBe(true);
    expect(sameClient("Williamson Homes", "Williamson Construction Co")).toBe(false);
    expect(sameClient("Red", "Reddoor")).toBe(false);
  });
});

describe("launching with no next date", () => {
  const row = (next: string) =>
    `| Alamo Anatomy | the domain | 2026-12-01 | none | ${next} | Erik | R85 |`;

  it("names a launching site until its row has a next date, and leaves out a parked one", () => {
    const with_ = (rows: string[]) =>
      run({
        md: md({ Holds: HOLDS, "Waiting on a client": rows }),
        launching: ["Alamo Anatomy", "Hedloc"],
      });
    expect(with_([])).toContain("Launching with no next date: Alamo Anatomy.");
    expect(with_([row("none")])).toContain("Launching with no next date: Alamo Anatomy.");
    expect(with_([row("2027-01-05")])).toContain("Launching with no next date: none.");
  });

  it("says when the roster was not read", () => {
    const out = run({ launching: { error: "no database" } });
    expect(out).toContain("Launching sites not read: no database");
    expect(out).toContain("launching_undated=unread");
  });
});

describe("closing lines to post", () => {
  it("collects each bullet from each session's file, and marks one with no URL", () => {
    const d = mkdtempSync(join(tmpdir(), "pm-lists-"));
    expect(readClosingLines(join(d, "absent"))).toEqual([]);
    mkdirSync(join(d, "c"));
    writeFileSync(join(d, "c", "README.md"), "- not a line\n");
    writeFileSync(join(d, "c", "b.md"), "# B\n\n- #web · for Tim · it's up\n");
    writeFileSync(join(d, "c", "a.md"), "- #web · for Erik · live: https://acme.com/x\r\n");
    writeFileSync(join(d, "c", "emptied.md"), "# All posted\n");
    writeFileSync(
      join(d, "c", "z.md"),
      "- #web · for Tim · https://acme.com/z\n* two\n\n  - three\n# Title\n  four\n#web · five\n",
    );
    const out = run({ closing: readClosingLines(join(d, "c")) });
    expect(under(out, "Closing lines to post")).toEqual([
      "- #web · for Erik · live: https://acme.com/x · closing-lines/a.md",
      "- #web · for Tim · it's up (NO URL) · closing-lines/b.md",
      "- #web · for Tim · https://acme.com/z · closing-lines/z.md",
      ...["* two", "- three", "four", "#web · five"].map(
        (l) => `- NOT READ, not a "- " bullet: ${l} · closing-lines/z.md`,
      ),
    ]);
  });
});

describe("pm-lists.md is refused, not half read", () => {
  it.each([
    ["a missing section", md({}).replace("## Offers out", "## Offers"), /no "## Offers out"/],
    ["a renamed column", md({}).replace("Held by", "Owner"), /needs the columns/],
    [
      "a missing cell",
      md({ "Offers out": ["| Bid | Erik | not sent | none |"] }),
      /5 filled cells/,
    ],
    ["an empty cell", md({ "Offers out": ["| Bid |  | not sent | none | x |"] }), /5 filled cells/],
    [
      "a missing divider",
      md({ Holds: HOLDS }).replace("| --- | --- | --- | --- | --- |\n", ""),
      /no divider row/,
    ],
    [
      "a row with no leading pipe",
      md({ Holds: [HOLDS[0]!, "Vida | vida-legacy | parked | 2026-12-23 | x |"] }),
      /must start with "\|": Vida/,
    ],
    ["a bad day", md({ "Offers out": ["| Bid | Erik | 12-14 | none | x |"] }), /"12-14" is not/],
    ["an impossible day", md({ Holds: ["| H | h | parked | 2026-02-30 | x |"] }), /2026-02-30/],
    ["an unknown state", md({ Holds: ["| H | h | paused | 2026-12-23 | x |"] }), /"paused"/],
  ])("%s", (_, text, why) => {
    expect(() => parsePmFile(text)).toThrow(why);
  });
});

describe("parseArgs", () => {
  it("needs --home, and a value for each flag", () => {
    expect(parseArgs(["--home", "/w", "--releases", "r.json"])).toEqual({
      home: "/w",
      releases: "r.json",
    });
    expect(() => parseArgs([])).toThrow(/--home is required/);
    expect(() => parseArgs(["--home", "--releases"])).toThrow(/needs a path/);
    expect(() => parseArgs(["--dir", "/w"])).toThrow(/unknown argument/);
  });
});

describe("the command", () => {
  it("reads the home base and the roster, and exits 1 when a list was not read", async () => {
    const d = mkdtempSync(join(tmpdir(), "pm-lists-cli-"));
    try {
      const url = `file:${join(d, "db.sqlite")}`;
      const db = await openDb({ url });
      for (const [slug, status] of [
        ["new-site", "launching"],
        ["old-site", "maintained"],
      ])
        await db
          .insertInto("sites")
          .values({ id: slug, slug, name: slug, url: null, status } as never)
          .execute();
      await db.destroy();
      writeFileSync(join(d, "pm-lists.md"), md({ Holds: HOLDS }).replace(/\n/g, "\r\n"));
      mkdirSync(join(d, "closing-lines"));
      writeFileSync(join(d, "closing-lines", "a.md"), "- #web · for Tim · https://acme.com/x\n");
      writeFileSync(join(d, "ok.json"), JSON.stringify({ repositories: { acme: [] } }));
      writeFileSync(join(d, "part.json"), JSON.stringify({ repositories: { acme: [], b: "500" } }));
      const cli = (...args: string[]) =>
        spawnSync("node_modules/.bin/tsx", ["scripts/pm-lists.mts", "--home", d, ...args], {
          encoding: "utf-8",
          env: { ...process.env, TURSO_DATABASE_URL: url, TURSO_AUTH_TOKEN: "" },
        });
      const ok = cli("--releases", join(d, "ok.json"));
      expect(ok.stderr).toBe("");
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain("Launching with no next date: new-site.");
      expect(ok.stdout).toContain("- #web · for Tim · https://acme.com/x · closing-lines/a.md");
      expect(cli("--releases", join(d, "part.json")).status).toBe(1);
      const none = cli();
      expect(none.status).toBe(1);
      expect(none.stdout).toContain("Releases not read: no --releases file was given");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  }, 60_000);
});
