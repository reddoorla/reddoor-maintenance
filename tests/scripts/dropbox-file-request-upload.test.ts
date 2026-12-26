import { describe, it, expect, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentHash } from "../../scripts/dropbox.mjs";
import {
  BATCH,
  parseArgs,
  uploadedName,
  batches,
  timeoutMs,
  plan,
  table,
  commitComplete,
  commitName,
  verdicts,
  afterError,
  squash,
  exitCode,
  MAX_BATCH_BYTES,
  USAGE,
  unchangedPaths,
  commitFinal,
  missingAfterDrop,
  waitForCommits,
  recordCommit,
  uploadBatch,
} from "../../scripts/dropbox-file-request-upload.mjs";

const SCRIPT = join(__dirname, "../../scripts/dropbox-file-request-upload.mjs");
const URL_OK = "https://www.dropbox.com/request/notarealrequest0000";

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function scratch() {
  const d = mkdtempSync(join(tmpdir(), "dbx-fr-"));
  roots.push(d);
  return d;
}

function pattern(n: number, k = 1) {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = (i * k) % 251;
  return b;
}

describe("the shared contentHash matches what Dropbox reported for files sent through a file request", () => {
  it("1000 bytes, one partial block", () => {
    expect(contentHash(pattern(1000))).toBe(
      "c88e98bd565d6e001a0a37ac287032e1183923f35f6fde42c14210cbe2098d7c",
    );
  });

  it("1 and 251 bytes", () => {
    expect(contentHash(pattern(1))).toBe(
      "1406e05881e299367766d313e26c05564ec91bf721d31726bd6e46e60689539a",
    );
    expect(contentHash(pattern(251))).toBe(
      "0de936d2da7a80e719e24555c743a9cf7db35b94795b088219f7c5d231a01362",
    );
  });

  it("exactly 4 MiB is one block, with no empty block after it", () => {
    expect(contentHash(pattern(4 * 1024 * 1024))).toBe(
      "b9654428408015906b44a00935b70af33830aa344b780b0eabd535a133150d04",
    );
  });

  it("4 MiB and one byte is two blocks", () => {
    expect(contentHash(pattern(4 * 1024 * 1024 + 1))).toBe(
      "4a6cc0a344febaa07772e7c974834b2fb1d24594d4ba15f27c97a54699709f44",
    );
  });

  it("two full blocks and two bytes is three blocks", () => {
    expect(contentHash(pattern(2 * (4 * 1024 * 1024 + 1), 13))).toBe(
      "9d3415a225048343dd7ed8b0456c3e32e2fc88df62d8fdd54e2c6f398f78a9e1",
    );
  });

  it("is not the plain SHA-256 of the file", () => {
    const plain = createHash("sha256").update(pattern(1000)).digest("hex");
    expect(contentHash(pattern(1000))).not.toBe(plain);
  });
});

describe("uploadedName", () => {
  it("puts the uploader's name in front, as Dropbox does", () => {
    expect(uploadedName("Uploader probe", "/tmp/x/uploader-probe-1000.bin")).toBe(
      "Uploader probe - uploader-probe-1000.bin",
    );
    expect(uploadedName("Reddoor (Claude)", "out/Hwy 46 West.pdf")).toBe(
      "Reddoor (Claude) - Hwy 46 West.pdf",
    );
  });
});

describe("batches", () => {
  it("splits into groups of BATCH", () => {
    const xs = Array.from({ length: 12 }, (_, i) => i);
    expect(BATCH).toBe(5);
    expect(batches(xs).map((b) => b.length)).toEqual([5, 5, 2]);
    expect(batches(xs, 4).map((b) => b.length)).toEqual([4, 4, 4]);
    expect(batches([])).toEqual([]);
  });

  it("also starts a new batch before it would pass the byte limit", () => {
    const mb = 1024 * 1024;
    expect(MAX_BATCH_BYTES).toBe(128 * mb);
    const sizes = [100 * mb, 20 * mb, 10 * mb, 1, 128 * mb, 1];
    const got = batches(sizes.map((size) => ({ size })));
    expect(got.map((b) => b.map((x) => x.size))).toEqual([
      [100 * mb, 20 * mb],
      [10 * mb, 1],
      [128 * mb],
      [1],
    ]);
  });

  it("keeps a batch that sums to exactly the byte limit together", () => {
    const mb = 1024 * 1024;
    const got = batches([{ size: 127 * mb }, { size: 1 * mb }]);
    expect(got.map((b) => b.length)).toEqual([2]);
  });
});

