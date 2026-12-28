import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { securityAudit } from "../../src/audits/security.js";
import type { SpawnFn } from "../../src/audits/util/spawn.js";
import type { DependabotAlert } from "../../src/github/gh-rest.js";
import {
  advisoriesFromResult,
  isPartialSecurityResult,
  lockfileAuditFromResult,
} from "../../src/audits/security-fields.js";
import { allActionableVulnsTransitive } from "../../src/fleet/site-row.js";

/** The caveat a partial night's summary carries when neither pnpm nor npm is installed (#1654). */
const PARTIAL_CAVEAT =
  "partial: the lockfile audit could not run (cannot run audit — pnpm: not installed; " +
  "npm: not installed), so this merges with pnpm's last stored audit, or is not written " +
  "when none is stored";

/** A clean `pnpm audit --json` answer. */
const CLEAN_PNPM = JSON.stringify({
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } },
  advisories: {},
});

function fakeSpawn(
  byCmd: Record<string, { code: number; stdout: string; stderr?: string }>,
): SpawnFn {
  return async (cmd) => {
    const r = byCmd[cmd];
    if (!r) throw new Error(`ENOENT: ${cmd}`);
    return { code: r.code, stdout: r.stdout, stderr: r.stderr ?? "" };
  };
}

/** An injectable Dependabot fetcher returning a fixed list (or throwing, to exercise fallback). */
function fakeDependabot(alerts: DependabotAlert[] | Error): {
  listAlerts: (repo: string) => Promise<DependabotAlert[]>;
} {
  return {
    listAlerts: async () => {
      if (alerts instanceof Error) throw alerts;
      return alerts;
    },
  };
}

