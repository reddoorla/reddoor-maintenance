import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import yaml from "js-yaml";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ci = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf-8");
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf-8")) as {
  scripts: Record<string, string>;
};

/** The gate, in order, as `verify` defines it: ["pnpm typecheck", "pnpm lint", ...]. */
function verifySteps(): string[] {
  return pkg.scripts.verify!.split("&&").map((s) => s.trim());
}

/**
 * The single-line `- run:` steps of the ci workflow, in order, excluding the
 * dependency install (not part of the gate) and any block scalar (`run: |`,
 * e.g. the working-tree tripwire, which needs a pristine checkout and so is
 * legitimately CI-only).
 */
function ciRunSteps(): string[] {
  return [...ci.matchAll(/^\s*- run: (?!\|)(.+)$/gm)]
    .map((m) => m[1]!.trim())
    .filter((cmd) => !cmd.startsWith("pnpm install"));
}

/**
 * `pnpm verify` and the CI workflow must stay ONE gate.
 *
 * They were two lists maintained separately, and they diverged in the expensive
 * direction: a local `lint && build && test` passed while CI failed on
 * `typecheck` — the only step that typechecks `tests/**` — and nothing local ran
 * `test:dist` at all. Whichever surface is missing a step is the one that lets a
 * break through.
 *
 * CI lists the steps individually so a failure is attributable at a glance in
 * the Actions UI. That is only safe because this test derives the expected list
 * from the `verify` script rather than restating it, so the workflow cannot
 * quietly gain, lose, or reorder a gate.
 */
describe("the CI workflow and `pnpm verify` are one gate", () => {
  it("CI runs exactly the verify steps, in verify's order", () => {
    expect(ciRunSteps()).toEqual(verifySteps());
  });

  it("verify covers every gate, including the ones a local run tends to skip", () => {
    const steps = verifySteps();
    // cockpit:build is the dashboard site's production bundle, which netlify.toml builds;
    // without it here only a deploy preview would catch a bundle-time break (#1577).
    for (const gate of ["pnpm typecheck", "pnpm test:dist", "pnpm cockpit:build"]) {
      expect(steps).toContain(gate);
    }
  });

  it("verify uses the coverage-gated run, not the fast local one", () => {
    // `test` skips the coverage floor in vitest.config.ts; only `test:coverage`
    // enforces it, so verify must not quietly downgrade to the faster script.
    const steps = verifySteps();
    expect(steps).toContain("pnpm test:coverage");
    expect(steps).not.toContain("pnpm test");
  });
});

/**
 * Every workflow that runs the suite must first install a browser.
 *
 * `tests/prospect/interaction-harness.test.ts` drives a real Chromium, and
 * Playwright ships no browser with the npm package. ci.yml gained the install
 * step and release.yml did not, so the PR that added the spec went green on its
 * own check and turned `main` red forty seconds after the merge — the two lists
 * are one gate in `pnpm verify` and were two in setup. This is the assertion
 * that would have caught it, and it is deliberately derived (glob the
 * workflows, look for the run) rather than a hand-kept list of two filenames.
 */
/** The browser engines the suite launches, and that a suite job must install first. */
const ENGINES = ["chromium", "firefox", "webkit"];

/** The flags a plain `playwright install` line may carry. Any other word is not guessed at. */
const INSTALL_FLAGS = [
  "--with-deps",
  "--list",
  "--help",
  "--dry-run",
  "--only-shell",
  "--no-shell",
  "--force",
];

/**
 * The vitest commands the workflows run on a named test file, as `unwrap` reads them with
 * whitespace collapsed. A named file is a targeted run, not the suite, so each is listed here
 * exactly; any other vitest run is the suite. A test asserts each entry is still run.
 */
const NAMED_VITEST_RUNS: Record<string, string> = {
  "pnpm exec vitest run tests/audits/form-e2e-live-runner.test.ts --reporter=default --reporter=json --outputFile.json=form-e2e-control.json":
    "fleet-form-e2e.yml",
};

/**
 * Whether one shell command runs the vitest suite: any command with the word `vitest` (or a
 * path to it), whatever runner starts it, that is not one of NAMED_VITEST_RUNS whole, or a `pnpm` script that `suite` already holds.
 */
function isSuiteCommand(cmd: string, suite: Set<string>): boolean {
  const c = unwrap(cmd).replace(/\s+/g, " ");
  if (/(?:^|[\s/])vitest(?=\s|$)/.test(c)) return !Object.keys(NAMED_VITEST_RUNS).includes(c);
  const script = /^pnpm\s+(?:-\S+\s+)*(?:run\s+)?([\w:.-]+)(?=\s|$)/.exec(c);
  return script !== null && suite.has(script[1]!);
}

