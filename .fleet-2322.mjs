import { chromium } from "@playwright/test";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
const req = createRequire(createRequire(process.cwd() + "/package.json").resolve("@axe-core/playwright"));
const axeSrc = readFileSync(req.resolve("axe-core/axe.min.js"), "utf8");
const sites = JSON.parse(process.argv[2]);
const MAX = 40;
const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1280, height: 800 } });
const out = [];
async function pagesOf(base) {
  const set = new Set([new URL("/", base).href, new URL("/dev/a11y-fixtures", base).href, new URL("/dev/animate-in", base).href]);
  try {
    const r = await fetch(new URL("/sitemap.xml", base), { signal: AbortSignal.timeout(15000) });
    if (r.ok) {
      let xml = await r.text();
      let locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]);
      // a sitemap index: follow one level
      if (/<sitemapindex/.test(xml)) {
        const inner = [];
        for (const l of locs.slice(0, 5)) { try { const t = await (await fetch(l, { signal: AbortSignal.timeout(15000) })).text(); inner.push(...[...t.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1])); } catch {} }
        locs = inner;
      }
      for (const l of locs) { if (set.size >= MAX + 3) break; try { const u = new URL(l); set.add(new URL(u.pathname, base).href); } catch {} }
    }
  } catch {}
  return [...set];
}
for (const s of sites) {
  const urls = await pagesOf(s.url);
  let scanned = 0, skipped = 0;
  for (const u of urls) {
    const page = await ctx.newPage();
    try {
      const resp = await page.goto(u, { waitUntil: "load", timeout: 30000 });
      if (!resp || resp.status() >= 400) { skipped++; continue; }
      await page.evaluate(async () => { const h = () => document.documentElement.scrollHeight; for (let y = 0; y < h(); y += 600) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 120)); } await new Promise((r) => setTimeout(r, 1200)); window.scrollTo(0, 0); await new Promise((r) => setTimeout(r, 800)); });
      await page.addScriptTag({ content: axeSrc });
      const r = await page.evaluate(() => window.axe.run(document, { runOnly: ["color-contrast"] }));
      scanned++;
      for (const rule of r.incomplete) for (const n of rule.nodes) {
        const c = [...n.any, ...n.all, ...n.none].find((c) => c.data && c.data.messageKey === "equalRatio");
        if (c) out.push({ site: s.name, url: u, target: n.target.join(" "), fg: c.data.fgColor, bg: c.data.bgColor, html: n.html.slice(0, 160) });
      }
    } catch (e) { skipped++; } finally { await page.close(); }
  }
  console.log(`${s.name}: scanned ${scanned}, skipped ${skipped}, equalRatio so far ${out.filter((o) => o.site === s.name).length}`);
}
await b.close();
writeFileSync("/tmp/claude-0/probe/fleet-equal.json", JSON.stringify(out, null, 2));
console.log("TOTAL equalRatio nodes:", out.length);
