#!/usr/bin/env node
/**
 * scripts/webflow-capture/capture.mjs — capture a live Webflow site, every page
 * and every file those pages load, before the site goes away (spec D11).
 *
 *   node scripts/webflow-capture/capture.mjs --ref https://www.example.com \
 *     --out captures/<slug> [--expect-pages N]
 *
 * Crawls same-origin links from `/`, then downloads every reference the pages
 * make (lib.mjs extractFromHtml), and every reference those files make in turn
 * (stylesheet url()s, a script's runtime loads, Lottie images), recursively.
 * Nothing is rewritten: the capture is the record of what the reference loads.
 *
 * Polite on purpose: plain unauthenticated GETs, one at a time, with a pause
 * between requests. It never writes to the site.
 *
 * Writes <out>/pages/, <out>/files/, <out>/manifest.json and <out>/CAPTURE.md,
 * then runs check.mjs over the result. Exit 0 only when every non-excluded
 * reference downloaded with a 200 and the check passes; 2 otherwise.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
// Importing a .ts file needs Node 22.18 or later (type stripping); .nvmrc pins 24.
import {
  redactSecrets,
  redactSecretsInBuffer,
  SECRET_PATTERNS,
} from "../../src/util/redact-secrets.ts";
import {
  exclusionFor,
  extractFromFile,
  extractFromHtml,
  extractPageLinks,
  paginationLinks,
  isTextFile,
  normalizePagePath,
  pageToLocal,
  pathConflict,
  sha256,
  urlToLocal,
} from "./lib.mjs";
import { checkCapture } from "./check.mjs";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
const PAGE_PAUSE_MS = 600;
const FILE_PAUSE_MS = 150;
const MAX_PAGES = 200;

const args = process.argv.slice(2);
const opt = (k) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const ref = opt("--ref")?.replace(/\/$/, "");
const out = opt("--out");
const expectPages = opt("--expect-pages") !== undefined ? Number(opt("--expect-pages")) : undefined;
if (!ref || !/^https?:\/\//.test(ref) || !out) {
  console.error("usage: capture.mjs --ref <origin> --out <dir> [--expect-pages N]");
  process.exit(2);
}
const origin = new URL(ref).origin;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url) {
  const headers = { "user-agent": UA, referer: `${origin}/` };
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(url, { headers, redirect: "follow" });
      const buf = Buffer.from(await res.arrayBuffer());
      if (res.status < 500 || i >= 2) return { status: res.status, finalUrl: res.url, buf };
    } catch (e) {
      if (i >= 2) return { status: 0, finalUrl: url, buf: Buffer.alloc(0), error: String(e) };
    }
    await sleep(1500 * (i + 1));
  }
}

rmSync(join(out, "pages"), { recursive: true, force: true });
rmSync(join(out, "files"), { recursive: true, force: true });
// pathConflict has already refused every clash it can see; anything the
// filesystem still refuses is returned as a failure to record, never thrown, so
// a run always ends with its manifest written.
// Third-party pages carry their own keys (an old site's Maps key, sometimes
// worse). A stored reference needs the page's shape, never a working key, so
// text is redacted before it is written or hashed (reddoor-workspace P1-148).
// Only counts by kind are recorded, never a value.
const redacted = {};
// A key written with numeric character entities (`key=AIza&#45;…`) matches no
// pattern in the raw bytes, but its reference decodes to the key: the asset is
// stored under the redacted name, and check.mjs would re-derive the unredacted
// one from the page (#2391). So each pattern is also matched on the decoded
// text, and only the raw span of a match is replaced.
const decodedWithSpans = (text) => {
  let decoded = "";
  const from = [];
  const to = [];
  const push = (ch, a, b) => {
    decoded += ch;
    from.push(a);
    to.push(b);
  };
  let last = 0;
  for (const m of text.matchAll(/&#(?:x([0-9a-f]+)|(\d+));/gi)) {
    const code = m[1] === undefined ? Number(m[2]) : parseInt(m[1], 16);
    if (code > 0x10ffff) continue;
    for (let k = last; k < m.index; k++) push(text[k], k, k + 1);
    const ch = String.fromCodePoint(code);
    for (let u = 0; u < ch.length; u++) push(ch[u], m.index, m.index + m[0].length);
    last = m.index + m[0].length;
  }
  for (let k = last; k < text.length; k++) push(text[k], k, k + 1);
  return { decoded, from, to };
};
const redactEntityEncoded = (buf) => {
  let text = buf.toString("latin1");
  const counts = {};
  if (!text.includes("&#")) return { buf, counts };
  for (const { kind, re } of SECRET_PATTERNS) {
    const { decoded, from, to } = decodedWithSpans(text);
    const spans = [...decoded.matchAll(re)].map((m) => [
      from[m.index],
      to[m.index + m[0].length - 1],
    ]);
    if (spans.length === 0) continue;
    for (const [a, b] of spans.reverse())
      text = `${text.slice(0, a)}REDACTED-${kind}${text.slice(b)}`;
    counts[kind] = spans.length;
  }
  return { buf: Buffer.from(text, "latin1"), counts };
};
const redact = (buf) => {
  const r = redactSecretsInBuffer(buf);
  const e = redactEntityEncoded(r.buf);
  for (const counts of [r.counts, e.counts])
    for (const [k, n] of Object.entries(counts)) redacted[k] = (redacted[k] ?? 0) + n;
  return e.buf;
};
// A URL is recorded, named and logged by its redacted form, and fetched by
// its real one: a key-gated asset (a Maps static image) needs the key to
// load, and the stored page that references it holds the redacted URL, which
// is what check.mjs re-derives the file name from.
const redactUrl = (s) => redactSecrets(String(s)).text;
const write = (rel, buf) => {
  const abs = join(out, rel);
  try {
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, buf);
    return null;
  } catch (e) {
    return String(e);
  }
};

// 1. Pages: breadth-first over same-origin links, serially.
const pages = [];
const refs = new Map();
const addRef = (url, from) => {
  const r = refs.get(url) ?? { from: [], kinds: new Set() };
  r.from.push(from.where);
  r.kinds.add(from.kind);
  refs.set(url, r);
};
const seen = new Set(["/"]);
const frontier = ["/"];
const pageFailures = [];
const pageClaimed = new Map();
let siteId = null;
while (frontier.length) {
  if (pages.length >= MAX_PAGES) {
    pageFailures.push(`stopped at ${MAX_PAGES} pages with ${frontier.length} unvisited`);
    break;
  }
  const path = frontier.shift();
  const url = origin + path;
  const r = await get(url);
  await sleep(PAGE_PAUSE_MS);
  const finalPath = r.finalUrl ? normalizePagePath(new URL(r.finalUrl).pathname) : path;
  if (r.status !== 200 || new URL(r.finalUrl).origin !== origin || finalPath !== path) {
    pageFailures.push(
      redactUrl(`${path}: ${r.status}${r.finalUrl !== url ? ` -> ${r.finalUrl}` : ""}`),
    );
    continue;
  }
  // References are read from the page as served, so assets are fetched by
  // their real URLs; only the redacted bytes are stored.
  const html = r.buf.toString("utf8");
  r.buf = redact(r.buf);
  const id = /data-wf-site="([^"]+)"/.exec(html)?.[1] ?? null;
  if (path === "/") siteId = id;
  const file = pageToLocal(path);
  const clash = pathConflict(pageClaimed, file, path);
  const writeError = clash ? null : write(file, r.buf);
  if (clash || writeError) {
    pageFailures.push(`${path}: ${clash ? `collides with ${clash} at ${file}` : writeError}`);
    continue;
  }
  pages.push({ path, file, status: r.status, bytes: r.buf.length, sha256: sha256(r.buf) });
  console.error(`page ${pages.length}: ${path} (${r.buf.length} bytes)`);
  for (const x of extractFromHtml(html, url)) addRef(x.url, { where: path, kind: x.kind });
  for (const link of paginationLinks(html, url))
    pageFailures.push(
      `${path} paginates (${link}): not supported, list pages beyond the first would be missing`,
    );
  for (const link of extractPageLinks(html, url)) {
    if (!seen.has(link)) {
      seen.add(link);
      frontier.push(link);
    }
  }
}

// 2. Files: every reference, and every reference those files make.
const files = [];
const excluded = [];
const failed = [];
const claimed = new Map();
const queue = [...refs.keys()];
const done = new Set();
while (queue.length) {
  const url = queue.shift();
  if (done.has(url)) continue;
  done.add(url);
  const meta = refs.get(url);
  const reason = exclusionFor(url);
  if (reason) {
    excluded.push({ url: redactUrl(url), reason, from: [...new Set(meta.from)].slice(0, 5) });
    continue;
  }
  const shown = redactUrl(url);
  const file = urlToLocal(shown);
  const had = claimed.has(file);
  const owner = pathConflict(claimed, file, shown);
  if (owner) {
    failed.push({ url: shown, status: "collision", note: `${file} clashes with ${owner}` });
    continue;
  }
  if (had) continue;
  const r = await get(url);
  await sleep(FILE_PAUSE_MS);
  if (r.status !== 200 || r.buf.length === 0) {
    failed.push({
      url: shown,
      status: r.status,
      note: r.error ? redactUrl(r.error) : `${r.buf.length} bytes`,
      from: meta.from.slice(0, 3),
    });
    continue;
  }
  // Every body is redacted, not only those isTextFile names: an extensionless
  // loader (/maps/api/js?…), an .svg, .html or .map is text too. latin1 keeps
  // the bytes around a match exact, so a binary with no match is untouched.
  const raw = r.buf;
  r.buf = redact(r.buf);
  const writeError = write(file, r.buf);
  if (writeError) {
    failed.push({ url: shown, status: "write", note: writeError, from: meta.from.slice(0, 3) });
    continue;
  }
  files.push({
    url: shown,
    file,
    status: r.status,
    bytes: r.buf.length,
    sha256: sha256(r.buf),
    kinds: [...meta.kinds].sort(),
    from: [...new Set(meta.from)].slice(0, 5),
  });
  if (files.length % 25 === 0) console.error(`files: ${files.length} (queue ${queue.length})`);
  if (isTextFile(url)) {
    for (const x of extractFromFile(url, raw.toString("utf8"))) {
      addRef(x.url, { where: file, kind: x.kind });
      if (!done.has(x.url)) queue.push(x.url);
    }
  }
}

pages.sort((a, b) => a.path.localeCompare(b.path));
files.sort((a, b) => a.file.localeCompare(b.file));
const capturedAt = new Date().toISOString();
writeFileSync(
  join(out, "manifest.json"),
  JSON.stringify(
    { ref: origin, siteId, capturedAt, pages, files, excluded, failed, pageFailures, redacted },
    null,
    2,
  ) + "\n",
);

// 3. Prove it offline, with the same check anyone can re-run later.
const check = checkCapture(out, { expectPages });

const extOf = (f) =>
  (
    /\.([a-z0-9]+)$/i.exec(f.file.replace(/\.q[0-9a-f]{8}(?=\.|$)/, ""))?.[1] ?? "(none)"
  ).toLowerCase();
const byExt = {};
for (const f of files) byExt[extOf(f)] = (byExt[extOf(f)] ?? 0) + 1;
const byHost = {};
for (const f of files) {
  const h = new URL(f.url).host;
  byHost[h] = (byHost[h] ?? 0) + 1;
}
const totalBytes = files.reduce((n, f) => n + f.bytes, 0) + pages.reduce((n, p) => n + p.bytes, 0);
const md = [
  `# Webflow capture: ${origin}`,
  "",
  `Captured ${capturedAt} by \`scripts/webflow-capture/capture.mjs\`. Webflow site id \`${siteId}\`.`,
  "",
  "Every page reachable by same-origin links from `/`, and every file those pages load, recursively",
  "(stylesheet `url()`s, runtime script loads, Lottie images), byte for byte and unrewritten, except",
  "that credential-shaped strings are replaced with `REDACTED-<kind>` (counts by kind in `manifest.redacted`).",
  "`manifest.json` maps each URL to its file with its sha256. Re-prove it offline with",
  "`node scripts/webflow-capture/check.mjs <this directory>`.",
  "",
  `**${pages.length} pages, ${files.length} files, ${(totalBytes / 1e6).toFixed(1)} MB. ${excluded.length} excluded, ${failed.length} failed to download. Check: ${check.ok ? "PASS" : "FAIL"} (${check.present} present, ${check.failures.length} failures).**`,
  "",
  "## Pages",
  "",
  "| path | bytes |",
  "| --- | --- |",
  ...pages.map((p) => `| \`${p.path}\` | ${p.bytes} |`),
  "",
  "## Files by type",
  "",
  "| type | files |",
  "| --- | --- |",
  ...Object.entries(byExt)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `| ${k} | ${v} |`),
  "",
  "## Files by host",
  "",
  "| host | files |",
  "| --- | --- |",
  ...Object.entries(byHost)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `| ${k} | ${v} |`),
  "",
  "## Excluded (not vendored, on purpose)",
  "",
  ...(excluded.length
    ? excluded.map((e) => `- \`${e.url}\` (from ${e.from.join(", ")}): ${e.reason}.`)
    : ["None."]),
  "",
  "## Failed",
  "",
  ...(failed.length || pageFailures.length || check.failures.length
    ? [
        ...pageFailures.map((f) => `- page ${f}`),
        ...failed.map((f) => `- \`${f.url}\`: ${f.status} ${f.note}`),
        ...check.failures.map((f) => `- check: ${f}`),
      ]
    : ["None."]),
  "",
].join("\n");
writeFileSync(join(out, "CAPTURE.md"), md);

for (const f of pageFailures) console.error(`FAIL page ${f}`);
for (const f of failed) console.error(`FAIL ${f.status} ${f.url} ${f.note}`);
for (const f of check.failures) console.error(`FAIL check: ${f}`);
console.error(
  `${origin}: ${pages.length} pages, ${files.length} files, ${excluded.length} excluded, ${failed.length} failed, check ${check.ok ? "PASS" : "FAIL"}`,
);
process.exitCode = failed.length === 0 && pageFailures.length === 0 && check.ok ? 0 : 2; // not process.exit(): see check.mjs