/**
 * The package.json scripts that run the suite, found by following `pnpm <script>`: `test`
 * runs `vitest run`, `prepublishOnly` runs `pnpm run test`, `release` runs
 * `pnpm run prepublishOnly`. Derived rather than listed, so a new script that runs the
 * suite is policed without an edit here.
 */
function suiteScripts(scripts: Record<string, string>): Set<string> {
  const suite = new Set<string>();
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, body] of Object.entries(scripts))
      if (!suite.has(name) && body.split(/&&|\|\||;/).some((c) => isSuiteCommand(c, suite))) {
        suite.add(name);
        changed = true;
      }
  }
  return suite;
}
const SUITE_SCRIPTS = suiteScripts(pkg.scripts);

/**
 * A command with its shell wrappers off: `if ! pnpm test; then` is `pnpm test`, and so are
 * `(pnpm test)`, `time pnpm test`, `timeout 300 pnpm test`, `env CI=1 pnpm test` and
 * `while`, `until`, `elif` and `else` prefixes.
 */
function unwrap(cmd: string): string {
  let c = cmd.trim();
  for (let prev = ""; prev !== c;) {
    prev = c;
    c = c
      .replace(
        /^(?:\w+=\S*\s+|env\s+|timeout\s+\S+\s+|time\s+|exec\s+|if\s+|then\s+|else\s+|elif\s+|while\s+|until\s+|do\s+|!\s*|[({]\s*)/,
        "",
      )
      .replace(/\s*[)}]$/, "")
      .trim();
  }
  return c;
}

/**
 * The commands one `run:` string gives a shell: backslash-continued lines joined; a `#`
 * comment dropped; split on newlines, `;`, `&&` and `||`, but not inside quotes or after a
 * backslash outside single quotes.
 *
 * Not read, so not judged: a `case` arm; a pipe into a suite command (`yes | pnpm test`);
 * an assignment with quotes (`X="a b" pnpm test`); `pnpm -C .`; `env -u X`; `time -p`; a
 * redirect glued to a script (`pnpm test>o`); `pnpm --filter . test`; `pnpm run --silent test`;
 * `nohup pnpm test`; a comment ending in a backslash, which hides the line after it; `bash -c` strings; command substitution;
 * `npm`; a single `&`; heredocs; `timeout -k`. Some workflows use these: `timeout -k` in
 * fleet-db-backup.yml, `npm` in release.yml, `$(...)` in many. None of those runs the suite.
 */
function shellCommands(run: string): string[] {
  const text = run.replace(/\\\r?\n/g, " ");
  const parts: string[] = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\" && quote !== "'") {
      cur += c + (text[i + 1] ?? "");
      i++;
    } else if (quote) {
      if (c === quote) quote = "";
      cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      cur += c;
    } else if (c === "#" && /(^|\s)$/.test(cur)) {
      const nl = text.indexOf("\n", i);
      i = (nl === -1 ? text.length : nl) - 1;
    } else if (c === "\n" || c === ";") {
      parts.push(cur);
      cur = "";
    } else if ((c === "&" || c === "|") && text[i + 1] === c) {
      parts.push(cur);
      cur = "";
      i++;
    } else cur += c;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter((p) => p !== "");
}

/**
 * The engines a `playwright install` line installs, read after a trailing redirect or pipe
 * is cut (`2>&1`, `2>/dev/null`, `&> o`, `> o`, `| tee o`). A bare install is every engine;
 * `--list`, `--help` and `--dry-run` install none. Any other word throws: it is not guessed at.
 */
function installedEngines(args: string): string[] {
  let body = args.trim();
  for (let prev: string | undefined; prev !== body;) {
    prev = body;
    body = body.replace(/\s*(?:\d*>&?\s*\S+|&>\s*\S+|\|.*)$/, "").trim();
  }
  const words = body === "" ? [] : body.split(/\s+/);
  if (words.some((w) => !INSTALL_FLAGS.includes(w) && !ENGINES.includes(w)))
    throw new Error(`cannot read this install line; write it plainly: playwright install ${body}`);
  if (words.some((w) => ["--dry-run", "--list", "--help"].includes(w))) return [];
  const named = words.filter((w) => ENGINES.includes(w));
  return named.length === 0 ? ENGINES : named;
}

