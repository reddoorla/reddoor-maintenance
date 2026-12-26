import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "node-html-parser";
import Page from "../../src/routes/s/[slug]/+page.svelte";
import { buildSiteView, leadsView } from "../../src/lib/site/view.js";
import { leadPeriods } from "../../../src/reports/lead-periods.js";
import { renderPage } from "../_helpers/parity.js";
import { input, pending, reportRow } from "./fixtures.js";

// #1828: on a phone the Reports history and the leads-by-month table are wider
// than the viewport. Each sits in a wrapper that scrolls it, so the page itself
// does not overflow. The wrapper is a keyboard-reachable region with a name.
const NOW = new Date("2026-11-24T20:00:00Z");
const SITE_CSS = readFileSync(
  join(import.meta.dirname, "../../src/routes/s/[slug]/site.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

function html(withLeads: boolean): string {
  const i = input({
    now: NOW,
    reports: [
      pending({ id: "rp", reportId: "rep_p" }),
      reportRow({ id: "rs", reportId: "rep_s", completedOn: "2026-04-01" }),
    ],
  });
  const view = buildSiteView(i.site, i.reports, i.submissions, i.spam, i.now, i.alarm);
  const leads = withLeads ? leadsView(leadPeriods(["2026-11-10T19:00:00Z"], NOW)) : null;
  return renderPage(Page, { data: { view, leads } });
}

/** The table's parent element, by the table's own class or first heading. */
function wrapperOf(root: ReturnType<typeof parse>, table: string) {
  const el = root.querySelector(table);
  expect(el, `${table} is rendered`).not.toBeNull();
  return el!.parentNode as ReturnType<typeof parse>;
}

describe("/s/:slug reports table wrapper", () => {
  it("wraps the Reports history table in a named, keyboard-reachable region", () => {
    const root = parse(html(false));
    const reportsHeading = root.querySelectorAll("h2").find((h) => h.text.trim() === "Reports");
    const table = reportsHeading!.parentNode.querySelector("table")!;
    const wrap = table.parentNode as ReturnType<typeof parse>;
    expect(wrap.getAttribute("class")).toBe("reports-table-wrap");
    expect(wrap.getAttribute("role")).toBe("region");
    expect(wrap.getAttribute("tabindex")).toBe("0");
    expect(wrap.getAttribute("aria-label")).toBe("Reports");
  });

  it("wraps the leads-by-month table in the same kind of region", () => {
    const root = parse(html(true));
    const wrap = wrapperOf(root, "table.leads-months");
    expect(wrap.getAttribute("class")).toBe("reports-table-wrap");
    expect(wrap.getAttribute("role")).toBe("region");
    expect(wrap.getAttribute("tabindex")).toBe("0");
    expect(wrap.getAttribute("aria-label")).toBe("Leads by month");
  });

  it("gives the wrapper an overflow-x scroll that is styled, not the browser default", () => {
    const rule = /\.reports-table-wrap\s*\{([^}]*)\}/.exec(SITE_CSS);
    expect(rule, "site.css has a .reports-table-wrap rule").not.toBeNull();
    const body = rule![1]!;
    expect(body).toMatch(/overflow-x\s*:\s*auto\s*;/);
    expect(body).toMatch(/scrollbar-width\s*:\s*thin\s*;/);
    expect(body).toMatch(/scrollbar-color\s*:\s*var\(--control-border\)\s+transparent\s*;/);
  });

  it("shows a focus ring on the wrapper when a keyboard reaches it", () => {
    expect(SITE_CSS).toMatch(/\.reports-table-wrap:focus-visible\s*\{[^}]*outline\s*:/);
  });
});
