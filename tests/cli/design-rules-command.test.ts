/**
 * `reddoor-maint design-rules`: R2 and R9 from the npm package, so a site's CI
 * can run them without cloning this repo (the operator, 2026-12-01, the
 * workspace's `decisions/2026-12-01-1835-starter-design-rules-ci.md`).
 *
 * The first block drives the command module with its browser and runner
 * injected. The second spawns the BUILT `dist/cli/bin.js` against real pages
 * in a real Chromium, because that is the file a site runs: the in-page
 * samplers must survive the bundle (a keep-names wrapper broke R4's first live
 * run while every source test was green), and the exit code is the only thing
 * a CI job reads.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Browser } from "@playwright/test";
import {
  runDesignRulesCommand,
  type DesignRulesDeps,
} from "../../src/cli/commands/design-rules.js";
import { resolveDesignRulesUrls } from "../../src/audits/design-rules/cli.js";
import type { DesignRule, RuleOutcome } from "../../src/audits/design-rules/types.js";

const fakeBrowser = { close: async () => {} } as unknown as Browser;

/** Records what the command asked to run; every check passes. */
function recordingDeps(siteRoutes: string[] = []) {
  const calls: { urls: string[]; rules: string[] }[] = [];
  const deps: DesignRulesDeps = {
    launch: async () => fakeBrowser,
    readRoutes: async () => siteRoutes,
    run: async (urls: string[], rules: DesignRule[]) => {
      calls.push({ urls, rules: rules.map((r) => r.id) });
      return urls.flatMap((url) =>
        rules.map((r): RuleOutcome => ({
          rule: r.id,
          url,
          status: "pass",
          findings: [],
          note: "ok",
        })),
      );
    },
  };
  return { deps, calls };
}