/** Every command of every job in one workflow (YAML text), unwrapped with whitespace collapsed. */
function commandsOf(text: string): Set<string> {
  const doc = yaml.load(text) as { jobs?: Record<string, { steps?: { run?: unknown }[] }> };
  return new Set(
    Object.values(doc.jobs ?? {}).flatMap((j) =>
      (j.steps ?? []).flatMap((s) =>
        typeof s.run === "string"
          ? shellCommands(s.run).map((c) => unwrap(c).replace(/\s+/g, " "))
          : [],
      ),
    ),
  );
}

/**
 * The jobs of one workflow (YAML text) that run the suite, each with the browser engines
 * it does not install before its first suite command. Only that job's own steps count: an
 * install in another job, a comment, or an `echo` does not install anything.
 */
function browserCheck(
  text: string,
  suite: Set<string> = SUITE_SCRIPTS,
): { job: string; missing: string[] }[] {
  const doc = yaml.load(text) as { jobs?: Record<string, { steps?: { run?: unknown }[] }> };
  return Object.entries(doc.jobs ?? {}).flatMap(([job, j]) => {
    const installed = new Set<string>();
    for (const step of j.steps ?? []) {
      if (typeof step.run !== "string") continue;
      for (const cmd of shellCommands(step.run)) {
        if (isSuiteCommand(cmd, suite))
          return [{ job, missing: ENGINES.filter((e) => !installed.has(e)) }];
        const install =
          /^(?:(?:pnpm\s+(?:exec\s+)?|npx\s+)?playwright\s+install)(?=\s|$)(.*)$/.exec(unwrap(cmd));
        if (install) for (const e of installedEngines(install[1]!)) installed.add(e);
      }
    }
    return [];
  });
}

