import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { glob } from "tinyglobby";
import { assembleIR } from "../../blux/assemble.js";
import { buildMigrationPlan } from "../../blux/emit/migration-plan.js";
import { emitThemeCssFile } from "../../blux/emit/theme.js";
import { buildReviewManifest } from "../../blux/emit/review.js";
import { blockStylesByIndex, blockClassDefaults } from "../../blux/emit/block-styles.js";
import { validateCoverage } from "../../blux/validate.js";
import { parseGridBands, extractMapConfig, makeIsMapMount } from "../../blux/grid/index.js";
import { feedAssetBase, extFor, isFeedBand } from "../../blux/grid/feed-grid.js";
import { materializeProducts, type ProductRecord } from "../../blux/products.js";
import { convertExport, convertSite, sitePages } from "../../blux/emit/convert.js";
import { bandOrCollection, buildCatalogPlan } from "../../blux/catalog/index.js";
import type { CatalogSpec } from "../../blux/catalog/index.js";
import { resolveFixture } from "../../blux/catalog/resolve-fixture.js";
import { rewriteDocUrls, rewriteValueUrls } from "../../blux/catalog/rewrite-doc-urls.js";
import { buildChrome } from "../../blux/catalog/chrome.js";
import { buildSiteConfig, socialHrefResolverFromHtml } from "../../blux/emit/site-config.js";
import { validateLayout, formatLayoutReport } from "../../blux/emit/validate-layout.js";
import { rewriteManifestUrls } from "../../blux/emit/rewrite-manifest.js";
import type { SitePresentation } from "../../blux/emit/presentation.js";
import { richText, assetRef } from "../../blux/emit/plan.js";
import type { MigrationPlan, PlanAsset, PlanDocument } from "../../blux/emit/plan.js";
import { frozenPageCustomType, FROZEN_PAGE_TYPE } from "../../blux/freeze/frozen-page-type.js";
import { decodeSlotText } from "../../blux/freeze/decode-slot-text.js";
import type { FrozenManifest } from "../../blux/freeze/types.js";
import type { Diagnostic } from "../../blux/ir.js";