describe("resolveDesignRulesUrls", () => {
  it("resolves a path against --base and keeps an absolute url as it is", () => {
    expect(
      resolveDesignRulesUrls(["/contact", "https://other.example/x"], "http://localhost:4173", []),
    ).toEqual({ urls: ["http://localhost:4173/contact", "https://other.example/x"] });
  });

  it("adds the site's a11yRoutes after the named targets, once each", () => {
    expect(
      resolveDesignRulesUrls(["/contact", "/privacy"], "http://localhost:4173/", [
        "/",
        "/contact",
        "/about",
      ]),
    ).toEqual({
      urls: [
        "http://localhost:4173/contact",
        "http://localhost:4173/privacy",
        "http://localhost:4173/",
        "http://localhost:4173/about",
      ],
    });
  });

  it("refuses a path with no --base, and a --base that is not an http(s) url", () => {
    expect(resolveDesignRulesUrls(["/contact"], undefined, [])).toHaveProperty("error");
    expect(resolveDesignRulesUrls(["/contact"], "localhost:4173", [])).toHaveProperty("error");
    expect(resolveDesignRulesUrls([], "ftp://x/", [])).toHaveProperty("error");
    expect(resolveDesignRulesUrls(["contact"], undefined, [])).toHaveProperty("error");
  });

  it("reads a target with no slash and no scheme as a path, as a route is read", () => {
    expect(resolveDesignRulesUrls(["contact"], "http://h:1", [])).toEqual({
      urls: ["http://h:1/contact"],
    });
  });

  it("keeps --base's own path: a site served under a sub-path is checked there", () => {
    expect(
      resolveDesignRulesUrls(["/contact", "/"], "http://h:1/sub", ["about", "/x/y?q=1"]),
    ).toEqual({
      urls: [
        "http://h:1/sub/contact",
        "http://h:1/sub/",
        "http://h:1/sub/about",
        "http://h:1/sub/x/y?q=1",
      ],
    });
  });

  it("keeps a protocol-relative target on --base's host, under its path", () => {
    expect(resolveDesignRulesUrls(["//elsewhere.example/"], "http://h:1", [])).toEqual({
      urls: ["http://h:1/elsewhere.example/"],
    });
    expect(resolveDesignRulesUrls(["//x/y"], "http://h:1/sub", [])).toEqual({
      urls: ["http://h:1/sub/x/y"],
    });
  });

  it("takes --base in any form a url parser accepts, compared after normalising", () => {
    for (const [base, url] of [
      ["http://127.0.0.1:80/sub", "http://127.0.0.1/sub/contact"],
      ["https://127.0.0.1:443/", "https://127.0.0.1/contact"],
      ["http://[::1]:80/", "http://[::1]/contact"],
      ["HTTP://Example.TEST/sub", "http://example.test/sub/contact"],
      ["http://h/a b", "http://h/a%20b/contact"],
      ["http://h:9/sub/./", "http://h:9/sub/contact"],
    ]) {
      expect(resolveDesignRulesUrls(["contact"], base, []), base).toEqual({ urls: [url] });
    }
  });

  it("refuses a --base with a user or password, which every output line would print", () => {
    expect(resolveDesignRulesUrls(["contact"], "http://u:p@h/", [])).toEqual({
      error: "--base takes no user or password: they would be printed in every result",
    });
  });

  it("never echoes a --base that carries a password, whatever else is wrong with it", async () => {
    for (const base of [
      "http://u:secret@h/?x",
      "http://u:secret@h/#",
      "ftp://u:secret@h/",
      "http://u:secret@h/",
    ]) {
      const out = resolveDesignRulesUrls(["../../x"], base, []);
      expect(out, base).toHaveProperty("error");
      expect(JSON.stringify(out), base).not.toContain("secret");
    }
    const { deps } = recordingDeps();
    await expect(
      runDesignRulesCommand(["/x"], { base: ["http://u:secret@a/", "http://b/"] as never }, deps),
    ).rejects.toMatchObject({ exitCode: 64, message: "--base takes one http(s) url" });
  });

  it("refuses a --base with a ?query or #hash, naming why", () => {
    for (const base of ["http://h/sub?x=1", "http://h/sub#h", "http://h/sub?", "http://h/sub#"]) {
      expect(resolveDesignRulesUrls(["contact"], base, [])).toEqual({
        error: "--base takes no ?query or #hash",
      });
    }
  });

  it("does not echo a token carried in a --base query", () => {
    const out = resolveDesignRulesUrls(["contact"], "http://h/?access_token=SECRET", []);
    expect(out).toEqual({ error: "--base takes no ?query or #hash" });
    expect(JSON.stringify(out)).not.toContain("SECRET");
  });

  it("names the normalised --base when a target falls outside it, never a raw one", () => {
    expect(resolveDesignRulesUrls(["../admin"], "HTTP://H:1/app", [])).toEqual({
      error: "../admin is not a path under --base http://h:1/app/",
    });
    expect(resolveDesignRulesUrls([], "HTTP://H:1/app", ["/../x"])).toEqual({
      error: "/../x is not a path under --base http://h:1/app/",
    });
  });

  it("refuses a path that climbs out of --base's path, a target or a route", () => {
    expect(resolveDesignRulesUrls(["../admin"], "http://h:1/app", [])).toHaveProperty("error");
    expect(resolveDesignRulesUrls([], "http://h:1/app/", ["/a/../../admin"])).toHaveProperty(
      "error",
    );
    expect(resolveDesignRulesUrls(["/a/../b"], "http://h:1/app", [])).toEqual({
      urls: ["http://h:1/app/b"],
    });
  });

  it("reads a route written without its leading slash as a path, not a url", () => {
    expect(resolveDesignRulesUrls([], "http://h:1", ["about"])).toEqual({
      urls: ["http://h:1/about"],
    });
  });
});