describe("a workflow that runs the suite installs the browser it needs", () => {
  const workflows = () => {
    const dir = resolve(root, ".github/workflows");
    return readdirSync(dir)
      .filter((f) => f.endsWith(".yml"))
      .map((f) => ({ f, text: readFileSync(resolve(dir, f), "utf-8") }));
  };

  it("holds for every workflow, not just the two we know about", () => {
    const offenders = workflows().flatMap(({ f, text }) =>
      browserCheck(text)
        .filter(({ missing }) => missing.length === ENGINES.length)
        .map(({ job }) => `${f}:${job}`),
    );
    expect(offenders).toEqual([]);
  });

  // P1-108: tests/audits/browser.test.ts launches real Firefox and WebKit too, and the review
  // found time-travel.yml still installing Chromium alone: the check above only asked for an
  // install, so it stayed green while the weekly run would have failed on "Executable doesn't
  // exist". Every engine the suite launches must be on a suite-running workflow's install line.
  it("installs chromium, firefox and webkit wherever the suite runs", () => {
    const missing = workflows().flatMap(({ f, text }) =>
      browserCheck(text)
        .filter(({ missing }) => missing.length > 0)
        .map(({ job, missing: engines }) => `${f}:${job}: ${engines.join(", ")}`),
    );
    expect(
      missing,
      "install the engines the suite launches, or, for a targeted vitest run, add the exact command to NAMED_VITEST_RUNS",
    ).toEqual([]);
  });

  it("lists only vitest runs a workflow still makes", () => {
    const ran = new Set(workflows().flatMap(({ text }) => [...commandsOf(text)]));
    expect(
      Object.keys(NAMED_VITEST_RUNS).filter((c) => !ran.has(c)),
      "a NAMED_VITEST_RUNS entry no workflow runs any more: remove it",
    ).toEqual([]);
  });

  it("finds the jobs it is meant to police", () => {
    const found = workflows().flatMap(({ f, text }) =>
      browserCheck(text).map(({ job }) => `${f}:${job}`),
    );
    expect(found).toEqual(
      expect.arrayContaining([
        "ci.yml:build",
        "release.yml:release",
        "time-travel.yml:time-travel",
      ]),
    );
    expect([...SUITE_SCRIPTS]).toEqual(
      expect.arrayContaining(["test", "test:coverage", "verify", "prepublishOnly", "release"]),
    );
    expect(SUITE_SCRIPTS.has("test:dist")).toBe(false);
    expect(SUITE_SCRIPTS.has("test:smoke")).toBe(false);
  });

  describe("the parse, on fixture workflows", () => {
    const fixture = (jobs: Record<string, string[]>) =>
      JSON.stringify({
        jobs: Object.fromEntries(
          Object.entries(jobs).map(([job, runs]) => [job, { steps: runs.map((run) => ({ run })) }]),
        ),
      });
    const ALL = ["chromium", "firefox", "webkit"];

    it("refuses an install that sits only in a comment", () => {
      expect(
        browserCheck(
          fixture({ test: ["# pnpm exec playwright install chromium firefox webkit\npnpm test"] }),
        ),
      ).toEqual([{ job: "test", missing: ALL }]);
    });

    it("refuses an install that only an echo prints", () => {
      expect(
        browserCheck(
          fixture({
            test: ['echo "pnpm exec playwright install chromium firefox webkit"\npnpm test'],
          }),
        ),
      ).toEqual([{ job: "test", missing: ALL }]);
    });

    it("refuses an install that is in a different job", () => {
      expect(
        browserCheck(
          fixture({
            install: ["pnpm exec playwright install chromium firefox webkit"],
            test: ["pnpm test"],
          }),
        ),
      ).toEqual([{ job: "test", missing: ALL }]);
    });

    it("refuses an install that runs after the suite", () => {
      expect(
        browserCheck(
          fixture({ test: ["pnpm test", "pnpm exec playwright install chromium firefox webkit"] }),
        ),
      ).toEqual([{ job: "test", missing: ALL }]);
    });

    it("refuses an install that names fewer than every engine", () => {
      expect(
        browserCheck(fixture({ test: ["pnpm exec playwright install chromium\npnpm test"] })),
      ).toEqual([{ job: "test", missing: ["firefox", "webkit"] }]);
    });

    it("sees a suite command on a later line of a run block", () => {
      expect(browserCheck(fixture({ test: ["pnpm typecheck\npnpm test:coverage"] }))).toEqual([
        { job: "test", missing: ALL },
      ]);
      expect(browserCheck(fixture({ gate: ["pnpm lint\npnpm verify"] }))).toEqual([
        { job: "gate", missing: ALL },
      ]);
    });

    it("sees a suite command after || or in a shell wrapper", () => {
      for (const cmd of [
        "pnpm lint || pnpm test",
        "if ! pnpm test; then echo failed; fi",
        "time pnpm test",
        "(pnpm test)",
        "pnpm -s test",
        "pnpm exec vitest run",
        "npx vitest run",
        "pnpm release",
        "pnpm prepublishOnly",
      ])
        expect(browserCheck(fixture({ test: [cmd] })), cmd).toEqual([
          { job: "test", missing: ALL },
        ]);
    });

    it("sees every suite form, bare or under run", () => {
      for (const cmd of [
        "pnpm test",
        "pnpm test:coverage",
        "pnpm test:time-travel",
        "pnpm verify",
        "pnpm vitest run",
        "pnpm run test",
        "pnpm run verify",
      ])
        expect(browserCheck(fixture({ test: [cmd] })), cmd).toEqual([
          { job: "test", missing: ALL },
        ]);
    });

    it("does not take test:dist, test:smoke or a commented suite command for the suite", () => {
      expect(
        browserCheck(
          fixture({
            dist: ["pnpm test:dist"],
            smoke: ["pnpm test:smoke"],
            lint: ["# pnpm test\npnpm lint"],
            tidy: ["pnpm lint # && pnpm test:coverage"],
          }),
        ),
      ).toEqual([]);
    });

    it("reads a targeted vitest run that is not listed as the suite", () => {
      expect(
        browserCheck(fixture({ targeted: ["pnpm exec vitest run tests/prospect/x.test.ts"] })),
      ).toEqual([{ job: "targeted", missing: ALL }]);
    });

    it("takes a bare playwright install as every engine", () => {
      expect(browserCheck(fixture({ test: ["pnpm exec playwright install\npnpm test"] }))).toEqual([
        { job: "test", missing: [] },
      ]);
    });

    it("takes an install split over lines with a backslash", () => {
      expect(
        browserCheck(
          fixture({
            test: [
              "pnpm exec playwright install \\\n  --with-deps chromium \\\n  firefox webkit\npnpm test",
            ],
          }),
        ),
      ).toEqual([{ job: "test", missing: [] }]);
    });

    it("takes each install joined by && for the engines it names", () => {
      expect(
        browserCheck(
          fixture({
            test: [
              "pnpm exec playwright install chromium && pnpm exec playwright install firefox webkit\npnpm test",
            ],
          }),
        ),
      ).toEqual([{ job: "test", missing: [] }]);
    });

    it("takes the install inside a retry loop with a timeout and && exit 0", () => {
      expect(
        browserCheck(
          fixture({
            test: [
              "for attempt in 1 2 3; do\n  timeout 300 pnpm exec playwright install --with-deps chromium firefox webkit && exit 0\ndone\npnpm test",
            ],
          }),
        ),
      ).toEqual([{ job: "test", missing: [] }]);
    });

    it("does not take playwright install-deps for an install", () => {
      expect(
        browserCheck(fixture({ test: ["pnpm exec playwright install-deps\npnpm test"] })),
      ).toEqual([{ job: "test", missing: ALL }]);
    });

    it("takes a dry run as installing nothing", () => {
      expect(
        browserCheck(fixture({ test: ["pnpm exec playwright install --dry-run\npnpm test"] })),
      ).toEqual([{ job: "test", missing: ALL }]);
    });

    it("does not read an install out of an echo, quoted or with a semicolon", () => {
      expect(
        browserCheck(
          fixture({
            test: ['echo "run: ; pnpm exec playwright install chromium firefox webkit"\npnpm test'],
          }),
        ),
      ).toEqual([{ job: "test", missing: ALL }]);
      expect(
        browserCheck(
          fixture({
            test: [
              'echo "x && pnpm verify now"\npnpm exec playwright install chromium firefox webkit\npnpm test',
            ],
          }),
        ),
      ).toEqual([{ job: "test", missing: [] }]);
      expect(
        browserCheck(
          fixture({ test: ["echo hi && pnpm exec playwright install chromium\npnpm test"] }),
        ),
      ).toEqual([{ job: "test", missing: ["firefox", "webkit"] }]);
    });

    it("reads a vitest run that names no test file as the suite, flags and redirects included", () => {
      for (const cmd of [
        "pnpm vitest run --reporter json",
        "pnpm vitest run 2>&1 | tee out.log",
        "pnpm vitest run > out.log",
        "pnpm vitest run --shard 1/2",
        "pnpm vitest run tests/",
      ])
        expect(browserCheck(fixture({ test: [cmd] })), cmd).toEqual([
          { job: "test", missing: ALL },
        ]);
    });

    it("does not read a backslash-escaped quote as opening a quote", () => {
      expect(browserCheck(fixture({ test: ["echo it\\'s\npnpm test"] }))).toEqual([
        { job: "test", missing: ALL },
      ]);
    });

    it("sees a suite command under while, until, elif, else and env wrappers", () => {
      for (const cmd of [
        "while ! pnpm test; do sleep 1; done",
        "until pnpm test; do sleep 1; done",
        "if false; then echo a; elif pnpm test; then echo b; else echo c; fi",
        "if false; then echo a; else pnpm test; fi",
        "env CI=1 pnpm test",
      ])
        expect(browserCheck(fixture({ test: [cmd] })), cmd).toEqual([
          { job: "test", missing: ALL },
        ]);
    });

    it("takes a playwright install that lists or prints help as installing nothing", () => {
      for (const flag of ["--list", "--help"])
        expect(
          browserCheck(fixture({ test: [`pnpm exec playwright install ${flag}\npnpm test`] })),
          flag,
        ).toEqual([{ job: "test", missing: ALL }]);
    });

    it("takes a redirect or pipe after playwright install as no browser name", () => {
      expect(
        browserCheck(fixture({ test: ["pnpm exec playwright install > out.log\npnpm test"] })),
      ).toEqual([{ job: "test", missing: [] }]);
      expect(
        browserCheck(
          fixture({ test: ["pnpm exec playwright install chromium | tee out.log\npnpm test"] }),
        ),
      ).toEqual([{ job: "test", missing: ["firefox", "webkit"] }]);
    });

    it("reads any vitest run not listed whole as the suite", () => {
      for (const cmd of [
        "pnpm exec vitest run --exclude=tests/a.test.ts",
        "pnpm exec vitest run --exclude tests/a.test.ts",
        "pnpm exec vitest run tests/**/*.test.ts",
        "pnpm exec vitest run | tee o.spec.ts",
        "pnpm vitest run --reporter json",
        "pnpm exec vitest",
        "npx --yes vitest run",
        "pnpm -s exec vitest run",
        "pnpm exec -- vitest run",
        "pnpm dlx vitest run",
        "./node_modules/.bin/vitest run",
        "nohup pnpm exec vitest run",
      ])
        expect(browserCheck(fixture({ test: [cmd] })), cmd).toEqual([
          { job: "test", missing: ALL },
        ]);
    });

    it("does not read a listed targeted vitest run as the suite, but a listed run plus a word is", () => {
      const listed = Object.keys(NAMED_VITEST_RUNS)[0]!;
      expect(browserCheck(fixture({ e2e: [listed] }))).toEqual([]);
      expect(browserCheck(fixture({ e2e: [`${listed} --bail`] }))).toEqual([
        { job: "e2e", missing: ALL },
      ]);
    });

    it("reads a playwright install with a trailing redirect or pipe as the bare install", () => {
      for (const line of [
        "pnpm exec playwright install 2>&1 | tee o",
        "pnpm exec playwright install 2>/dev/null",
        "pnpm exec playwright install &> o",
      ])
        expect(browserCheck(fixture({ test: [`${line}\npnpm test`] })), line).toEqual([
          { job: "test", missing: [] },
        ]);
    });

    it("refuses a playwright install with a word it cannot read, saying to write it plainly", () => {
      expect(() =>
        browserCheck(fixture({ test: ["pnpm exec playwright install chromium foo\npnpm test"] })),
      ).toThrow("cannot read this install line; write it plainly");
    });

    it("does not read a quoted echo as a suite run", () => {
      expect(browserCheck(fixture({ say: ['echo "x && pnpm verify now"'] }))).toEqual([]);
    });
  });
});