describe("audits/security", () => {
  it("returns pass when pnpm audit reports zero vulnerabilities", async () => {
    const result = await securityAudit({
      site: { path: "/fake" },
      spawn: fakeSpawn({
        pnpm: {
          code: 0,
          stdout: JSON.stringify({
            metadata: { vulnerabilities: { low: 0, moderate: 0, high: 0, critical: 0 } },
          }),
        },
      }),
    });
    expect(result.status).toBe("pass");
  });

  it("returns warn for moderate-only vulnerabilities", async () => {
    const result = await securityAudit({
      site: { path: "/fake" },
      spawn: fakeSpawn({
        pnpm: {
          code: 1,
          stdout: JSON.stringify({
            metadata: { vulnerabilities: { low: 0, moderate: 2, high: 0, critical: 0 } },
          }),
        },
      }),
    });
    expect(result.status).toBe("warn");
  });

  it("returns fail for any high or critical", async () => {
    const result = await securityAudit({
      site: { path: "/fake" },
      spawn: fakeSpawn({
        pnpm: {
          code: 1,
          stdout: JSON.stringify({
            metadata: { vulnerabilities: { low: 0, moderate: 0, high: 1, critical: 0 } },
          }),
        },
      }),
    });
    expect(result.status).toBe("fail");
  });

  it("falls back to npm audit when pnpm is missing", async () => {
    const result = await securityAudit({
      site: { path: "/fake" },
      spawn: fakeSpawn({
        npm: {
          code: 0,
          stdout: JSON.stringify({
            metadata: { vulnerabilities: { low: 0, moderate: 0, high: 0, critical: 0 } },
          }),
        },
      }),
    });
    expect(result.status).toBe("pass");
    expect(result.summary).toMatch(/^npm audit/);
  });

  it("returns skip when neither pnpm nor npm is available", async () => {
    const result = await securityAudit({
      site: { path: "/fake" },
      spawn: fakeSpawn({}),
    });
    expect(result.status).toBe("skip");
  });

  it("normalizes pnpm severity 'info' to 'low' (not the moderate default)", async () => {
    const result = await securityAudit({
      site: { path: "/fake" },
      spawn: fakeSpawn({
        pnpm: {
          code: 1,
          stdout: JSON.stringify({
            advisories: {
              "1": {
                id: 1,
                title: "informational notice",
                module_name: "harmless",
                severity: "info",
              },
            },
            metadata: { vulnerabilities: { low: 1, moderate: 0, high: 0, critical: 0 } },
          }),
        },
      }),
    });
    const details = result.details as { advisories: Array<{ severity: string }> };
    expect(details.advisories[0]?.severity).toBe("low");
  });

  it("npm transitive vulnerabilities deduplicate to their root advisory", async () => {
    const result = await securityAudit({
      site: { path: "/fake" },
      spawn: fakeSpawn({
        // pnpm missing in this scenario; falls through to npm.
        npm: {
          code: 1,
          stdout: JSON.stringify({
            metadata: { vulnerabilities: { low: 0, moderate: 0, high: 1, critical: 0 } },
            vulnerabilities: {
              tmp: {
                name: "tmp",
                severity: "high",
                via: [
                  {
                    title: "tmp allows arbitrary write",
                    url: "https://advisory/123",
                  },
                ],
              },
              // Transitive: @lhci/cli is vulnerable because it depends on tmp.
              "@lhci/cli": {
                name: "@lhci/cli",
                severity: "high",
                via: ["tmp"],
              },
              // Another transitive layer.
              "outer-pkg": {
                name: "outer-pkg",
                severity: "high",
                via: ["@lhci/cli"],
              },
            },
          }),
        },
      }),
    });
    const details = result.details as {
      advisories: Array<{ module: string; title: string }>;
    };
    // Even though three entries appear in npm's vulnerabilities map, they
    // all root in the same advisory. We surface exactly one canonical entry.
    expect(details.advisories).toHaveLength(1);
    expect(details.advisories[0]?.module).toBe("tmp");
    expect(details.advisories[0]?.title).toMatch(/arbitrary/);
  });

  it("falls through to npm audit when pnpm returns its no-lockfile error envelope", async () => {
    const result = await securityAudit({
      site: { path: "/fake" },
      spawn: fakeSpawn({
        // pnpm responds with an error envelope and no metadata at all when
        // the project has no pnpm-lock.yaml.
        pnpm: {
          code: 1,
          stdout: JSON.stringify({
            error: {
              code: "ERR_PNPM_AUDIT_NO_LOCKFILE",
              message: "No pnpm-lock.yaml found",
            },
          }),
        },
        // npm picks up the project's package-lock.json and reports cleanly.
        npm: {
          code: 0,
          stdout: JSON.stringify({
            metadata: { vulnerabilities: { low: 0, moderate: 0, high: 0, critical: 0 } },
          }),
        },
      }),
    });
    expect(result.status).toBe("pass");
    expect(result.summary).toMatch(/^npm audit/);
  });

  it("falls through to npm audit when pnpm output lacks metadata.vulnerabilities", async () => {
    // Defensive: any pnpm output that doesn't include the count summary
    // means the audit didn't actually run successfully.
    const result = await securityAudit({
      site: { path: "/fake" },
      spawn: fakeSpawn({
        pnpm: { code: 1, stdout: JSON.stringify({ actions: [], advisories: {} }) },
        npm: {
          code: 1,
          stdout: JSON.stringify({
            metadata: { vulnerabilities: { low: 0, moderate: 0, high: 2, critical: 0 } },
          }),
        },
      }),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toMatch(/^npm audit/);
  });

  it("treats metadata.vulnerabilities = {} as a tool error, not a clean pass (false-pass guard)", async () => {
    // Regression: previously `!parsed.metadata?.vulnerabilities` evaluated
    // to false on an empty object, so a malformed audit output with
    // `{ metadata: { vulnerabilities: {} } }` passed the existence check.
    // counts defaulted to 0 and the result was silently "pass". Reject the
    // empty-object shape as a tool error so we fall through to the other
    // audit tool (or surface "skip" if neither tool produced real data).
    const result = await securityAudit({
      site: { path: "/fake" },
      spawn: fakeSpawn({
        pnpm: {
          code: 0,
          stdout: JSON.stringify({ metadata: { vulnerabilities: {} } }),
        },
        // No npm → falls through to skip.
      }),
    });
    expect(result.status).toBe("skip");
  });

  it("returns skip when both pnpm and npm fail to audit", async () => {
    const result = await securityAudit({
      site: { path: "/fake" },
      spawn: fakeSpawn({
        pnpm: {
          code: 1,
          stdout: JSON.stringify({
            error: { code: "ERR_PNPM_AUDIT_NO_LOCKFILE", message: "No pnpm-lock.yaml" },
          }),
        },
        npm: { code: 1, stdout: JSON.stringify({ error: { code: "ENOLOCK" } }) },
      }),
    });
    expect(result.status).toBe("skip");
    expect(result.summary).toMatch(/pnpm/);
    expect(result.summary).toMatch(/npm/);
  });

  it("surfaces advisory titles and modules from pnpm output", async () => {
    const result = await securityAudit({
      site: { path: "/fake" },
      spawn: fakeSpawn({
        pnpm: {
          code: 1,
          stdout: JSON.stringify({
            advisories: {
              "1109537": {
                id: 1109537,
                title: "tmp allows arbitrary temporary file write via symlink",
                module_name: "tmp",
                severity: "low",
                vulnerable_versions: "<0.2.4",
                cves: ["CVE-2025-54798"],
              },
              "9999999": {
                id: 9999999,
                title: "example high-severity issue",
                module_name: "example",
                severity: "high",
                vulnerable_versions: "*",
                cves: [],
              },
            },
            metadata: { vulnerabilities: { low: 1, moderate: 0, high: 1, critical: 0 } },
          }),
        },
      }),
    });
    expect(result.status).toBe("fail");
    const details = result.details as {
      counts: { low: number; high: number };
      advisories: Array<{ module: string; severity: string; title: string }>;
    };
    expect(details.counts.high).toBe(1);
    expect(details.advisories).toHaveLength(2);
    const tmp = details.advisories.find((a) => a.module === "tmp");
    expect(tmp?.severity).toBe("low");
    expect(tmp?.title).toMatch(/tmp/);
  });
});

describe("audits/security — Dependabot source (preferred when gitRepo + token)", () => {
  const alerts: DependabotAlert[] = [
    {
      package: "shell-quote",
      severity: "critical",
      summary: "shell-quote escape bug",
      cves: ["CVE-1"],
      url: "https://x/1",
      scope: "development",
      relationship: null,
      manifestPath: "pnpm-lock.yaml",
      ghsaId: null,
    },
    {
      package: "cookie",
      severity: "low",
      summary: "oob chars",
      cves: [],
      url: "https://x/2",
      scope: "runtime",
      relationship: null,
      manifestPath: "pnpm-lock.yaml",
      ghsaId: null,
    },
  ];

  it("prefers Dependabot alerts over pnpm when site.gitRepo and a fetcher are present", async () => {
    const result = await securityAudit({
      site: { path: "/fake", gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot(alerts),
      // pnpm/npm MUST NOT be consulted; an empty spawn map would throw ENOENT → "skip" if it were.
      spawn: fakeSpawn({}),
    });
    // Pin the full summary so the total and the C/H/M/L band order/format can't silently drift.
    expect(result.summary).toBe("Dependabot: 2 alert(s) (1C/0H/0M/1L)");
    expect(result.status).toBe("fail"); // a critical is present
    const details = result.details as {
      counts: { critical: number; low: number };
      advisories: unknown[];
    };
    expect(details.counts.critical).toBe(1);
    expect(details.counts.low).toBe(1);
    expect(details.advisories).toHaveLength(2);
  });

  it("maps GitHub 'medium' severity to 'moderate'", async () => {
    const result = await securityAudit({
      site: { path: "/fake", gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot([
        {
          package: "http-proxy-middleware",
          severity: "medium",
          summary: "host bypass",
          cves: [],
          url: null,
          scope: "development",
          relationship: null,
          manifestPath: "pnpm-lock.yaml",
          ghsaId: null,
        },
      ]),
    });
    const details = result.details as {
      counts: { moderate: number };
      advisories: Array<{ severity: string }>;
    };
    expect(details.counts.moderate).toBe(1);
    expect(details.advisories[0]?.severity).toBe("moderate");
    expect(result.status).toBe("warn");
  });

  it("tags each advisory with the dependency scope from the alert", async () => {
    const result = await securityAudit({
      site: { path: "/fake", gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot(alerts),
    });
    const details = result.details as {
      advisories: Array<{ module: string; scope?: string }>;
    };
    expect(details.advisories.find((a) => a.module === "shell-quote")?.scope).toBe("development");
    expect(details.advisories.find((a) => a.module === "cookie")?.scope).toBe("runtime");
  });

  it("tags each advisory with the dependency relationship from the alert (omitted when GitHub reports none)", async () => {
    const result = await securityAudit({
      site: { path: "/fake", gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot([
        { ...alerts[0]!, relationship: "direct" },
        { ...alerts[1]!, relationship: "transitive" },
        {
          package: "nanoid",
          severity: "high",
          summary: "predictable ids",
          cves: [],
          url: null,
          scope: "runtime",
          relationship: null,
          manifestPath: "pnpm-lock.yaml",
          ghsaId: null,
        },
      ]),
    });
    const details = result.details as {
      advisories: Array<{ module: string; relationship?: string }>;
    };
    expect(details.advisories.find((a) => a.module === "shell-quote")?.relationship).toBe("direct");
    expect(details.advisories.find((a) => a.module === "cookie")?.relationship).toBe("transitive");
    // null from the API stays OFF the persisted advisory (unknown, not a claim).
    expect("relationship" in details.advisories.find((a) => a.module === "nanoid")!).toBe(false);
  });

  it("returns pass with 'Dependabot: 0 alerts' when there are no open alerts", async () => {
    const result = await securityAudit({
      site: { path: "/fake", gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot([]),
    });
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("Dependabot: 0 alerts");
  });

  it("falls back to pnpm audit when the Dependabot fetch fails (e.g. 403/404/network)", async () => {
    const result = await securityAudit({
      site: { path: "/fake", gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot(new Error("GitHub GET dependabot/alerts failed (403)")),
      spawn: fakeSpawn({
        pnpm: {
          code: 0,
          stdout: JSON.stringify({
            metadata: { vulnerabilities: { low: 0, moderate: 0, high: 0, critical: 0 } },
          }),
        },
      }),
    });
    expect(result.status).toBe("pass");
    expect(result.summary).toMatch(/^pnpm audit/);
  });

  it("uses pnpm audit (never the fetcher) when the site has no gitRepo", async () => {
    let fetcherCalled = false;
    const result = await securityAudit({
      site: { path: "/fake" }, // no gitRepo
      dependabotDeps: {
        listAlerts: async () => {
          fetcherCalled = true;
          return [];
        },
      },
      spawn: fakeSpawn({
        pnpm: {
          code: 1,
          stdout: JSON.stringify({
            metadata: { vulnerabilities: { low: 0, moderate: 0, high: 2, critical: 0 } },
          }),
        },
      }),
    });
    expect(fetcherCalled).toBe(false);
    expect(result.summary).toMatch(/^pnpm audit/);
    expect(result.status).toBe("fail");
  });

  it("counts an unknown/absent severity as low (down-map, never inflate)", async () => {
    const result = await securityAudit({
      site: { path: "/fake", gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot([
        {
          package: "mystery",
          severity: "",
          summary: "no severity",
          cves: [],
          url: null,
          scope: null,
          relationship: null,
          manifestPath: "pnpm-lock.yaml",
          ghsaId: null,
        },
      ]),
    });
    const details = result.details as {
      counts: { low: number; moderate: number };
      advisories: Array<{ severity: string }>;
    };
    expect(details.counts.low).toBe(1);
    expect(details.counts.moderate).toBe(0);
    expect(details.advisories[0]?.severity).toBe("low");
    expect(result.status).toBe("warn");
  });

  it("falls back to pnpm when gitRepo is set but no token is configured (default deps → null)", async () => {
    // No dependabotDeps injected → securityAudit builds defaultDependabotDeps(), which returns null
    // without GITHUB_TOKEN, so it must fall THROUGH to pnpm rather than throw or skip. Scrub the
    // env so the path is exercised even if the dev/CI shell has a token set.
    const savedGh = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      const result = await securityAudit({
        site: { path: "/fake", gitRepo: "reddoorla/acme" },
        spawn: fakeSpawn({
          pnpm: {
            code: 0,
            stdout: JSON.stringify({
              metadata: { vulnerabilities: { low: 0, moderate: 0, high: 0, critical: 0 } },
            }),
          },
        }),
      });
      expect(result.status).toBe("pass");
      expect(result.summary).toMatch(/^pnpm audit/);
    } finally {
      if (savedGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = savedGh;
    }
  });
});

// #702: GitHub's dependency graph keeps a manifest after the file is deleted from the
// default branch and keeps filing alerts against that frozen snapshot. Nothing can fix
// them (no file to bump), so one ghost pinned erp-industrial and data-dynamiq red for
// five days in the cockpit's "Renovate exhausted" band — the wrong diagnosis.
describe("audits/security — alerts on a manifest GitHub no longer tracks (#702)", () => {
  const ghost: DependabotAlert = {
    package: "immutable",
    severity: "high",
    summary: "immutable prototype pollution",
    cves: ["CVE-2025-1"],
    url: "https://github.com/reddoorla/erp-industrial/security/dependabot/55",
    scope: "runtime",
    relationship: "inconclusive",
    manifestPath: "package-lock.json",
    ghsaId: null,
  };
  const live: DependabotAlert = {
    package: "nanoid",
    severity: "high",
    summary: "nanoid predictable ids",
    cves: [],
    url: "https://github.com/reddoorla/acme/security/dependabot/9",
    scope: "runtime",
    relationship: "transitive",
    manifestPath: "pnpm-lock.yaml",
    ghsaId: null,
  };
  type Details = {
    counts: { high: number };
    advisories: Array<{ module: string }>;
    ghostAdvisories?: Array<{ module: string; manifestPath: string }>;
  };
  const deps = (alerts: DependabotAlert[], exists: (path: string) => Promise<boolean>) => ({
    listAlerts: async () => alerts,
    manifestExists: async (_repo: string, path: string) => exists(path),
  });

  // The instrument's proof, written first: a real high on a manifest that IS on the
  // default branch must still fail and still count, byte-identical to before.
  it("still fails and counts a high whose manifest exists on the default branch", async () => {
    const result = await securityAudit({
      site: { path: "/fake", gitRepo: "reddoorla/acme" },
      dependabotDeps: deps([live], async () => true),
      spawn: fakeSpawn({}),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("Dependabot: 1 alert(s) (0C/1H/0M/0L)");
    const d = result.details as Details;
    expect(d.counts.high).toBe(1);
    expect(d.advisories.map((a) => a.module)).toEqual(["nanoid"]);
    expect(d.ghostAdvisories ?? []).toEqual([]);
  });

  it("does not count a high whose manifest is gone, and says so in one warn line", async () => {
    const seen: string[] = [];
    const result = await securityAudit({
      site: { path: "/fake", gitRepo: "reddoorla/erp-industrial" },
      dependabotDeps: deps([ghost], async (path) => {
        seen.push(path);
        return false;
      }),
      spawn: fakeSpawn({}),
    });
    expect(seen).toEqual(["package-lock.json"]);
    expect(result.status).toBe("warn");
    expect(result.summary).toBe(
      "Dependabot: 0 live alert(s); 1 alert(s) on a manifest GitHub no longer tracks (package-lock.json) — dismiss as inaccurate",
    );
    const d = result.details as Details;
    expect(d.counts.high).toBe(0);
    expect(d.advisories).toEqual([]);
    expect(d.ghostAdvisories).toEqual([
      expect.objectContaining({ module: "immutable", manifestPath: "package-lock.json" }),
    ]);
  });

  it("keeps the live tally and appends the ghost line when both are present", async () => {
    const result = await securityAudit({
      site: { path: "/fake", gitRepo: "reddoorla/acme" },
      dependabotDeps: deps([live, ghost], async (path) => path === "pnpm-lock.yaml"),
      spawn: fakeSpawn({}),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toBe(
      "Dependabot: 1 alert(s) (0C/1H/0M/0L); 1 alert(s) on a manifest GitHub no longer tracks (package-lock.json) — dismiss as inaccurate",
    );
    const d = result.details as Details;
    expect(d.advisories.map((a) => a.module)).toEqual(["nanoid"]);
    expect(d.ghostAdvisories?.map((a) => a.module)).toEqual(["immutable"]);
  });

  it("counts the alert when the contents lookup errors — an API hiccup must never hide a vulnerability", async () => {
    const result = await securityAudit({
      site: { path: "/fake", gitRepo: "reddoorla/acme" },
      dependabotDeps: deps([ghost], async () => {
        throw new Error("GitHub GET contents failed (403)");
      }),
      spawn: fakeSpawn({}),
    });
    expect(result.status).toBe("fail");
    expect((result.details as Details).counts.high).toBe(1);
    expect((result.details as Details).ghostAdvisories ?? []).toEqual([]);
  });

  it("counts an alert with no manifest_path, and never looks one up", async () => {
    let looked = 0;
    const result = await securityAudit({
      site: { path: "/fake", gitRepo: "reddoorla/acme" },
      dependabotDeps: deps([{ ...ghost, manifestPath: null }], async () => {
        looked += 1;
        return false;
      }),
      spawn: fakeSpawn({}),
    });
    expect(looked).toBe(0);
    expect(result.status).toBe("fail");
    expect((result.details as Details).counts.high).toBe(1);
  });

  it("resolves each distinct manifest once per audit, not once per alert", async () => {
    const seen: string[] = [];
    await securityAudit({
      site: { path: "/fake", gitRepo: "reddoorla/acme" },
      dependabotDeps: deps([ghost, { ...ghost, package: "nanoid" }, live], async (path) => {
        seen.push(path);
        return path === "pnpm-lock.yaml";
      }),
      spawn: fakeSpawn({}),
    });
    expect(seen.sort()).toEqual(["package-lock.json", "pnpm-lock.yaml"]);
  });

  it("counts everything when the injected deps carry no manifest lookup at all", async () => {
    const result = await securityAudit({
      site: { path: "/fake", gitRepo: "reddoorla/acme" },
      dependabotDeps: { listAlerts: async () => [ghost] },
      spawn: fakeSpawn({}),
    });
    expect(result.status).toBe("fail");
    expect((result.details as Details).counts.high).toBe(1);
  });
});

describe("audits/security — a lockfile GitHub's dependency graph may not read whole (P1-54)", () => {
  const pnpm12Lockfile = [
    "---",
    "lockfileVersion: '9.0'",
    "",
    "importers:",
    "",
    "  .:",
    "    configDependencies: {}",
    "    packageManagerDependencies:",
    "      pnpm:",
    "        specifier: 12.5.1",
    "        version: 12.5.1",
    "",
    "---",
    "lockfileVersion: '9.0'",
    "",
    "importers:",
    "",
    "  .:",
    "    dependencies:",
    "      sharp:",
    "        specifier: ^0.35.0",
    "        version: 0.35.4",
    "",
  ].join("\n");
  const pnpm11Lockfile = ["lockfileVersion: '9.0'", "", "importers:", "", "  .: {}", ""].join("\n");
  const pnpmAuditOut = JSON.stringify({
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 2, critical: 0 } },
    advisories: {
      "1": {
        module_name: "sharp",
        severity: "high",
        title: "sharp : Vulnerability in librsvg dependency CVE-2026-96889",
        url: "https://github.com/advisories/GHSA-wq5f-xc86-pv6w",
      },
      "2": {
        module_name: "devalue",
        severity: "high",
        title: "devalue: `stringify`/`uneval` serialize shared memory",
        url: "https://github.com/advisories/GHSA-j22f-vq7h-c4qm",
      },
    },
  });

  function clone(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), "security-audit-"));
    for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
    return dir;
  }

  it("adds pnpm audit for a pnpm 12 lockfile, since Dependabot's 0 alerts only means it saw nothing", async () => {
    const result = await securityAudit({
      site: {
        path: clone({
          "pnpm-lock.yaml": pnpm12Lockfile,
          "package.json": JSON.stringify({ dependencies: { sharp: "^0.35.0" } }),
        }),
        gitRepo: "reddoorla/caltex-landing",
      },
      dependabotDeps: fakeDependabot([]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: pnpmAuditOut } }),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("pnpm audit + Dependabot: 2 vulnerabilities (0C/2H/0M/0L)");
    const details = result.details as {
      advisories: Array<{ module: string; relationship?: string }>;
    };
    expect(details.advisories.map((a) => [a.module, a.relationship])).toEqual([
      ["sharp", "direct"],
      ["devalue", "transitive"],
    ]);
  });

  it("leaves relationship unknown when package.json cannot be read", async () => {
    const result = await securityAudit({
      site: { path: clone({ "pnpm-lock.yaml": pnpm12Lockfile }), gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot([]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: pnpmAuditOut } }),
    });
    expect(result.summary).toBe("pnpm audit + Dependabot: 2 vulnerabilities (0C/2H/0M/0L)");
    const details = result.details as { advisories: Array<Record<string, unknown>> };
    expect(details.advisories.some((a) => "relationship" in a)).toBe(false);
  });

  const actionAlert: DependabotAlert = {
    package: "actions/checkout",
    severity: "high",
    summary: "checkout leaks the token",
    cves: [],
    url: "https://github.com/reddoorla/caltex-landing/security/dependabot/1",
    scope: "runtime",
    relationship: "direct",
    manifestPath: ".github/workflows/ci.yml",
    ghsaId: null,
  };
  const cleanPnpm = JSON.stringify({
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } },
    advisories: {},
  });

  it("keeps Dependabot's alerts on what the graph does see, beside pnpm audit's", async () => {
    const result = await securityAudit({
      site: { path: clone({ "pnpm-lock.yaml": pnpm12Lockfile }), gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot([actionAlert]),
      spawn: fakeSpawn({ pnpm: { code: 0, stdout: cleanPnpm } }),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("pnpm audit + Dependabot: 1 vulnerabilities (0C/1H/0M/0L)");
  });

  it("counts an advisory both sources report once", async () => {
    const dup: DependabotAlert = {
      ...actionAlert,
      package: "sharp",
      summary: "sharp : Vulnerability in librsvg dependency CVE-2026-96889",
      manifestPath: "pnpm-lock.yaml",
    };
    const result = await securityAudit({
      site: { path: clone({ "pnpm-lock.yaml": pnpm12Lockfile }), gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot([dup]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: pnpmAuditOut } }),
    });
    expect(result.summary).toBe("pnpm audit + Dependabot: 2 vulnerabilities (0C/2H/0M/0L)");
  });

  it("is a partial night, with no live alert too, when the lockfile audit cannot run (#1654)", async () => {
    const result = await securityAudit({
      site: { path: clone({ "pnpm-lock.yaml": pnpm12Lockfile }), gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot([]),
      spawn: fakeSpawn({}),
    });
    expect(isPartialSecurityResult(result)).toBe(true);
    expect(result.summary).toBe("Dependabot: 0 alerts; " + PARTIAL_CAVEAT);
  });

  // #1654: the write merges it with pnpm's stored result (tests/audits/security-partial-night.test.ts).
  it("returns Dependabot's live alerts as a partial night when the lockfile audit cannot run (#1561, #1654)", async () => {
    const result = await securityAudit({
      site: { path: clone({ "pnpm-lock.yaml": pnpm12Lockfile }), gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot([{ ...actionAlert, severity: "critical" }]),
      spawn: fakeSpawn({}),
    });
    expect(isPartialSecurityResult(result)).toBe(true);
    expect(result.summary).toBe("Dependabot: 1 alert(s) (1C/0H/0M/0L); " + PARTIAL_CAVEAT);
  });

  it("names a moderate-only Dependabot result too", async () => {
    const result = await securityAudit({
      site: { path: clone({ "pnpm-lock.yaml": pnpm12Lockfile }), gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot([{ ...actionAlert, severity: "moderate" }]),
      spawn: fakeSpawn({}),
    });
    expect(isPartialSecurityResult(result)).toBe(true);
    expect(result.summary).toBe("Dependabot: 1 alert(s) (0C/0H/1M/0L); " + PARTIAL_CAVEAT);
  });

  it("with live and ghost alerts, the caveat qualifies the live count, not the ghost advice", async () => {
    const ghost: DependabotAlert = {
      ...actionAlert,
      package: "nanoid",
      manifestPath: "package-lock.json",
    };
    const result = await securityAudit({
      site: { path: clone({ "pnpm-lock.yaml": pnpm12Lockfile }), gitRepo: "reddoorla/acme" },
      dependabotDeps: {
        listAlerts: async () => [actionAlert, ghost],
        manifestExists: async (_repo, path) => path !== "package-lock.json",
      },
      spawn: fakeSpawn({}),
    });
    expect(result.summary).toBe(
      "Dependabot: 1 alert(s) (0C/1H/0M/0L); " +
        PARTIAL_CAVEAT +
        "; 1 alert(s) on a manifest GitHub no longer tracks (package-lock.json) — dismiss as inaccurate",
    );
  });

  it("with ghost alerts alone, the caveat still precedes the ghost advice (#1654)", async () => {
    const result = await securityAudit({
      site: { path: clone({ "pnpm-lock.yaml": pnpm12Lockfile }), gitRepo: "reddoorla/acme" },
      dependabotDeps: {
        listAlerts: async () => [actionAlert],
        manifestExists: async () => false,
      },
      spawn: fakeSpawn({}),
    });
    expect(isPartialSecurityResult(result)).toBe(true);
    expect(result.summary).toBe(
      "Dependabot: 0 live alert(s); " +
        PARTIAL_CAVEAT +
        "; 1 alert(s) on a manifest GitHub no longer tracks (.github/workflows/ci.yml) — dismiss as inaccurate",
    );
  });

  it("tags Dependabot's own advisories as not the lockfile audit's, on its stand-alone path too", async () => {
    const result = await securityAudit({
      site: { path: clone({ "pnpm-lock.yaml": pnpm11Lockfile }), gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot([actionAlert]),
      // A clean lockfile audit: the #1612 cross-check runs (the alert is on a workflow file) and
      // agrees, so Dependabot's own result stands.
      spawn: fakeSpawn({ pnpm: { code: 0, stdout: CLEAN_PNPM } }),
    });
    const details = result.details as { advisories: Array<{ lockfile?: boolean }> };
    expect(details.advisories.map((a) => a.lockfile)).toEqual([false]);
  });

  it("a merged run tags pnpm's advisories true and Dependabot's own false, and both persist with their GHSA", async () => {
    const result = await securityAudit({
      site: { path: clone({ "pnpm-lock.yaml": pnpm12Lockfile }), gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot([{ ...actionAlert, ghsaId: "GHSA-cccc-dddd-2002" }]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: pnpmAuditOut } }),
    });
    const persisted = advisoriesFromResult(result);
    expect(persisted.map((a) => [a.module, a.lockfile]).sort()).toEqual([
      ["actions/checkout", false],
      ["devalue", true],
      ["sharp", true],
    ]);
    expect(persisted.find((a) => a.module === "actions/checkout")!.ghsa).toBe(
      "GHSA-cccc-dddd-2002",
    );
    expect(persisted.find((a) => a.module === "sharp")!.ghsa).toBe("GHSA-wq5f-xc86-pv6w");
  });

  it("counts an aliased dependency as direct under the package it installs", async () => {
    const result = await securityAudit({
      site: {
        path: clone({
          "pnpm-lock.yaml": pnpm12Lockfile,
          "package.json": JSON.stringify({ dependencies: { img: "npm:sharp@^0.35.0" } }),
        }),
        gitRepo: "reddoorla/acme",
      },
      dependabotDeps: fakeDependabot([]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: pnpmAuditOut } }),
    });
    const details = result.details as {
      advisories: Array<{ module: string; relationship?: string }>;
    };
    expect(details.advisories.find((a) => a.module === "sharp")!.relationship).toBe("direct");
  });

  it("leaves relationship unknown for a workspace, whose members declare their own deps", async () => {
    const result = await securityAudit({
      site: {
        path: clone({
          "pnpm-lock.yaml": pnpm12Lockfile,
          "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
          "package.json": JSON.stringify({ devDependencies: { devalue: "^5.0.0" } }),
        }),
        gitRepo: "reddoorla/acme",
      },
      dependabotDeps: fakeDependabot([]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: pnpmAuditOut } }),
    });
    const details = result.details as { advisories: Array<Record<string, unknown>> };
    expect(details.advisories.some((a) => "relationship" in a)).toBe(false);
  });

  describe("merging pnpm audit with Dependabot (#1408, #1409, #1410, #1411)", () => {
    const repo = () => clone({ "pnpm-lock.yaml": pnpm12Lockfile });
    const devHighPnpm = JSON.stringify({
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
      advisories: {
        "1": {
          module_name: "vite",
          severity: "high",
          title: "vite: server.fs.deny bypass",
          url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
        },
      },
    });

    // #1408: Dependabot counts every open alert, dev scope included, so the audit that stands in
    // for it on a hidden lockfile must not narrow to production dependencies.
    it("audits devDependencies too, as the Dependabot count it stands in for does", async () => {
      const calls: string[][] = [];
      const spawn: SpawnFn = async (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd !== "pnpm") throw new Error(`ENOENT: ${cmd}`);
        // pnpm's --prod drops the dev-only vite advisory; without it the advisory is found.
        const prod = args.includes("--prod");
        return { code: prod ? 0 : 1, stdout: prod ? cleanPnpm : devHighPnpm, stderr: "" };
      };
      const result = await securityAudit({
        site: { path: repo(), gitRepo: "reddoorla/acme" },
        dependabotDeps: fakeDependabot([]),
        spawn,
      });
      expect(result.status).toBe("fail");
      expect(result.summary).toBe("pnpm audit + Dependabot: 1 vulnerabilities (0C/1H/0M/0L)");
      expect(calls).toEqual([["pnpm", "audit", "--json"]]);
    });

    it("leaves the plain lockfile fallback, with no Dependabot, at production scope", async () => {
      const calls: string[][] = [];
      const spawn: SpawnFn = async (cmd, args) => {
        calls.push([cmd, ...args]);
        return { code: 0, stdout: cleanPnpm, stderr: "" };
      };
      await securityAudit({ site: { path: repo() }, spawn });
      expect(calls).toEqual([["pnpm", "audit", "--json", "--prod"]]);
    });

    // #1409: the same advisory, worded differently by the two sources, is one advisory.
    it("counts once an advisory both sources report under one GHSA id, whatever its title", async () => {
      const sameGhsa: DependabotAlert = {
        ...actionAlert,
        package: "sharp",
        summary: "sharp vulnerable through bundled librsvg",
        ghsaId: "GHSA-wq5f-xc86-pv6w",
        manifestPath: "pnpm-lock.yaml",
      };
      const result = await securityAudit({
        site: { path: repo(), gitRepo: "reddoorla/acme" },
        dependabotDeps: fakeDependabot([sameGhsa]),
        spawn: fakeSpawn({ pnpm: { code: 1, stdout: pnpmAuditOut } }),
      });
      expect(result.summary).toBe("pnpm audit + Dependabot: 2 vulnerabilities (0C/2H/0M/0L)");
      expect((result.details as { advisories: unknown[] }).advisories).toHaveLength(2);
    });

    it("falls back to the CVE when one side has no GHSA id", async () => {
      const cvePnpm = JSON.stringify({
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
        advisories: {
          "1": {
            module_name: "sharp",
            severity: "high",
            title: "sharp : Vulnerability in librsvg dependency",
            cves: ["CVE-2026-96889"],
          },
        },
      });
      const sameCve: DependabotAlert = {
        ...actionAlert,
        package: "sharp",
        summary: "sharp vulnerable through bundled librsvg",
        cves: ["CVE-2026-96889"],
        ghsaId: "GHSA-wq5f-xc86-pv6w",
        manifestPath: "pnpm-lock.yaml",
      };
      const result = await securityAudit({
        site: { path: repo(), gitRepo: "reddoorla/acme" },
        dependabotDeps: fakeDependabot([sameCve]),
        spawn: fakeSpawn({ pnpm: { code: 1, stdout: cvePnpm } }),
      });
      expect(result.summary).toBe("pnpm audit + Dependabot: 1 vulnerabilities (0C/1H/0M/0L)");
    });

    it("keeps two advisories with different GHSA ids apart even under one module and title", async () => {
      const otherGhsa: DependabotAlert = {
        ...actionAlert,
        package: "sharp",
        summary: "sharp : Vulnerability in librsvg dependency CVE-2026-96889",
        ghsaId: "GHSA-zzzz-zzzz-zzzz",
        manifestPath: "pnpm-lock.yaml",
      };
      const result = await securityAudit({
        site: { path: repo(), gitRepo: "reddoorla/acme" },
        dependabotDeps: fakeDependabot([otherGhsa]),
        spawn: fakeSpawn({ pnpm: { code: 1, stdout: pnpmAuditOut } }),
      });
      expect(result.summary).toBe("pnpm audit + Dependabot: 3 vulnerabilities (0C/3H/0M/0L)");
    });

    // #1410: the merged count is the live count; Dependabot's own "0 live" must not follow it.
    it("appends only the ghost clause, not Dependabot's own live count", async () => {
      const ghost: DependabotAlert = {
        ...actionAlert,
        package: "immutable",
        summary: "immutable prototype pollution",
        manifestPath: "package-lock.json",
      };
      const result = await securityAudit({
        site: { path: repo(), gitRepo: "reddoorla/acme" },
        dependabotDeps: { listAlerts: async () => [ghost], manifestExists: async () => false },
        spawn: fakeSpawn({ pnpm: { code: 1, stdout: pnpmAuditOut } }),
      });
      expect(result.status).toBe("fail");
      expect(result.summary).toBe(
        "pnpm audit + Dependabot: 2 vulnerabilities (0C/2H/0M/0L); 1 alert(s) on a manifest " +
          "GitHub no longer tracks (package-lock.json) — dismiss as inaccurate",
      );
    });

    // #1411: the merged counts never add Dependabot's per-alert tallies to pnpm's metadata,
    // which may count per path; per severity they are the larger of the two views.
    it("takes the larger of the merged advisories and pnpm's metadata, never their sum", async () => {
      const perPath = JSON.stringify({
        ...JSON.parse(pnpmAuditOut),
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 5, critical: 0 } },
      });
      const result = await securityAudit({
        site: { path: repo(), gitRepo: "reddoorla/acme" },
        dependabotDeps: fakeDependabot([actionAlert]),
        spawn: fakeSpawn({ pnpm: { code: 1, stdout: perPath } }),
      });
      expect(result.summary).toBe("pnpm audit + Dependabot: 5 vulnerabilities (0C/5H/0M/0L)");
      expect((result.details as { counts: Record<string, number> }).counts).toEqual({
        low: 0,
        moderate: 0,
        high: 5,
        critical: 0,
      });
    });

    it("counts the merged advisories when they outnumber pnpm's metadata", async () => {
      const result = await securityAudit({
        site: { path: repo(), gitRepo: "reddoorla/acme" },
        dependabotDeps: fakeDependabot([actionAlert]),
        spawn: fakeSpawn({ pnpm: { code: 1, stdout: pnpmAuditOut } }),
      });
      expect(result.summary).toBe("pnpm audit + Dependabot: 3 vulnerabilities (0C/3H/0M/0L)");
    });

    it("never reads clean when pnpm counts a severity with no advisory detail", async () => {
      const noDetail = JSON.stringify({
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 2, critical: 0 } },
      });
      const result = await securityAudit({
        site: { path: repo(), gitRepo: "reddoorla/acme" },
        dependabotDeps: fakeDependabot([]),
        spawn: fakeSpawn({ pnpm: { code: 1, stdout: noDetail } }),
      });
      expect(result.status).toBe("fail");
      expect(result.summary).toBe("pnpm audit + Dependabot: 2 vulnerabilities (0C/2H/0M/0L)");
    });

    it("does not add a Dependabot alert onto pnpm's detail-less count of the same severity", async () => {
      const noDetail = JSON.stringify({
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
      });
      const sharp: DependabotAlert = {
        ...actionAlert,
        package: "sharp",
        ghsaId: "GHSA-wq5f-xc86-pv6w",
        manifestPath: "pnpm-lock.yaml",
      };
      const result = await securityAudit({
        site: { path: repo(), gitRepo: "reddoorla/acme" },
        dependabotDeps: fakeDependabot([sharp]),
        spawn: fakeSpawn({ pnpm: { code: 1, stdout: noDetail } }),
      });
      expect(result.summary).toBe("pnpm audit + Dependabot: 1 vulnerabilities (0C/1H/0M/0L)");
    });

    it("keeps pnpm's count when it has detail for only some of a severity", async () => {
      const partial = JSON.stringify({
        ...JSON.parse(pnpmAuditOut),
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 3, critical: 0 } },
      });
      const result = await securityAudit({
        site: { path: repo(), gitRepo: "reddoorla/acme" },
        dependabotDeps: fakeDependabot([]),
        spawn: fakeSpawn({ pnpm: { code: 1, stdout: partial } }),
      });
      expect(result.summary).toBe("pnpm audit + Dependabot: 3 vulnerabilities (0C/3H/0M/0L)");
    });

    it("dedupes by GHSA when the merge falls back to npm audit", async () => {
      const npmOut = JSON.stringify({
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
        vulnerabilities: {
          foo: {
            name: "foo",
            severity: "high",
            via: [
              {
                source: 1,
                name: "foo",
                title: "Prototype pollution in foo",
                url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
                severity: "high",
              },
            ],
          },
        },
      });
      const foo: DependabotAlert = {
        ...actionAlert,
        package: "foo",
        summary: "foo allows prototype pollution via merge()",
        ghsaId: "GHSA-aaaa-bbbb-cccc",
        manifestPath: "pnpm-lock.yaml",
      };
      const result = await securityAudit({
        site: { path: repo(), gitRepo: "reddoorla/acme" },
        dependabotDeps: fakeDependabot([foo]),
        spawn: fakeSpawn({ npm: { code: 1, stdout: npmOut } }),
      });
      expect(result.summary).toBe("npm audit + Dependabot: 1 vulnerabilities (0C/1H/0M/0L)");
    });

    it("counts once two Dependabot alerts on one GHSA filed against two manifests", async () => {
      const a: DependabotAlert = { ...actionAlert, ghsaId: "GHSA-cccc-dddd-eeee" };
      const b: DependabotAlert = { ...a, manifestPath: ".github/workflows/deploy.yml" };
      const result = await securityAudit({
        site: { path: repo(), gitRepo: "reddoorla/acme" },
        dependabotDeps: fakeDependabot([a, b]),
        spawn: fakeSpawn({ pnpm: { code: 0, stdout: cleanPnpm } }),
      });
      expect(result.summary).toBe("pnpm audit + Dependabot: 1 vulnerabilities (0C/1H/0M/0L)");
    });

    describe("a duplicate stays within one module and keeps the worse severity", () => {
      const GHSA = "GHSA-67hx-6x53-jw92";
      const pnpmOne = (module: string, severity: string, extra: Record<string, unknown>) =>
        JSON.stringify({
          metadata: {
            vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, [severity]: 1 },
          },
          advisories: {
            "1": { module_name: module, severity, title: `${module} advisory`, ...extra },
          },
        });
      const withPkg = () =>
        clone({
          "pnpm-lock.yaml": pnpm12Lockfile,
          "package.json": JSON.stringify({ dependencies: {} }),
        });

      // One GHSA can cover several packages (GHSA-67hx-6x53-jw92: babel-traverse and
      // @babel/traverse). Folding them into one hid a direct critical behind a transitive one.
      it("keeps one GHSA on two different packages as two advisories", async () => {
        const dep: DependabotAlert = {
          ...actionAlert,
          package: "@babel/traverse",
          severity: "critical",
          summary: "Babel arbitrary code execution",
          ghsaId: GHSA,
          relationship: "direct",
          manifestPath: "app/package-lock.json",
        };
        const result = await securityAudit({
          site: { path: withPkg(), gitRepo: "reddoorla/acme" },
          dependabotDeps: fakeDependabot([dep]),
          spawn: fakeSpawn({
            pnpm: {
              code: 1,
              stdout: pnpmOne("babel-traverse", "critical", {
                url: `https://github.com/advisories/${GHSA}`,
              }),
            },
          }),
        });
        const advisories = advisoriesFromResult(result);
        expect(advisories.map((a) => [a.module, a.relationship])).toEqual([
          ["babel-traverse", "transitive"],
          ["@babel/traverse", "direct"],
        ]);
        expect(allActionableVulnsTransitive(advisories)).toBe(false);
        expect(result.summary).toBe("pnpm audit + Dependabot: 2 vulnerabilities (2C/0H/0M/0L)");
      });

      it("keeps two Dependabot alerts on one GHSA but different packages apart", async () => {
        const a: DependabotAlert = { ...actionAlert, package: "babel-traverse", ghsaId: GHSA };
        const b: DependabotAlert = { ...a, package: "@babel/traverse" };
        const result = await securityAudit({
          site: { path: repo(), gitRepo: "reddoorla/acme" },
          dependabotDeps: fakeDependabot([a, b]),
          spawn: fakeSpawn({ pnpm: { code: 0, stdout: cleanPnpm } }),
        });
        expect(result.summary).toBe("pnpm audit + Dependabot: 2 vulnerabilities (0C/2H/0M/0L)");
      });

      it("keeps the higher severity when two sources rate one advisory differently", async () => {
        const dep: DependabotAlert = {
          ...actionAlert,
          package: "x",
          severity: "high",
          ghsaId: GHSA,
          manifestPath: "pnpm-lock.yaml",
        };
        const result = await securityAudit({
          site: { path: repo(), gitRepo: "reddoorla/acme" },
          dependabotDeps: fakeDependabot([dep]),
          spawn: fakeSpawn({
            pnpm: {
              code: 1,
              stdout: pnpmOne("x", "moderate", { github_advisory_id: GHSA.toLowerCase() }),
            },
          }),
        });
        expect(result.status).toBe("fail");
        expect(result.summary).toBe("pnpm audit + Dependabot: 1 vulnerabilities (0C/1H/0M/0L)");
        expect(advisoriesFromResult(result).map((a) => a.severity)).toEqual(["high"]);
      });

      it("keeps a direct relationship when either source reports one", async () => {
        const dep: DependabotAlert = {
          ...actionAlert,
          package: "x",
          ghsaId: GHSA,
          relationship: "direct",
          manifestPath: "pnpm-lock.yaml",
        };
        const result = await securityAudit({
          site: { path: withPkg(), gitRepo: "reddoorla/acme" },
          dependabotDeps: fakeDependabot([dep]),
          spawn: fakeSpawn({
            pnpm: { code: 1, stdout: pnpmOne("x", "high", { github_advisory_id: GHSA }) },
          }),
        });
        const advisories = advisoriesFromResult(result);
        expect(advisories.map((a) => a.relationship)).toEqual(["direct"]);
        expect(allActionableVulnsTransitive(advisories)).toBe(false);
      });
    });

    describe("one merged entry absorbs one advisory and keeps what either source knows", () => {
      const npmTwoVias = JSON.stringify({
        metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 1 } },
        vulnerabilities: {
          xpkg: {
            name: "xpkg",
            severity: "critical",
            via: [
              {
                source: 1,
                name: "xpkg",
                title: "xpkg one",
                url: "https://github.com/advisories/GHSA-1111-1111-1111",
                severity: "high",
              },
              {
                source: 2,
                name: "xpkg",
                title: "xpkg two",
                url: "https://github.com/advisories/GHSA-2222-2222-2222",
                severity: "critical",
              },
            ],
          },
        },
      });

      // One npm entry must not absorb two different Dependabot advisories.
      it("does not fold two Dependabot advisories into one npm entry", async () => {
        const one: DependabotAlert = {
          ...actionAlert,
          package: "xpkg",
          severity: "high",
          summary: "xpkg one",
          ghsaId: "GHSA-1111-1111-1111",
          manifestPath: "pnpm-lock.yaml",
        };
        const two: DependabotAlert = {
          ...one,
          severity: "critical",
          summary: "xpkg two",
          ghsaId: "GHSA-2222-2222-2222",
        };
        const result = await securityAudit({
          site: { path: repo(), gitRepo: "reddoorla/acme" },
          dependabotDeps: fakeDependabot([one, two]),
          spawn: fakeSpawn({ npm: { code: 1, stdout: npmTwoVias } }),
        });
        expect(advisoriesFromResult(result)).toHaveLength(2);
        expect(result.summary).toBe("npm audit + Dependabot: 2 vulnerabilities (2C/0H/0M/0L)");
      });

      it("does not let an entry matched on a CVE absorb a second advisory with another GHSA", async () => {
        const cveOnly = JSON.stringify({
          metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
          advisories: {
            "1": { module_name: "y", severity: "high", title: "y bug", cves: ["CVE-2026-1"] },
          },
        });
        const a: DependabotAlert = {
          ...actionAlert,
          package: "y",
          summary: "y bug A",
          cves: ["CVE-2026-1"],
          ghsaId: "GHSA-aaaa-1111-aaaa",
          manifestPath: "pnpm-lock.yaml",
        };
        const b: DependabotAlert = {
          ...a,
          severity: "critical",
          summary: "y bug B",
          ghsaId: "GHSA-bbbb-2222-bbbb",
        };
        const result = await securityAudit({
          site: { path: repo(), gitRepo: "reddoorla/acme" },
          dependabotDeps: fakeDependabot([a, b]),
          spawn: fakeSpawn({ pnpm: { code: 1, stdout: cveOnly } }),
        });
        expect(result.summary).toBe("pnpm audit + Dependabot: 2 vulnerabilities (1C/1H/0M/0L)");
      });

      // #1408 brings dev-scope advisories in; the dashboard marks them by Dependabot's scope.
      it("keeps Dependabot's scope on an advisory both sources report", async () => {
        const vite = JSON.stringify({
          metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
          advisories: {
            "1": {
              module_name: "vite",
              severity: "high",
              title: "vite: server.fs.deny bypass",
              url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
            },
          },
        });
        const dep: DependabotAlert = {
          ...actionAlert,
          package: "vite",
          summary: "Vite bypasses server.fs.deny",
          ghsaId: "GHSA-aaaa-bbbb-cccc",
          scope: "development",
          manifestPath: "pnpm-lock.yaml",
        };
        const result = await securityAudit({
          site: { path: repo(), gitRepo: "reddoorla/acme" },
          dependabotDeps: fakeDependabot([dep]),
          spawn: fakeSpawn({ pnpm: { code: 1, stdout: vite } }),
        });
        expect(advisoriesFromResult(result).map((a) => [a.module, a.scope])).toEqual([
          ["vite", "development"],
        ]);
      });

      // A workspace leaves pnpm's relationship unknown on purpose, so nothing is muted;
      // Dependabot's "transitive" alone must not fill it in.
      it("leaves the relationship unknown unless both sources say transitive", async () => {
        const sharp = JSON.stringify({
          metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
          advisories: {
            "1": {
              module_name: "sharp",
              severity: "high",
              title: "sharp : Vulnerability in librsvg dependency",
              url: "https://github.com/advisories/GHSA-wq5f-xc86-pv6w",
            },
          },
        });
        const dep: DependabotAlert = {
          ...actionAlert,
          package: "sharp",
          ghsaId: "GHSA-wq5f-xc86-pv6w",
          relationship: "transitive",
          manifestPath: "pnpm-lock.yaml",
        };
        const result = await securityAudit({
          site: {
            path: clone({
              "pnpm-lock.yaml": pnpm12Lockfile,
              "pnpm-workspace.yaml": "packages:\n  - apps/*\n",
              "package.json": JSON.stringify({ dependencies: {} }),
            }),
            gitRepo: "reddoorla/acme",
          },
          dependabotDeps: fakeDependabot([dep]),
          spawn: fakeSpawn({ pnpm: { code: 1, stdout: sharp } }),
        });
        const advisories = advisoriesFromResult(result);
        expect(advisories).toHaveLength(1);
        expect(advisories[0]!.relationship).toBeUndefined();
        expect(allActionableVulnsTransitive(advisories)).toBe(false);
      });

      const sharpAlert = (scope: "runtime" | "development"): DependabotAlert => ({
        ...actionAlert,
        package: "sharp",
        ghsaId: "GHSA-wq5f-xc86-pv6w",
        scope,
        manifestPath: scope === "runtime" ? "pnpm-lock.yaml" : "app/pnpm-lock.yaml",
      });

      for (const order of [
        ["development", "runtime"],
        ["runtime", "development"],
      ] as const) {
        it(`keeps runtime scope when one alert says runtime (${order.join(" then ")})`, async () => {
          const result = await securityAudit({
            site: { path: repo(), gitRepo: "reddoorla/acme" },
            dependabotDeps: fakeDependabot(order.map(sharpAlert)),
            spawn: fakeSpawn({ pnpm: { code: 0, stdout: cleanPnpm } }),
          });
          expect(advisoriesFromResult(result).map((a) => a.scope)).toEqual(["runtime"]);
        });
      }

      it("keeps runtime scope after a pnpm entry adopted development", async () => {
        const result = await securityAudit({
          site: { path: repo(), gitRepo: "reddoorla/acme" },
          dependabotDeps: fakeDependabot([sharpAlert("development"), sharpAlert("runtime")]),
          spawn: fakeSpawn({ pnpm: { code: 1, stdout: pnpmAuditOut } }),
        });
        const sharp = advisoriesFromResult(result).filter((a) => a.module === "sharp");
        expect(sharp.map((a) => a.scope)).toEqual(["runtime"]);
      });
    });
  });

  it("still prefers Dependabot for a single-document lockfile", async () => {
    const result = await securityAudit({
      site: { path: clone({ "pnpm-lock.yaml": pnpm11Lockfile }), gitRepo: "reddoorla/29-navy" },
      dependabotDeps: fakeDependabot([]),
      spawn: fakeSpawn({ pnpm: { code: 0, stdout: CLEAN_PNPM } }),
    });
    expect(result.summary).toBe("Dependabot: 0 alerts");
  });
});