describe("runDesignRulesCommand", () => {
  it("runs the named rule only, on the paths and the site's routes", async () => {
    const { deps, calls } = recordingDeps(["/about"]);
    const out = await runDesignRulesCommand(
      ["/contact"],
      { base: "http://localhost:4173", rule: "R9" },
      deps,
    );
    expect(calls).toEqual([
      { urls: ["http://localhost:4173/contact", "http://localhost:4173/about"], rules: ["R9"] },
    ]);
    expect(out.code).toBe(0);
    expect(out.output).toContain("PASS R9 http://localhost:4173/contact");
  });

  it("takes --rule more than once, and runs both rules when none is named", async () => {
    const twice = recordingDeps();
    await runDesignRulesCommand(["https://a/"], { rule: ["R2", "R9"] }, twice.deps);
    expect(twice.calls[0]!.rules).toEqual(["R2", "R9"]);
    const none = recordingDeps();
    await runDesignRulesCommand(["https://a/"], {}, none.deps);
    expect(none.calls[0]!.rules).toEqual(["R2", "R9"]);
  });

  it("does not read the site's routes without --base", async () => {
    const { deps, calls } = recordingDeps(["/about"]);
    let read = 0;
    await runDesignRulesCommand(
      ["https://a/"],
      {},
      {
        ...deps,
        readRoutes: async () => {
          read++;
          return ["/about"];
        },
      },
    );
    expect(read).toBe(0);
    expect(calls[0]!.urls).toEqual(["https://a/"]);
  });

  it("prints JSON with --json", async () => {
    const { deps } = recordingDeps();
    const out = await runDesignRulesCommand(["https://a/"], { json: true, rule: "R2" }, deps);
    expect(JSON.parse(out.output)).toEqual([
      { rule: "R2", url: "https://a/", status: "pass", findings: [], note: "ok" },
    ]);
  });

  it("is UNMEASURED, exit 2, when there is no page to check", async () => {
    const { deps, calls } = recordingDeps([]);
    const out = await runDesignRulesCommand([], { base: "http://localhost:4173" }, deps);
    expect(out.code).toBe(2);
    expect(out.output).toMatch(/^UNMEASURED/);
    expect(calls).toEqual([]);
  });

  it("is UNMEASURED, exit 2, when the browser does not launch", async () => {
    const { deps } = recordingDeps();
    const out = await runDesignRulesCommand(
      ["https://a/"],
      {},
      {
        ...deps,
        launch: async () => {
          throw new Error("Executable doesn't exist at /nope\nmore");
        },
      },
    );
    expect(out).toEqual({
      code: 2,
      output: "UNMEASURED: the browser did not launch: Error: Executable doesn't exist at /nope",
    });
  });

  it("runs a rule named twice once", async () => {
    const { deps, calls } = recordingDeps();
    await runDesignRulesCommand(["https://a/"], { rule: ["R9", "R9"] }, deps);
    expect(calls[0]!.rules).toEqual(["R9"]);
  });

  it("is UNMEASURED, exit 2, never 1, when the run throws or the browser will not close", async () => {
    const { deps } = recordingDeps();
    const threw = await runDesignRulesCommand(
      ["https://a/"],
      {},
      {
        ...deps,
        run: async () => {
          throw new Error("Target page, context or browser has been closed\nstack");
        },
      },
    );
    expect(threw).toEqual({
      code: 2,
      output: "UNMEASURED: the run stopped: Error: Target page, context or browser has been closed",
    });
    const stuck = await runDesignRulesCommand(
      ["https://a/"],
      {},
      {
        ...deps,
        launch: async () =>
          ({
            close: async () => {
              throw new Error("browser crashed");
            },
          }) as unknown as Browser,
      },
    );
    expect(stuck.code).toBe(0);
  });

  it("exits 1 on a fail and 2 on an unmeasured page", async () => {
    const as = (status: RuleOutcome["status"]): DesignRulesDeps => ({
      ...recordingDeps().deps,
      run: async (urls) => [{ rule: "R9", url: urls[0]!, status, findings: [], note: "n" }],
    });
    expect((await runDesignRulesCommand(["https://a/"], {}, as("fail"))).code).toBe(1);
    expect((await runDesignRulesCommand(["https://a/"], {}, as("unmeasured"))).code).toBe(2);
  });

  it("refuses an unknown rule, and no target with no --base, as a usage error (exit 64)", async () => {
    const { deps } = recordingDeps();
    await expect(runDesignRulesCommand(["https://a/"], { rule: "R4" }, deps)).rejects.toMatchObject(
      { exitCode: 64, message: expect.stringContaining("unknown rule R4") },
    );
    await expect(runDesignRulesCommand([], {}, deps)).rejects.toMatchObject({ exitCode: 64 });
    await expect(runDesignRulesCommand(["/contact"], {}, deps)).rejects.toMatchObject({
      exitCode: 64,
    });
  });
});

const here = dirname(fileURLToPath(import.meta.url));
const binPath = resolve(here, "../../dist/cli/bin.js");