describe("timeoutMs", () => {
  it("is at least two minutes and grows ten seconds per MB", () => {
    expect(timeoutMs(1000)).toBe(120_000);
    expect(timeoutMs(12_000_000)).toBe(120_000);
    expect(timeoutMs(100_000_000)).toBe(1_000_000);
  });
});

describe("parseArgs", () => {
  const env = { UPLOADER_EMAIL: "someone@example.com" };

  it("reads the URL, the uploader name and the files", () => {
    expect(parseArgs([URL_OK, "Reddoor (Claude)", "a.pdf", "b.png"], env)).toEqual({
      url: URL_OK,
      name: "Reddoor (Claude)",
      files: ["a.pdf", "b.png"],
      dryRun: false,
    });
  });

  it("takes --dry-run anywhere and then needs no email", () => {
    expect(parseArgs(["--dry-run", URL_OK, "R", "a.pdf"], {}).dryRun).toBe(true);
    expect(parseArgs([URL_OK, "R", "a.pdf", "--dry-run"], {}).dryRun).toBe(true);
  });

  it("refuses an upload without UPLOADER_EMAIL", () => {
    expect(() => parseArgs([URL_OK, "R", "a.pdf"], {})).toThrow(/UPLOADER_EMAIL/);
    expect(() => parseArgs([URL_OK, "R", "a.pdf"], { UPLOADER_EMAIL: " " })).toThrow(
      /UPLOADER_EMAIL/,
    );
  });

  it("refuses a URL that is not a Dropbox file request", () => {
    expect(() => parseArgs(["https://www.dropbox.com/scl/fo/abc", "R", "a.pdf"], env)).toThrow(
      /file request/,
    );
    expect(() => parseArgs(["http://www.dropbox.com/request/abc", "R", "a.pdf"], env)).toThrow(
      /file request/,
    );
  });

  it("refuses a lookalike host and a Dropbox URL embedded in another host's", () => {
    expect(() => parseArgs(["https://www-dropbox.com/request/abc", "R", "a.pdf"], env)).toThrow(
      /file request/,
    );
    expect(() =>
      parseArgs(
        ["https://attacker.example/?u=https://www.dropbox.com/request/abc", "R", "a.pdf"],
        env,
      ),
    ).toThrow(/file request/);
  });

  it("refuses a missing name, no files, an unknown flag, and two files with one name", () => {
    expect(() => parseArgs([URL_OK, "", "a.pdf"], env)).toThrow(/name/);
    expect(() => parseArgs([URL_OK, "  ", "a.pdf"], env)).toThrow(/name/);
    expect(() => parseArgs([URL_OK, "R"], env)).toThrow(/file/);
    expect(() => parseArgs([URL_OK, "R", "a.pdf", "--batch=3"], env)).toThrow(/--batch=3/);
    expect(() => parseArgs([URL_OK, "R", "x/a.pdf", "y/a.pdf"], env)).toThrow(/a\.pdf/);
  });

  it("refuses two names that Dropbox would treat as one", () => {
    expect(() => parseArgs([URL_OK, "R", "x/Report.pdf", "y/report.pdf"], env)).toThrow(
      /report\.pdf/,
    );
    expect(() => parseArgs([URL_OK, "R", "x/Résumé.pdf", "y/Résumé.pdf"], env)).toThrow(/sum/);
  });

  it("trims the uploader name", () => {
    expect(parseArgs([URL_OK, " Reddoor (Claude) ", "a.pdf"], env).name).toBe("Reddoor (Claude)");
  });

  it("refuses an uploader name that is a file, so a forgotten name cannot swallow one", () => {
    const d = scratch();
    const f = join(d, "Hwy 46 West.pdf");
    writeFileSync(f, pattern(10));
    expect(() => parseArgs([URL_OK, f, join(d, "Lot 12.pdf")], env)).toThrow(/looks like a file/);
    expect(() => parseArgs([URL_OK, "out/x", "a.pdf"], env)).toThrow(/looks like a file/);
    expect(() => parseArgs([URL_OK, "out\\x", "a.pdf"], env)).toThrow(/looks like a file/);
  });

  it("gives its own message, not a raw stat error, for a name too long to stat", () => {
    const long = "R".repeat(300);
    expect(() => parseArgs([URL_OK, long, "a.pdf"], env)).toThrow(/looks like a file/);
    expect(() => parseArgs([URL_OK, long, "a.pdf"], env)).not.toThrow(
      /ENAMETOOLONG: name too long/,
    );
  });
});