/**
 * Every workflow that runs the suite must check out full history.
 *
 * `tests/recipes/match-harness-snapshot-guard.test.ts` runs the real guard on
 * the real tree, and the guard reads the previous release tag. A default
 * checkout is shallow and carries no tags, so the guard refuses and the test
 * fails. ci.yml and release.yml took `fetch-depth: 0` for it; time-travel.yml
 * did not, and every weekly run from 2026-09-21 was red on that one test while
 * the tracking issue (#895) read it as a wall-clock failure.
 */
describe("a workflow that runs the suite checks out the tags the suite reads", () => {
  function workflowsRunningTheSuite(): { f: string; body: string }[] {
    const dir = resolve(root, ".github/workflows");
    return readdirSync(dir)
      .filter((f) => f.endsWith(".yml"))
      .map((f) => ({ f, body: readFileSync(resolve(dir, f), "utf-8") }))
      .filter(({ body }) => /^\s*(- )?run: pnpm (test|test:coverage)\b/m.test(body));
  }

  it("finds the workflows it is meant to police", () => {
    expect(workflowsRunningTheSuite().map(({ f }) => f)).toEqual(
      expect.arrayContaining(["ci.yml", "release.yml", "time-travel.yml"]),
    );
  });

  it("holds for every such workflow", () => {
    const offenders = workflowsRunningTheSuite()
      .filter(({ body }) => {
        const checkouts = [
          ...body.matchAll(/- uses: actions\/checkout@[^\n]*\n((?:\s+[^-\s][^\n]*\n)*)/g),
        ];
        return (
          checkouts.length === 0 ||
          checkouts.some(([, block]) => !/^\s+fetch-depth: 0\s*$/m.test(block ?? ""))
        );
      })
      .map(({ f }) => f);
    expect(offenders).toEqual([]);
  });
});