const PLAIN = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Plain</title></head><body><main><h1>Plain</h1><h2>Section</h2><p>Text</p></main></body></html>`;
/** The brief's R9 mutation: an h4 straight after the h1. */
const SKIPPED = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Skip</title></head><body><main><h1>Title</h1><h4>Skipped two</h4><p>Text</p></main></body></html>`;
/** The brief's R2 mutation: an infinite transform Web Animation, not a fade. */
const MOVING = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Move</title></head><body><main><h1>Moving</h1><div id="m" style="width:40px;height:40px;background:#000">x</div></main><script>document.getElementById("m").animate([{transform:"translateX(0)"},{transform:"translateX(80px)"}],{duration:800,iterations:Infinity});</script></body></html>`;

describe("reddoor-maint design-rules, built, on real pages", () => {
  let server: Server;
  let base: string;
  let site: string;

  beforeAll(async () => {
    if (!existsSync(binPath)) {
      throw new Error("dist/cli/bin.js missing — run `pnpm build` before the CLI tests.");
    }
    const pages: Record<string, string> = {
      "/plain": PLAIN,
      "/skipped": SKIPPED,
      "/moving": MOVING,
    };
    server = createServer((req, res) => {
      const body = pages[req.url ?? ""];
      res.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
      res.end(body ?? "not found");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    site = mkdtempSync(join(tmpdir(), "design-rules-site-"));
    writeFileSync(
      join(site, "package.json"),
      JSON.stringify({
        name: "s",
        reddoor: { a11yRoutes: [{ path: "/skipped", localStorage: { seen: "1" } }] },
      }),
    );
  });

  afterAll(async () => {
    await new Promise((done) => server.close(done));
    rmSync(site, { recursive: true, force: true });
  });

  const cli = (args: string[]) =>
    promisify(execFile)(process.execPath, [binPath, "design-rules", ...args], {
      timeout: 150_000,
    }).then(
      ({ stdout }) => ({ code: 0, stdout }),
      (e: { code?: number; stdout?: string }) => ({ code: e.code ?? -1, stdout: e.stdout ?? "" }),
    );

  it("passes a plain page on both rules, exit 0 (the known-good input first)", async () => {
    const { code, stdout } = await cli(["--json", "--base", base, "/plain"]);
    const outcomes = JSON.parse(stdout) as RuleOutcome[];
    expect(outcomes.map((o) => `${o.rule} ${o.status}`)).toEqual(["R2 pass", "R9 pass"]);
    expect(code).toBe(0);
  }, 180_000);

  it("fails an h4 after the h1 on R9, exit 1", async () => {
    const { code, stdout } = await cli(["--rule", "R9", `${base}/skipped`]);
    expect(stdout).toContain(`FAIL R9 ${base}/skipped`);
    expect(code).toBe(1);
  }, 180_000);

  it("fails an infinite transform animation on R2, exit 1", async () => {
    const { code, stdout } = await cli(["--rule", "R2", "--base", base, "/moving"]);
    expect(stdout).toContain(`FAIL R2 ${base}/moving`);
    expect(code).toBe(1);
  }, 180_000);

  it("reads a11yRoutes from --cwd's package.json under --base", async () => {
    const { code, stdout } = await cli(["--rule", "R9", "--cwd", site, "--base", base, "/plain"]);
    expect(stdout).toContain(`PASS R9 ${base}/plain`);
    expect(stdout).toContain(`FAIL R9 ${base}/skipped`);
    expect(code).toBe(1);
  }, 180_000);

  it("is a usage error, exit 64, when the flags themselves are wrong", async () => {
    for (const args of [
      ["--rule"],
      ["--base"],
      ["--rlue", "R9"],
      ["--base", `${base}/`, "--base", `${base}/x`],
    ]) {
      const { code } = await cli([`${base}/plain`, ...args]);
      expect(code, args.join(" ")).toBe(64);
    }
  }, 60_000);

  it("prints help and exits 0 with --help after a target", async () => {
    const { code, stdout } = await cli(["/contact", "--help"]);
    expect(stdout).toContain("--base <url>");
    expect(code).toBe(0);
  }, 60_000);

  it("leaves every other command's flag errors as they were, exit 1", async () => {
    const run = await promisify(execFile)(process.execPath, [binPath, "list-audits", "--bogus"], {
      timeout: 60_000,
    }).then(
      () => 0,
      (e: { code?: number }) => e.code ?? -1,
    );
    expect(run).toBe(1);
  }, 60_000);

  it("still calls a mistyped command unknown, exit 1, when --help follows it", async () => {
    // The second: a later word that names a real command must not excuse it.
    for (const args of [
      ["design-rule", "--help"],
      ["design-rule", "audit", "--help"],
    ]) {
      const run = await promisify(execFile)(process.execPath, [binPath, ...args], {
        timeout: 60_000,
      }).then(
        () => ({ code: 0, stderr: "" }),
        (e: { code?: number; stderr?: string }) => ({ code: e.code ?? -1, stderr: e.stderr ?? "" }),
      );
      expect(run.stderr, args.join(" ")).toContain("unknown command 'design-rule'");
      expect(run.code, args.join(" ")).toBe(1);
    }
  }, 60_000);

  it("is UNMEASURED, exit 2, on a page that answers 404", async () => {
    const { code, stdout } = await cli(["--rule", "R9", "--base", base, "/gone"]);
    expect(stdout).toContain(`UNMEASURED R9 ${base}/gone`);
    expect(code).toBe(2);
  }, 180_000);
});