// #1612, from the P1-33 negative-control sweep: Dependabot answering `200 []` beside a lockfile
// that pins minimist 1.2.0 read `pass "Dependabot: 0 alerts"`, while the same lockfile with
// Dependabot 403 (or no git repo) read `fail 1C/0H/1M/0L`. The multi-document lockfile was the
// only cross-check; an empty answer is now checked against the lockfile audit wherever it comes
// from.
describe("audits/security — an empty Dependabot answer does not outrank a vulnerable lockfile (#1612)", () => {
  const minimistAudit = JSON.stringify({
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 1 } },
    advisories: {
      "1": {
        module_name: "minimist",
        severity: "critical",
        title: "Prototype Pollution in minimist",
        url: "https://github.com/advisories/GHSA-xvch-5gv4-984h",
      },
      "2": {
        module_name: "minimist",
        severity: "moderate",
        title: "Prototype Pollution in minimist",
        url: "https://github.com/advisories/GHSA-vh95-rmgr-6w4m",
      },
    },
  });
  const cleanAudit = JSON.stringify({
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } },
    advisories: {},
  });
  const lockfile = ["lockfileVersion: '9.0'", "", "importers:", "", "  .: {}", ""].join("\n");
  const site = () => {
    const dir = mkdtempSync(join(tmpdir(), "security-audit-"));
    writeFileSync(join(dir, "pnpm-lock.yaml"), lockfile);
    return { path: dir, gitRepo: "reddoorla/acme" };
  };
  /** A spawn that records each call, so a test can tell whether the lockfile audit ran. */
  function recordingSpawn(byCmd: Record<string, { code: number; stdout: string }>) {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const spawn: SpawnFn = async (cmd, args) => {
      calls.push({ cmd, args: [...args] });
      return fakeSpawn(byCmd)(cmd, args);
    };
    return { spawn, calls };
  }
  const ghost: DependabotAlert = {
    package: "lodash",
    severity: "high",
    summary: "a ghost",
    cves: [],
    url: null,
    scope: "runtime",
    relationship: null,
    manifestPath: "old/package-lock.json",
    ghsaId: null,
  };

  it("fails on the lockfile's critical when Dependabot answers 200 []", async () => {
    const result = await securityAudit({
      site: site(),
      dependabotDeps: fakeDependabot([]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: minimistAudit } }),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("pnpm audit + Dependabot: 2 vulnerabilities (1C/0H/1M/0L)");
    expect((result.details as { counts: unknown }).counts).toEqual({
      low: 0,
      moderate: 1,
      high: 0,
      critical: 1,
    });
    expect(advisoriesFromResult(result).map((a) => [a.module, a.severity, a.lockfile])).toEqual([
      ["minimist", "critical", true],
      ["minimist", "moderate", true],
    ]);
  });

  // The fake pnpm answers the same for --prod and every scope, so this pins only that the two
  // paths read one pnpm answer alike; the scope itself is pinned by the next test.
  it("reads the same counts as the Dependabot-403 fallback on the same pnpm answer", async () => {
    const fallback = await securityAudit({
      site: site(),
      dependabotDeps: fakeDependabot(new Error("GitHub GET dependabot/alerts failed (403)")),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: minimistAudit } }),
    });
    const empty = await securityAudit({
      site: site(),
      dependabotDeps: fakeDependabot([]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: minimistAudit } }),
    });
    expect(fallback.status).toBe("fail");
    expect((empty.details as { counts: unknown }).counts).toEqual(
      (fallback.details as { counts: unknown }).counts,
    );
  });

  it("audits every scope, as Dependabot's tallies do", async () => {
    const { spawn, calls } = recordingSpawn({ pnpm: { code: 1, stdout: minimistAudit } });
    await securityAudit({ site: site(), dependabotDeps: fakeDependabot([]), spawn });
    expect(calls).toEqual([{ cmd: "pnpm", args: ["audit", "--json"] }]);
  });

  it("keeps 'Dependabot: 0 alerts' when the lockfile audit agrees", async () => {
    const result = await securityAudit({
      site: site(),
      dependabotDeps: fakeDependabot([]),
      spawn: fakeSpawn({ pnpm: { code: 0, stdout: cleanAudit } }),
    });
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("Dependabot: 0 alerts");
  });

  // #1612 review round 2: writing Dependabot's 0 here cleared a lockfile critical a good night
  // wrote, and reset the auto-fix counter, every night the registry flaked. It is a partial night
  // (#1654): merged with pnpm's stored result, or not written when none is stored.
  it("returns a partial night when the lockfile audit cannot run, and names Dependabot's answer", async () => {
    const result = await securityAudit({
      site: site(),
      dependabotDeps: fakeDependabot([]),
      spawn: fakeSpawn({
        pnpm: {
          code: 1,
          stdout: JSON.stringify({ error: { code: "ERR_PNPM_AUDIT_BAD_RESPONSE" } }),
        },
      }),
    });
    expect(isPartialSecurityResult(result)).toBe(true);
    expect(result.summary).toMatch(
      /^Dependabot: 0 alerts; partial: the lockfile audit could not run \(cannot run audit — .*\), so this merges with pnpm's last stored audit, or is not written when none is stored$/,
    );
  });

  // Review round 3: neither audit reads yarn.lock, so a yarn-only repo skipped every night.
  it("keeps Dependabot's answer, running nothing, when the only root lockfile is yarn.lock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "security-audit-"));
    writeFileSync(join(dir, "package.json"), "{}");
    writeFileSync(join(dir, "yarn.lock"), 'minimist@1.2.0:\n  version "1.2.0"\n');
    const { spawn, calls } = recordingSpawn({ pnpm: { code: 1, stdout: minimistAudit } });
    const result = await securityAudit({
      site: { path: dir, gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot([]),
      spawn,
    });
    expect(calls).toEqual([]);
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("Dependabot: 0 alerts");
  });

  it("keeps Dependabot's answer, running nothing, when the repo has no root lockfile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "security-audit-"));
    writeFileSync(join(dir, "package.json"), "{}");
    const { spawn, calls } = recordingSpawn({ pnpm: { code: 1, stdout: minimistAudit } });
    const result = await securityAudit({
      site: { path: dir, gitRepo: "reddoorla/acme" },
      dependabotDeps: fakeDependabot([]),
      spawn,
    });
    expect(calls).toEqual([]);
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("Dependabot: 0 alerts");
  });

  it("warns on a moderate-only lockfile, as the 403 fallback does, not 'Dependabot: 0 alerts'", async () => {
    const moderateOnly = JSON.stringify({
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 0 } },
      advisories: {
        "2": {
          module_name: "minimist",
          severity: "moderate",
          title: "Prototype Pollution in minimist",
          url: "https://github.com/advisories/GHSA-vh95-rmgr-6w4m",
        },
      },
    });
    const result = await securityAudit({
      site: site(),
      dependabotDeps: fakeDependabot([]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: moderateOnly } }),
    });
    expect(result.status).toBe("warn");
    expect(result.summary).toBe("pnpm audit + Dependabot: 1 vulnerabilities (0C/0H/1M/0L)");
  });

  it("never runs the lockfile audit when Dependabot reports a live alert on a root lockfile", async () => {
    for (const manifestPath of ["pnpm-lock.yaml", "package-lock.json", "yarn.lock"]) {
      const { spawn, calls } = recordingSpawn({ pnpm: { code: 1, stdout: minimistAudit } });
      const result = await securityAudit({
        site: site(),
        dependabotDeps: fakeDependabot([{ ...ghost, manifestPath }]),
        spawn,
      });
      expect(calls).toEqual([]);
      expect(result.summary).toBe("Dependabot: 1 alert(s) (0C/1H/0M/0L)");
    }
  });

  // Review round 2: an alert on a nested lockfile or a package.json does not show the root
  // lockfile was read (the graph falls back to package.json when it cannot parse one).
  it("still cross-checks when the live alert is on a nested lockfile or a package.json", async () => {
    for (const manifestPath of [
      "functions/package-lock.json",
      "netlify/functions/package.json",
      "package.json",
    ]) {
      const result = await securityAudit({
        site: site(),
        dependabotDeps: fakeDependabot([{ ...ghost, severity: "low", manifestPath }]),
        spawn: fakeSpawn({ pnpm: { code: 1, stdout: minimistAudit } }),
      });
      expect(result.status).toBe("fail");
      expect(result.summary).toBe("pnpm audit + Dependabot: 3 vulnerabilities (1C/0H/1M/1L)");
    }
  });

  // Review round 1: a live alert on a workflow file says nothing about the npm tree. Before this,
  // one Actions low switched the check off and the lockfile's critical stayed hidden.
  it("still cross-checks when Dependabot's only live alert is on a workflow file", async () => {
    const actions: DependabotAlert = {
      ...ghost,
      package: "actions/download-artifact",
      severity: "low",
      manifestPath: ".github/workflows/ci.yml",
    };
    const result = await securityAudit({
      site: site(),
      dependabotDeps: fakeDependabot([actions]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: minimistAudit } }),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("pnpm audit + Dependabot: 3 vulnerabilities (1C/0H/1M/1L)");
  });

  it("still cross-checks when the live alert names no manifest", async () => {
    const { spawn, calls } = recordingSpawn({ pnpm: { code: 1, stdout: minimistAudit } });
    await securityAudit({
      site: site(),
      dependabotDeps: fakeDependabot([{ ...ghost, manifestPath: null }]),
      spawn,
    });
    expect(calls).toHaveLength(1);
  });

  it("cross-checks ghost alerts alone too: they are not live, and keep their own clause", async () => {
    const result = await securityAudit({
      site: site(),
      dependabotDeps: {
        listAlerts: async () => [ghost],
        manifestExists: async () => false,
      },
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: minimistAudit } }),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toBe(
      "pnpm audit + Dependabot: 2 vulnerabilities (1C/0H/1M/0L); 1 alert(s) on a manifest " +
        "GitHub no longer tracks (old/package-lock.json) — dismiss as inaccurate",
    );
  });
});