/**
 * Every workflow that runs the suite must generate the cockpit's SvelteKit files first.
 *
 * The cockpit tests load the tsconfig and types that only `svelte-kit sync` writes, and
 * only `pnpm cockpit:sync`, from the repo root, gives the sync the cockpit's config
 * (`vite.cockpit.config.ts`, which sets `files.src` and `outDir`; a bare sync finds no
 * config and writes defaults for a `src/` app that does not exist).
 * ci.yml and release.yml get it from `pnpm typecheck` → `cockpit:check`; time-travel.yml
 * ran `pnpm test` alone, so once the cockpit suite landed (#1568) every one of its 35
 * files failed to load and the weekly run would have gone red blaming the wall clock
 * (#1616) — and stayed blind to the cockpit's own clock bugs until then.
 */
describe("a workflow that runs the suite syncs the cockpit before it", () => {
  type Step = { name?: string; if?: unknown; run?: string; "working-directory"?: string };
  type Defaults = { run?: { "working-directory"?: string } };
  type Workflow = {
    defaults?: Defaults;
    jobs?: Record<string, { defaults?: Defaults; steps?: Step[] }>;
  };
  // Any line of the step, so a `run: |` block is policed too; not `test:dist`, which
  // smokes the built package and loads no cockpit test.
  const SUITE = /^\s*pnpm (test|test:coverage)(?=\s|$)/m;
  // `pnpm typecheck` reaches `cockpit:check`, whose first command is the sync.
  const SYNC = /^\s*pnpm (cockpit:sync|typecheck|cockpit:check)\s*$/;

  // GitHub resolves a `run:` step's directory as the step's `working-directory`, else the
  // job's `defaults.run.working-directory`, else the workflow's; `.` and `./` are the root.
  const atRoot = (dir: string | undefined) => dir === undefined || /^\.\/?$/.test(dir);

  /** The jobs of one parsed workflow that run the suite, with the suite step's index and
   *  the `defaults.run.working-directory` their steps inherit. */
  function jobsRunningSuite(
    doc: Workflow,
  ): { job: string; steps: Step[]; at: number; dir: string | undefined }[] {
    const workflowDir = doc.defaults?.run?.["working-directory"];
    return Object.entries(doc.jobs ?? {})
      .map(([job, j]) => {
        const steps = j.steps ?? [];
        return {
          job,
          steps,
          at: steps.findIndex((s) => SUITE.test(s.run ?? "")),
          dir: j.defaults?.run?.["working-directory"] ?? workflowDir,
        };
      })
      .filter(({ at }) => at >= 0);
  }

  /**
   * The jobs of one parsed workflow that run the suite without a qualifying sync before it.
   * A sync qualifies only when it runs from the repo root, with the directory resolved as
   * GitHub does (`atRoot` above), and has no `if:` at all (#1620). The `if:` rule is
   * deliberately strict: any `if:`, even `success()`, makes the sync conditional, and this
   * guard cannot evaluate expressions to tell which ones always pass. No workflow uses one.
   */
  function unsyncedSuiteJobs(doc: Workflow): string[] {
    return jobsRunningSuite(doc)
      .filter(
        ({ steps, at, dir }) =>
          !steps
            .slice(0, at)
            .some(
              (s) =>
                SYNC.test(s.run ?? "") &&
                s.if === undefined &&
                atRoot(s["working-directory"] ?? dir),
            ),
      )
      .map(({ job }) => job);
  }

  function workflows(): { file: string; doc: Workflow }[] {
    const dir = resolve(root, ".github/workflows");
    return readdirSync(dir)
      .filter((f) => f.endsWith(".yml"))
      .map((file) => ({
        file,
        doc: yaml.load(readFileSync(resolve(dir, file), "utf-8")) as Workflow,
      }));
  }

  function suiteJobs(): { where: string }[] {
    return workflows().flatMap(({ file, doc }) =>
      jobsRunningSuite(doc).map(({ job }) => ({ where: `${file}:${job}` })),
    );
  }

  it("finds the jobs it is meant to police", () => {
    expect(suiteJobs().map(({ where }) => where.split(":")[0])).toEqual(
      expect.arrayContaining(["ci.yml", "release.yml", "time-travel.yml"]),
    );
  });

  it("holds for every such job, from the repo root", () => {
    const offenders = workflows().flatMap(({ file, doc }) =>
      unsyncedSuiteJobs(doc).map((job) => `${file}:${job}`),
    );
    expect(offenders).toEqual([]);
  });

  // Fixtures: the guard must go red on each way a sync can miss the root or not run.
  const job = (sync: Step, defaults?: Defaults) => ({
    jobs: { test: { ...(defaults ? { defaults } : {}), steps: [sync, { run: "pnpm test" }] } },
  });

  it("accepts a root sync that always runs (the known-good fixture)", () => {
    expect(unsyncedSuiteJobs(job({ run: "pnpm typecheck" }))).toEqual([]);
  });

  it("refuses a job with no sync before the suite", () => {
    expect(unsyncedSuiteJobs({ jobs: { test: { steps: [{ run: "pnpm test" }] } } })).toEqual([
      "test",
    ]);
  });

  it("refuses a sync step with its own working-directory", () => {
    expect(
      unsyncedSuiteJobs(job({ run: "pnpm typecheck", "working-directory": "cockpit" })),
    ).toEqual(["test"]);
  });

  it("refuses a sync step that can be skipped by its if:", () => {
    expect(unsyncedSuiteJobs(job({ run: "pnpm typecheck", if: false }))).toEqual(["test"]);
    expect(
      unsyncedSuiteJobs(job({ run: "pnpm typecheck", if: "github.event_name == 'push'" })),
    ).toEqual(["test"]);
  });

  it("refuses a sync moved off the root by the job's defaults.run.working-directory", () => {
    expect(
      unsyncedSuiteJobs(
        job({ run: "pnpm typecheck" }, { run: { "working-directory": "cockpit" } }),
      ),
    ).toEqual(["test"]);
  });

  it("accepts `.` and `./` as the repo root at every level", () => {
    expect(unsyncedSuiteJobs(job({ run: "pnpm typecheck", "working-directory": "." }))).toEqual([]);
    expect(
      unsyncedSuiteJobs(job({ run: "pnpm typecheck" }, { run: { "working-directory": "./" } })),
    ).toEqual([]);
    expect(
      unsyncedSuiteJobs({
        defaults: { run: { "working-directory": "." } },
        ...job({ run: "pnpm typecheck" }),
      }),
    ).toEqual([]);
  });

  // #1755 (from #1748 r2): the job's defaults outrank the workflow's.
  it("reads the job's defaults.run.working-directory before the workflow's", () => {
    expect(
      unsyncedSuiteJobs({
        defaults: { run: { "working-directory": "." } },
        ...job({ run: "pnpm typecheck" }, { run: { "working-directory": "cockpit" } }),
      }),
    ).toEqual(["test"]);
    expect(
      unsyncedSuiteJobs({
        defaults: { run: { "working-directory": "cockpit" } },
        ...job({ run: "pnpm typecheck" }, { run: { "working-directory": "." } }),
      }),
    ).toEqual([]);
  });

  it("lets a step's working-directory override the job's and the workflow's defaults", () => {
    expect(
      unsyncedSuiteJobs(
        job(
          { run: "pnpm typecheck", "working-directory": "." },
          { run: { "working-directory": "cockpit" } },
        ),
      ),
    ).toEqual([]);
    expect(
      unsyncedSuiteJobs({
        defaults: { run: { "working-directory": "cockpit" } },
        ...job({ run: "pnpm typecheck", "working-directory": "./" }),
      }),
    ).toEqual([]);
  });

  it("refuses a sync moved off the root by the workflow's defaults.run.working-directory", () => {
    expect(
      unsyncedSuiteJobs({
        defaults: { run: { "working-directory": "cockpit" } },
        ...job({ run: "pnpm typecheck" }),
      }),
    ).toEqual(["test"]);
  });
});