describe("plan and table", () => {
  it("lists each file's size, content hash, uploaded name and rename target", () => {
    const d = scratch();
    const f = join(d, "probe 1000.bin");
    writeFileSync(f, pattern(1000));
    const rows = plan([f], "Uploader probe");
    expect(rows).toEqual([
      {
        file: f,
        size: 1000,
        contentHash: "c88e98bd565d6e001a0a37ac287032e1183923f35f6fde42c14210cbe2098d7c",
        uploadedAs: "Uploader probe - probe 1000.bin",
        renameTo: "probe 1000.bin",
      },
    ]);
    expect(table(rows).split("\n")).toEqual([
      "bytes\tcontent_hash\texpected name -> rename to",
      "1000\tc88e98bd565d6e001a0a37ac287032e1183923f35f6fde42c14210cbe2098d7c\tUploader probe - probe 1000.bin -> probe 1000.bin",
    ]);
  });

  it("refuses something that is not a regular file", () => {
    const d = scratch();
    expect(() => plan([d], "R")).toThrow(/not a file/);
  });

  it("refuses a file over the byte limit and says it needs the API route once check passes", () => {
    const d = scratch();
    const f = join(d, "big.bin");
    writeFileSync(f, pattern(11));
    expect(() => plan([f], "R", 10)).toThrow(/dropbox\.mjs upload/);
    expect(() => plan([f], "R", 10)).toThrow(/once "node scripts\/dropbox\.mjs check" passes/);
    expect(plan([f], "R", 11)).toHaveLength(1);
  });
});

describe("USAGE", () => {
  it("names the runbook's condition for this fallback, not a passing check", () => {
    expect(USAGE).toContain("MISSING for files.content.write");
    expect(USAGE).toContain("fails before naming the account");
    expect(USAGE).toMatch(/UNKNOWN.*re-run/s);
    expect(USAGE).not.toContain('check" passes');
  });
});

describe("unchangedPaths", () => {
  it("re-reads each file and refuses one that changed after it was hashed", () => {
    const d = scratch();
    const a = join(d, "Lot 12.PDF");
    const b = join(d, "probe.bin");
    writeFileSync(a, pattern(10));
    writeFileSync(b, pattern(20));
    const rows = plan([a, b], "R");
    expect(unchangedPaths(rows)).toEqual([a, b]);
    writeFileSync(b, pattern(20, 3));
    expect(() => unchangedPaths(rows)).toThrow(/probe\.bin changed after it was hashed/);
  });
});

describe("missingAfterDrop", () => {
  it("names each dropped file the page does not list, comparing squashed text", () => {
    const body = "Lot 12.pdf\n  Hwy 46\n West.pdf  Upload";
    expect(missingAfterDrop(body, ["Lot 12.pdf", "Hwy 46  West.pdf"])).toEqual([]);
    expect(missingAfterDrop(body, ["Lot 12.pdf", "Lot 13.pdf", "c.pdf"])).toEqual([
      "Lot 13.pdf",
      "c.pdf",
    ]);
  });
});