// #1659: Dependabot's list is fetched with state=open, so an alert an operator dismissed is
// missing from it while `pnpm audit` still reports the advisory, and #1612's cross-check brought
// it back, turning a site red the night it otherwise went clean. The cross-check now reads the
// dismissed alerts too and leaves out a pnpm advisory one of them names.
describe("audits/security — an alert dismissed in Dependabot stays dismissed (#1659)", () => {
  const minimist = JSON.stringify({
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 1, high: 0, critical: 1 } },
    advisories: {
      "1": {
        module_name: "minimist",
        severity: "critical",
        title: "Prototype Pollution in minimist",
        url: "https://github.com/advisories/GHSA-xvch-5gv4-984h",
      },
      "2": {
        module_name: "minimist",
        severity: "moderate",
        title: "Prototype Pollution in minimist",
        url: "https://github.com/advisories/GHSA-vh95-rmgr-6w4m",
      },
    },
  });
  const site = () => {
    const dir = mkdtempSync(join(tmpdir(), "security-audit-"));
    writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    return { path: dir, gitRepo: "reddoorla/acme" };
  };
  const dismissed = (over: Partial<DependabotAlert>): DependabotAlert => ({
    package: "minimist",
    severity: "critical",
    summary: "GitHub words it",
    cves: [],
    url: null,
    scope: "runtime",
    relationship: "transitive",
    manifestPath: "pnpm-lock.yaml",
    ghsaId: "GHSA-xvch-5gv4-984h",
    ...over,
  });
  const deps = (gone: DependabotAlert[] | Error, open: DependabotAlert[] = []) => ({
    listAlerts: async () => open,
    listDismissedAlerts: async () => {
      if (gone instanceof Error) throw gone;
      return gone;
    },
  });

  it("leaves out the pnpm advisory a dismissed alert names, and its count", async () => {
    const result = await securityAudit({
      site: site(),
      dependabotDeps: deps([dismissed({})]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: minimist } }),
    });
    expect(result.status).toBe("warn");
    expect((result.details as { counts: unknown }).counts).toEqual({
      low: 0,
      moderate: 1,
      high: 0,
      critical: 0,
    });
    expect(advisoriesFromResult(result).map((a) => a.ghsa)).toEqual(["GHSA-vh95-rmgr-6w4m"]);
    expect(result.summary).toMatch(/1 advisory dismissed in Dependabot left out/);
  });

  it("with every pnpm advisory dismissed, Dependabot's clean answer stands", async () => {
    const result = await securityAudit({
      site: site(),
      dependabotDeps: deps([
        dismissed({}),
        dismissed({ ghsaId: "GHSA-vh95-rmgr-6w4m", severity: "medium" }),
      ]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: minimist } }),
    });
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("Dependabot: 0 alerts");
  });

  it("a dismissal on another package with the same GHSA does not count", async () => {
    const result = await securityAudit({
      site: site(),
      dependabotDeps: deps([dismissed({ package: "minimist-other" })]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: minimist } }),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("pnpm audit + Dependabot: 2 vulnerabilities (1C/0H/1M/0L)");
  });

  it("when the dismissed list cannot be read, pnpm's advisories stand: never quieter on an API error", async () => {
    const result = await securityAudit({
      site: site(),
      dependabotDeps: deps(new Error("HTTP 502")),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: minimist } }),
    });
    expect(result.status).toBe("fail");
    expect(result.summary).toBe("pnpm audit + Dependabot: 2 vulnerabilities (1C/0H/1M/0L)");
  });

  // Review round 1. Real `pnpm audit --json` output (pnpm 10.28, `{"mkdirp":"0.5.1",
  // "optimist":"0.6.1"}`): minimist is installed at two versions, so each advisory has two
  // findings and metadata counts 2C/2M from two advisories.
  const twoVersions = JSON.stringify({
    metadata: { vulnerabilities: { info: 0, low: 0, moderate: 2, high: 0, critical: 2 } },
    advisories: {
      "1": {
        module_name: "minimist",
        severity: "moderate",
        title: "Prototype Pollution in minimist",
        url: "https://github.com/advisories/GHSA-vh95-rmgr-6w4m",
        github_advisory_id: "GHSA-vh95-rmgr-6w4m",
        findings: [{ version: "0.0.8" }, { version: "0.0.10" }],
      },
      "2": {
        module_name: "minimist",
        severity: "critical",
        title: "Prototype Pollution in minimist",
        url: "https://github.com/advisories/GHSA-xvch-5gv4-984h",
        github_advisory_id: "GHSA-xvch-5gv4-984h",
        findings: [{ version: "0.0.8" }, { version: "0.0.10" }],
      },
    },
  });

  it("an advisory pnpm finds at two versions leaves no phantom count when dismissed", async () => {
    const result = await securityAudit({
      site: site(),
      dependabotDeps: deps([
        dismissed({}),
        dismissed({ ghsaId: "GHSA-vh95-rmgr-6w4m", severity: "medium" }),
      ]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: twoVersions } }),
    });
    expect(result.status).toBe("pass");
    expect(result.summary).toBe("Dependabot: 0 alerts");
  });

  it("leaving one out takes only its own findings off its severity", async () => {
    const withLodash = JSON.parse(twoVersions);
    // lodash at two versions too: 4 critical findings. Zeroing the severity would read 1 (the
    // merge keeps the larger of pnpm's count and the advisories), the truth is 2.
    withLodash.metadata.vulnerabilities.critical = 4;
    withLodash.advisories["3"] = {
      module_name: "lodash",
      severity: "critical",
      title: "Prototype Pollution in lodash",
      url: "https://github.com/advisories/GHSA-jf85-cpcp-j695",
      findings: [{ version: "4.17.4" }, { version: "4.17.11" }],
    };
    const result = await securityAudit({
      site: site(),
      dependabotDeps: deps([dismissed({})]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: JSON.stringify(withLodash) } }),
    });
    expect((result.details as { counts: unknown }).counts).toEqual({
      low: 0,
      moderate: 2,
      high: 0,
      critical: 2,
    });
    expect(result.summary).toMatch(/; 1 advisory dismissed in Dependabot left out$/);
  });

  it("a dismissal filed on another manifest does not speak for the root lockfile", async () => {
    const result = await securityAudit({
      site: site(),
      dependabotDeps: deps([dismissed({ manifestPath: "legacy/package-lock.json" })]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: twoVersions } }),
    });
    expect(result.summary).toBe("pnpm audit + Dependabot: 4 vulnerabilities (2C/0H/2M/0L)");
  });

  it("an advisory pnpm names by title alone is never left out, whatever the dismissal's title", async () => {
    const titled = JSON.stringify({
      metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 1 } },
      advisories: {
        "1": { module_name: "minimist", severity: "critical", title: "GitHub words it" },
      },
    });
    const result = await securityAudit({
      site: site(),
      dependabotDeps: deps([dismissed({})]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: titled } }),
    });
    expect(result.status).toBe("fail");
  });

  it("a dismissed alert that names neither GHSA nor CVE leaves nothing out, even on a shared title", async () => {
    const result = await securityAudit({
      site: site(),
      dependabotDeps: deps([
        dismissed({ ghsaId: null, cves: [], summary: "Prototype Pollution in minimist" }),
      ]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: minimist } }),
    });
    expect(result.summary).toBe("pnpm audit + Dependabot: 2 vulnerabilities (1C/0H/1M/0L)");
  });

  // Review round 2. Real `npm audit --json` (npm 10, `{"mkdirp":"0.5.1","optimist":"0.6.1"}`):
  // npm collapses minimist to one entry and counts the three vulnerable packages.
  const npmOut = JSON.stringify({
    metadata: {
      vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 3, total: 3 },
    },
    vulnerabilities: {
      minimist: {
        name: "minimist",
        severity: "critical",
        via: [
          {
            source: 1,
            name: "minimist",
            title: "Prototype Pollution in minimist",
            url: "https://github.com/advisories/GHSA-vh95-rmgr-6w4m",
            severity: "moderate",
          },
          {
            source: 2,
            name: "minimist",
            title: "Prototype Pollution in minimist",
            url: "https://github.com/advisories/GHSA-xvch-5gv4-984h",
            severity: "critical",
          },
        ],
      },
      mkdirp: { name: "mkdirp", severity: "critical", via: ["minimist"] },
      optimist: { name: "optimist", severity: "critical", via: ["minimist"] },
    },
  });
  const npmSite = () => {
    const dir = mkdtempSync(join(tmpdir(), "security-audit-"));
    writeFileSync(join(dir, "package-lock.json"), "{}");
    return { path: dir, gitRepo: "reddoorla/acme" };
  };

  it("npm's answer is never thinned: a dismissed moderate does not hide an undismissed critical", async () => {
    const result = await securityAudit({
      site: npmSite(),
      dependabotDeps: deps([
        dismissed({
          ghsaId: "GHSA-vh95-rmgr-6w4m",
          severity: "medium",
          manifestPath: "package-lock.json",
        }),
      ]),
      spawn: fakeSpawn({ npm: { code: 1, stdout: npmOut } }),
    });
    expect(result.status).toBe("fail");
    expect((result.details as { counts: { critical: number } }).counts.critical).toBe(3);
  });

  it("npm's answer stands even with every advisory dismissed: its counts are packages", async () => {
    const result = await securityAudit({
      site: npmSite(),
      dependabotDeps: deps([
        dismissed({ manifestPath: "package-lock.json" }),
        dismissed({
          ghsaId: "GHSA-vh95-rmgr-6w4m",
          severity: "medium",
          manifestPath: "package-lock.json",
        }),
      ]),
      spawn: fakeSpawn({ npm: { code: 1, stdout: npmOut } }),
    });
    expect(result.summary).not.toMatch(/dismissed in Dependabot left out/);
    expect(result.status).toBe("fail");
  });

  it("a dismissal on the root package.json, or on no named manifest, speaks for the root lockfile", async () => {
    for (const manifestPath of ["package.json", null]) {
      const result = await securityAudit({
        site: site(),
        dependabotDeps: deps([dismissed({ manifestPath })]),
        spawn: fakeSpawn({ pnpm: { code: 1, stdout: minimist } }),
      });
      expect(result.summary).toMatch(/1 advisory dismissed in Dependabot left out$/);
    }
  });

  // Review round 3.
  const one = (advisory: Record<string, unknown>, metadata: Record<string, number>) =>
    JSON.stringify({
      metadata: {
        vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, ...metadata },
      },
      advisories: { "1": advisory },
    });

  it("a GHSA on one side and only a CVE on the other is no match: titles are never compared", async () => {
    const cveOnly = one(
      {
        module_name: "minimist",
        severity: "critical",
        title: "GitHub words it",
        cves: ["CVE-2021-44906"],
      },
      { critical: 1 },
    );
    const a = await securityAudit({
      site: site(),
      dependabotDeps: deps([dismissed({ ghsaId: "GHSA-aaaa-bbbb-cccc" })]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: cveOnly } }),
    });
    expect(a.status).toBe("fail");
    const b = await securityAudit({
      site: site(),
      dependabotDeps: deps([
        dismissed({
          ghsaId: null,
          cves: ["CVE-1999-0001"],
          summary: "Prototype Pollution in minimist",
        }),
      ]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: minimist } }),
    });
    expect(b.summary).toBe("pnpm audit + Dependabot: 2 vulnerabilities (1C/0H/1M/0L)");
  });

  it("a dismissal matches by CVE when both sides carry one", async () => {
    const cveOnly = one(
      {
        module_name: "minimist",
        severity: "critical",
        title: "pnpm words it",
        cves: ["CVE-2021-44906"],
      },
      { critical: 1 },
    );
    const result = await securityAudit({
      site: site(),
      dependabotDeps: deps([dismissed({ ghsaId: null, cves: ["CVE-2021-44906"] })]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: cveOnly } }),
    });
    expect(result.summary).toBe("Dependabot: 0 alerts");
  });

  it("a dismissed info advisory takes nothing off low: pnpm counts info apart", async () => {
    const out = JSON.stringify({
      metadata: { vulnerabilities: { info: 1, low: 2, moderate: 0, high: 0, critical: 0 } },
      advisories: {
        "1": {
          module_name: "minimist",
          severity: "info",
          title: "i",
          url: "https://github.com/advisories/GHSA-xvch-5gv4-984h",
        },
        "2": {
          module_name: "lodash",
          severity: "low",
          title: "l",
          url: "https://github.com/advisories/GHSA-llll-llll-0001",
          findings: [{ version: "1" }, { version: "2" }],
        },
      },
    });
    const result = await securityAudit({
      site: site(),
      dependabotDeps: deps([dismissed({ severity: "low" })]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: out } }),
    });
    expect((result.details as { counts: { low: number } }).counts.low).toBe(2);
  });

  it("findings above pnpm's metadata count never take a severity below zero", async () => {
    const out = JSON.stringify({
      metadata: { vulnerabilities: { info: 0, low: 1, moderate: 0, high: 0, critical: 1 } },
      advisories: {
        "1": {
          module_name: "minimist",
          severity: "critical",
          title: "c",
          url: "https://github.com/advisories/GHSA-xvch-5gv4-984h",
          findings: [{ version: "1" }, { version: "2" }],
        },
        "2": {
          module_name: "lodash",
          severity: "low",
          title: "l",
          url: "https://github.com/advisories/GHSA-llll-llll-0001",
        },
      },
    });
    const result = await securityAudit({
      site: site(),
      dependabotDeps: deps([dismissed({})]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: out } }),
    });
    expect((result.details as { counts: { critical: number } }).counts.critical).toBe(0);
  });

  it("with every advisory dismissed, the run log says so", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await securityAudit({
        site: site(),
        dependabotDeps: deps([
          dismissed({}),
          dismissed({ ghsaId: "GHSA-vh95-rmgr-6w4m", severity: "medium" }),
        ]),
        spawn: fakeSpawn({ pnpm: { code: 1, stdout: minimist } }),
      });
      expect(log.mock.calls.map((c) => String(c[0]))).toContainEqual(
        expect.stringMatching(/nothing live is left of what pnpm audit found after 2 dismissed/),
      );
    } finally {
      log.mockRestore();
    }
  });

  it("the run log never claims every advisory was dismissed while an info one is left (round 4)", async () => {
    const out = JSON.stringify({
      metadata: { vulnerabilities: { info: 1, low: 0, moderate: 0, high: 0, critical: 1 } },
      advisories: {
        "1": {
          module_name: "minimist",
          severity: "critical",
          title: "c",
          url: "https://github.com/advisories/GHSA-xvch-5gv4-984h",
        },
        "2": {
          module_name: "foo",
          severity: "info",
          title: "i",
          url: "https://github.com/advisories/GHSA-ffff-ffff-0001",
        },
      },
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await securityAudit({
        site: site(),
        dependabotDeps: deps([dismissed({})]),
        spawn: fakeSpawn({ pnpm: { code: 1, stdout: out } }),
      });
      expect(result.summary).toBe("Dependabot: 0 alerts");
      const lines = log.mock.calls.map((c) => String(c[0]));
      expect(lines.some((l) => /every advisory/.test(l))).toBe(false);
      expect(lines).toContainEqual(
        expect.stringMatching(/nothing live is left .* after 1 dismissed/),
      );
    } finally {
      log.mockRestore();
    }
  });

  it("the merge's run log names what was left out", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await securityAudit({
        site: site(),
        dependabotDeps: deps([dismissed({})]),
        spawn: fakeSpawn({ pnpm: { code: 1, stdout: minimist } }),
      });
      expect(log.mock.calls.map((c) => String(c[0]))).toContainEqual(
        expect.stringMatching(
          /but pnpm audit: 1 vulnerabilities \(0C\/0H\/1M\/0L\) \(1 dismissed in Dependabot left out\) — adding pnpm audit to Dependabot/,
        ),
      );
    } finally {
      log.mockRestore();
    }
  });

  // With #1654: the stored lockfile result is pnpm's answer with the dismissals out, so a later
  // night pnpm cannot run does not bring a dismissed advisory back.
  it("stores pnpm's answer with the dismissed advisories out", async () => {
    const result = await securityAudit({
      site: site(),
      dependabotDeps: deps([
        dismissed({}),
        dismissed({ ghsaId: "GHSA-vh95-rmgr-6w4m", severity: "medium" }),
      ]),
      spawn: fakeSpawn({ pnpm: { code: 1, stdout: minimist } }),
    });
    expect(result.summary).toBe("Dependabot: 0 alerts");
    expect(lockfileAuditFromResult(result)).toEqual({
      counts: { critical: 0, high: 0, moderate: 0, low: 0 },
      advisories: [],
      truncated: false,
    });
  });

  it("reads the dismissed list only when the cross-check found something", async () => {
    let asked = 0;
    await securityAudit({
      site: site(),
      dependabotDeps: {
        listAlerts: async () => [],
        listDismissedAlerts: async () => {
          asked += 1;
          return [];
        },
      },
      spawn: fakeSpawn({
        pnpm: {
          code: 0,
          stdout: JSON.stringify({
            metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 } },
            advisories: {},
          }),
        },
      }),
    });
    expect(asked).toBe(0);
  });
});