/**
 * The release job's changesets step is the only npm-publish path, and two of
 * the ways to break it are silent: without the `github-token` input the version
 * PR is pushed with the built-in token, so ci.yml never fires and its required
 * `build` check never runs; with the v1 pin, v1 ignores v2's input names and
 * never publishes. Neither fails the step, so this test is what catches them.
 */
describe("the release job drives changesets/action v2 with the App token", () => {
  type Step = {
    id?: string;
    name?: string;
    uses?: string;
    if?: string;
    run?: string;
    with?: Record<string, unknown>;
    env?: Record<string, unknown>;
  };
  const text = readFileSync(resolve(root, ".github/workflows/release.yml"), "utf-8");
  const steps = (yaml.load(text) as { jobs: { release: { steps: Step[] } } }).jobs.release.steps;
  const step = steps.find((s) => s.uses?.startsWith("changesets/action@"));
  // The `inputs:` of changesets/action v2.1.2's action.yml (ae32849d).
  const V2_INPUTS = [
    "github-token",
    "publish-script",
    "version-script",
    "commit-message",
    "pr-title",
    "pr-draft",
    "pr-base-branch",
    "create-github-releases",
    "push-git-tags",
    "push-with-git-cli",
    "cwd",
  ];

  it("pins a v2 release by full commit SHA", () => {
    expect(step?.uses).toMatch(/^changesets\/action@[0-9a-f]{40}$/);
    const line = text.split("\n").find((l) => l.includes(step!.uses!));
    expect(line).toMatch(/# v2\.\d+\.\d+\s*$/);
  });

  it("passes only v2 input names, and runs the repo's own scripts", () => {
    const keys = Object.keys(step!.with ?? {});
    expect(keys.filter((k) => !V2_INPUTS.includes(k))).toEqual([]);
    expect(step!.with!["publish-script"]).toBe("pnpm run release");
    expect(step!.with!["version-script"]).toBe("pnpm run version-packages");
    expect(pkg.scripts.release).toBeDefined();
    expect(pkg.scripts["version-packages"]).toBeDefined();
  });

  it("takes the App token as its input, with no GITHUB_TOKEN env, and pushes with git", () => {
    expect(step!.with!["github-token"]).toBe("${{ steps.app-token.outputs.token }}");
    expect(step!.env?.GITHUB_TOKEN).toBeUndefined();
    expect(step!.with!["push-with-git-cli"]).toBe(true);
  });

  it("pairs with @changesets/cli v3, which v2 requires", () => {
    const deps = JSON.parse(readFileSync(resolve(root, "package.json"), "utf-8")) as {
      devDependencies?: Record<string, string>;
    };
    expect(deps.devDependencies?.["@changesets/cli"]).toMatch(/^\^?3\./);
  });

  it("fails the run when a publish leaves no annotated tag on the published commit", () => {
    const verify = steps.find((s) =>
      s.if?.includes(`steps.${step!.id}.outputs.published == 'true'`),
    );
    expect(step!.id).toBeTruthy();
    expect(verify?.run).toContain("refs/tags/${v}^{}");
    expect(verify?.run).toContain("git rev-parse HEAD");
    expect(verify?.run).toMatch(/exit 1/);
  });
});