describe("waitForCommits", () => {
  const done = { status: 200, text: '{"status": "complete"}' };

  function clock(steps: Array<(m: Map<string, { status: number; text: string }>) => void>) {
    const committed = new Map<string, { status: number; text: string }>();
    let t = 0;
    let sleeps = 0;
    const sleep = async (ms: number) => {
      expect(ms).toBe(500);
      steps[sleeps]?.(committed);
      sleeps += 1;
      t += ms;
    };
    return { committed, sleep, now: () => t, sleeps: () => sleeps };
  }

  it("returns at once when every file already has a complete commit", async () => {
    const c = clock([]);
    c.committed.set("a.pdf", done);
    await waitForCommits(c.committed, ["a.pdf"], 10_000, c.sleep, c.now, new Map());
    expect(c.sleeps()).toBe(0);
  });

  it("waits until every file's commit is complete, not merely answered", async () => {
    const c = clock([
      (m) => m.set("a.pdf", done),
      (m) => m.set("b.pdf", { status: 503, text: "" }),
      () => {},
      (m) => m.set("b.pdf", done),
    ]);
    await waitForCommits(c.committed, ["a.pdf", "b.pdf"], 10_000, c.sleep, c.now, new Map());
    expect(c.sleeps()).toBe(4);
    expect(c.committed.get("b.pdf")).toEqual(done);
  });

  it("stops at the deadline when a commit never gets a final answer", async () => {
    const c = clock([(m) => m.set("a.pdf", { status: 503, text: "" })]);
    await waitForCommits(c.committed, ["a.pdf"], 2_000, c.sleep, c.now, new Map());
    expect(c.sleeps()).toBe(4);
  });

  // #1471: the page never re-sends a commit answered 200, and disables its form on
  // a 403, so either is the file's last answer.
  it("returns once every file has a final answer, failures included", async () => {
    const c = clock([
      (m) => m.set("a.pdf", { status: 200, text: '{"status": "error"}' }),
      (m) => m.set("b.pdf", { status: 403, text: '{"error":"closed"}' }),
    ]);
    await waitForCommits(c.committed, ["a.pdf", "b.pdf"], 10_000, c.sleep, c.now, new Map());
    expect(c.sleeps()).toBe(2);
  });
});

/** A commit answer whose body the test resolves when it chooses (#2016). */
function fakeCommit(file: string, status: number) {
  let settle!: (text: string) => void;
  const body = new Promise<string>((resolve) => (settle = resolve));
  const url = `https://www.dropbox.com/drops/commit_file_request_by_token?name=${file}`;
  return { url: () => url, status: () => status, text: () => body, settle };
}

describe("a commit answer whose body is still being read (#2016)", () => {
  const complete = '{"status": "complete"}';
  const rows = [
    { file: "/d/a.pdf", size: 1, contentHash: "h", uploadedAs: "x - a.pdf", renameTo: "a.pdf" },
  ];

  it("a 403 whose body resolves before an earlier complete does not end the wait", async () => {
    const committed = new Map<string, { status: number; text: string }>();
    const reading = new Map<string, number>();
    const first = fakeCommit("a.pdf", 200);
    const second = fakeCommit("a.pdf", 403);
    const firstRecorded = recordCommit(committed, reading, first);
    const secondRecorded = recordCommit(committed, reading, second);
    second.settle('{"error": "closed"}');
    await secondRecorded;
    let polls = 0;
    await waitForCommits(
      committed,
      ["a.pdf"],
      Infinity,
      async () => {
        polls += 1;
        first.settle(complete);
        await firstRecorded;
      },
      () => 0,
      reading,
    );
    expect(polls).toBe(1);
    expect(verdicts(rows, committed)[0]!.ok).toBe(true);
  });

  it("the same two answers in the other order also end complete", async () => {
    const committed = new Map<string, { status: number; text: string }>();
    const reading = new Map<string, number>();
    const first = fakeCommit("a.pdf", 200);
    const second = fakeCommit("a.pdf", 403);
    const firstRecorded = recordCommit(committed, reading, first);
    const secondRecorded = recordCommit(committed, reading, second);
    first.settle(complete);
    await firstRecorded;
    second.settle('{"error": "closed"}');
    await secondRecorded;
    await waitForCommits(
      committed,
      ["a.pdf"],
      Infinity,
      async () => {
        throw new Error("the wait must not sleep once the complete is recorded");
      },
      () => 0,
      reading,
    );
    expect(verdicts(rows, committed)[0]!.ok).toBe(true);
  });

  it("a body that never resolves keeps the wait going to the deadline, and the verdict uses what was recorded", async () => {
    const committed = new Map<string, { status: number; text: string }>();
    const reading = new Map<string, number>();
    const first = fakeCommit("a.pdf", 200);
    first.settle(complete);
    await recordCommit(committed, reading, first);
    void recordCommit(committed, reading, fakeCommit("a.pdf", 403));
    let t = 0;
    await waitForCommits(
      committed,
      ["a.pdf"],
      2_000,
      async (ms) => {
        t += ms;
      },
      () => t,
      reading,
    );
    expect(t).toBeGreaterThanOrEqual(2_000);
    expect(verdicts(rows, committed)[0]!.ok).toBe(true);
  });

  it("an unreadable body settles as an empty answer, so the wait is not held", async () => {
    const committed = new Map<string, { status: number; text: string }>();
    const reading = new Map<string, number>();
    const broken = {
      url: () => "https://www.dropbox.com/drops/commit_file_request_by_token?name=a.pdf",
      status: () => 503,
      text: () => Promise.reject(new Error("closed")),
    };
    await recordCommit(committed, reading, broken as never);
    expect(committed.get("a.pdf")).toEqual({ status: 503, text: "" });
  });
});

