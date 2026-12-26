/**
 * Look at every page of one site, or of the fleet, the way a person would (#2308).
 *
 *   pnpm tsx scripts/spot-check.mts --site reddoor            one or more roster slugs, by comma
 *   pnpm tsx scripts/spot-check.mts --site all                every launched site
 *   pnpm tsx scripts/spot-check.mts --url https://example.com any address, no roster needed
 *   pnpm tsx scripts/spot-check.mts --control https://reddoorla.com [--break-image <text>]
 *
 * Writes `<out>/<slug>/result.json`, `digest.md` and pictures of the home page, and
 * `<out>/summary.md`. `--out` defaults to `spot-check-out`. Exits 0 when nothing is
 * broken, 3 when something is, 2 when it could not check, 64 for a bad argument. Not 1:
 * that is what Node says when it crashes.
 *
 * Run it on GitHub with the `spot-check` workflow, not on a machine where agents are
 * running: it keeps four pages open. In a cloud container set NODE_USE_ENV_PROXY=1, or
 * Node's own requests miss the proxy and every address reads as down.
 *
 * It reads the roster and writes nothing to it, and it never sends a form.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "@playwright/test";
import {
  digest,
  runControl,
  spotCheckSite,
  summary,
  type SiteReport,
} from "../src/audits/spot-check.js";
import { siteSlug, type WebsiteRow } from "../src/fleet/site-row.js";
import { launchBrowser } from "../src/util/analytics-block.js";

const slugOf = (r: WebsiteRow) => siteSlug(r.name);

type Target = { name: string; url: string };

/** The sites asked for. A slug may name any site that is not archived; `all` is the launched
 *  ones, because this repo is public and so are a run's pictures. */
export function pickSites(rows: WebsiteRow[], asked: string): Target[] {
  const slugs = asked
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const all = slugs.includes("all");
  const picked = rows.filter((r) =>
    all ? r.status === "maintained" : r.status !== "archived" && slugs.includes(slugOf(r)),
  );
  const unknown = all ? [] : slugs.filter((s) => !picked.some((r) => slugOf(r) === s));
  if (unknown.length) throw new Error(`no site in the roster has the slug ${unknown.join(", ")}`);
  if (picked.length === 0) throw new Error("no site asked for");
  return picked.map((r) => ({ name: slugOf(r), url: r.url }));
}

function parse() {
  try {
    return parseArgs({
      options: {
        site: { type: "string" },
        url: { type: "string" },
        control: { type: "string" },
        "break-image": { type: "string", default: "" },
        "max-pages": { type: "string", default: "150" },
        out: { type: "string", default: "spot-check-out" },
      },
    }).values;
  } catch (e) {
    console.error((e as Error).message);
    return null;
  }
}

async function main(): Promise<number> {
  const usage = "give one of --site <slugs|all>, --url <address> or --control <address>";
  const values = parse();
  const maxPages = Number(values?.["max-pages"]);
  const modes = [values?.site, values?.url, values?.control].filter((v) => v !== undefined);
  const address = values?.url ?? values?.control;
  const ok =
    modes.length === 1 &&
    Number.isInteger(maxPages) &&
    maxPages > 0 &&
    (address === undefined || /^https?:/.test(address)) &&
    URL.canParse(address ?? "https://none.test");
  if (!values || !ok) {
    console.error(usage);
    return 64;
  }

  let targets: Target[] = [];
  if (values.url) targets = [{ name: new URL(values.url).hostname, url: values.url }];
  if (values.site) {
    const { readFleetRoster } = await import("../src/fleet/roster.js");
    targets = pickSites(await readFleetRoster(), values.site);
  }

  const browser = await launchBrowser(chromium);
  try {
    if (values.control) {
      const { ok, lines } = await runControl(browser, values.control, {
        breakImage: values["break-image"],
      });
      for (const line of lines) console.log(line);
      console.log(`CONTROL ${ok ? "PASS" : "FAIL"}`);
      return ok ? 0 : 2;
    }
    const reports: SiteReport[] = [];
    const failed: { name: string; why: string }[] = [];
    for (const { name, url } of targets) {
      const dir = join(values.out, name);
      mkdirSync(dir, { recursive: true });
      try {
        const report = await spotCheckSite(name, url, { browser, maxPages, shotsDir: dir });
        writeFileSync(join(dir, "result.json"), JSON.stringify(report, null, 2) + "\n");
        writeFileSync(join(dir, "digest.md"), digest(report));
        reports.push(report);
      } catch (e) {
        // One site must not cost the others their check, and must not read as clean.
        failed.push({ name, why: (e as Error).message.split("\n")[0] ?? "failed" });
      }
      // After every site, so a run that is stopped still says what it found.
      writeFileSync(join(values.out, "summary.md"), summary(reports, failed));
      const done = reports.at(-1);
      console.log(done?.name === name ? `${name}: ${done.pages.length} pages` : `${name}: FAILED`);
    }
    console.log(`\n${summary(reports, failed)}`);
    if (failed.length || reports.some((r) => r.unchecked.length)) return 2;
    return reports.some((r) => r.findings.some((f) => f.level === "broken")) ? 3 : 0;
  } finally {
    await browser.close();
  }
}

if (process.argv[1]?.endsWith("spot-check.mts")) {
  process.exitCode = await main().catch((e: Error) => {
    console.error(e.message);
    return 2;
  });
}