export type BluxCommandOptions = {
  /** Output directory for emit (default: <exportDir>/blux-out). */
  out?: string;
  /** Base URL of the converted site for the review manifest. */
  convertedBase?: string;
  /** Base URL of the original Blux site (default: https://<site.json domain>). */
  bluxBase?: string;
  /** Reconstruct + HEAD-probe CDN URLs for used assets the HTML scrape missed (network). */
  probe?: boolean;
  /** validate: the converted site's rendered HTML — a file path or http(s) URL. */
  against?: string;
  /** freeze: site slug for the emitted template/manifest (default: slugified dir name). */
  site?: string;
  /** freeze: path to the site's extra-slots declaration (see
   *  blux/freeze/types.ts `ExtraSlotsFile`) — editable content the byte-faithful
   *  template carries no token for, e.g. a video poster or a panel the render
   *  rebuilds from a baked image. Optional; omitted means no extra slots. */
  extraSlots?: string;
  /** Test seam for --probe; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  cwd?: string;
  verbose?: boolean;
};

/** `blux <action> [dir]` — emit: Blux export dir → migration plan + custom-type
 *  schemas + theme CSS + review manifest, all deterministic and offline.
 *  migrate: a previously emitted plan → live Prismic (creds-gated; the runner
 *  is imported lazily so emit runs never touch @prismicio).
 *  migrate-catalog: a catalog plan → live Prismic in TWO phases — assets
 *  first (returns the cdn→Prismic url map), rewriteDocUrls over the plan
 *  documents, then the rewritten documents (assets hit the reuse branch).
 *  validate: offline layout-fidelity gate (parse+classify index.html, diff the
 *  emitted manifest vs the source answer key) — exits non-zero on drift.
 *  --against <file|url> additionally runs content coverage of a rendered page.
 *  grid: parse rendered index.html → grid-tree.json (layout tree).
 *  convert: parse+classify index.html + assemble IR from site.json → the grid
 *  migration-plan.json (page doc) + blux-presentation.json (render manifest) +
 *  theme.css (+ map-config.json when a map is present), all offline, no creds. */
export async function runBluxCommand(
  action: string,
  dir: string | undefined,
  opts: BluxCommandOptions,
): Promise<{ output: string; code: number }> {
  if (action === "emit") {
    if (!dir) return { output: "blux emit needs a Blux export directory.", code: 1 };
    let siteJson: unknown;
    try {
      siteJson = JSON.parse(await readFile(join(dir, "site.json"), "utf-8"));
    } catch (err) {
      return {
        output: `could not read site.json in ${dir}: ${(err as Error).message}`,
        code: 1,
      };
    }
    const out = opts.out ?? join(dir, "blux-out");
    const htmlPaths = (
      await glob(["**/*.html"], { cwd: dir, absolute: true, ignore: ["blux-out/**"] })
    ).sort();
    const htmls = await Promise.all(htmlPaths.map((p) => readFile(p, "utf-8")));

    const ir = assembleIR({ siteJson, htmls });

    let probeLine = "";
    if (opts.probe) {
      const { probeAssetUrls } = await import("../../blux/emit/probe.js");
      // derive "used" from the plan's own __asset_id markers — the single
      // source of truth for which assets documents actually reference
      const used = new Set<string>();
      const collect = (v: unknown): void => {
        if (!v || typeof v !== "object") return;
        if ("__asset_id" in v) used.add((v as { __asset_id: string }).__asset_id);
        else if (Array.isArray(v)) v.forEach(collect);
        else Object.values(v).forEach(collect);
      };
      buildMigrationPlan(ir).documents.forEach((d) => collect(d.data));

      const targets = ir.assets.filter((a) => used.has(a.id) && !a.sourceUrl);
      const probed = await probeAssetUrls(targets, ir.meta.bluxSiteId, opts.fetchImpl ?? fetch);
      let hits = 0;
      for (const a of ir.assets) {
        const url = probed.get(a.id);
        if (url) {
          a.sourceUrl = url;
          hits++;
        }
      }
      ir.diagnostics = ir.diagnostics.filter(
        (d) => !(d.kind === "unresolved-asset" && probed.get(d.where)),
      );
      probeLine = `probe resolved ${hits}/${targets.length} used assets`;
    }

    const plan = buildMigrationPlan(ir);
    const manifest = buildReviewManifest(ir, {
      convertedBase: opts.convertedBase ?? "http://localhost:5173",
      bluxBase: opts.bluxBase ?? `https://${ir.meta.domain}`,
    });

    await mkdir(join(out, "customtypes"), { recursive: true });
    await writeFile(join(out, "ir.json"), JSON.stringify(ir, null, 2));
    await writeFile(join(out, "migration-plan.json"), JSON.stringify(plan, null, 2));
    await writeFile(join(out, "theme.css"), emitThemeCssFile(ir.theme));
    await writeFile(join(out, "review-manifest.json"), JSON.stringify(manifest, null, 2));
    await writeFile(
      join(out, "styles-manifest.json"),
      JSON.stringify(plan.stylesManifest, null, 2),
    );
    for (const ct of plan.customTypes) {
      await writeFile(join(out, "customtypes", `${ct.id}.json`), JSON.stringify(ct.json, null, 2));
    }

    const resolved = ir.assets.filter((a) => a.sourceUrl !== null).length;
    const diagnostics = [...ir.diagnostics, ...plan.diagnostics];
    const lines = [
      `site: ${ir.meta.name} (${ir.meta.domain})`,
      ...(probeLine ? [probeLine] : []),
      `pages: ${ir.pages.length} | custom types: ${plan.customTypes.length} | documents: ${plan.documents.length} | assets: ${resolved}/${ir.assets.length} resolved`,
      `diagnostics: ${diagnostics.length}`,
      ...diagnostics.map((d) => `  - [${d.kind}] ${d.where}: ${d.message}`),
      `wrote ${out}`,
    ];
    return { output: lines.join("\n"), code: 0 };
  }

  if (action === "migrate") {
    if (!dir) {
      return {
        output: "blux migrate needs an emitted output directory (or a plan .json path).",
        code: 1,
      };
    }
    if (!process.env.PRISMIC_REPOSITORY_NAME || !process.env.PRISMIC_WRITE_TOKEN) {
      return {
        output: "Set PRISMIC_REPOSITORY_NAME and PRISMIC_WRITE_TOKEN to run a live migration.",
        code: 1,
      };
    }
    const planPath = dir.endsWith(".json") ? dir : join(dir, "migration-plan.json");
    const plan = JSON.parse(await readFile(planPath, "utf-8")) as MigrationPlan;
    const { pushCustomTypes, runMigration } = await import("../../blux/emit/run-migration.js");
    const pushed = await pushCustomTypes(plan.customTypes);
    // stream progress to stderr — a throttled run over many assets/docs takes
    // minutes and silence reads as a hang; stdout stays the result summary
    const r = await runMigration(plan, (line) => process.stderr.write(`${line}\n`));
    const missing = r.missingAssets.length
      ? `\nWARNING missing assets: ${r.missingAssets.join(", ")}`
      : "";
    // Rewrite the render manifest's media urls from the CDN url the export
    // carries → the durable Prismic url we just uploaded to. Skipped silently
    // when no manifest sits beside the plan (e.g. an archetype-only emit).
    let manifestNote = "";
    const manifestPath = join(dirname(planPath), "blux-presentation.json");
    let manifestRaw: string | null = null;
    try {
      manifestRaw = await readFile(manifestPath, "utf-8");
    } catch {
      /* no manifest beside the plan (e.g. archetype-only emit) — nothing to
         rewrite; not an error. A rewrite failure on a manifest that DOES
         exist must surface, not be swallowed (it silently strands the render
         on Blux CDN urls). */
    }
    if (manifestRaw !== null) {
      const manifest = JSON.parse(manifestRaw) as SitePresentation;
      const rewritten = rewriteManifestUrls(manifest, r.assetUrlByCdn);
      await writeFile(manifestPath, JSON.stringify(rewritten, null, 2) + "\n");
      manifestNote = "\nmanifest media rewritten to Prismic urls";
    }
    return {
      output:
        `custom types pushed: ${pushed.join(", ") || "none"}\n` +
        `assets: ${r.assetsUploaded} uploaded, ${r.assetsReused} reused | ` +
        `documents: ${r.docsCreated} created, ${r.docsUpdated} updated → ` +
        `${process.env.PRISMIC_REPOSITORY_NAME} (publish the migration release in the dashboard)` +
        missing +
        manifestNote,
      code: 0,
    };
  }

  if (action === "migrate-catalog") {
    if (!dir) return { output: "blux migrate-catalog needs the catalog --out dir.", code: 1 };
    let plan: MigrationPlan;
    try {
      plan = JSON.parse(await readFile(join(dir, "migration-plan.json"), "utf-8")) as MigrationPlan;
    } catch (err) {
      return {
        output: `could not read migration-plan.json in ${dir}: ${(err as Error).message}`,
        code: 1,
      };
    }
    // Progress streams to stderr as it happens (a throttled two-phase run over
    // many assets/docs takes minutes and silence reads as a hang) and is
    // collected ONLY for the failure path, where it IS the diagnostic — a
    // success over hundreds of docs must not replay the whole log. Warnings
    // ride warn(): into the success output AND (via log) onto stderr the
    // moment they happen.
    const lines: string[] = [];
    const log = (line: string): void => {
      lines.push(line);
      process.stderr.write(`${line}\n`);
    };
    const warnings: string[] = [];
    const warn = (line: string): void => {
      warnings.push(line);
      log(line);
    };
    const { pushCustomTypes, runMigration } = await import("../../blux/emit/run-migration.js");
    try {
      const pushed = plan.customTypes.length ? await pushCustomTypes(plan.customTypes) : [];
      // Phase 1: assets only — populates the media library and returns the
      // complete cdn→Prismic url map. runMigration uploads assets first but
      // only returns the map at the end, so a single call can never rewrite
      // documents before posting them; hence the two-phase shape.
      const assetsPass = await runMigration({ ...plan, documents: [] }, log);
      // Rewrite the serialized-string surfaces resolveDocData never touches
      // (BluxBlock payloads, widget_html, embed_html, background wrappers).
      const r = rewriteDocUrls(plan.documents, assetsPass.assetUrlByCdn);
      if (r.unmatched.length) {
        warn(
          `WARNING: ${r.unmatched.length} CDN url(s) survived the rewrite: ${r.unmatched
            .slice(0, 5)
            .join(", ")}`,
        );
      }
      // Chrome (nav + footer logos) rides site-config.json beside the plan, not
      // in plan.documents — rewrite it with the SAME asset map so it too leaves
      // the CDN. Absent on older/non-catalog plans (ENOENT) — then nothing to do.
      let chromeRewritten = 0;
      const chromeUnmatched: string[] = [];
      const siteConfigPath = join(dir, "site-config.json");
      try {
        const parsed: unknown = JSON.parse(await readFile(siteConfigPath, "utf-8"));
        const sc = rewriteValueUrls(parsed, assetsPass.assetUrlByCdn);
        await writeFile(siteConfigPath, JSON.stringify(sc.value, null, 2) + "\n");
        chromeRewritten = sc.rewritten;
        chromeUnmatched.push(...sc.unmatched);
        if (sc.unmatched.length) {
          warn(
            `WARNING: ${sc.unmatched.length} chrome CDN url(s) survived the rewrite: ${sc.unmatched
              .slice(0, 5)
              .join(", ")}`,
          );
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      // Phase 2: documents — every asset re-lists into the by-filename reuse
      // branch (uploaded in phase 1), so nothing re-uploads.
      const docsPass = await runMigration({ ...plan, documents: r.documents }, log);
      if (docsPass.missingAssets.length) {
        warn(`WARNING missing assets: ${docsPass.missingAssets.join(", ")}`);
      }
      return {
        output: [
          `custom types pushed: ${pushed.join(", ") || "none"}`,
          ...warnings,
          `migrate-catalog: assets ${assetsPass.assetsUploaded} uploaded/${assetsPass.assetsReused} reused; ` +
            `urls rewritten ${r.rewritten} (${r.unmatched.length} unmatched); ` +
            `chrome urls rewritten ${chromeRewritten} (${chromeUnmatched.length} unmatched); ` +
            `docs ${docsPass.docsCreated} created/${docsPass.docsUpdated} updated ` +
            `(publish the migration release in the dashboard)`,
        ].join("\n"),
        // No warning blocks phase 2 — the docs land in an UNPUBLISHED migration
        // release, so a non-zero exit reaches the operator before anything goes
        // live.
        code: r.unmatched.length || chromeUnmatched.length || docsPass.missingAssets.length ? 1 : 0,
      };
    } catch (err) {
      return {
        output: [...lines, `migrate-catalog failed: ${(err as Error).message}`].join("\n"),
        code: 1,
      };
    }
  }

  if (action === "validate") {
    if (!dir) return { output: "blux validate needs a Blux export directory.", code: 1 };
    let exportHtml: string;
    try {
      exportHtml = await readFile(join(dir, "index.html"), "utf-8");
    } catch (err) {
      return { output: `could not read index.html in ${dir}: ${(err as Error).message}`, code: 1 };
    }

    // Resolve the optional --against render FIRST so a bad target hard-fails
    // before we spend the convert pipeline (and so its error message wins).
    let rendered: string | null = null;
    if (opts.against) {
      try {
        if (/^https?:\/\//.test(opts.against)) {
          const res = await (opts.fetchImpl ?? fetch)(opts.against);
          if (!res.ok) {
            return {
              output: `could not fetch --against ${opts.against}: HTTP ${res.status}`,
              code: 1,
            };
          }
          rendered = await res.text();
        } else {
          rendered = await readFile(opts.against, "utf-8");
        }
      } catch (err) {
        return {
          output: `could not read --against ${opts.against}: ${(err as Error).message}`,
          code: 1,
        };
      }
    }

    let siteJson: unknown;
    try {
      siteJson = JSON.parse(await readFile(join(dir, "site.json"), "utf-8"));
    } catch (err) {
      return { output: `could not read site.json in ${dir}: ${(err as Error).message}`, code: 1 };
    }

    const { specs, presentation } = convertExport({ html: exportHtml, siteJson });
    const layout = validateLayout(specs, presentation);
    const lines = [formatLayoutReport(layout)];

    // Content coverage is informational only — it names export text the render
    // dropped, but layout fidelity alone gates the exit code below. A coverage
    // gap never flips a faithful layout to a non-zero exit.
    if (rendered !== null) {
      const report = validateCoverage(exportHtml, rendered);
      lines.push(
        "",
        `content coverage: ${report.covered}/${report.total} runs (${report.coveragePct}%)`,
        ...(report.missing.length
          ? [
              "missing runs — export text absent from the render:",
              ...report.missing.map((m) => `  - ${m}`),
            ]
          : ["all export text runs present in the render"]),
      );
    }

    return { output: lines.join("\n"), code: layout.faithful ? 0 : 1 };
  }

  if (action === "grid") {
    if (!dir) return { output: "blux grid needs a Blux export directory.", code: 1 };
    let html: string;
    try {
      html = await readFile(join(dir, "index.html"), "utf-8");
    } catch (err) {
      return {
        output: `could not read index.html in ${dir}: ${(err as Error).message}`,
        code: 1,
      };
    }
    const bands = parseGridBands(html);
    const outDir = opts.out ?? join(dir, "blux-out");
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, "grid-tree.json"), JSON.stringify(bands, null, 2));
    const mapConfig = extractMapConfig(html);
    if (mapConfig) {
      await writeFile(
        join(outDir, "map-config.json"),
        JSON.stringify(mapConfig, null, 2) + "\n",
        "utf-8",
      );
    }
    return {
      output:
        `Parsed ${bands.length} bands → ${join(outDir, "grid-tree.json")}` +
        (mapConfig ? ", map config extracted" : ""),
      code: 0,
    };
  }

  if (action === "convert") {
    if (!dir) return { output: "blux convert needs a Blux export directory.", code: 1 };
    let siteJson: unknown;
    try {
      siteJson = JSON.parse(await readFile(join(dir, "site.json"), "utf-8"));
    } catch (err) {
      return { output: `could not read export in ${dir}: ${(err as Error).message}`, code: 1 };
    }
    // Every site page renders to its own index.html: the homepage at the
    // export root, the rest at <path>/index.html. A page dir the export
    // doesn't contain (an unexported draft) is skipped — convertSite records
    // the missing-page-html diagnostic.
    const htmlByUid = new Map<string, string>();
    for (const p of sitePages(siteJson)) {
      const file = p.path ? join(dir, p.path, "index.html") : join(dir, "index.html");
      try {
        htmlByUid.set(p.uid, await readFile(file, "utf-8"));
      } catch {
        /* missing page dir — diagnosed by convertSite */
      }
    }
    if (!htmlByUid.size) {
      return { output: `could not read any page html in ${dir}`, code: 1 };
    }
    const { pages, ir, plan, presentation } = convertSite({ siteJson, htmlByUid });

    const outDir = opts.out ?? join(dir, "blux-out");
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, "migration-plan.json"), JSON.stringify(plan, null, 2));
    await writeFile(
      join(outDir, "blux-presentation.json"),
      JSON.stringify(presentation, null, 2) + "\n",
    );
    // theme.css via the single-source-of-truth assembler — this convert output
    // now carries the runtime :root mirror too (was missing it before).
    await writeFile(join(outDir, "theme.css"), emitThemeCssFile(ir.theme));
    // Map configs are per page now (informational — the presentation manifest
    // co-locates each map on its band).
    const mapConfigs = Object.fromEntries(
      pages.filter((p) => p.mapConfig).map((p) => [p.uid, p.mapConfig]),
    );
    if (Object.keys(mapConfigs).length) {
      await writeFile(join(outDir, "map-config.json"), JSON.stringify(mapConfigs, null, 2) + "\n");
    }
    // Site chrome (nav dropdowns + footer socials/copyright) → site-config.json,
    // consumed by the render's Nav/Footer. The nav logo is chrome, not on any
    // page grid, so it isn't in the scraped urlMap — resolve it the scraped url
    // first, else reconstruct the CDN url (base + uuid + ext, like feed media).
    {
      const sourceUrlById = new Map(ir.assets.map((a) => [a.id, a.sourceUrl] as const));
      const base = feedAssetBase([...htmlByUid.values()], ir.meta.bluxSiteId);
      const mediaDict = (siteJson as { media?: Record<string, { type?: string }> }).media ?? {};
      const extByMime: Record<string, string> = {
        "image/png": "png",
        "image/jpeg": "jpg",
        "image/svg+xml": "svg",
        "image/gif": "gif",
        "image/webp": "webp",
      };
      const resolveLogo = (uuid: string): string | null => {
        const scraped = sourceUrlById.get(uuid);
        if (scraped) return scraped;
        const ext = extByMime[String(mediaDict[uuid]?.type ?? "")];
        return ext ? `${base}${uuid}.${ext}` : null;
      };
      // Footer social profile urls aren't in the export (Blux injects them at
      // render time), but they ride the scraped live footer — recover them by
      // host from the same page html the grid was built from.
      const resolveSocialHref = socialHrefResolverFromHtml([...htmlByUid.values()]);
      const siteConfig = buildSiteConfig(siteJson, resolveLogo, resolveSocialHref);
      await writeFile(join(outDir, "site-config.json"), JSON.stringify(siteConfig, null, 2) + "\n");
    }
    // Product catalog → products.json. A Blux "products" feed drives a detail
    // page per record (/products/<slug>) from a template the static export
    // drops; rebuild the catalog deterministically with cleaned categories +
    // resolved images. Image urls reconstruct like feed media (base + uuid +
    // ext) — the scraped url map only covers page assets, not feed records.
    {
      const feeds =
        (siteJson as { feeds?: Record<string, { publish?: unknown; items?: unknown }> }).feeds ??
        {};
      const productFeed = Object.values(feeds).find((f) => f?.publish === "products");
      if (productFeed && Array.isArray(productFeed.items)) {
        const base = feedAssetBase([...htmlByUid.values()], ir.meta.bluxSiteId);
        const mediaMeta =
          (siteJson as { media?: Record<string, { type?: string; name?: string }> }).media ?? {};
        const resolveImage = (uuid: string): string | null => {
          const ext = extFor(mediaMeta[uuid]?.type, mediaMeta[uuid]?.name);
          return ext ? `${base}${uuid}.${ext}` : null;
        };
        const products = materializeProducts(productFeed.items as ProductRecord[], resolveImage);
        await writeFile(join(outDir, "products.json"), JSON.stringify(products, null, 2) + "\n");
      }
    }
    // The favicon never rides the migration plan (plan assets get uploaded to
    // Prismic media — the wrong destination), so convert downloads it directly
    // beside the other outputs. This is convert's ONLY network touch and it
    // uses the same injectable fetch seam as --probe, so tests stay offline
    // and convertExport itself stays pure. A fetch failure never fails the
    // command — the {assetId, url} pair is preserved as favicon.json so the
    // download can be re-run by hand.
    let faviconLine = "";
    if (ir.meta.favicon?.sourceUrl) {
      const { assetId, sourceUrl } = ir.meta.favicon;
      try {
        const res = await (opts.fetchImpl ?? fetch)(sourceUrl);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        await writeFile(join(outDir, "favicon.png"), new Uint8Array(await res.arrayBuffer()));
        faviconLine = `\nfavicon → ${join(outDir, "favicon.png")}`;
      } catch (err) {
        await writeFile(
          join(outDir, "favicon.json"),
          JSON.stringify({ assetId, url: sourceUrl }, null, 2) + "\n",
        );
        faviconLine =
          `\nfavicon fetch failed (${(err as Error).message}) — ` +
          `url preserved in ${join(outDir, "favicon.json")}`;
      }
    }
    const layoutByUid: Record<string, ReturnType<typeof validateLayout>> = {};
    const reportLines: string[] = [];
    for (const p of pages) {
      const pagePresentation = presentation.pages[p.uid];
      if (!pagePresentation) continue;
      const layout = validateLayout(p.specs, pagePresentation);
      layoutByUid[p.uid] = layout;
      reportLines.push(`[${p.uid}] ${formatLayoutReport(layout)}`);
    }
    await writeFile(
      join(outDir, "layout-report.json"),
      JSON.stringify({ pages: layoutByUid }, null, 2) + "\n",
    );
    const totalBands = pages.reduce((n, p) => n + p.bands.length, 0);
    const missing = ir.diagnostics.filter((d) => d.kind === "missing-page-html");
    return {
      output:
        `Converted ${pages.length} pages / ${totalBands} bands → ${outDir} ` +
        `(${plan.documents.length} page documents` +
        (Object.keys(mapConfigs).length
          ? `, map config on ${Object.keys(mapConfigs).join(", ")}`
          : "") +
        ")" +
        (missing.length ? `\nskipped (no html): ${missing.map((d) => d.where).join(", ")}` : "") +
        faviconLine +
        "\n" +
        reportLines.join("\n"),
      code: 0,
    };
  }

  if (action === "catalog") {
    if (!dir) return { output: "blux catalog needs a Blux export directory.", code: 1 };
    let siteJson: unknown;
    try {
      siteJson = JSON.parse(await readFile(join(dir, "site.json"), "utf-8"));
    } catch (err) {
      return { output: `could not read export in ${dir}: ${(err as Error).message}`, code: 1 };
    }
    // Read every site page's index.html (homepage at the export root, the rest
    // at <path>/index.html) exactly like convert, then route every band through
    // the breadth classifier (classifyBand → rich CatalogSpec) and emit a
    // plan-only, sidecar-free migration plan (full field data in the page doc).
    // Feed bands intercept FIRST (spec §7 rule 1): the positional convert-path
    // join `content.pages[p].items[band.index]` names the band's site.json
    // item; one with `sources[]` becomes a blux_collection query-spec slice.
    const feeds =
      (
        siteJson as {
          feeds?: Record<
            string,
            { name?: string; items?: unknown[]; fields?: unknown } | undefined
          >;
        }
      ).feeds ?? {};
    // Per-page content also carries the SEO fields (title lives on sitePages;
    // `description` + the social/og image `media` ride here) — same positional
    // `content.pages[pageIndex]` join the items use, so they thread through
    // without touching the parse/normalize layer.
    const pageContentByIndex = (
      siteJson as {
        content?: {
          pages?: { items?: unknown[]; description?: unknown; media?: { media?: unknown } }[];
        };
      }
    )?.content?.pages;
    // Classify-time diagnostics (positional-join misalignments, unknown/
    // skipped feed sources) ride the plan alongside emit-time ones.
    const classifyDiagnostics: Diagnostic[] = [];
    const pages: {
      uid: string;
      title: string;
      specs: CatalogSpec[];
      description?: string;
      socialImageId?: string;
    }[] = [];
    // Every successfully-read page html feeds the IR assembly below: the asset
    // index is scraped from the rendered pages (site.json's media dict has no
    // urls), so a media without a CDN data-base can still resolve.
    const htmls: string[] = [];
    // Band-visual capture (Task 9): the `.blocksNcontainer` class defaults are
    // site-wide (compute once); per-band inline styles are per page.
    const blockDefaults = blockClassDefaults(siteJson);
    for (const [pageIndex, p] of sitePages(siteJson).entries()) {
      const file = p.path ? join(dir, p.path, "index.html") : join(dir, "index.html");
      let html: string;
      try {
        html = await readFile(file, "utf-8");
      } catch {
        continue; // missing page dir (unexported draft) — skip
      }
      htmls.push(html);
      // Decision B (plan 4b): when the page html carries the Blux map script,
      // inject the mount predicate so the map band routes to a BluxSection
      // widget (config inlined at emit); pages without one classify as before.
      const mapConfig = extractMapConfig(html);
      const blockStyles = blockStylesByIndex(siteJson, pageIndex);
      const catalogOpts = mapConfig
        ? {
            isMapMount: makeIsMapMount(mapConfig),
            mapConfig,
            diagnostics: classifyDiagnostics,
            pageUid: p.uid,
            styles: blockStyles,
            defaults: blockDefaults,
          }
        : {
            diagnostics: classifyDiagnostics,
            pageUid: p.uid,
            styles: blockStyles,
            defaults: blockDefaults,
          };
      const pageContent = pageContentByIndex?.[pageIndex];
      const pageItems = pageContent?.items;
      const bands = parseGridBands(html);
      const specs: CatalogSpec[] = bands.map((b) =>
        bandOrCollection(b, pageItems?.[b.index], feeds, catalogOpts),
      );
      // The positional join runs band→item; a feed-bearing item whose index
      // has NO band (williamsonHomes homepage: items[1] sources Projects but
      // parseGridBands yields 0,2-8) is never consumed by the loop above —
      // diagnose it, never silent. Diagnostic-only: with no band there is no
      // legitimate place to emit the collection.
      const bandIdx = new Set(bands.map((b) => b.index));
      for (const [i, it] of (pageItems ?? []).entries()) {
        if (!isFeedBand(it) || bandIdx.has(i)) continue;
        const firstSource = String(it.sources[0]);
        const feedName = String(feeds[firstSource]?.name ?? firstSource);
        classifyDiagnostics.push({
          kind: "feed-band-misalign",
          where: `${p.uid}:${i}`,
          message: `feed item at index ${i} ("${feedName}") has no matching band — collection not emitted`,
        });
      }
      // Per-page SEO (Blux `content.pages[i]`): meta description + the social/
      // og image asset uuid (a nested `media.media` string, like feed record
      // media). Both optional — buildCatalogPlan omits the meta field when absent
      // ("" description → no meta_description).
      const description =
        typeof pageContent?.description === "string" ? pageContent.description : undefined;
      const socialMedia = pageContent?.media?.media;
      const socialImageId =
        typeof socialMedia === "string" && socialMedia ? socialMedia : undefined;
      pages.push({
        uid: p.uid,
        title: p.title,
        specs,
        ...(description ? { description } : {}),
        ...(socialImageId ? { socialImageId } : {}),
      });
    }
    if (!pages.length) {
      return { output: `could not read any page html in ${dir}`, code: 1 };
    }
    // The real IR asset index (Plan 4d Task 1): assembleIR scrapes the CDN
    // urls out of the page htmls, so a media without a CDN data-base falls
    // back to its AssetRef.sourceUrl instead of an unresolved-asset
    // diagnostic. IR diagnostics (unresolved assets, page normalization)
    // merge with the classify-time set — both ride the written plan. The
    // `url` field is unused by buildCatalogPlan (it derives urls via
    // mediaUrl) but the CatalogAssetIndex type requires it.
    const ir = assembleIR({ siteJson, htmls });
    const plan = buildCatalogPlan(
      pages,
      {
        assets: ir.assets.map((a) => ({
          id: a.id,
          url: a.sourceUrl ?? "",
          alt: a.alt,
          sourceUrl: a.sourceUrl,
        })),
        diagnostics: [...classifyDiagnostics, ...ir.diagnostics],
      },
      feeds,
    );
    const outDir = opts.out ?? join(dir, "blux-out");
    await mkdir(outDir, { recursive: true });
    // Site chrome (Task 4): nav via the frozen buildSiteConfig extraction,
    // footer with FULL columns (the-pointe's leasing contacts with tel/mailto
    // links — site-config's socials+text reduction is too thin). Chrome media
    // (nav/footer logos) resolve the plan's own asset url first — a media the
    // page grid also uses keeps its parser-captured base (e.g. a shared
    // parent-site siteID), so tier-1-first avoids a wrong-siteID tier-3
    // reconstruction. Then the IR's scraped sourceUrl, else reconstruct the
    // CDN url (base + uuid + ext) — static exports download chrome images
    // locally, so the html scrape routinely misses them (the convert action's
    // resolveLogo fallback).
    //
    // The Blux CDN is being retired, so a chrome-ONLY logo (one the page grid
    // never uses, hence absent from plan.assets) is registered here as its own
    // plan asset: it uploads in migrate-catalog's asset phase, and that action's
    // site-config.json rewrite swaps its CDN url to the Prismic one. A logo the
    // grid also uses is already a plan asset (the tier-1 branch), so we never
    // double-register it. Chrome is built BEFORE the plan is written so these
    // assets ride the emitted migration-plan.json.
    //
    // We register a scraped (tier-2) cloudfront sourceUrl — a real url from the
    // export html — AND a tier-3 RECONSTRUCTION (`${chromeBase}${uuid}.${ext}`)
    // WHEN chromeBase is CORROBORATED by a real IMAGE served from it. the-pointe's
    // own nav/footer logos are exactly this case: referenced by id, unscraped,
    // served from the site's base alongside 45 feed images. Two things make a
    // corroborated reconstruction about as reliable as one of those feed images:
    // (1) the base is proven to resolve (an image already loads from it), and
    // (2) the ext is the logo's LITERAL filename ext — the byte Blux serves, the
    // same way a feed image uses its literal data-ext (NOT a mime-normalized
    // guess, which would turn a `.jpeg` object into a 404-ing `.jpg`). The
    // residual risk is only a referenced-but-deleted own asset — a loud, accepted
    // 404 (runMigration throws), the same failure any feed image would hit if
    // deleted. Corroboration requires an IMAGE (not just any plan.asset): a
    // backstop file asset (a PDF, often on a different host) is not evidence a
    // logo resolves, and `siteID` is provenance not serving base — so a served
    // image is the only sound signal. An UNcorroborated reconstruction is a pure
    // guess: left on the CDN, flagged by migrate-catalog's site-config rewrite as
    // an unmatched url (WARNING + non-zero exit) for manual follow-up — never
    // silent, never a mid-migrate abort.
    const assetById = new Map(ir.assets.map((a) => [a.id, a] as const));
    const planUrlById = new Map(plan.assets.map((a) => [a.id, a.url] as const));
    const chromeBase = feedAssetBase(htmls, ir.meta.bluxSiteId);
    const isImageUrl = (u: string) => /\.(png|jpe?g|gif|webp|svg|avif|ico)$/i.test(u);
    const chromeBaseCorroborated = plan.assets.some(
      (a) => a.url.startsWith(chromeBase) && isImageUrl(a.url),
    );
    const chromeOnlyAssets = new Map<string, { id: string; url: string; alt: string }>();
    const chrome = buildChrome(siteJson, (uuid) => {
      const fromPlan = planUrlById.get(uuid);
      if (fromPlan !== undefined) return fromPlan;
      const a = assetById.get(uuid);
      if (!a) return null;
      if (a.sourceUrl) {
        // tier-2: a real scraped url. Evict only a Blux CDN one — an external
        // (non-cloudfront) logo url needs no migration.
        if (a.sourceUrl.includes("cloudfront.net") && !chromeOnlyAssets.has(uuid))
          chromeOnlyAssets.set(uuid, { id: uuid, url: a.sourceUrl, alt: a.alt ?? "" });
        return a.sourceUrl;
      }
      // tier-3: reconstruct against the site's own base with the LITERAL filename
      // ext (feed-image-equivalent — see note above), mime-derived only as a
      // fallback. Register it only when that base is corroborated by an image.
      const ext = a.name.match(/\.([a-z0-9]{2,4})$/i)?.[1]?.toLowerCase() ?? extFor(a.mime, a.name);
      if (!ext) return null;
      const url = `${chromeBase}${uuid}.${ext}`;
      if (chromeBaseCorroborated && !chromeOnlyAssets.has(uuid))
        chromeOnlyAssets.set(uuid, { id: uuid, url, alt: a.alt ?? "" });
      return url;
    });
    // These chrome logos join the plan so migrate-catalog uploads them and its
    // site-config.json rewrite can swap their urls off the retiring CDN.
    plan.assets.push(...chromeOnlyAssets.values());
    await writeFile(join(outDir, "migration-plan.json"), JSON.stringify(plan, null, 2));
    // Task 5: an OFFLINE render fixture for the starter's fidelity-gate route
    // (Task 8). resolveFixture resolves the plan's markers into the Prismic-
    // HYDRATED shapes the production SliceZone consumes (richtext → node arrays,
    // asset → {url,alt,dimensions}) — the live migrate path resolves the same
    // markers into Migration API shapes instead. It runs on the plan BEFORE any
    // migrate url-rewrite, so image urls are still the Blux CDN (correct for the
    // offline gate, which allowlists CDN 404s).
    await writeFile(
      join(outDir, "render-fixture.json"),
      JSON.stringify(resolveFixture(plan), null, 2),
    );
    await writeFile(join(outDir, "site-config.json"), JSON.stringify(chrome, null, 2) + "\n");
    // theme.css: the single-source-of-truth theme file (build @theme + runtime
    // :root mirror + roles + buttons) — identical across emit/catalog/convert.
    await writeFile(join(outDir, "theme.css"), emitThemeCssFile(ir.theme));
    const totalBands = pages.reduce((n, p) => n + p.specs.length, 0);
    return {
      output:
        `Cataloged ${pages.length} pages / ${totalBands} bands → ` +
        `${join(outDir, "migration-plan.json")} (${plan.documents.length} page documents)`,
      code: 0,
    };
  }

  if (action === "freeze") {
    if (!dir) return { output: "blux freeze needs a Blux export directory.", code: 1 };
    const { freezeSite, emitFrozen } = await import("../../blux/freeze/index.js");
    const { emitFavicon } = await import("../../blux/freeze/favicon.js");
    const site = (opts.site ?? basename(dir)).replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
    const outDir = opts.out ?? join(dir, "frozen-out");
    // A malformed declaration must stop the freeze, not ship: these become live
    // CMS fields. Both the read and the parse are deliberately un-caught.
    let extraSlots: unknown;
    if (opts.extraSlots) {
      extraSlots = JSON.parse(await readFile(opts.extraSlots, "utf-8"));
    }
    const result = await freezeSite({
      indexHtmlPath: join(dir, "index.html"),
      site,
      ...(extraSlots === undefined ? {} : { extraSlots }),
    });
    const paths = await emitFrozen(outDir, result);
    // Fail-soft: a freeze without a favicon is still a good freeze (the icon
    // can be re-fetched while the CDN lives; see favicon.ts).
    let favicon: string;
    try {
      const exportHtml = await readFile(join(dir, "index.html"), "utf-8");
      const fav = await emitFavicon(exportHtml, dir, outDir);
      favicon = fav ? `, favicon.png` : "";
    } catch (err) {
      favicon = ` (favicon FAILED: ${(err as Error).message})`;
    }
    const imgs = result.manifest.slots.filter((s) => s.kind === "image").length;
    const txts = result.manifest.slots.filter((s) => s.kind === "text").length;
    const map = result.mapConfig ? `, map (${result.mapConfig.layers.length} layers)` : "";
    const entities = result.manifest.slots.filter(
      (s) => s.kind === "text" && decodeSlotText(s.text ?? "") !== s.text,
    ).length;
    const note = entities
      ? `\nnote: ${entities} text slot${entities === 1 ? "" : "s"} ` +
        `${entities === 1 ? "holds" : "hold"} HTML entities; decode each with ` +
        `decodeSlotText from @reddoorla/maintenance/blux before a seed writes it to Prismic`
      : "";
    return {
      output:
        `froze ${site}: ${imgs} image slots, ${txts} text slots, ` +
        `${result.manifest.fontLinks.length} font links${map} → ` +
        `${paths.template}, ${paths.manifest}${favicon}${note}`,
      code: 0,
    };
  }

  if (action === "migrate-frozen") {
    if (!dir) return { output: "blux migrate-frozen needs the frozen --out dir.", code: 1 };
    // The freeze artifact `<site>.slots.json` lives in the --out dir (opts.out ??
    // dir; see the `freeze` action). --site pins it; otherwise the sole
    // *.slots.json in the dir (freeze emits exactly one per site).
    const outDir = opts.out ?? dir;
    let manifestPath: string;
    if (opts.site) {
      const site = opts.site.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
      manifestPath = join(outDir, `${site}.slots.json`);
    } else {
      const found = (await glob(["*.slots.json"], { cwd: outDir, absolute: true })).sort();
      if (!found.length)
        return { output: `no *.slots.json in ${outDir} — run 'blux freeze' first.`, code: 1 };
      manifestPath = found[0]!;
    }
    let manifest: FrozenManifest;
    try {
      manifest = JSON.parse(await readFile(manifestPath, "utf-8")) as FrozenManifest;
    } catch (err) {
      return { output: `could not read ${manifestPath}: ${(err as Error).message}`, code: 1 };
    }

    // Build the migration plan from the manifest. Image slots (+ the optional
    // meta image) become plan ASSETS keyed by a stable synthetic id; the
    // frozen_page doc references each via an `assetRef` marker — the SAME
    // Image-field representation catalog docs use (resolveDocData turns
    // `{__asset_id}` into `{id}`, the depth-1-safe Migration API shape; the
    // slots group is a top-level repeatable group, so this resolves cleanly).
    // Text slots become single-paragraph Rich Text markers. The freeze stores a
    // text node's RAW source (entities already encoded, e.g. "&amp;"/"&nbsp;",
    // never a bare "<"), so it is a valid HTML fragment — pass it straight into
    // the <p> for htmlAsRichText. Re-escaping would double-encode ("&amp;" →
    // "&amp;amp;" → literal "&amp;" on the page). Assets dedupe by url so an
    // image reused across slots uploads once.
    const assetIdByUrl = new Map<string, string>();
    const assets: PlanAsset[] = [];
    const assetFor = (url: string): string => {
      let id = assetIdByUrl.get(url);
      if (!id) {
        id = `frozen-asset-${assets.length}`;
        assetIdByUrl.set(url, id);
        assets.push({ id, url, alt: "" });
      }
      return id;
    };
    // An Image field only accepts image assets; non-image media (video/pdf) must
    // ride a Text `media_url` instead. Register + upload every media asset the
    // same way, but flag the non-image ones to patch after phase 1 (once their
    // Prismic url is known).
    const isImageUrl = (u: string): boolean => /\.(jpe?g|png|gif|webp|svg|avif)(\?|$)/i.test(u);
    const mediaSlots = new Map<string, string>(); // non-image slot key -> cdn url
    const slotRows: Record<string, unknown>[] = manifest.slots.map((s) => {
      if (s.kind === "image" && s.url) {
        if (!isImageUrl(s.url)) mediaSlots.set(s.key, s.url);
        return { key: s.key, kind: s.kind, image: assetRef(assetFor(s.url)) };
      }
      return { key: s.key, kind: s.kind, text: richText(`<p>${s.text ?? ""}</p>`) };
    });
    const data: Record<string, unknown> = {
      title: manifest.title,
      meta_title: manifest.metaTitle ?? "",
      meta_description: "",
      slots: slotRows,
    };
    if (manifest.metaImageUrl) data.meta_image = assetRef(assetFor(manifest.metaImageUrl));
    const doc: PlanDocument = { type: FROZEN_PAGE_TYPE, uid: manifest.uid, data };
    const plan: MigrationPlan = {
      customTypes: [frozenPageCustomType()],
      documents: [doc],
      assets,
      stylesManifest: [],
      diagnostics: [],
    };
    const imageSlots = manifest.slots.filter((s) => s.kind === "image" && s.url).length;

    // Progress streams to stderr (a throttled two-phase run reads as a hang
    // otherwise); collected only for the failure path where it IS the diagnostic.
    const lines: string[] = [];
    const log = (line: string): void => {
      lines.push(line);
      process.stderr.write(`${line}\n`);
    };
    const { pushCustomTypes, runMigration } = await import("../../blux/emit/run-migration.js");
    try {
      const pushed = await pushCustomTypes(plan.customTypes);
      // Phase 1: assets only — populates the media library and returns the
      // cdn→Prismic url map (mirrors migrate-catalog's two-phase shape).
      const assetsPass = await runMigration({ ...plan, documents: [] }, log);
      // Every image slot's CDN url must resolve to a Prismic asset — surface any
      // that didn't rather than silently shipping a doc with a dead reference.
      const unresolved = assets.filter((a) => !assetsPass.assetUrlByCdn.has(a.url));
      if (unresolved.length) {
        return {
          output:
            `frozen migrate aborted: ${unresolved.length} image url(s) did not resolve to a ` +
            `Prismic asset (first: ${unresolved[0]!.url}).`,
          code: 1,
        };
      }
      // Non-image media (video/pdf) can't sit in an Image field — now that
      // phase 1 has resolved their Prismic urls, swap those slots off the image
      // assetRef and onto a `media_url` text field before posting the doc.
      for (const row of slotRows) {
        const cdn = mediaSlots.get(row.key as string);
        if (cdn) {
          delete row.image;
          row.media_url = assetsPass.assetUrlByCdn.get(cdn) ?? "";
        }
      }
      // Phase 2: the doc. Assets re-list into the reuse branch (uploaded in phase
      // 1), and resolveDocData rewrites each `assetRef` marker to `{id}` — the
      // uploaded Prismic asset, never the CDN url. Lands in an UNPUBLISHED
      // migration release (the runner never publishes).
      const docsPass = await runMigration(plan, log);
      if (docsPass.missingAssets.length) {
        return {
          output:
            `frozen migrate aborted: ${docsPass.missingAssets.length} asset ref(s) went ` +
            `unresolved in the doc (first: ${docsPass.missingAssets[0]}).`,
          code: 1,
        };
      }
      const docWord = docsPass.docsUpdated ? "updated" : "created";
      return {
        output:
          `frozen_page pushed: ${pushed.join(", ") || "none"}; ` +
          `assets ${assetsPass.assetsUploaded} uploaded/${assetsPass.assetsReused} reused; ` +
          `${imageSlots} image slot(s) rewritten to Prismic; ` +
          `doc ${manifest.uid} ${docWord} → ${process.env.PRISMIC_REPOSITORY_NAME} ` +
          `(publish the migration release in the dashboard)`,
        code: 0,
      };
    } catch (err) {
      return {
        output: `frozen migrate failed: ${(err as Error).message}\n${lines.join("\n")}`,
        code: 1,
      };
    }
  }

  return {
    output: `unknown blux action '${action}'. Use: emit, migrate, migrate-catalog, migrate-frozen, validate, grid, convert, catalog, freeze.`,
    code: 1,
  };
}