describe("commitFinal", () => {
  it("is the page's last answer: any 200 and a 403, never a 5xx or another 4xx", () => {
    expect([200, 403].map(commitFinal)).toEqual([true, true]);
    expect([0, 400, 404, 409, 429, 500, 502, 503].map(commitFinal)).toEqual(Array(8).fill(false));
  });
});

describe("commitName", () => {
  it("reads the file name from a Dropbox commit URL and ignores everything else", () => {
    expect(
      commitName(
        "https://www.dropbox.com/drops/commit_file_request_by_token?client_ts=1&name=uploader%20test%20c%204194305.bin&t=x",
      ),
    ).toBe("uploader test c 4194305.bin");
    expect(
      commitName("https://evil.example/drops/commit_file_request_by_token?name=a.pdf"),
    ).toBeNull();
    expect(commitName("https://www.dropbox.com/drops/log_upload_complete?name=a.pdf")).toBeNull();
    expect(commitName("data:text/plain,hi")).toBeNull();
  });
});

describe("verdicts and exitCode", () => {
  const row = (file: string) => ({
    file,
    size: 1,
    contentHash: "x",
    uploadedAs: `R - ${file}`,
    renameTo: file,
  });

  it("counts a file only when its own commit answered complete", () => {
    const rows = [row("a.pdf"), row("b.pdf"), row("c.pdf"), row("d.pdf")];
    const committed = new Map([
      ["a.pdf", { status: 200, text: '{"status": "complete"}' }],
      ["b.pdf", { status: 200, text: '{"status": "error"}' }],
      ["c.pdf", { status: 409, text: '{"status": "complete"}' }],
    ]);
    const v = verdicts(rows, committed);
    expect(v.map((x) => x.ok)).toEqual([true, false, false, false]);
    expect(v[3]?.why).toBe("no commit seen");
    expect(v[2]?.why).toContain("409");
    expect(exitCode(v)).toBe(1);
    expect(exitCode(v.slice(0, 1))).toBe(0);
    expect(exitCode([])).toBe(1);
  });

  it("keeps the commits already seen when the batch then fails", () => {
    const rows = [row("a.pdf"), row("b.pdf")];
    const committed = new Map([["a.pdf", { status: 200, text: '{"status": "complete"}' }]]);
    const v = afterError(rows, committed, "timed out");
    expect(v.map((x) => [x.ok, x.why])).toEqual([
      [true, 'commit answered 200 {"status": "complete"}'],
      [false, "timed out"],
    ]);
  });
});

describe("squash", () => {
  it("collapses runs of whitespace the way innerText does", () => {
    expect(squash("  Hwy 46  West.pdf\n")).toBe("Hwy 46 West.pdf");
    expect(squash("Hwy 46\nWest.pdf")).toBe("Hwy 46 West.pdf");
  });
});

describe("commitComplete", () => {
  it("is true only for a 200 whose body says complete, as Dropbox answered on 2026-10-16", () => {
    expect(commitComplete(200, '{"status": "complete"}')).toBe(true);
    expect(commitComplete(200, '{"status": "error"}')).toBe(false);
    expect(commitComplete(200, "<html>")).toBe(false);
    expect(commitComplete(200, "")).toBe(false);
    expect(commitComplete(409, '{"status": "complete"}')).toBe(false);
  });
});

describe("the command", () => {
  function run(args: string[], env: Record<string, string> = {}, cwd?: string) {
    const clean: Record<string, string | undefined> = {
      ...process.env,
      HTTPS_PROXY: "http://127.0.0.1:9",
      ...env,
    };
    delete clean.https_proxy;
    if (!("UPLOADER_EMAIL" in env)) delete clean.UPLOADER_EMAIL;
    return spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: "utf-8",
      env: clean,
      timeout: 30_000,
      cwd,
    });
  }

  it("--dry-run prints the table and the verification step, and opens no browser", () => {
    const d = scratch();
    const f = join(d, "probe.bin");
    writeFileSync(f, pattern(1000));
    const r = run(["--dry-run", URL_OK, "Uploader probe", f]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("c88e98bd565d6e001a0a37ac287032e1183923f35f6fde42c14210cbe2098d7c");
    expect(r.stdout).toContain("download_link");
    expect(r.stdout).toContain("content_hash");
    expect(r.stdout).toContain("Never fetch the");
    expect(r.stdout).not.toContain("batch 1");
  });

  it("exits 2 with the usage on bad arguments", () => {
    const d = scratch();
    const f = join(d, "probe.bin");
    writeFileSync(f, pattern(10));
    const r = run([URL_OK, "R", f]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("UPLOADER_EMAIL");
    expect(r.stderr).toContain("usage:");
  });

  it("exits 2 when the uploader name is a bare entry in the working directory", () => {
    const d = scratch();
    writeFileSync(join(d, "Hwy 46 West.pdf"), pattern(10));
    mkdirSync(join(d, "Reddoor"));
    for (const name of ["Hwy 46 West.pdf", "Reddoor"]) {
      const r = run(["--dry-run", URL_OK, name, "Lot 12.pdf"], {}, d);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(`the uploader name "${name}" looks like a file`);
      expect(r.stderr).toContain("the working directory has an entry by that name");
    }
  });

  it("exits 2 when a file does not exist", () => {
    const r = run(["--dry-run", URL_OK, "R", "/nonexistent/x.pdf"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("/nonexistent/x.pdf");
  });
});

describe("uploadBatch, with a fake page (#2016)", () => {
  it("a 403 whose body arrives first does not end the wait while the earlier 200 complete is still being read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-upload-"));
    const file = join(dir, "a.pdf");
    writeFileSync(file, "pdf-bytes");
    const rows = plan([file], "Uploader");
    const url = (name: string) =>
      `https://www.dropbox.com/drops/commit_file_request_by_token?name=${name}`;
    const answer = (name: string, status: number, text: Promise<string>) => ({
      url: () => url(name),
      status: () => status,
      text: () => text,
    });
    let releaseComplete!: (text: string) => void;
    const complete = new Promise<string>((r) => (releaseComplete = r));
    let handler: (res: unknown) => unknown = () => {};
    let sleeps = 0;
    const page = {
      on: (_event: string, h: (res: unknown) => unknown) => {
        handler = h;
      },
      goto: async () => {},
      click: async () => {},
      waitForSelector: async (sel: string) =>
        sel === "#browse-target"
          ? { evaluateHandle: async () => ({ dispatchEvent: async () => {} }) }
          : {},
      evaluateHandle: async () => ({
        setInputFiles: async () => {},
        evaluateHandle: async () => ({}),
      }),
      innerText: async () => "a.pdf",
      fill: async () => {},
      getByRole: () => ({
        click: async () => {
          void handler(answer("a.pdf", 200, complete));
          void handler(answer("a.pdf", 403, Promise.resolve('{"error": "closed"}')));
          await new Promise((r) => setTimeout(r, 0));
        },
      }),
      waitForTimeout: async () => {
        sleeps += 1;
        releaseComplete('{"status": "complete"}');
        await new Promise((r) => setTimeout(r, 0));
      },
    };
    const ctx = { newPage: async () => page, close: async () => {} };
    const browser = { newContext: async () => ctx };
    const got = await uploadBatch(
      browser as never,
      "https://www.dropbox.com/request/abc",
      "Uploader",
      "u@example.com",
      rows,
      {
        deadlineMs: 10_000,
      },
    );
    expect(got.map((g) => g.ok)).toEqual([true]);
    expect(sleeps).toBeGreaterThan(0);
  });
});
