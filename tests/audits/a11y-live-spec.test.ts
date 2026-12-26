import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type Server } from "node:net";
import { chromium, type Browser } from "@playwright/test";
/** Ports the next `findFreePort` calls hand out before the real allocator
 *  resumes. Empty everywhere but the P1-27 suite at the bottom. */
const portPicks = vi.hoisted(() => [] as number[]);

vi.mock("../../src/util/free-port.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/util/free-port.js")>();
  return {
    ...actual,
    findFreePort: async () => portPicks.shift() ?? actual.findFreePort(),
  };
});

import { a11yAudit } from "../../src/audits/a11y.js";
import { freezeMotion } from "../../src/audits/util/freeze-motion.js";
import {
  hideTextPaint,
  forceTextPaint,
  ownTextRegions,
  restoreTextPaint,
} from "../../src/audits/util/contrast-equal.js";
import { defaultSpawn, type SpawnFn } from "../../src/audits/util/spawn.js";
import type { AuditResult } from "../../src/types.js";
import { analyticsCounter, TAGGED_PAGE } from "../_helpers/analytics-counter.js";

/**
 * THE GENERATED SPEC, RUN FOR REAL.
 *
 * Every test in a11y.test.ts reads the spec the audit writes as a string, or
 * fakes the artifact it produces. None of them can see what the spec does in a
 * browser, and the two defects this file exists for were both invisible to a
 * string:
 *
 *   - #100: the spec never scrolled, so a `use:animateIn`-style reveal below
 *     the fold was still at `opacity: 0` when axe ran. axe does not measure
 *     contrast through that, so the text fell out of the result. The gate
 *     stayed green and measured less.
 *   - #52: axe's CSSOM preload re-fetches every cross-origin stylesheet with an
 *     XHR, and a site whose CSP allows that origin in `style-src` but not in
 *     `connect-src` (Google Fonts, on roalson-interests) got a real
 *     `connect-src` report posted on every audit.
 *
 * So this builds a throwaway site whose `vite:dev` is a small Node server,
 * serves a page carrying both conditions, and runs the audit with its real
 * spawn. The one substitution is `npx --yes playwright` → this repo's own
 * Playwright CLI: npx would resolve from the throwaway site, and the spec and
 * config it writes import `@playwright/test` and `@axe-core/playwright` from
 * the site's `node_modules`, which is a symlink to this repo's.
 */

const REPO_NODE_MODULES = fileURLToPath(new URL("../../node_modules", import.meta.url));
const PLAYWRIGHT_CLI = createRequire(import.meta.url).resolve("@playwright/test/cli");

/** livePlaywright with a tighter spawn budget than the audit's 5 minutes, for a
 *  site whose failure mode is a hang: it must fail in seconds, not minutes. */
const livePlaywrightWithin =
  (timeoutMs: number): SpawnFn =>
  (cmd, args, opts) =>
    livePlaywright(cmd, args, { ...opts, timeoutMs });

const livePlaywright: SpawnFn = (cmd, args, opts) => {
  // Refuse anything but the one command this substitutes for, so a change to
  // how the audit launches Playwright fails here by name instead of running
  // something else.
  if (cmd !== "npx" || args[0] !== "--yes" || args[1] !== "playwright") {
    throw new Error(`unexpected spawn: ${cmd} ${args.join(" ")}`);
  }
  // --retries=0: this spec is MEANT to find violations, so its closing
  // expect() fails, and under CI the generated config retries twice.
  return defaultSpawn(
    process.execPath,
    [PLAYWRIGHT_CLI, ...args.slice(2), "--retries=0", "--workers=1"],
    opts,
  );
};

function plainPage(title: string, script = ""): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><main><h1>${title}</h1></main>${script ? `<script>${script}</script>` : ""}</body></html>`;
}

/**
 * Two routes that sit next to each other in the audit, for the error labels:
 *
 *   - `/dev/animate-in` throws 3 s after load. Its own iteration takes well
 *     under a second, so without a step between routes the error fires while
 *     the NEXT route is loading, and is charged to it.
 *   - `/late-b`, which comes next, is held 4 s by the server — the window in
 *     which that late error would land — and throws on load itself. Its own
 *     error is thrown outside the reveal pass, so it must carry no label.
 */
const LATE_THROW_PAGE = plainPage(
  "Animate-in",
  `setTimeout(() => { throw new Error("fixture: thrown 3 s after load, by the previous route"); }, 3000);`,
);
const THROWS_ON_LOAD_PAGE = plainPage(
  "Throws on load",
  `throw new Error("fixture: thrown on load");`,
);

/**
 * The page under audit, served by `serverSource` below from two origins: the page on
 * the port Playwright hands `vite:dev`, and a second one (`CROSS_ORIGIN`)
 * standing in for fonts.googleapis.com.
 *
 * The page's CSP has roalson-interests' shape: the stylesheet origin is in
 * `style-src` and absent from `connect-src`. `img-src 'self'` also blocks the
 * canary image, whose report proves the report channel is live — without it,
 * "no connect-src report" could mean reports never arrive at all.
 *
 * The two reveals sit at positions in `vh`, so they hold at any viewport:
 *
 *   - `#below-fold` at 130vh, revealed on first intersection (threshold 0) —
 *     the #100 case exactly.
 *   - `#gap-band`, 10vh tall at 180vh, observed with a -25% bottom margin. A
 *     whole-viewport step stops at 100vh and 200vh, whose observed bands are
 *     100–175vh and 200–275vh, so it never reveals; a half step at 150vh
 *     observes 150–225vh and does.
 *
 * Both reveals hold `#aaa` text on white (2.32:1), so a `color-contrast`
 * violation naming them exists only if axe measured them revealed.
 *
 * Three more are about the settle. Each ENDS failing contrast, so a hit is
 * positive evidence that the pass waited:
 *
 *   - `#waapi` at 250vh animates its text's colour #111 → #aaa over 2 s on the
 *     Web Animations API, `fill: forwards`. Measured early, it passes.
 *   - `#top-fade`, near the top, starts the same kind of animation when the
 *     page comes BACK to the top after being scrolled — so only a settle that
 *     runs after the return waits for it.
 *   - `#spinner` runs an infinite animation. It must not be waited on: the
 *     pass must still report `unsettled: 0` here.
 *
 * (The delayed two-stage intro lives alone on `/delayed`; see DELAYED_PAGE.)
 *
 * And two about the pass itself:
 *
 *   - `#bar-text` is fixed to the viewport and legible (#111) only while the
 *     page is scrolled; at the top it is #aaa. So it fails contrast only if axe
 *     runs back at the top.
 *   - `#grow`, a marker at 390vh, lengthens the page from 400vh to 600vh the
 *     first time it is seen, and shows `#grown` at 560vh, itself a reveal. A
 *     pass that read the height once would stop near 400vh and never see it.
 *
 * `#throws` at 150vh throws from its IntersectionObserver callback, so the
 * error happens only because the pass scrolled to it, and must be labelled so.
 *
 * (The frame fixtures live on `/frames`; see FRAMES_PAGE.)
 *
 * `#outside-landmarks` fails axe's `region` rule, which is tagged
 * `best-practice` only. The gate asks for WCAG tags, so it must never appear;
 * if it does, the tag filter was lost. `AxeBuilder.options()` REPLACES the
 * options object `withTags()` writes into, so the wrong call order drops the
 * filter silently and axe runs every rule it has.
 */
const FIXTURE_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Reveal fixture</title>
<link rel="stylesheet" href="CROSS_ORIGIN/fonts.css">
<style>
  html { scroll-behavior: smooth; }
  body { margin: 0; background: #fff; color: #111; font: 16px/1.5 sans-serif; }
  main { position: relative; height: 400vh; }
  .reveal { position: absolute; left: 0; right: 0; margin: 0; }
  .faint { color: #aaa; margin: 0; }
  #below-fold { top: 130vh; }
  #gap-band { top: 180vh; height: 10vh; }
  #throws { top: 150vh; height: 1px; }
  #waapi { top: 250vh; }
  #spinner { width: 8px; height: 8px; }
  #grow { top: 390vh; height: 1px; }
  #grown { top: 560vh; }
  #bar { position: fixed; right: 0; bottom: 0; background: #fff; padding: 4px; }
  #bar-text { color: #aaa; margin: 0; }
  #bar.scrolled #bar-text { color: #111; }
</style>
</head>
<body>
<main>
  <h1>Reveal fixture</h1>
  <img src="CROSS_ORIGIN/canary.png" alt="">
  <p id="top-fade">Greys out when the page comes back to the top</p>
  <div id="spinner" aria-hidden="true"></div>
  <div class="reveal" id="below-fold"><p class="faint" id="below-fold-text">Revealed once scrolled to</p></div>
  <div class="reveal" id="gap-band"><p class="faint" id="gap-band-text">Revealed in the top three quarters of the viewport</p></div>
  <div class="reveal" id="throws"></div>
  <div class="reveal" id="waapi"><p id="waapi-text">Fades to a failing grey over two seconds</p></div>
  <div class="reveal" id="grow"></div>
  <div class="reveal" id="grown" hidden><p class="faint" id="grown-text">Only exists once the page has grown</p></div>
  <div id="bar"><p id="bar-text">Legible only while scrolled</p></div>
</main>
<div id="outside-landmarks">Outside every landmark</div>
<script>
  for (const [id, rootMargin] of [["below-fold", "0px"], ["gap-band", "0px 0px -25% 0px"]]) {
    const el = document.getElementById(id);
    el.style.opacity = "0";
    el.style.transition = "opacity 2400ms";
    new IntersectionObserver((entries, observer) => {
      if (entries[0].isIntersecting) {
        el.style.opacity = "1";
        observer.disconnect();
      }
    }, { threshold: 0, rootMargin }).observe(el);
  }
  const toGrey = [{ color: "#111" }, { color: "#aaa" }];
  const onFirstSight = (id, reveal) => {
    const el = document.getElementById(id);
    el.style.opacity = "0";
    new IntersectionObserver((entries, observer) => {
      if (entries[0].isIntersecting) {
        observer.disconnect();
        el.style.opacity = "1";
        reveal(el);
      }
    }, { threshold: 0 }).observe(el);
  };
  onFirstSight("waapi", () => {
    document.getElementById("waapi-text").animate(toGrey, { duration: 2000, fill: "forwards" });
  });
  onFirstSight("grow", () => {
    document.querySelector("main").style.height = "600vh";
    document.getElementById("grown").hidden = false;
  });
  onFirstSight("grown", () => {});
  onFirstSight("throws", () => {
    throw new Error("fixture: a reveal callback threw");
  });
  addEventListener("scroll", () => {
    document.getElementById("bar").classList.toggle("scrolled", scrollY > 0);
  });
  let scrolledAway = false;
  addEventListener("scroll", () => {
    if (scrollY > 0) {
      scrolledAway = true;
    } else if (scrolledAway) {
      scrolledAway = false;
      document.getElementById("top-fade").animate(toGrey, { duration: 1500, fill: "forwards" });
    }
  });
  document.getElementById("spinner").animate(
    [{ transform: "rotate(0deg)" }, { transform: "rotate(360deg)" }],
    { duration: 1000, iterations: Infinity },
  );
</script>
</body>
</html>`;

/** A third party's document: `<title>`, one body, nothing else. */
function thirdPartyPage(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><main>${body}</main></body></html>`;
}

/**
 * A colour axe cannot parse, for #888's fixtures. Until axe-core 4.14 that
 * was any colour with a `none` component (Tailwind 4.3's none-hued palette,
 * `oklch(0.205 0 none)`), and fleet sites on axe-core <= 4.13 still meet it
 * in that form. axe-core 4.14.0 parses `none` (dequelabs/axe-core#5422), and
 * axe 4.14 parsed all 23 colour forms a probe rendered in Chromium 156, so no
 * real CSS we have found makes axe's colour parser fail any more (a probe, not
 * a proof that none exists; #1517). The fixtures therefore keep the CSS a
 * site writes and, like FAKE_BLEND, have getComputedStyle hand axe a colour
 * it cannot parse for each element marked `data-fake-bg` (background-color)
 * or `data-fake-fg` (color and -webkit-text-fill-color, which axe reads
 * first). `color(--brand ...)` is a CSS Color 5 custom colour space that
 * Chromium does not render and that axe 4.13 and 4.14 both reject with
 * "Unable to parse color", so axe's own colorParse and thrown-rule paths
 * still run unmodified. Pseudo-elements are left alone: theirs is their own
 * colour, not the element's.
 */
const UNPARSEABLE_BG = "color(--brand 0.205 0 0)";
const UNPARSEABLE_FG = "color(--brand 0.4 0 0)";
/** UNPARSEABLE_BG with a `none` component, which axe 4.14 still rejects. The
 *  audit picks its remedy from the colour string axe reports, so this reaches
 *  the same `none` branch a site on axe <= 4.13 reaches for
 *  `oklch(0.205 0 none)` (#1515). The remedy names the function it was given,
 *  so this run sees "the color() token"; the "oklch() token" wording a fleet
 *  site gets is pinned by the unit cases in `tests/audits/a11y.test.ts`. */
const UNPARSEABLE_NONE_BG = "color(--brand 0.205 0 none)";
const FAKE_COLOUR = `<script>{ const gcs = window.getComputedStyle; const attr = { "background-color": "data-fake-bg", backgroundColor: "data-fake-bg", color: "data-fake-fg", "-webkit-text-fill-color": "data-fake-fg", webkitTextFillColor: "data-fake-fg" }; window.getComputedStyle = function (el, pseudo) { const s = gcs.call(window, el, pseudo); if (pseudo || !(el instanceof Element) || !(el.hasAttribute("data-fake-bg") || el.hasAttribute("data-fake-fg"))) return s; const fake = (p) => (typeof p === "string" && attr[p] && el.hasAttribute(attr[p]) ? el.getAttribute(attr[p]) : null); return new Proxy(s, { get(t, k) { if (k === "getPropertyValue") return (p) => fake(p) ?? t.getPropertyValue(p); const f = fake(k); if (f !== null) return f; const v = Reflect.get(t, k, t); return typeof v === "function" ? v.bind(t) : v; } }); }; }</script>`;

/** Documents the second origin serves, by path. */
const CROSS_PAGES: Record<string, string> = {
  // One image-alt failure, which is the third party's, not the site's.
  "/frame.html": thirdPartyPage("Embed", `<img src="/tile.png">`),
  // Something focusable, inside a frame the site gave tabindex="-1".
  "/player.html": thirdPartyPage("Player", `<button type="button">Play</button>`),
  // Text on a colour axe cannot parse (#888), inside a third party's document:
  // not the site's to fix, so it must be counted, not failed.
  "/unparseable.html": thirdPartyPage(
    "Widget",
    `${FAKE_COLOUR}<p data-fake-bg="${UNPARSEABLE_BG}" style="background-color: oklch(0.205 0 none); color: #3a3a3a">A sentence long enough that axe will actually judge its contrast.</p>`,
  ),
  // A third party's document on which axe's color-contrast rule THROWS (#888's
  // whole-page shape, inside the embed): a white button in a band of a colour
  // axe cannot parse. The crash is the third party's, so it is counted, and
  // it must not cost the site the contrast results axe produced for it.
  "/crash.html": thirdPartyPage(
    "Booking widget",
    `${FAKE_COLOUR}<section data-fake-bg="${UNPARSEABLE_BG}" style="position: relative; isolation: isolate; padding: 16px; background-color: oklch(0.205 0 none); color: #fff"><p>Widget copy long enough that axe will actually judge its contrast.</p><a href="#book" style="display: inline-block; padding: 8px; background: #fff; color: #000">Book</a></section>`,
  ),
  // Text over a plus-lighter grain inside a third party's document: axe's
  // blend crash there is the third party's, counted and never re-run around.
  "/grain.html": thirdPartyPage(
    "Grain widget",
    `<section style="position: relative; background: #172303; color: #fff; padding: 16px"><div style="pointer-events: none; position: absolute; inset: 0; opacity: 0.2; mix-blend-mode: plus-lighter; background: #888"></div><p style="position: relative">Widget copy long enough that axe will actually judge its contrast.</p></section>`,
  ),
  // A third party's script that throws as soon as it loads.
  "/throws.html": thirdPartyPage(
    "Widget",
    `<p>Widget</p><script>throw new Error("fixture: a third-party embed threw");</script>`,
  ),
  // A library the SITE loads into its own document, from another origin (the
  // shape of Vimeo's player.js, Turnstile's api.js, Google Maps). It throws,
  // and rejects, when the site calls it badly.
  "/lib.js": `window.fixtureLib = {
    render(el) { if (!el) throw new Error("fixture: lib.render was given no element"); },
    load() { return Promise.reject(new Error("fixture: lib.load rejected")); },
  };`,
};

/**
 * A site crashing inside a library it loaded from another origin. Both errors'
 * stacks START on the library's origin, and both are the site's crash: the
 * site called the library with nothing to render into. They must stay
 * `client-error`s and fail. The page also frames a document from the SAME
 * origin as the library — Vimeo serves both `player.js` and its player iframe
 * from player.vimeo.com — so "the stack's origin matches a cross-origin frame
 * on the page" is on offer here, and must not be taken as evidence.
 */
const LIB_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Library</title>
<script src="CROSS_ORIGIN/lib.js"></script></head>
<body><main><h1>Library</h1>
<iframe title="Player" src="CROSS_ORIGIN/player.html"></iframe></main>
<script>
  fixtureLib.load();
  fixtureLib.render(null);
</script>
</body>
</html>`;

/**
 * The library's REJECTION alone, beside the same Vimeo-shaped frame. A
 * rejection in a cross-origin script is hidden from the page completely — no
 * `unhandledrejection` fires, so no log entry exists — which means nothing
 * short-circuits this route: only the rule that an error needs a matching
 * entry in a cross-origin frame's own log keeps it the site's. A fallback that
 * moved an error because its stack starts on the embed's origin would move it.
 */
const LIB_REJECT_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Library rejection</title>
<script src="CROSS_ORIGIN/lib.js"></script></head>
<body><main><h1>Library rejection</h1>
<iframe title="Player" src="CROSS_ORIGIN/player.html"></iframe></main>
<script>
  fixtureLib.load();
</script>
</body>
</html>`;

/**
 * Every shape of frame the node filter has to decide, on one page:
 *
 *   - `#xo-tab`: eager, cross-origin, `tabindex="-1"`, with a button inside —
 *     the site's own defect, `frame-focusable-content` (serious, WCAG 2.1.1),
 *     which axe sees only from inside the frame. Must be KEPT.
 *   - `#so-frame`: the site's own same-origin page, with an unnamed button
 *     (`button-name`). Must be KEPT. It also throws on load: an error in the
 *     site's own child frame is the site's, and must fail.
 *   - `#facade`: a lazy-video facade — `src` on the third party, but a
 *     `srcdoc` of the site's markup, which is what actually loads. Its `<img>`
 *     has no `alt`. Must be KEPT. It throws too, and that is the site's error.
 *   - `#redir`: a same-origin `src` that 302s to the third party. DROPPED.
 *   - `#wrap`: a same-origin wrapper page holding a third-party frame. The
 *     inner frame's `image-alt` is DROPPED.
 *   - a third-party frame inside `#host`'s shadow root. DROPPED.
 *   - `#xo-frame`: lazy, title-less, third-party, at 1000vh — beyond the
 *     lazy-frame load distance, so only the reveal pass loads it. Its
 *     `image-alt` is DROPPED; the `<iframe>` element's own missing title is
 *     the site's and is KEPT (`frame-title`).
 *
 * The four drops are counted, and that count is also the proof that axe
 * reached each third-party document at all.
 */
const FRAMES_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Frames</title>
<style>
  body { margin: 0; background: #fff; color: #111; font: 16px/1.5 sans-serif; }
  main { position: relative; height: 1100vh; }
  iframe { width: 300px; height: 150px; border: 0; }
  #xo-frame { position: absolute; top: 1000vh; left: 0; }
</style></head>
<body><main><h1>Frames</h1>
<iframe id="xo-tab" tabindex="-1" title="Player" src="CROSS_ORIGIN/player.html"></iframe>
<iframe id="so-frame" title="Own page" src="/own-frame"></iframe>
<iframe id="facade" title="Video" src="CROSS_ORIGIN/frame.html" srcdoc="<img src='/thumb.png'><script>throw new Error('fixture: the srcdoc facade threw')</script>"></iframe>
<iframe id="redir" title="Redirected embed" src="/go-embed"></iframe>
<iframe id="wrap" title="Wrapper" src="/wrapper"></iframe>
<div id="host"></div>
<iframe id="xo-frame" loading="lazy" src="CROSS_ORIGIN/frame.html"></iframe>
</main>
<script>
  document.getElementById("host").attachShadow({ mode: "open" }).innerHTML =
    '<iframe id="shadow-frame" title="Shadowed embed" src="CROSS_ORIGIN/frame.html"></iframe>';
</script>
</body>
</html>`;

/** The site's own page, framed by `#so-frame`: one unnamed button, and a throw. */
const OWN_FRAME_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Own</title></head><body><main><button type="button"></button></main><script>throw new Error("fixture: the site's own frame threw");</script></body></html>`;

/** The site's own wrapper page, framing a third party's document. */
const WRAPPER_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Wrapper</title></head><body><main><iframe title="Inner embed" src="CROSS_ORIGIN/frame.html"></iframe></main></body></html>`;

/**
 * A page whose only content below the fold is a lazy third-party embed, at
 * 1000vh — 7200px in the audit's 720px viewport, beyond Chromium's lazy-frame
 * load distance, so it does not load until the reveal pass scrolls to it. Its
 * script throws on load. On main that embed never loaded under the gate; here
 * it does, and its error must be named, not failed on the site.
 */
const THIRD_PARTY_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Embed below the fold</title>
<style>
  body { margin: 0; background: #fff; color: #111; font: 16px/1.5 sans-serif; }
  main { position: relative; height: 1100vh; }
  #widget { position: absolute; top: 1000vh; left: 0; width: 300px; height: 150px; border: 0; }
</style></head>
<body><main><h1>Embed below the fold</h1>
<iframe id="widget" loading="lazy" title="Booking widget" src="CROSS_ORIGIN/throws.html"></iframe>
</main></body>
</html>`;

/**
 * A delayed Svelte 5 intro's shape, ALONE on its page: `#delayed` runs a
 * placeholder animation first, and only its `onfinish` starts the real one
 * (text #111 → #aaa over 3 s). Alone, the placeholder is the last animation to
 * finish in the settle's first wait — and `onfinish` is dispatched at the next
 * rendering update, AFTER the `finished` promise the wait resolved on. So the
 * settle sees the real animation only if it yields past the current rendering
 * update before looking again. (On the main page other, longer animations used
 * to hide that.)
 */
const DELAYED_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Delayed intro</title>
<style>
  body { margin: 0; background: #fff; color: #111; font: 16px/1.5 sans-serif; }
  main { position: relative; height: 200vh; }
  #delayed { position: absolute; top: 150vh; left: 0; right: 0; }
</style></head>
<body><main><h1>Delayed intro</h1>
<div id="delayed"><p id="delayed-text">Starts fading only after a placeholder animation</p></div>
</main>
<script>
  const el = document.getElementById("delayed");
  el.style.opacity = "0";
  new IntersectionObserver((entries, observer) => {
    if (!entries[0].isIntersecting) return;
    observer.disconnect();
    el.style.opacity = "1";
    const placeholder = el.animate([], { duration: 600 });
    placeholder.onfinish = () => {
      document
        .getElementById("delayed-text")
        .animate([{ color: "#111" }, { color: "#aaa" }], { duration: 3000, fill: "forwards" });
    };
  }, { threshold: 0 }).observe(el);
</script>
</body>
</html>`;

/**
 * A page whose pass cannot finish cleanly, for the warn: an 8 s finite
 * animation outlives the 5 s settle budget (`unsettled: 1`), and a scroll
 * listener pushes the page to scrollY 100 as soon as it comes back to the top
 * (`finalScrollY: 100`). Nothing on it fails axe, so the run must WARN.
 * `capped` is not reached here — it needs 400 steps, a page ~200 screens tall
 * — and is held by the unit tests only.
 */
const UNSETTLED_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Unsettled</title>
<style>
  body { margin: 0; background: #fff; color: #111; font: 16px/1.5 sans-serif; }
  main { height: 300vh; }
  #slow { width: 10px; height: 10px; }
</style></head>
<body><main><h1>Unsettled</h1><div id="slow" aria-hidden="true"></div></main>
<script>
  document.getElementById("slow").animate(
    [{ transform: "translateX(0)" }, { transform: "translateX(10px)" }],
    { duration: 8000 },
  );
  let away = false;
  addEventListener("scroll", () => {
    if (scrollY > 0) {
      away = true;
    } else if (away) {
      away = false;
      scrollTo({ top: 100, behavior: "instant" });
    }
  });
</script>
</body>
</html>`;

/** How one throwaway site is served. */
type SiteConfig = {
  /** HTML by path, served with the CSP below. `CROSS_ORIGIN` is replaced. One that is
   *  "DROPPED" closes the connection with no answer. */
  pages: Record<string, string>;
  /** Added to the audit through package.json#reddoor.a11yRoutes. */
  a11yRoutes?: string[];
  /** Milliseconds to hold a path's response. */
  delaysMs?: Record<string, number>;
  /** 302 targets by path. `CROSS_ORIGIN` is replaced. */
  redirects?: Record<string, string>;
  /** The CSP's style-src sources. Default: 'self', 'unsafe-inline' and the cross origin. */
  styleSrc?: string;
  /** Serve no CSP: the default one stops a Google tag before it sends. */
  noCsp?: boolean;
  /** Stands in for a `/dev` guard from before #948: its build never carries the
   *  fixtures, whatever the environment says. */
  guardIgnoresFlag?: boolean;
  /** Extra `package.json#reddoor` keys. */
  reddoor?: Record<string, unknown>;
};

/**
 * `npm run build` for the throwaway site (#948). It records what a SvelteKit
 * build bakes in: whether the `/dev` guard let the fixtures through, which is
 * whether `VITE_REDDOOR_GATE_FIXTURES` was "1" in the build's environment.
 */
const buildSource = (config: SiteConfig): string => `
import { writeFileSync } from "node:fs";
const fixtures = ${config.guardIgnoresFlag ? "false" : 'process.env.VITE_REDDOOR_GATE_FIXTURES === "1"'};
writeFileSync("build-stamp.json", JSON.stringify({ fixtures }));
`;

const serverSource = (config: SiteConfig): string => `
import { createServer } from "node:http";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
const mode = process.argv[process.argv.indexOf("--mode") + 1];
const log = (file, entry) => appendFileSync(file, JSON.stringify(entry) + "\\n");

// vite preview serves only what the last build wrote, and refuses to start
// without one ("did you run \`build\` first?").
let stamp = null;
if (mode === "preview") {
  if (!existsSync("build-stamp.json")) {
    console.error("Server files not found, did you run build first?");
    process.exit(1);
  }
  stamp = JSON.parse(readFileSync("build-stamp.json", "utf-8"));
}

const cross = createServer((req, res) => {
  log("cross-origin.jsonl", { url: req.url, mode: req.headers["sec-fetch-mode"] ?? null });
  const crossPages = ${JSON.stringify(CROSS_PAGES)};
  const crossPath = (req.url ?? "/").split("?")[0];
  const doc = crossPages[crossPath];
  if (doc !== undefined) {
    const type = crossPath.endsWith(".js") ? "text/javascript" : "text/html; charset=utf-8";
    res.writeHead(200, { "content-type": type });
    res.end(doc);
    return;
  }
  res.writeHead(200, { "content-type": "text/css", "cache-control": "no-store" });
  res.end("body { font-family: Georgia, serif; }");
});
await new Promise((resolve) => cross.listen(0, "127.0.0.1", resolve));
const crossOrigin = "http://127.0.0.1:" + cross.address().port;

const csp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' " + crossOrigin,
  "style-src " + (${JSON.stringify(config.styleSrc ?? null)} ?? "'self' 'unsafe-inline' " + crossOrigin),
  "img-src 'self'",
  "frame-src 'self' " + crossOrigin,
  "connect-src 'self'",
  "report-uri /csp-report",
].join("; ");

const pages = Object.fromEntries(
  Object.entries(${JSON.stringify(config.pages)}).map(([path, html]) => [
    path,
    html.replaceAll("CROSS_ORIGIN", crossOrigin),
  ]),
);
const delaysMs = ${JSON.stringify(config.delaysMs ?? {})};
const redirects = ${JSON.stringify(config.redirects ?? {})};

createServer((req, res) => {
  if (req.method === "POST" && req.url === "/csp-report") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try {
        const report = JSON.parse(body)["csp-report"] ?? {};
        log("csp-reports.jsonl", {
          directive: report["violated-directive"] ?? report["effective-directive"] ?? null,
          blocked: report["blocked-uri"] ?? null,
        });
      } catch {
        log("csp-reports.jsonl", { unparsed: body.slice(0, 200) });
      }
      res.writeHead(204);
      res.end();
    });
    return;
  }
  const path = (req.url ?? "/").split("?")[0];
  log("served.jsonl", { mode, path, browser: /Chrome/.test(req.headers["user-agent"] ?? "") });
  if (mode === "preview" && path === "/_app/version.json") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
    return;
  }
  if (mode === "preview" && path.startsWith("/dev/") && !stamp.fixtures) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
    return;
  }
  if (redirects[path] !== undefined) {
    res.writeHead(302, { location: redirects[path].replaceAll("CROSS_ORIGIN", crossOrigin) });
    res.end();
    return;
  }
  const html = pages[path];
  if (html === "DROPPED") {
    req.socket.destroy();
    return;
  }
  if (html === undefined) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
    return;
  }
  setTimeout(() => {
    // A page ending .svg is an image the site serves itself, which img-src
    // 'self' lets load (#2322's hero photo).
    const type = path.endsWith(".svg")
      ? "image/svg+xml"
      : path.endsWith(".js")
        ? "text/javascript"
        : "text/html; charset=utf-8";
    res.writeHead(200, { "content-type": type${config.noCsp ? "" : ', "content-security-policy": csp'} });
    res.end(html);
  }, delaysMs[path] ?? 0);
}).listen(port);
`;

async function makeFixtureSite(config: SiteConfig): Promise<string> {
  const site = await mkdtemp(join(tmpdir(), "reddoor-a11y-live-"));
  await writeFile(
    join(site, "package.json"),
    JSON.stringify({
      name: "a11y-live-fixture",
      private: true,
      type: "module",
      scripts: {
        "vite:dev": "node server.mjs --mode dev",
        build: "node build.mjs",
        preview: "node server.mjs --mode preview",
      },
      ...(config.a11yRoutes || config.reddoor
        ? {
            reddoor: {
              ...(config.a11yRoutes ? { a11yRoutes: config.a11yRoutes } : {}),
              ...config.reddoor,
            },
          }
        : {}),
    }),
  );
  await writeFile(join(site, "server.mjs"), serverSource(config));
  await writeFile(join(site, "build.mjs"), buildSource(config));
  // Both built-in fixtures exist in this tree, so neither can be skipped as
  // absent (#900) — a skip here would pass every assertion below vacuously.
  await mkdir(join(site, "src", "routes", "dev", "a11y-fixtures"), { recursive: true });
  await mkdir(join(site, "src", "routes", "dev", "animate-in"), { recursive: true });
  await symlink(REPO_NODE_MODULES, join(site, "node_modules"), "dir");
  return site;
}

type Violation = {
  id: string;
  route: string;
  help?: string;
  nodes?: Array<{ target?: string[] }>;
};

/**
 * Pages whose frames include one that never loads, next to errors that must be
 * settled — the shape of beachfront-dentistry's footer, a lazy Google Maps
 * iframe on every route. Playwright lists an unloaded lazy frame with url ""
 * and no execution context, and an unbounded read of it waited forever:
 *
 *   - `/` is the hydration smoke's page. The smoke runs no reveal pass, so a
 *     lazy iframe at 1000vh never loads. It throws on load (the site's), and
 *     an eager embed on it throws too (the third party's).
 *   - `/hidden-lazy` is an axe route with the same pair of errors and a
 *     `hidden` lazy iframe, which stays unloaded even after the pass.
 */
const crashingPageWithUnloadedFrame = (title: string, message: string, lazyFrame: string) =>
  `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${title}</title>
<style>main { position: relative; height: 1100vh; } #far { position: absolute; top: 1000vh; }</style></head>
<body><main><h1>${title}</h1>
<iframe title="Widget" src="CROSS_ORIGIN/throws.html"></iframe>
${lazyFrame}
</main>
<script>throw new Error(${JSON.stringify(message)});</script>
</body>
</html>`;

const SITE_H: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": plainPage("Fixtures"),
    "/dev/animate-in": plainPage("Animate-in"),
    "/": crashingPageWithUnloadedFrame(
      "Home",
      "fixture: the homepage crashed on hydrate",
      `<iframe id="far" loading="lazy" title="Map" src="CROSS_ORIGIN/frame.html"></iframe>`,
    ),
    "/hidden-lazy": crashingPageWithUnloadedFrame(
      "Hidden lazy frame",
      "fixture: a page with a hidden lazy frame crashed",
      `<iframe hidden loading="lazy" title="Map" src="CROSS_ORIGIN/frame.html"></iframe>`,
    ),
  },
  a11yRoutes: ["/hidden-lazy"],
};

/**
 * #888, run for real: text on a colour axe cannot parse. Chrome resolves
 * `oklch(0.205 0 none)` and paints it; axe-core 4.13 cannot parse it, and
 * leaves each such node `incomplete` with `messageKey: "colorParse"` while the
 * rule runs on everywhere else. axe-core 4.14 parses it, so FAKE_COLOUR hands
 * axe UNPARSEABLE_BG and UNPARSEABLE_FG for the marked nodes instead. Every
 * sentence is long enough to be judged (a one-character node comes back
 * `shortTextContent` instead).
 *
 *   - `#band-text`: #3a3a3a on that colour, 1.57:1 once measured — a real
 *     failure that axe never measures. It must be reported as unmeasured.
 *   - `#fg-text`: text COLOURED with a none-hued token (`text-neutral-*`) on
 *     white. axe cannot parse the foreground either: unmeasured.
 *   - `#hued-text`: the same two colours with an explicit hue, which renders
 *     identically. It must come back as the `color-contrast` violation the
 *     band hides. Under axe 4.14 the band is unmeasured because FAKE_COLOUR
 *     marks it, not because of `none`, so here this shows only that the same
 *     pixels, unmarked, are measured. That the remedy (writing the hue) turns
 *     measurement on is shown only on axe 4.13, which #1514 checked by hand;
 *     no CI job runs this suite on 4.13 (#1516).
 *   - `#revealed-text`: the band's colour on a reveal at 150vh, at opacity 0
 *     until first seen. Only the reveal pass (#100) brings it into the rule, so
 *     its presence proves the detection reads what the pass revealed.
 *   - `#gradient-text`: text on a gradient, which axe leaves `incomplete` as
 *     `bgGradient`. A property of the page, not an instrument failure: it must
 *     NOT be reported.
 *   - `#plain-text`: a healthy control.
 *   - `#xo-unparseable`: a cross-origin frame whose own text sits on the
 *     unparseable colour. The third party's, so it is counted as a dropped
 *     frame node, never failed (#100's positive-evidence rule).
 */
const UNMEASURED_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Unmeasured contrast</title>
<style>
  body { margin: 0; background: #fff; color: #111; font: 16px/1.5 sans-serif; }
  main { position: relative; height: 300vh; }
  .band { background-color: oklch(0.205 0 none); color: #3a3a3a; }
  .hued { background-color: oklch(0.205 0 0); color: #3a3a3a; }
  .gradient { background-image: linear-gradient(#000, #333); color: #eee; }
  #reveal { position: absolute; top: 150vh; left: 0; right: 0; }
  iframe { width: 300px; height: 150px; border: 0; }
</style></head>
<body><main><h1>Unmeasured contrast</h1>
<p id="plain-text">A sentence long enough that axe will actually judge its contrast.</p>
<p id="band-text" class="band" data-fake-bg="${UNPARSEABLE_BG}">A sentence long enough that axe will actually judge its contrast.</p>
<p id="fg-text" data-fake-fg="${UNPARSEABLE_FG}" style="color: oklch(0.4 0 none)">A sentence long enough that axe will actually judge its contrast.</p>
<p id="hued-text" class="hued">A sentence long enough that axe will actually judge its contrast.</p>
<p id="gradient-text" class="gradient">A sentence long enough that axe will actually judge its contrast.</p>
<iframe id="xo-unparseable" title="Widget" src="CROSS_ORIGIN/unparseable.html"></iframe>
<div id="reveal"><p id="revealed-text" class="band" data-fake-bg="${UNPARSEABLE_BG}">A sentence long enough that axe will actually judge its contrast.</p></div>
</main>
${FAKE_COLOUR}
<script>
  const el = document.getElementById("reveal");
  el.style.opacity = "0";
  el.style.transition = "opacity 600ms";
  new IntersectionObserver((entries, observer) => {
    if (entries[0].isIntersecting) {
      el.style.opacity = "1";
      observer.disconnect();
    }
  }, { threshold: 0 }).observe(el);
</script>
</body>
</html>`;

/**
 * #888's reported shape: the starter's Hero. The band is the unparseable
 * colour and the CTA inside it is white, so axe finds the CTA's white first,
 * then parses every element under it for the stacking context and THROWS on
 * the band. The whole rule is skipped for the whole page — including
 * `#above`, legible text on white that has nothing to do with the band.
 */
const HERO_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Hero</title>
<style>
  body { margin: 0; background: #fff; color: #111; font: 16px/1.5 sans-serif; }
  .hero { position: relative; isolation: isolate; padding: 24px; background-color: oklch(0.205 0 none); color: #fff; }
  .cta { display: inline-block; padding: 8px 16px; background: #fff; color: #000; }
</style></head>
<body><main><h1>Hero</h1>
<p id="above">A sentence long enough that axe will actually judge its contrast.</p>
${FAKE_COLOUR}<section class="hero" data-fake-bg="${UNPARSEABLE_BG}"><h2>Hero slice</h2><p>Hero body copy over a dark backdrop, long enough to judge.</p><a class="cta" href="#explore">Explore</a></section>
</main></body>
</html>`;

/** The Hero's band and CTA, as a fragment other pages embed. */
const HERO_SECTION = `${FAKE_COLOUR}<section data-fake-bg="${UNPARSEABLE_BG}" style="position: relative; isolation: isolate; padding: 24px; background-color: oklch(0.205 0 none); color: #fff"><h2>Hero slice</h2><p>Hero body copy over a dark backdrop, long enough to judge.</p><a href="#explore" style="display: inline-block; padding: 8px 16px; background: #fff; color: #000">Explore</a></section>`;

/** A page of the site's own, with the given body. */
function sitePage(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><style>body { margin: 0; background: #fff; color: #111; font: 16px/1.5 sans-serif; } iframe { width: 300px; height: 200px; border: 0; }</style></head><body><main><h1>${title}</h1>${body}</main></body></html>`;
}

const T = "A sentence long enough that axe will actually judge its contrast.";

/**
 * Where a THROWN rule is attributed (#916 review). axe merges every frame's
 * result for a rule, and when any frame's run threw, its default report keeps
 * only the rule's `incomplete` group: the site's own violations and passes
 * for that rule are dropped. The audit therefore reads axe's raw report and
 * attributes each crash by the frame it happened in:
 *
 *   - `/xo-crash`: the crash is inside a cross-origin frame. It is counted,
 *     not failed, and the site's own contrast results stand — `#site-faint`
 *     (#aaa on white) is still a `color-contrast` violation, and the site's
 *     gradient text is still nobody's crash.
 *   - `/both-crash`: the site's own Hero crashes too. That crash is the site's,
 *     so the route fails `rule-errored`; the frame's crash is still counted.
 *   - `/so-crash`: the crash is inside a SAME-origin frame, the site's own.
 *     Not positive evidence of a third party, so it fails.
 */
const XO_CRASH_PAGE = sitePage(
  "Third-party crash",
  `<p id="site-plain">${T}</p><p id="site-faint" style="color: #aaa">${T}</p><p id="site-gradient" style="background-image: linear-gradient(#000, #333); color: #eee">${T}</p><iframe id="xo-crash" title="Booking" src="CROSS_ORIGIN/crash.html"></iframe>`,
);
const BOTH_CRASH_PAGE = sitePage(
  "Both crash",
  `<p id="site-plain">${T}</p>${HERO_SECTION}<iframe id="xo-crash" title="Booking" src="CROSS_ORIGIN/crash.html"></iframe>`,
);
const SO_CRASH_PAGE = sitePage(
  "Own frame crash",
  `<p id="site-plain">${T}</p><iframe id="so-crash" title="Our booking page" src="/own-crash"></iframe>`,
);

/** The #888 site: the unmeasured-contrast page on the fixtures route, the Hero, and where a crash is attributed. */
const SITE_C: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": UNMEASURED_PAGE,
    "/dev/animate-in": plainPage("Animate-in"),
    "/": plainPage("Home"),
    "/hero": HERO_PAGE,
    "/xo-crash": XO_CRASH_PAGE,
    "/both-crash": BOTH_CRASH_PAGE,
    "/so-crash": SO_CRASH_PAGE,
    "/own-crash": sitePage("Own booking page", HERO_SECTION),
  },
  a11yRoutes: ["/hero", "/xo-crash", "/both-crash", "/so-crash"],
};

/**
 * Each #888 finding ALONE must fail the audit (#916 review): on SITE_C the
 * fail is also carried by an ordinary `color-contrast` violation, so a finding
 * that stopped counting would not change its status.
 *
 *   - SITE_U: the only finding is `contrast-unmeasured`, and it is on the
 *     SECOND fixture route, so a detection that ran on the first route only
 *     would find nothing.
 *   - SITE_E: the only findings are `rule-errored`, for a rule that is not
 *     color-contrast. `document.title` is made to throw, so axe's
 *     document-title rule crashes on `/title-throws`; `/two-crashes` crashes
 *     that rule AND color-contrast, and the summary must name both.
 */
const SITE_U: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": plainPage("Fixtures"),
    "/dev/animate-in": sitePage(
      "Animate-in",
      `${FAKE_COLOUR}<p id="late-band" data-fake-bg="${UNPARSEABLE_BG}" style="background-color: oklch(0.205 0 none); color: #fff">${T}</p>`,
    ),
    "/": plainPage("Home"),
  },
};
const TITLE_THROWS = `<script>Object.defineProperty(document, "title", { configurable: true, get() { throw new Error("fixture: document.title threw"); } });</script>`;
const SITE_E: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": plainPage("Fixtures"),
    "/dev/animate-in": plainPage("Animate-in"),
    "/": plainPage("Home"),
    "/title-throws": sitePage("Title throws", `<p>${T}</p>${TITLE_THROWS}`),
    "/two-crashes": sitePage("Two crashes", `${HERO_SECTION}${TITLE_THROWS}`),
  },
  a11yRoutes: ["/title-throws", "/two-crashes"],
};

/**
 * #2322: text the same colour as its ground. axe-core files a node whose ratio
 * truncates to 1:1 under `incomplete` with `messageKey: "equalRatio"`, so
 * invisible text read as a clean page (julia-johnson's `/contact`, its email
 * link left `text-white` on the Day theme's white page).
 *
 *   - `UNSURE`: text axe is merely unsure of, for reasons that belong to the
 *     page — a gradient (`bgGradient`), an image (`bgImage`), a box partly
 *     covering it (`bgOverlap`, measured). None of it may be reported.
 *   - SITE_Q's `/contact` puts UNSURE FIRST, then INVISIBLE: text a visitor
 *     cannot see that axe measures at 1:1. A detection that read only the
 *     first incomplete node would miss all of it.
 *   - SITE_K's `/contact` is UNSURE and VISIBLE, beside legible text: it
 *     passes, and each VISIBLE node is named.
 */
const UNSURE = `<p id="gradient-text" style="background-image: linear-gradient(#000, #333); color: #eee">${T}</p><p id="image-text" style="background-color: #000; background-image: url('data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2210%22 height=%2210%22%3E%3Crect width=%2210%22 height=%2210%22 fill=%22%23222%22/%3E%3C/svg%3E'); color: #eee">${T}</p><div style="position: relative"><p id="obscured-text" style="margin: 0">${T}</p><div style="position: absolute; top: 0; left: 0; width: 40%; height: 100%; background: #c00"></div></div>`;
/**
 * Text a visitor cannot see that axe measures at 1:1 (#2322; the pixel check
 * and review round 2's cases): white on the white page, black on black, a
 * bare transparent fill, half-alpha white on white, a white fill over a
 * transparent `color` (a check reading only `color` would call it drawn), a
 * transparent fill over an opaque `color` with nothing drawing it, and white
 * text inside a shadow root (a target of `[["#host", "p"]]`, which resolved
 * whole as one selector list finds the wrong element). Review round 3's:
 * mid-tone text on its own colour (hidden, it differs by up to 2 per
 * channel, so a check with no tolerance passes it); a white paragraph
 * holding a visible link and a white link holding an icon on a dark badge
 * (each read as drawn while the comparison covered the whole box: the
 * link's or the badge's pixels changed, not the node's text); and an empty
 * white field on white (invisible with or without the probe: the probe's
 * other side is `#empty-over-gradient` below). Review round 5's: white text
 * its own box clips (an ellipsis, a line clamp, a fixed-height excerpt),
 * whose text rects run past the box though nothing paints there; round 4's
 * overflow check named each `overflow` and passed it. And white text in a
 * same-origin frame, which the pixel check does not resolve: it stays
 * reported, never dropped for want of an element. #2332's: white text its
 * PARENT clips, and white text scrolled out of its own box, which a visitor
 * can scroll back to (each passed as `overflow`).
 */
const INVISIBLE = `<p><a id="same-text" href="mailto:hello@example.com" style="color: #fff">${T}</a></p><p id="black-band" style="background: #000; color: #000">${T}</p><p id="bare-transparent" style="color: transparent">${T}</p><p id="half-white" style="color: rgba(255, 255, 255, 0.5)">${T}</p><p id="white-fill" style="color: transparent; -webkit-text-fill-color: #fff">${T}</p><p id="no-fill" style="color: #000; -webkit-text-fill-color: transparent">${T}</p><p id="mid-tone" style="background: #777; color: #777">${T}</p><p id="mixed" style="color: #fff">${T} <a href="/more" style="color: #00c">a visible link</a></p><p><a id="icon-link" href="mailto:hello@example.com" style="color: #fff">Email us here <span style="display: inline-block; background: #000; border-radius: 50%"><svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5" fill="currentColor"/></svg></span></a></p><label>Email <input id="empty-field" type="email" style="color: #fff; background: #fff; border: 1px solid #000"></label><div style="width: 300px"><p id="truncated" style="color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; width: 100px">A very long ellipsis text that overflows</p><p id="clamped" style="color: #fff; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; width: 150px">${T} ${T}</p><p id="fixed-height" style="color: #fff; overflow: hidden; height: 40px; width: 150px">${T} ${T}</p><div style="overflow: hidden; width: 100px"><p id="ancestor-clip" style="color: #fff; white-space: nowrap; width: 100px">A very long white title that overflows</p></div><div id="scrolled-white" tabindex="0" style="color: #fff; overflow-y: auto; height: 40px; width: 150px">Own text<div style="height: 600px"></div></div></div><script>document.getElementById("scrolled-white").scrollTop = 300;</script><iframe id="same-frame" title="Same-origin frame" srcdoc="<p style='color: #fff'>${T}</p>"></iframe><p>Before the host.</p><div id="shadow-host"></div><script>document.getElementById("shadow-host").attachShadow({ mode: "open" }).innerHTML = '<p id="shadow-text" style="color: #fff">${T}</p>';</script>`;
const SITE_Q: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": plainPage("Fixtures"),
    "/dev/animate-in": plainPage("Animate-in"),
    "/": plainPage("Home"),
    "/contact": sitePage("Contact", `<p id="plain-text">${T}</p>${UNSURE}${INVISIBLE}`),
  },
  a11yRoutes: ["/contact"],
};
/**
 * Text axe measures at 1:1 that a visitor can read (#2322): each must pass,
 * and be named.
 *   - Its own fill is transparent and something else draws it (review round
 *     1): an outline headline (a 1px stroke on 48px text is under axe's
 *     0.03em stroke minimum), the same stroke over an opaque `color` with the
 *     fill transparent (a check reading only `color` misses it, round 2), and
 *     a solid `background-clip: text`.
 *   - axe cannot see the backdrop and falls through to the page's white, the
 *     two fleet shapes that made the structural signal wrong: Revogen's white
 *     text over its layout's `fixed -z-10` gradient layer (here), and
 *     Williamson Homes' fixed header, white nav links over the hero's `<img>`
 *     at the top of the page (WILLIAMSON_HOME, its own route, since the nav
 *     must sit over the photo and not over a heading). axe misplaces a fixed
 *     header on a page taller than the viewport (measured on the real site:
 *     its stack for the nav held a section 2,760px down), so the page is
 *     long; on a short one axe sees the `<img>` and files `imgNode` instead.
 *   - Over the same gradient (review round 3): white text with its own white
 *     fill (a check that hid only `color` would call it invisible), white text
 *     in a shadow root (a resolver that missed the shadow root would call it
 *     unresolved and report it), and Revogen's empty form field, judged on a
 *     probe value (`#empty-over-gradient`: with no probe it draws nothing and
 *     would read invisible).
 *   - Review round 4: an empty number field, which refuses a text probe and
 *     takes a digit; and white text spilling from a box 2px tall, which its
 *     own screenshot cannot show (judged on the viewport's). Last on the
 *     page: anything below would overlap the spilled text, and axe would
 *     file it as obscured instead; and at `line-height: normal`, since at the
 *     page's 1.5 axe leaves it out of the rule altogether.
 *   - Review round 6: legible white text its own box clips (an ellipsis, a
 *     fixed-height excerpt, `overflow-x: clip` alone, which clips one axis:
 *     judged on what shows, so drawn); and white text scrolled out of a
 *     scrolling row, none of it left in the box to compare (compared over
 *     nothing, it read invisible): scrolled back to and judged (#2332).
 */
const VISIBLE = `<h2 id="outline-text" style="font-size: 48px; color: transparent; -webkit-text-stroke: 1px #000">${T}</h2><h2 id="stroke-over-color" style="font-size: 48px; color: #000; -webkit-text-fill-color: transparent; -webkit-text-stroke: 1px #000">${T}</h2><p id="clipped-text" style="background-color: #c00; -webkit-background-clip: text; background-clip: text; color: transparent">${T}</p><div style="position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; z-index: -10"><div style="position: absolute; top: -10vh; left: -10vw; width: 125vw; height: 125vh"><div style="position: absolute; top: 0; left: 0; width: 100%; height: 100%; background: radial-gradient(ellipse 115% 115% at 75% 5%, hsl(210, 100%, 40%) 0%, hsl(230, 100%, 20%) 60%)"></div></div></div><p id="over-gradient" style="color: #fff">${T}</p><p id="own-fill" style="color: #fff; -webkit-text-fill-color: #fff">${T}</p><div id="shadow-visible-host"></div><script>document.getElementById("shadow-visible-host").attachShadow({ mode: "open" }).innerHTML = '<p id="shadow-visible" style="color: #fff">${T}</p>';</script><label id="guests-label" style="color: #fff">Guests <input id="empty-number" type="number" style="color: #fff; background: transparent; border: 1px solid rgba(255, 255, 255, 0.3)"></label><label id="name-label" style="color: #fff">Name <input id="empty-over-gradient" type="text" style="color: #fff; background: transparent; border: 1px solid rgba(255, 255, 255, 0.3)"></label><div style="width: 300px"><p id="truncated-visible" style="color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; width: 100px">A very long ellipsis text that overflows</p><p id="fixed-height-visible" style="color: #fff; overflow: hidden; height: 40px; width: 150px">${T} ${T}</p><p id="x-clip-visible" style="color: #fff; white-space: nowrap; overflow-x: clip; width: 100px">A very long clipped text that overflows</p><div style="overflow: hidden; width: 100px"><p id="ancestor-clip-visible" style="color: #fff; white-space: nowrap; width: 100px">A very long white title that overflows</p></div><div id="scrolled-out" tabindex="0" style="color: #fff; overflow-x: auto; white-space: nowrap; width: 150px">Own text<span style="display: inline-block; width: 600px"></span></div></div><script>document.getElementById("scrolled-out").scrollLeft = 400;</script><p id="overflowing" style="color: #fff; height: 2px; margin: 0; line-height: normal">${T}</p>`;
const WILLIAMSON_HOME = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Home hero</title><style>body { margin: 0; background: #fff; color: #111; font: 16px/1.5 sans-serif; }</style></head><body><header style="pointer-events: none; position: fixed; left: 0; right: 0; top: 0; z-index: 50; height: 120px"><div style="pointer-events: auto; display: flex; justify-content: space-between; max-width: 1280px; margin: 0 auto; padding: 0 10px; transform: translateY(1px)"><nav aria-label="Main" style="padding: 32px 0 32px 32px"><ul style="display: flex; list-style: none; margin: 0; padding: 0"><li><a id="nav-link" href="/projects" style="display: block; margin: 0 8px; padding: 8px; white-space: nowrap; color: #fff">Projects</a></li></ul></nav></div></header><section style="position: relative; height: 45vh"><img alt="" src="/hero.svg" style="position: absolute; bottom: 0; left: 0; width: 100%; height: 100%; object-fit: cover"></section><main><h1>Home hero</h1><p>${T}</p><div style="height: 3000px"></div></main></body></html>`;
/**
 * #2331: a page whose own script moves it between axe's reading and the pixel
 * check. White text over Revogen's fixed gradient, legible, and then a timed
 * popup covers it (`popup`: hiding the text changes nothing, so it read
 * invisible and failed) or its slider carries it off the track (`slide`). The
 * move is made when the check scrolls to the top, the first page call after
 * axe's own script is in the window, so it never races the reading.
 */
const movesAfterAxe = (move: string): string =>
  sitePage(
    "Moves",
    `<div style="position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; z-index: -10"><div style="position: absolute; top: -10vh; left: -10vw; width: 125vw; height: 125vh"><div style="position: absolute; top: 0; left: 0; width: 100%; height: 100%; background: radial-gradient(ellipse 115% 115% at 75% 5%, hsl(210, 100%, 40%) 0%, hsl(230, 100%, 20%) 60%)"></div></div></div><div style="overflow: hidden"><p id="moved" style="color: #fff">${T}</p></div><script>const scroll = window.scrollTo.bind(window); let moved = false; window.scrollTo = (...a) => { if (window.axe && !moved) { moved = true; ${move} } scroll(...a); };</script>`,
  );
const POPUP = movesAfterAxe(
  `const d = document.createElement("div"); d.style.cssText = "position: fixed; inset: 0; background: #fff; z-index: 99"; document.body.append(d);`,
);
const SLIDE = movesAfterAxe(
  `document.getElementById("moved").style.transform = "translateX(-3000px)";`,
);
const SITE_K: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": plainPage("Fixtures"),
    "/dev/animate-in": plainPage("Animate-in"),
    "/": plainPage("Home"),
    "/contact": sitePage("Contact", `<p id="plain-text">${T}</p>${UNSURE}${VISIBLE}`),
    "/home-hero": WILLIAMSON_HOME,
    "/popup": POPUP,
    "/slide": SLIDE,
    // The hero photo: a data: URL would be refused by the fixture's img-src
    // 'self', and the nav would then truly sit over white.
    "/hero.svg": `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="#123456"/></svg>`,
  },
  a11yRoutes: ["/contact", "/home-hero", "/popup", "/slide"],
};

/** A site with nothing to fail and one route whose reveal pass cannot finish. */
const SITE_W: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": plainPage("Fixtures"),
    "/dev/animate-in": plainPage("Animate-in"),
    "/": plainPage("Home"),
    "/unsettled": UNSETTLED_PAGE,
  },
  a11yRoutes: ["/unsettled"],
};

/** The main fixture site: the reveal fixture page, and plain pages elsewhere. */
const SITE_F: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": FIXTURE_PAGE,
    "/dev/animate-in": LATE_THROW_PAGE,
    "/": plainPage("Home"),
    "/late-b": THROWS_ON_LOAD_PAGE,
    "/third-party": THIRD_PARTY_PAGE,
    "/delayed": DELAYED_PAGE,
    "/lib": LIB_PAGE,
    "/lib-reject": LIB_REJECT_PAGE,
    "/frames": FRAMES_PAGE,
    "/own-frame": OWN_FRAME_PAGE,
    "/wrapper": WRAPPER_PAGE,
  },
  a11yRoutes: ["/late-b", "/third-party", "/delayed", "/lib", "/lib-reject", "/frames"],
  delaysMs: { "/late-b": 4000 },
  redirects: { "/go-embed": "CROSS_ORIGIN/frame.html" },
};

async function readJsonl(path: string): Promise<Array<Record<string, unknown>>> {
  let raw: string;
  try {
    raw = await readFile(path, "utf-8");
  } catch {
    return [];
  }
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("audits/a11y — the generated spec, run in a real Chromium (#100, #52)", () => {
  let site = "";
  let result: AuditResult | undefined;

  beforeAll(async () => {
    site = await makeFixtureSite(SITE_F);
    result = await a11yAudit({ site: { path: site }, spawn: livePlaywright });
  }, 180_000);

  afterAll(async () => {
    if (site) await rm(site, { recursive: true, force: true });
  });

  const violations = (route = "a11y fixtures"): Violation[] =>
    ((result?.details as { violations?: Violation[] } | undefined)?.violations ?? []).filter(
      (v) => v.route === route,
    );
  const contrastTargets = (route = "a11y fixtures"): string[] =>
    violations(route)
      .filter((v) => v.id === "color-contrast")
      .flatMap((v) => (v.nodes ?? []).map((n) => (n.target ?? []).join(" ")));

  it("ran, scanned the fixture, and found only what the fixture plants", () => {
    // Not a pass condition — the precondition for the ones below. A spec that
    // crashed, a route reported missing, or a client error would each leave
    // the contrast assertions measuring nothing.
    expect(result?.summary).toMatch(
      /^a11y: \d+ violations across 8 routes \(2 fixtures \+ 6 from package\.json\)/,
    );
    const all = (result?.details as { violations?: Violation[] } | undefined)?.violations ?? [];
    expect(all.map((v) => `${v.id} on ${v.route}`).sort()).toEqual([
      "button-name on /frames",
      "client-error on /frames",
      "client-error on /frames",
      "client-error on /late-b",
      "client-error on /lib",
      "client-error on /lib",
      "client-error on /lib-reject",
      "client-error on a11y fixtures",
      "color-contrast on /delayed",
      "color-contrast on a11y fixtures",
      "frame-focusable-content on /frames",
      "frame-title on /frames",
      "image-alt on /frames",
    ]);
  });

  it("records a complete reveal pass for every scanned route", () => {
    type Reveal = {
      route: string;
      steps: number;
      capped: boolean;
      finalScrollY: number;
      unsettled: number;
    };
    const reveals = (result?.details as { reveals?: Reveal[] } | undefined)?.reveals ?? [];
    expect(reveals.map((r) => r.route)).toEqual([
      "a11y fixtures",
      "animate-in demo",
      "/late-b",
      "/third-party",
      "/delayed",
      "/lib",
      "/lib-reject",
      "/frames",
    ]);
    const fixture = reveals[0];
    // 600vh in half-viewport steps is a dozen stops; 1 would mean it never scrolled.
    expect(fixture?.steps).toBeGreaterThan(1);
    expect(fixture).toMatchObject({ capped: false, finalScrollY: 0, unsettled: 0 });
    expect(result?.summary).not.toContain("reveal pass incomplete");
  });

  it("measures a reveal below the fold in its revealed state", () => {
    expect(contrastTargets()).toContain("#below-fold-text");
  });

  it("reaches a reveal that only observes the top three quarters of the viewport", () => {
    expect(contrastTargets()).toContain("#gap-band-text");
  });

  it("waits for a Web Animation started by a reveal to finish before axe runs", () => {
    expect(contrastTargets()).toContain("#waapi-text");
  });

  it("waits for an animation that a finished animation starts (a delayed Svelte 5 intro)", () => {
    expect(contrastTargets("/delayed")).toContain("#delayed-text");
  });

  it("settles after the return to the top, so an animation the return starts is waited for", () => {
    expect(contrastTargets()).toContain("#top-fade");
  });

  it("returns to the top before axe runs", () => {
    expect(contrastTargets()).toContain("#bar-text");
  });

  it("follows a page that a reveal lengthens", () => {
    expect(contrastTargets()).toContain("#grown-text");
  });

  it("labels an error thrown while the reveal pass ran, in the artifact and the summary", () => {
    const errors = violations().filter((v) => v.id === "client-error");
    expect(errors.map((v) => v.help)).toEqual([
      "while the reveal pass ran: fixture: a reveal callback threw",
    ]);
    expect(result?.summary).toContain("client-error on a11y fixtures (while the reveal pass ran)");
  });

  it("withholds the label from an error thrown outside the pass", () => {
    const all = (result?.details as { violations?: Violation[] } | undefined)?.violations ?? [];
    const onB = all.filter((v) => v.route === "/late-b" && v.id === "client-error");
    // Exactly its own load error: unlabelled, and not the previous route's.
    expect(onB.map((v) => v.help)).toEqual(["fixture: thrown on load"]);
    expect(result?.summary).toContain("client-error on /late-b");
    expect(result?.summary).not.toContain("client-error on /late-b (while the reveal pass ran)");
  });

  it("never charges a route's late error to the next route", () => {
    const all = (result?.details as { violations?: Violation[] } | undefined)?.violations ?? [];
    expect(all.map((v) => v.help ?? "").filter((h) => h.includes("by the previous route"))).toEqual(
      [],
    );
  });

  it("names an error thrown inside a third-party embed, and does not fail the site on it", () => {
    type ThirdPartyError = {
      route: string;
      frame?: string;
      source: string | null;
      message: string;
    };
    const errors =
      (result?.details as { thirdPartyErrors?: ThirdPartyError[] } | undefined)?.thirdPartyErrors ??
      [];
    // Positive evidence first: the embed loaded, threw, and was recorded.
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      route: "/third-party",
      message: "fixture: a third-party embed threw",
    });
    // The evidence: the frame whose own log recorded it.
    expect(errors[0]?.frame).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/throws\.html$/);
    expect(errors[0]?.source).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/throws\.html/);
    // Not a client-error on the site's route.
    const all = (result?.details as { violations?: Violation[] } | undefined)?.violations ?? [];
    expect(all.filter((v) => v.route === "/third-party")).toEqual([]);
    expect(result?.summary).toMatch(
      /1 uncaught error thrown inside cross-origin frames, not counted: \/third-party \(http:\/\/127\.0\.0\.1:\d+\)/,
    );
  });

  it("keeps the first stack URL on the site's own client error", () => {
    const errors = violations().filter((v) => v.id === "client-error");
    expect(errors.map((v) => (v as Violation & { source?: string }).source)).toEqual([
      expect.stringMatching(/^http:\/\/localhost:\d+\/dev\/a11y-fixtures/),
    ]);
  });

  it("keeps a crash inside a library the site loaded from another origin as the site's", () => {
    const onLib = violations("/lib").filter((v) => v.id === "client-error");
    expect(onLib.map((v) => v.help).sort()).toEqual([
      "fixture: lib.load rejected",
      "fixture: lib.render was given no element",
    ]);
    // Both stacks START on the library's origin — and that is not evidence.
    for (const v of onLib) {
      expect((v as Violation & { source?: string }).source).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/lib\.js/,
      );
    }
    type ThirdPartyError = { route: string };
    const thirdParty =
      (result?.details as { thirdPartyErrors?: ThirdPartyError[] } | undefined)?.thirdPartyErrors ??
      [];
    expect(thirdParty.filter((e) => e.route === "/lib")).toEqual([]);
  });

  it("keeps a library's rejection the site's beside a frame from the library's own origin", () => {
    expect(
      violations("/lib-reject")
        .filter((v) => v.id === "client-error")
        .map((v) => v.help),
    ).toEqual(["fixture: lib.load rejected"]);
    type ThirdPartyError = { route: string };
    const thirdParty =
      (result?.details as { thirdPartyErrors?: ThirdPartyError[] } | undefined)?.thirdPartyErrors ??
      [];
    expect(thirdParty.filter((e) => e.route === "/lib-reject")).toEqual([]);
  });

  it("keeps an error thrown in the site's own child frames the site's: same-origin, and srcdoc", () => {
    expect(
      violations("/frames")
        .filter((v) => v.id === "client-error")
        .map((v) => v.help)
        .sort(),
    ).toEqual(["fixture: the site's own frame threw", "fixture: the srcdoc facade threw"]);
    type ThirdPartyError = { route: string };
    const thirdParty =
      (result?.details as { thirdPartyErrors?: ThirdPartyError[] } | undefined)?.thirdPartyErrors ??
      [];
    expect(thirdParty.filter((e) => e.route === "/frames")).toEqual([]);
  });

  const nodeTargets = (route: string, rule: string): unknown[] =>
    violations(route)
      .filter((v) => v.id === rule)
      .flatMap((v) => (v.nodes ?? []).map((n) => n.target));

  it("counts the site's own frames: a same-origin page, and a srcdoc facade over a cross-origin src", () => {
    expect(nodeTargets("/frames", "button-name")).toEqual([["#so-frame", "button"]]);
    expect(nodeTargets("/frames", "image-alt")).toEqual([["#facade", "img"]]);
  });

  it("drops a third party's document wherever its frame sits: behind a redirect, in a wrapper, in a shadow root, lazy", () => {
    type Dropped = { route: string; count: number; rules: string[] };
    const dropped = (result?.details as { frameNodesDropped?: Dropped[] } | undefined)
      ?.frameNodesDropped;
    // Four documents, each one image-alt: #redir, #wrap's inner frame, the
    // shadow-root frame, and the lazy #xo-frame that only the pass loads.
    expect(dropped?.find((d) => d.route === "/frames")).toEqual({
      route: "/frames",
      count: 4,
      rules: ["image-alt"],
    });
    expect(result?.summary).toContain(
      "4 violation nodes inside cross-origin frames not counted: /frames (4: image-alt)",
    );
  });

  it("still audits the <iframe> element itself: a third-party frame's missing title is the site's", () => {
    expect(nodeTargets("/frames", "frame-title")).toEqual([["#xo-frame"]]);
  });

  it("still reports frame-focusable-content from inside a cross-origin frame", () => {
    expect(nodeTargets("/frames", "frame-focusable-content")).toEqual([["#xo-tab", "html"]]);
  });

  it("does not re-fetch the page's cross-origin stylesheet, so the site's CSP is not tripped (#52)", async () => {
    const hits = await readJsonl(join(site, "cross-origin.jsonl"));
    const reports = await readJsonl(join(site, "csp-reports.jsonl"));
    // The scenario was live: the page itself loaded the cross-origin sheet …
    expect(hits.filter((h) => h.url === "/fonts.css").length).toBeGreaterThan(0);
    // … and reports reach the server: the canary image's img-src report arrived.
    expect(reports.map((r) => String(r.directive).split(" ")[0])).toContain("img-src");
    // Only with both shown does the missing connect-src report mean anything.
    expect(reports.filter((r) => String(r.directive).startsWith("connect-src"))).toEqual([]);
  });
});

describe("audits/a11y — the generated spec sends a site's GA4 no hit (R21)", () => {
  /** What reached Google while the audit scanned a tagged site, with the
   *  generated spec put through `edit` first. */
  async function leakedBy(edit: (spec: string) => string): Promise<string[]> {
    const net = await analyticsCounter();
    const site = await makeFixtureSite({
      pages: {
        "/dev/a11y-fixtures": TAGGED_PAGE,
        "/dev/animate-in": plainPage("Animate-in"),
        "/": TAGGED_PAGE,
      },
      noCsp: true,
    });
    const throughCounter: SpawnFn = async (cmd, args, opts) => {
      const config = args.find((a) => a.startsWith("--config="))!.slice("--config=".length);
      const use = (await readFile(config, "utf-8")).split("use: {");
      expect(use).toHaveLength(2);
      const proxy = `use: { proxy: { server: "${net.origin}", bypass: "localhost" },`;
      await writeFile(config, use.join(proxy));
      const spec = args.at(-1)!;
      await writeFile(spec, edit(await readFile(spec, "utf-8")));
      return livePlaywright(cmd, args, opts);
    };
    try {
      const result = await a11yAudit({ site: { path: site }, spawn: throughCounter });
      expect(result.status, result.summary).toBe("pass");
      return net.leaked;
    } finally {
      await net.close();
      await rm(site, { recursive: true, force: true });
    }
  }

  it("lets nothing through to Google, where the same scan without its block does", async () => {
    expect(await leakedBy((spec) => spec)).toEqual([]);
    const unblocked = await leakedBy((spec) => {
      const call = /^ *await refuseRequests\(.*$/m;
      expect(spec).toMatch(call);
      return spec.replace(call, "");
    });
    expect(unblocked).toContain("www.googletagmanager.com/gtag/js");
    expect(unblocked).toContain("CONNECT www.google-analytics.com:443");
  }, 180_000);
});

describe("audits/a11y — a real reveal pass that cannot finish cleanly warns (#100)", () => {
  let site = "";
  let result: AuditResult | undefined;

  beforeAll(async () => {
    site = await makeFixtureSite(SITE_W);
    result = await a11yAudit({ site: { path: site }, spawn: livePlaywright });
  }, 180_000);

  afterAll(async () => {
    if (site) await rm(site, { recursive: true, force: true });
  });

  it("warns, and names the route and both reasons, from values the pass itself measured", () => {
    expect(result?.status).toBe("warn");
    expect(result?.summary).toContain(
      "reveal pass incomplete on 1 route: /unsettled (1 animation still running after 5 s; left at scrollY 100, not the top)",
    );
    const violations = (result?.details as { violations?: unknown[] } | undefined)?.violations;
    expect(violations).toEqual([]);
  });
});

describe("audits/a11y — a frame that never loads cannot stall the run (#100 review)", () => {
  // The whole run normally takes seconds. What this site holds is the skip of
  // frames with no document (url ""): without it, an unbounded read hangs to
  // the spawn timeout — this cap makes that fail in under a minute — and a
  // bounded one reads the unloaded frame as a silent SITE frame, so nothing
  // moves and the embed's error is charged to the site. The 2 s read limit
  // itself is held by the fake-frame unit tests in a11y.test.ts, not here: no
  // frame on this site has a document and fails to answer.
  const SPAWN_CAP_MS = 45_000;
  let site = "";
  let result: AuditResult | undefined;
  let elapsedMs = 0;

  beforeAll(async () => {
    site = await makeFixtureSite(SITE_H);
    const started = Date.now();
    result = await a11yAudit({ site: { path: site }, spawn: livePlaywrightWithin(SPAWN_CAP_MS) });
    elapsedMs = Date.now() - started;
  }, 90_000);

  afterAll(async () => {
    if (site) await rm(site, { recursive: true, force: true });
  });

  it("finishes, and names the site's crash on the smoke route and on an axe route", () => {
    expect(elapsedMs).toBeLessThan(SPAWN_CAP_MS);
    expect(result?.status).toBe("fail");
    const all = (result?.details as { violations?: Violation[] } | undefined)?.violations ?? [];
    expect(all.map((v) => `${v.id} on ${v.route}: ${v.help ?? ""}`).sort()).toEqual([
      "client-error on /hidden-lazy: fixture: a page with a hidden lazy frame crashed",
      "client-error on home: fixture: the homepage crashed on hydrate",
    ]);
  });

  it("still names the embed's errors as the third party's, on both routes", () => {
    type ThirdPartyError = { route: string; frame?: string };
    const errors =
      (result?.details as { thirdPartyErrors?: ThirdPartyError[] } | undefined)?.thirdPartyErrors ??
      [];
    expect(errors.map((e) => e.route).sort()).toEqual(["/hidden-lazy", "home"]);
    for (const e of errors) expect(e.frame).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/throws\.html$/);
  });
});

describe("audits/a11y — contrast that was never measured, run for real (#888)", () => {
  let site = "";
  let result: AuditResult | undefined;

  beforeAll(async () => {
    site = await makeFixtureSite(SITE_C);
    result = await a11yAudit({ site: { path: site }, spawn: livePlaywright });
  }, 180_000);

  afterAll(async () => {
    if (site) await rm(site, { recursive: true, force: true });
  });

  const all = (): Violation[] =>
    (result?.details as { violations?: Violation[] } | undefined)?.violations ?? [];
  const targetsOf = (id: string): string[] =>
    all()
      .filter((v) => v.id === id)
      .flatMap((v) => (v.nodes ?? []).map((n) => (n.target ?? []).join(" ")));

  it("fails on the unmeasured nodes, and on the failure the explicit hue lets axe see", () => {
    expect(result?.status).toBe("fail");
    expect(
      all()
        .map((v) => `${v.id} on ${v.route}`)
        .sort(),
    ).toEqual([
      "color-contrast on /xo-crash",
      "color-contrast on a11y fixtures",
      "contrast-unmeasured on a11y fixtures",
      "rule-errored on /both-crash",
      "rule-errored on /hero",
      "rule-errored on /so-crash",
    ]);
    // The band axe could not parse, text coloured with it, and the same band
    // revealed by the pass.
    expect(targetsOf("contrast-unmeasured").sort()).toEqual([
      "#band-text",
      "#fg-text",
      "#revealed-text",
    ]);
    // Identical pixels with an explicit hue: now measured, and failing. And
    // the site's own failure beside a third party's crash.
    expect(targetsOf("color-contrast").sort()).toEqual(["#hued-text", "#site-faint"]);
  });

  it("names the count, the colour axe rejected and the remedy on the summary line", () => {
    expect(result?.summary).toContain(
      "contrast-unmeasured on a11y fixtures (3 element(s) on a colour axe cannot parse (color(--brand 0.205 0 0), color(--brand 0.4 0 0)), so contrast was never measured there — give the color() token a value axe-core can parse)",
    );
  });

  it("does not report text axe is merely unsure of: a gradient", () => {
    expect(targetsOf("contrast-unmeasured")).not.toContain("#gradient-text");
    expect(targetsOf("color-contrast")).not.toContain("#gradient-text");
  });

  it("counts the unparseable colour inside a cross-origin frame, and does not fail on it", () => {
    type Dropped = { route: string; count: number; rules: string[] };
    const dropped =
      (result?.details as { frameNodesDropped?: Dropped[] } | undefined)?.frameNodesDropped ?? [];
    expect(dropped.find((d) => d.route === "a11y fixtures")).toEqual({
      route: "a11y fixtures",
      count: 1,
      rules: ["contrast-unmeasured"],
    });
    expect(targetsOf("contrast-unmeasured").some((t) => t.startsWith("#xo-unparseable"))).toBe(
      false,
    );
  });

  it("fails the Hero shape — a white CTA over the colour — as a thrown rule, with axe's message and the remedy", () => {
    const hero = all().filter((v) => v.route === "/hero");
    expect(hero.map((v) => v.id)).toEqual(["rule-errored"]);
    expect(hero[0]?.help).toBe(
      'axe could not run "color-contrast": Unable to parse color "color(--brand 0.205 0 0)" Skipping color-contrast rule. — give the color() token a value axe-core can parse',
    );
    expect(result?.summary).toContain(
      'rule-errored on /hero (axe could not run "color-contrast": Unable to parse color "color(--brand 0.205 0 0)"',
    );
  });

  it("records how many nodes each rule measured, per route — none for contrast where the rule threw", () => {
    type Measured = { route: string; ruleNodes: Record<string, number> };
    const measured = (result?.details as { measured?: Measured[] } | undefined)?.measured ?? [];
    expect(measured.map((m) => m.route)).toEqual([
      "a11y fixtures",
      "animate-in demo",
      "/hero",
      "/xo-crash",
      "/both-crash",
      "/so-crash",
    ]);
    // #plain-text and the h1 at least; the band, the reveal and the gradient
    // are not passes.
    expect(measured[0]?.ruleNodes["color-contrast"]).toBeGreaterThanOrEqual(2);
    // The thrown rule measured nothing on the whole page, #above included.
    expect(measured[2]?.ruleNodes["color-contrast"] ?? 0).toBe(0);
    // A crash inside a third party's frame costs the site none of its own:
    // the h1 and #site-plain were measured and passed.
    expect(measured[3]?.ruleNodes["color-contrast"]).toBeGreaterThanOrEqual(2);
  });

  it("counts a rule that threw inside a third party's frame, and keeps the site's own results for that rule", () => {
    const xo = all().filter((v) => v.route === "/xo-crash");
    expect(xo.map((v) => v.id)).toEqual(["color-contrast"]);
    expect(targetsOf("color-contrast")).toContain("#site-faint");
    // The site's gradient text is uncertain, not crashed: nobody's finding.
    expect(
      all().some((v) => (v.nodes ?? []).some((n) => (n.target ?? []).includes("#site-gradient"))),
    ).toBe(false);
    type Dropped = { route: string; count: number; rules: string[] };
    const dropped =
      (result?.details as { frameNodesDropped?: Dropped[] } | undefined)?.frameNodesDropped ?? [];
    expect(dropped.find((d) => d.route === "/xo-crash")).toEqual({
      route: "/xo-crash",
      count: 1,
      rules: ["rule-errored"],
    });
  });

  it("fails the site's own crash even beside a third party's, and a crash in its own same-origin frame", () => {
    const both = all().filter((v) => v.route === "/both-crash");
    expect(both.map((v) => v.id)).toEqual(["rule-errored"]);
    // The site's crash node, not the frame's.
    expect(both[0]?.nodes?.map((n) => n.target?.length)).toEqual([1]);
    type Dropped = { route: string; count: number; rules: string[] };
    const dropped =
      (result?.details as { frameNodesDropped?: Dropped[] } | undefined)?.frameNodesDropped ?? [];
    expect(dropped.find((d) => d.route === "/both-crash")).toEqual({
      route: "/both-crash",
      count: 1,
      rules: ["rule-errored"],
    });
    const own = all().filter((v) => v.route === "/so-crash");
    expect(own.map((v) => v.id)).toEqual(["rule-errored"]);
    expect(own[0]?.nodes?.[0]?.target?.[0]).toBe("#so-crash");
  });
});

describe("audits/a11y — each #888 finding fails the audit on its own (#916 review)", () => {
  let siteU = "";
  let siteE = "";
  let unmeasured: AuditResult | undefined;
  let errored: AuditResult | undefined;

  beforeAll(async () => {
    siteU = await makeFixtureSite(SITE_U);
    siteE = await makeFixtureSite(SITE_E);
    unmeasured = await a11yAudit({ site: { path: siteU }, spawn: livePlaywright });
    errored = await a11yAudit({ site: { path: siteE }, spawn: livePlaywright });
  }, 240_000);

  afterAll(async () => {
    if (siteU) await rm(siteU, { recursive: true, force: true });
    if (siteE) await rm(siteE, { recursive: true, force: true });
  });

  const violationsOf = (r: AuditResult | undefined): Violation[] =>
    (r?.details as { violations?: Violation[] } | undefined)?.violations ?? [];

  it("fails on contrast-unmeasured alone, found on a route other than the first", () => {
    expect(violationsOf(unmeasured).map((v) => `${v.id} on ${v.route}`)).toEqual([
      "contrast-unmeasured on animate-in demo",
    ]);
    expect(unmeasured?.status).toBe("fail");
    expect((unmeasured?.details as { byImpact?: unknown } | undefined)?.byImpact).toEqual({
      serious: 1,
    });
  });

  it("fails on rule-errored alone, for a rule that is not color-contrast, and names each rule that threw", () => {
    const found = violationsOf(errored);
    expect(found.map((v) => `${v.id} on ${v.route}: ${v.help ?? ""}`).sort()).toEqual([
      'rule-errored on /title-throws: axe could not run "document-title": fixture: document.title threw Skipping document-title rule.',
      'rule-errored on /two-crashes: axe could not run "color-contrast": Unable to parse color "color(--brand 0.205 0 0)" Skipping color-contrast rule. — give the color() token a value axe-core can parse',
      'rule-errored on /two-crashes: axe could not run "document-title": fixture: document.title threw Skipping document-title rule.',
    ]);
    expect(errored?.status).toBe("fail");
    // Two different rules on one route are two entries in the summary, not
    // one folded under the first rule's message.
    expect(errored?.summary).toContain(
      'rule-errored on /two-crashes (axe could not run "color-contrast"',
    );
    expect(errored?.summary).toContain(
      'rule-errored on /two-crashes (axe could not run "document-title"',
    );
  });
});

describe("audits/a11y — text the same colour as its ground fails, run for real (#2322)", () => {
  let siteQ = "";
  let siteK = "";
  let equal: AuditResult | undefined;
  let unsure: AuditResult | undefined;

  beforeAll(async () => {
    siteQ = await makeFixtureSite(SITE_Q);
    siteK = await makeFixtureSite(SITE_K);
    equal = await a11yAudit({ site: { path: siteQ }, spawn: livePlaywright });
    unsure = await a11yAudit({ site: { path: siteK }, spawn: livePlaywright });
  }, 240_000);

  afterAll(async () => {
    if (siteQ) await rm(siteQ, { recursive: true, force: true });
    if (siteK) await rm(siteK, { recursive: true, force: true });
  });

  const violationsOf = (r: AuditResult | undefined): Array<Violation & { impact?: string }> =>
    (r?.details as { violations?: Array<Violation & { impact?: string }> } | undefined)
      ?.violations ?? [];

  const INVISIBLE_TARGETS = [
    "#same-text",
    "#black-band",
    "#bare-transparent",
    "#half-white",
    "#white-fill",
    "#no-fill",
    "#mid-tone",
    "#mixed",
    "#icon-link",
    "#empty-field",
    "#truncated",
    "#clamped",
    "#fixed-height",
    "#ancestor-clip",
    "#scrolled-white",
    "#same-frame p",
    "#shadow-host,#shadow-text",
  ];

  it("fails every invisible 1:1 node as contrast-equal, at serious, and nothing else", () => {
    const found = violationsOf(equal);
    expect(found.map((v) => `${v.id} on ${v.route}`)).toEqual(["contrast-equal on /contact"]);
    expect(found[0]?.impact).toBe("serious");
    // The shadow node keeps axe's nested target, `[["#shadow-host", "#shadow-text"]]`.
    expect((found[0]?.nodes ?? []).map((n) => (n.target ?? []).join(" "))).toEqual(
      INVISIBLE_TARGETS,
    );
    expect(equal?.status).toBe("fail");
    expect((equal?.details as { byImpact?: unknown } | undefined)?.byImpact).toEqual({
      serious: 1,
    });
    // Nothing invisible was let through as visible.
    expect(
      (equal?.details as { equalRatioVisible?: unknown[] } | undefined)?.equalRatioVisible,
    ).toEqual([]);
  });

  it("names the count, the colours axe measured at 1:1 and the remedy on the summary line", () => {
    expect(equal?.summary).toContain(
      `contrast-equal on /contact (${INVISIBLE_TARGETS.length - 1} element(s) the same colour as the background behind them (1:1 contrast: #ffffff on #ffffff, #000000 on #000000`,
    );
    expect(equal?.summary).toContain(
      "so they cannot be seen — give the text a colour that contrasts with that background; 1 more element(s) axe measured at 1:1 that the pixel check could not confirm (1 in a frame) — look at each)",
    );
    // The artifact says which one (#2330).
    const nodes = violationsOf(equal)[0]?.nodes as Array<{
      target?: string[];
      unconfirmed?: string;
    }>;
    expect(
      nodes.filter((n) => n.unconfirmed).map((n) => [n.target?.join(" "), n.unconfirmed]),
    ).toEqual([["#same-frame p", "unresolved"]]);
  });

  it("passes text axe is merely unsure of, and visible text it measured at 1:1", () => {
    expect(violationsOf(unsure)).toEqual([]);
    expect(unsure?.status).toBe("pass");
  });

  it("names each visible 1:1 node and why it passed: its text changes the pixels", () => {
    type Visible = { route: string; target: string[]; reason: string };
    const visible =
      (unsure?.details as { equalRatioVisible?: Visible[] } | undefined)?.equalRatioVisible ?? [];
    // Each is here only because axe measured it at 1:1: the fixtures reproduce
    // the shapes, and this proves axe met them.
    expect(visible.map((d) => `${d.route} ${d.target.join(" ")} ${d.reason}`)).toEqual([
      "/contact #outline-text drawn",
      "/contact #stroke-over-color drawn",
      "/contact #clipped-text drawn",
      "/contact #over-gradient drawn",
      "/contact #own-fill drawn",
      "/contact #shadow-visible-host,#shadow-visible drawn",
      "/contact #guests-label drawn",
      "/contact #empty-number drawn",
      "/contact #name-label drawn",
      "/contact #empty-over-gradient drawn",
      "/contact #truncated-visible drawn",
      "/contact #fixed-height-visible drawn",
      "/contact #x-clip-visible drawn",
      "/contact #ancestor-clip-visible drawn",
      "/contact #scrolled-out drawn",
      "/contact #overflowing drawn",
      "/home-hero #nav-link drawn",
      "/popup #moved unsettled",
      "/slide #moved unsettled",
    ]);
  });
});

/**
 * #2322: the pixel check hides a node's text paint and must put back exactly
 * what it replaced, or the rest of the scan reads a page the site never
 * served. Run in Chromium twice: on a page whose inline styles are written
 * the way Chromium spells them, so the markup itself must come back byte for
 * byte; and under a strict CSP sent as a header, which refuses a `style`
 * attribute written as text but not the CSSOM, with the page's own inline
 * styles set by its script the way a framework sets them.
 */
describe("audits/a11y — hideTextPaint hides only text paint and restores it exactly (#2322)", () => {
  let browser: Browser | undefined;
  type Paint = {
    color: string;
    fill: string;
    stroke: string;
    shadow: string;
    bgImage: string;
    bgColor: string;
  };
  type Read = {
    before: string;
    after: string;
    inline: Array<[string, boolean, string]>;
    inlineAfter: Array<[string, boolean, string]>;
    hidden: Record<string, Paint>;
    regions: {
      node: ReturnType<typeof ownTextRegions>;
      word: { left: number; top: number; width: number };
      lead: ReturnType<typeof ownTextRegions>;
      leadWordLeft: number;
      leadBRight: number;
      empty: ReturnType<typeof ownTextRegions>;
      spill: ReturnType<typeof ownTextRegions>;
      scrolled: ReturnType<typeof ownTextRegions>;
    };
  };
  const reads: Record<"plain" | "csp", Read | undefined> = { plain: undefined, csp: undefined };
  const BODY = `<div id="clip" style="background-image: linear-gradient(red, blue); background-clip: text; color: transparent;"><p id="node" style="color: red !important; -webkit-text-fill-color: rgb(255, 0, 0); -webkit-text-stroke-color: rgb(0, 0, 255); text-shadow: rgb(0, 0, 0) 1px 1px; margin: 4px;">Node <span id="child">child</span> <img id="icon" alt="" width="4" height="4"></p></div><p id="sibling">Sibling</p><p id="lead"><b id="lead-b">x</b> lead text</p><p id="spill" style="height: 2px; margin: 0px 0px 24px;">Spilling text</p><div id="scrolled" style="overflow-x: auto; white-space: nowrap; width: 150px;">Scrolled text<span style="display: inline-block; width: 600px;"></span></div><div id="plain-parent" style="background: rgb(238, 238, 238);"><p id="bare">Bare <b id="bold">bold</b></p></div>`;

  beforeAll(async () => {
    browser = await chromium.launch();
    for (const mode of ["plain", "csp"] as const) {
      const page = await browser.newPage();
      if (mode === "plain") {
        await page.setContent(`<!doctype html><html><body>${BODY}</body></html>`);
      } else {
        // The same styles, set by the page's script through the CSSOM: the
        // markup's attributes are refused by the header, so they are moved.
        const markup = BODY.replace(/ style="([^"]*)"/g, ' data-css="$1"');
        await page.route("http://fixture.test/", (route) =>
          route.fulfill({
            contentType: "text/html",
            headers: { "content-security-policy": "style-src 'self'" },
            body: `<!doctype html><html><body>${markup}<script>for (const e of document.querySelectorAll("[data-css]")) { e.style.cssText = e.dataset.css; e.removeAttribute("data-css"); }</script></body></html>`,
          }),
        );
        await page.goto("http://fixture.test/");
      }
      reads[mode] = await page.evaluate(
        ([hideSrc, restoreSrc, regionsSrc, forceSrc]) => {
          const regionsOf = new Function(`return (${regionsSrc});`)() as typeof ownTextRegions;
          const node = document.getElementById("node")!;
          const word = document.createRange();
          word.setStart(node.firstChild!, 0);
          word.setEnd(node.firstChild!, 4);
          const nodeBox = node.getBoundingClientRect();
          const wordBox = word.getBoundingClientRect();
          const lead = document.getElementById("lead")!;
          const leadBox = lead.getBoundingClientRect();
          const leadWord = document.createRange();
          leadWord.setStart(lead.lastChild!, 1);
          leadWord.setEnd(lead.lastChild!, 5);
          const regions = {
            node: regionsOf(node),
            word: {
              left: wordBox.left - nodeBox.left,
              top: wordBox.top - nodeBox.top,
              width: wordBox.width,
            },
            lead: regionsOf(lead),
            leadWordLeft: leadWord.getBoundingClientRect().left - leadBox.left,
            leadBRight:
              document.getElementById("lead-b")!.getBoundingClientRect().right - leadBox.left,
            empty: regionsOf(document.getElementById("icon")!),
            spill: regionsOf(document.getElementById("spill")!),
            scrolled: (() => {
              const row = document.getElementById("scrolled")!;
              row.scrollLeft = 400;
              const read = regionsOf(row);
              row.scrollLeft = 0;
              return read;
            })(),
          };
          const hide = new Function(`return (${hideSrc});`)() as typeof hideTextPaint;
          const restore = new Function(`return (${restoreSrc});`)() as typeof restoreTextPaint;
          const force = new Function(`return (${forceSrc});`)() as typeof forceTextPaint;
          const pick = (id: string) => {
            const c = window.getComputedStyle(document.getElementById(id)!);
            return {
              color: c.color,
              fill: c.getPropertyValue("-webkit-text-fill-color"),
              stroke: c.getPropertyValue("-webkit-text-stroke-color"),
              shadow: c.textShadow,
              bgImage: c.backgroundImage,
              bgColor: c.backgroundColor,
            };
          };
          const inline = () =>
            Array.from(document.body.querySelectorAll("[id]")).map(
              (e) =>
                [e.id, e.hasAttribute("style"), (e as HTMLElement).style.cssText] as [
                  string,
                  boolean,
                  string,
                ],
            );
          const before = document.body.innerHTML;
          const inlineBefore = inline();
          const hidden: Record<string, ReturnType<typeof pick>> = {};
          const saved1 = hide(document.getElementById("node")!);
          for (const id of ["node", "child", "clip", "sibling"]) hidden[id] = pick(id);
          force(document.getElementById("node")!, "rgb(0, 128, 0)");
          hidden.forced = pick("node");
          restore(saved1);
          const saved2 = hide(document.getElementById("bare")!);
          for (const id of ["bare", "bold", "plain-parent"]) hidden[id] = pick(id);
          restore(saved2);
          return {
            regions,
            before,
            after: document.body.innerHTML,
            inline: inlineBefore,
            inlineAfter: inline(),
            hidden,
          };
        },
        [
          hideTextPaint.toString(),
          restoreTextPaint.toString(),
          ownTextRegions.toString(),
          forceTextPaint.toString(),
        ],
      );
      await page.close();
    }
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  });

  const clear = "rgba(0, 0, 0, 0)";

  for (const mode of ["plain", "csp"] as const) {
    it(`hides the node's own text paint, its own fill and stroke colours too, and a clipped ancestor's background (${mode})`, () => {
      const read = reads[mode];
      for (const id of ["node", "bare"]) {
        expect(read?.hidden[id]).toMatchObject({
          color: clear,
          fill: clear,
          stroke: clear,
          shadow: "none",
        });
      }
      expect(read?.hidden.forced).toMatchObject({
        color: "rgb(0, 128, 0)",
        fill: "rgb(0, 128, 0)",
      });
      expect(read?.hidden.clip).toMatchObject({ bgImage: "none", bgColor: clear });
    });

    it(`leaves everything else alone: descendants' paint, a sibling, an unclipped ancestor's background (${mode})`, () => {
      const read = reads[mode];
      // Each descendant keeps the paint it inherited: a link or an icon inside
      // the node is not the node's text (#2322 review, round 3).
      expect(read?.hidden.child).toMatchObject({
        color: "rgb(255, 0, 0)",
        fill: "rgb(255, 0, 0)",
        stroke: "rgb(0, 0, 255)",
      });
      expect(read?.hidden.bold).toMatchObject({ color: "rgb(0, 0, 0)", fill: "rgb(0, 0, 0)" });
      expect(read?.hidden.sibling?.color).toBe("rgb(0, 0, 0)");
      expect(read?.hidden["plain-parent"]?.bgColor).toBe("rgb(238, 238, 238)");
      expect(read?.hidden["plain-parent"]?.bgImage).toBe("none");
    });

    it(`measures where the node's own text paints: no edge spaces, padded by its shadow, none for no text, spill and scrolled-out flagged (${mode})`, () => {
      const read = reads[mode];
      // "Node " then a <span>: one box over "Node" alone, padded by 1px plus
      // the shadow's two 1px lengths, from the node's own border box.
      const r = read!.regions;
      expect(r.node.overflows).toBe(false);
      expect(r.node.regions).toHaveLength(1);
      const [left, top, width] = r.node.regions![0]!;
      expect(left).toBeCloseTo(r.word.left - 3, 3);
      expect(top).toBeCloseTo(r.word.top - 3, 3);
      expect(width).toBeCloseTo(r.word.width + 6, 3);
      // Not a leading space either: it abuts the <b> before it. Padded by 1px.
      expect(r.lead.regions).toHaveLength(1);
      expect(r.lead.regions![0]![0]).toBeCloseTo(r.leadWordLeft - 1, 3);
      expect(r.lead.regions![0]![0]).toBeGreaterThan(r.leadBRight);
      // No text of its own: the whole box.
      expect(r.empty).toEqual({ regions: null, overflows: false, view: null });
      // Text spilling from a box 2px tall: its screenshot cannot show it.
      expect(r.spill.overflows).toBe(true);
      // Its own text scrolled out of a scrolling row: the box clips it, so it
      // spills nowhere, but none of it is left to compare (review round 6).
      expect(r.scrolled.overflows).toBe(true);
    });

    it(`restores every inline declaration, its order and priority, and no style attribute where none was (${mode})`, () => {
      const read = reads[mode];
      // Not vacuous: the page had inline styles, important ones among them.
      expect(read?.inline.find(([id]) => id === "node")?.[2]).toContain("color: red !important");
      expect(read?.inlineAfter).toEqual(read?.inline);
      expect(read?.after).toBe(read?.before);
    });
  }
});

/**
 * #1515: the `none`-specific remedy, end to end. Since FAKE_COLOUR (#1514) the
 * suites above meet only `none`-free colours and so assert only the generic
 * remedy, while fleet sites on axe <= 4.13 still get the `none` one for every
 * none-hued token. SITE_N plants UNPARSEABLE_NONE_BG in both of #888's shapes:
 * per node on the second fixture route (`contrast-unmeasured`), and beneath a
 * white CTA on `/hero-none` (`rule-errored`).
 */
const SITE_N: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": plainPage("Fixtures"),
    "/dev/animate-in": sitePage(
      "Animate-in",
      `${FAKE_COLOUR}<p id="none-band" data-fake-bg="${UNPARSEABLE_NONE_BG}" style="background-color: oklch(0.205 0 none); color: #fff">${T}</p>`,
    ),
    "/": plainPage("Home"),
    "/hero-none": sitePage(
      "Hero none",
      HERO_SECTION.replace(
        `data-fake-bg="${UNPARSEABLE_BG}"`,
        `data-fake-bg="${UNPARSEABLE_NONE_BG}"`,
      ),
    ),
  },
  a11yRoutes: ["/hero-none"],
};

describe("audits/a11y — a colour with a none component gets the none remedy, run for real (#1515)", () => {
  let site = "";
  let result: AuditResult | undefined;

  beforeAll(async () => {
    site = await makeFixtureSite(SITE_N);
    result = await a11yAudit({ site: { path: site }, spawn: livePlaywright });
  }, 180_000);

  afterAll(async () => {
    if (site) await rm(site, { recursive: true, force: true });
  });

  const NONE_REMEDY =
    'write 0 for "none" in the color() token (browsers already render none as 0, so nothing on screen changes)';

  it("names the none remedy for an unmeasured node and for a thrown rule", () => {
    const found = (result?.details as { violations?: Violation[] } | undefined)?.violations ?? [];
    expect(found.map((v) => `${v.id} on ${v.route}: ${v.help ?? ""}`).sort()).toEqual([
      `contrast-unmeasured on animate-in demo: 1 element(s) on a colour axe cannot parse (${UNPARSEABLE_NONE_BG}), so contrast was never measured there — ${NONE_REMEDY}`,
      `rule-errored on /hero-none: axe could not run "color-contrast": Unable to parse color "${UNPARSEABLE_NONE_BG}" Skipping color-contrast rule. — ${NONE_REMEDY}`,
    ]);
    expect(result?.status).toBe("fail");
  });
});

/**
 * #949. A CSP whose style-src has no 'unsafe-inline' refuses a <style> element,
 * and the spec used to inject its motion-freezing sheet as one: the injection
 * threw and the whole audit failed with no results. The page here has that
 * CSP and one transition, started on load, from #111 to #aaa over 30 s:
 *
 *   - frozen, the transition jumps to #aaa (2.32:1 on white), so a
 *     color-contrast violation on `#fade` is positive evidence the sheet
 *     applied under this CSP, not merely that nothing threw;
 *   - left running, the reveal pass would wait its 5 s on it and report it
 *     unsettled.
 *
 * `#keyframes` is the other half of the sheet. Its colour is #aaa, and a 30 s
 * keyframe animation holds it at #111; the page adopts that rule itself, as a
 * constructed sheet, which is the one way this CSP lets a page style an
 * element at all. It fails contrast only if `animation: none` applied AND the
 * freeze kept the page's own adopted sheet beside its own.
 *
 * The canary image, blocked by img-src, proves the report channel is live, so
 * "no style-src report" is a measurement and not silence.
 */
const STRICT_STYLE_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Strict styles</title></head>
<body><main><h1>Strict styles</h1><p id="fade">${"Text that transitions to a pale grey. ".repeat(3)}</p>
<p id="keyframes">${"Text whose keyframe animation holds it dark. ".repeat(3)}</p>
<img src="CROSS_ORIGIN/canary.png" alt=""></main>
<script>
const own = new CSSStyleSheet();
own.replaceSync("@keyframes hold-dark { from { color: #111 } to { color: #111 } } #keyframes { color: #aaa; animation: hold-dark 30s linear }");
document.adoptedStyleSheets = [own];
const p = document.getElementById("fade");
p.style.transition = "color 30s linear";
p.style.color = "#111";
requestAnimationFrame(() => requestAnimationFrame(() => { p.style.color = "#aaa"; }));
</script></body></html>`;
const SITE_S: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": plainPage("Fixtures"),
    "/dev/animate-in": plainPage("Animate-in"),
    "/": plainPage("Home"),
    "/strict-styles": STRICT_STYLE_PAGE,
  },
  a11yRoutes: ["/strict-styles"],
  styleSrc: "'self'",
};

describe("audits/a11y — a CSP without 'unsafe-inline' in style-src (#949)", () => {
  let site = "";
  let result: AuditResult | undefined;

  beforeAll(async () => {
    site = await makeFixtureSite(SITE_S);
    result = await a11yAudit({ site: { path: site }, spawn: livePlaywright });
  }, 180_000);

  afterAll(async () => {
    if (site) await rm(site, { recursive: true, force: true });
  });

  const all = (): Violation[] =>
    (result?.details as { violations?: Violation[] } | undefined)?.violations ?? [];

  it("runs axe on every route instead of failing with no results", () => {
    expect(result?.summary).toMatch(
      /^a11y: 1 violations? across 3 routes \(2 fixtures \+ 1 from package\.json\)/,
    );
  });

  it("still freezes a running transition and a keyframe animation, keeping the page's own adopted sheet", () => {
    expect(all().map((v) => `${v.id} on ${v.route}`)).toEqual(["color-contrast on /strict-styles"]);
    expect(
      all()[0]
        ?.nodes?.map((n) => (n.target ?? []).join(" "))
        .sort(),
    ).toEqual(["#fade", "#keyframes"]);
    type Reveal = { route: string; unsettled?: number };
    const reveals = (result?.details as { reveals?: Reveal[] } | undefined)?.reveals ?? [];
    expect(reveals.find((r) => r.route === "/strict-styles")?.unsettled).toBe(0);
  });

  it("injects nothing the page's CSP refuses, and leaves that CSP enforced", async () => {
    const reports = await readJsonl(join(site, "csp-reports.jsonl"));
    const directives = reports.map((r) => String(r.directive).split(" ")[0] ?? "");
    expect(directives).toContain("img-src");
    expect(directives.filter((d) => d.startsWith("style-src"))).toEqual([]);
  });
});

/**
 * #905. After a Renovate bump carries a newer Playwright, the browsers on disk
 * are the old revision and every launch fails with "Executable doesn't exist".
 * Playwright prints that to stdout, and the audit summarised only stderr, which
 * held an npm warning: the operator read "no results written" and a warning
 * that had nothing to do with it. An empty PLAYWRIGHT_BROWSERS_PATH is exactly
 * that state.
 */
describe("audits/a11y — Playwright's browser is not installed (#905)", () => {
  let site = "";
  let browsers = "";
  let result: AuditResult | undefined;

  beforeAll(async () => {
    site = await makeFixtureSite(SITE_W);
    browsers = await mkdtemp(join(tmpdir(), "reddoor-a11y-no-browsers-"));
    const withoutBrowsers: SpawnFn = (cmd, args, opts) =>
      livePlaywright(cmd, args, {
        ...opts,
        env: { ...opts?.env, PLAYWRIGHT_BROWSERS_PATH: browsers },
      });
    result = await a11yAudit({ site: { path: site }, spawn: withoutBrowsers });
  }, 180_000);

  afterAll(async () => {
    if (site) await rm(site, { recursive: true, force: true });
    if (browsers) await rm(browsers, { recursive: true, force: true });
  });

  it("fails, naming the missing executable and the command that installs it", () => {
    expect(result?.status).toBe("fail");
    expect(result?.summary).toContain("Playwright's browser is not installed");
    expect(result?.summary).toContain(`${browsers}/chromium`);
    expect(result?.summary).toContain("npx playwright install chromium");
    expect(result?.summary).not.toContain("npm warn");
  });
});

/**
 * #1018. The #949 fixture above proves the frozen sheet applies to elements;
 * nothing there animates a pseudo-element, so `*::before,*::after` was held by
 * no test. This runs freezeMotion itself in Chromium and reads the computed
 * style of an element and both of its pseudo-elements, each with a running
 * transition and a keyframe animation.
 */
describe("audits/a11y — freezeMotion reaches ::before and ::after (#1018)", () => {
  let browser: Browser | undefined;
  type Computed = { transitionProperty: string; animationName: string };
  let computed: Record<string, Computed> = {};

  beforeAll(async () => {
    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.setContent(`<!doctype html><html><head><style>
      @keyframes spin { from { opacity: 0.2 } to { opacity: 1 } }
      #target, #target::before, #target::after {
        transition: color 30s linear;
        animation: spin 30s linear infinite;
      }
      #target::before { content: "before"; }
      #target::after { content: "after"; }
    </style></head><body><p id="target">text</p></body></html>`);
    await page.evaluate(freezeMotion);
    computed = await page.evaluate(() => {
      const el = document.getElementById("target") as Element;
      const read = (pseudo: string | null) => {
        const style = getComputedStyle(el, pseudo);
        return { transitionProperty: style.transitionProperty, animationName: style.animationName };
      };
      return { element: read(null), before: read("::before"), after: read("::after") };
    });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  });

  it("cancels the transition and the animation on the element and both pseudo-elements", () => {
    const frozen = { transitionProperty: "none", animationName: "none" };
    expect(computed).toEqual({ element: frozen, before: frozen, after: frozen });
  });
});

/**
 * A blend mode axe has no function for (vida-legacy-foundation's grain
 * overlays, `mix-blend-plus-lighter`). axe's color-contrast throws
 * `blendFunctions[blendMode] is not a function` on the first text node whose
 * backdrop carries it, and the throw skips the rule for the whole document.
 *
 *   - SITE_B: `/grain` holds two paragraphs over a plus-lighter grain and one
 *     plain paragraph beside it. The grain's text is not measured, and says
 *     so; the plain paragraph and the h1 still are. `/grain-link` puts a link
 *     in the grain's text, which crashes link-in-text-block too, so two rules
 *     are re-run around, each with its own exclusions. `/xo-grain` holds the
 *     grain only inside a cross-origin frame: that crash is the third party's,
 *     counted by the frame split and never re-run around. `/grain-darker`
 *     crashes on a blend mode other than plus-lighter (see FAKE_BLEND), which
 *     is re-run around and named. Nothing else is wrong with these pages, so
 *     the site must not fail.
 *   - SITE_BF: pages whose own contrast is wrong beside the grain, which a
 *     rule skipped for the whole document would never find. `/grain-faint`:
 *     `#faint` (#aaa on white), a none-hued colour (#888's incomplete shape),
 *     and faint text inside a same-origin frame. `/grain-wrap`: the crash is
 *     filed on a wrapper with text of its own, then on its first child, and
 *     faint text 200px below the grain is its second child; excluding the
 *     wrapper's subtree would drop it. `/grain-shadow`: the crash is filed on
 *     a shadow host whose shadow root holds faint text, so it is not excluded
 *     and fails. `/grain-hero`: after the grain is re-run around, the Hero's
 *     unparseable colour crashes the rule, which must still fail.
 *   - SITE_CAP: 25 paragraphs over the grain are re-run around one run at a
 *     time and pass; the 26th is past BLEND_RERUN_MAX and fails.
 */
const GRAIN = `<div class="grain" style="pointer-events: none; position: absolute; inset: 0; opacity: 0.2; mix-blend-mode: plus-lighter; background: #888"></div>`;
const GRAIN_BAND = `<section id="grain-band" style="position: relative; background: #172303; color: #fff; padding: 24px">${GRAIN}<p id="over-grain" style="position: relative">${T}</p><p id="over-grain-2" style="position: relative">${T}</p></section>`;
// Chromium renders no blend mode axe lacks but plus-lighter (plus-darker is
// WebKit's), so /grain-darker reports one: getComputedStyle answers
// "plus-darker" for the element marked data-fake-blend, and axe's blend
// lookup throws on it exactly as it does on plus-lighter.
const FAKE_BLEND = `<script>{ const gcs = window.getComputedStyle; window.getComputedStyle = function (el, pseudo) { const s = gcs.call(window, el, pseudo); const mode = el instanceof Element ? el.getAttribute("data-fake-blend") : null; if (!mode) return s; return new Proxy(s, { get(t, k) { if (k === "mixBlendMode") return mode; if (k === "getPropertyValue") return (p) => (p === "mix-blend-mode" ? mode : t.getPropertyValue(p)); const v = Reflect.get(t, k, t); return typeof v === "function" ? v.bind(t) : v; } }); }; }</script>`;
// The DOM changing between axe runs, made deterministic by counting the
// spec's own lookups of the crashed heading's selector. Without swap, a
// second h2 with faint text is appended at the first lookup, and that
// selector now matches both. With swap, at the fourth lookup (the spec has
// checked the node and taken hold of it, and the re-run is re-including
// children just before axe starts), the faint h2 is appended and the crashed
// one removed, so the selector names one element again, but not the one
// that crashed (a carousel re-render).
const lateH2 = (swap: boolean): string =>
  `<script>{ const qs = Document.prototype.querySelector; let n = 0; document.querySelector = function (s) { const el = qs.call(this, s); if (el && el.tagName === "H2" && ++n === ${swap ? 4 : 1}) { const late = document.createElement("section"); late.innerHTML = '<h2 id="late-h2" style="color: #aaa">${T}</h2>'; qs.call(document, "main").append(late); if (${swap}) el.remove(); } return el; }; }</script>`;
const grainOf = (n: number): string =>
  `<section style="position: relative; background: #172303; color: #fff; padding: 24px">${GRAIN}${Array.from({ length: n }, (_, i) => `<p id="g${i}" style="position: relative">${T}</p>`).join("")}</section>`;
const SITE_B: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": plainPage("Fixtures"),
    "/dev/animate-in": plainPage("Animate-in"),
    "/": plainPage("Home"),
    "/grain": sitePage("Grain", `<p id="plain">${T}</p>${GRAIN_BAND}`),
    "/grain-link": sitePage(
      "Grain link",
      `<section style="position: relative; background: #172303; color: #fff; padding: 24px">${GRAIN}<p id="link-para" style="position: relative">${T} <a id="grain-link" href="#more" style="color: inherit; text-decoration: none">Read more</a></p></section>`,
    ),
    "/xo-grain": sitePage(
      "Third-party grain",
      `<p id="xo-plain">${T}</p><iframe id="xo-grain" title="Widget" src="CROSS_ORIGIN/grain.html"></iframe>`,
    ),
    "/grain-darker": sitePage(
      "Grain in another blend mode",
      `${FAKE_BLEND}<section style="position: relative; background: #172303; color: #fff; padding: 24px"><div class="grain" data-fake-blend="plus-darker" style="pointer-events: none; position: absolute; inset: 0; opacity: 0.2; mix-blend-mode: multiply; background: #888"></div><p id="darker-para" style="position: relative">${T}</p></section>`,
    ),
  },
  a11yRoutes: ["/grain", "/grain-link", "/xo-grain", "/grain-darker"],
};
const SITE_BF: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": plainPage("Fixtures"),
    "/dev/animate-in": plainPage("Animate-in"),
    "/": plainPage("Home"),
    "/grain-faint": sitePage(
      "Grain beside faint text",
      `<p id="faint" style="color: #aaa">${T}</p>${FAKE_COLOUR}<p id="grain-fg" data-fake-fg="${UNPARSEABLE_FG}" style="color: oklch(0.4 0 none)">${T}</p><iframe id="own-faint" title="Our page" src="/own-faint"></iframe>${GRAIN_BAND}`,
    ),
    "/own-faint": sitePage("Own faint", `<p id="faint-in-frame" style="color: #aaa">${T}</p>`),
    "/grain-wrap": sitePage(
      "Grain over a wrapper",
      `<section style="position: relative; background: #fff; color: #000"><div class="grain" style="pointer-events: none; position: absolute; top: 0; left: 0; right: 0; height: 60px; opacity: 0.2; mix-blend-mode: plus-lighter; background: #888"></div><div id="wrap" style="position: relative">Intro words here<span id="wrap-lead" style="display: block">${T}</span><p id="wrap-faint" style="color: #aaa; margin-top: 200px">${T}</p></div></section><p id="after-faint" style="color: #aaa">${T}</p>`,
    ),
    "/grain-hero": sitePage("Grain then Hero", `${GRAIN_BAND}${HERO_SECTION}`),
    "/grain-shadow": sitePage(
      "Grain over a shadow host",
      `<section style="position: relative; background: #fff; color: #000">${GRAIN}<p id="shadow-lead" style="position: relative">${T}</p><x-host id="host" style="position: relative; display: block">Slotted text</x-host></section><script>customElements.define("x-host", class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = '<slot></slot><p id="shadow-faint" style="color: #aaa; margin-top: 200px">${T}</p>'; } });</script>`,
    ),
    "/grain-late": sitePage(
      "Grain, then a late heading",
      `${lateH2(false)}<section style="position: relative; background: #172303; color: #fff; padding: 24px">${GRAIN}<h2 style="position: relative">${T}</h2></section>`,
    ),
    "/grain-swap": sitePage(
      "Grain, then a swapped heading",
      `${lateH2(true)}<section style="position: relative; background: #172303; color: #fff; padding: 24px">${GRAIN}<h2 style="position: relative">${T}</h2></section>`,
    ),
    "/grain-host-first": sitePage(
      "Grain over a shadow host first",
      `<section style="position: relative; background: #fff; color: #000">${GRAIN}<x-host id="host-first" style="position: relative; display: block">Slotted text</x-host></section><iframe id="own-faint-2" title="Our page" src="/own-faint"></iframe><script>customElements.define("x-host", class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: "open" }).innerHTML = "<slot></slot>"; } });</script>`,
    ),
  },
  a11yRoutes: [
    "/grain-faint",
    "/grain-wrap",
    "/grain-hero",
    "/grain-shadow",
    "/grain-late",
    "/grain-swap",
    "/grain-host-first",
  ],
};
const SITE_CAP: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": plainPage("Fixtures"),
    "/dev/animate-in": plainPage("Animate-in"),
    "/": plainPage("Home"),
    "/grain-25": sitePage("Grain 25", grainOf(25)),
    "/grain-26": sitePage("Grain 26", grainOf(26)),
  },
  a11yRoutes: ["/grain-25", "/grain-26"],
};

describe("audits/a11y — a blend mode axe cannot compute is not measured, not a failure", () => {
  let siteB = "";
  let siteBF = "";
  let siteCap = "";
  let grain: AuditResult | undefined;
  let grainFaint: AuditResult | undefined;
  let cap: AuditResult | undefined;

  beforeAll(async () => {
    siteB = await makeFixtureSite(SITE_B);
    siteBF = await makeFixtureSite(SITE_BF);
    siteCap = await makeFixtureSite(SITE_CAP);
    grain = await a11yAudit({ site: { path: siteB }, spawn: livePlaywright });
    grainFaint = await a11yAudit({ site: { path: siteBF }, spawn: livePlaywright });
    cap = await a11yAudit({ site: { path: siteCap }, spawn: livePlaywright });
  }, 360_000);

  afterAll(async () => {
    for (const s of [siteB, siteBF, siteCap]) if (s) await rm(s, { recursive: true, force: true });
  });

  type BlendRecord = { route: string; rule: string; blendMode: string | null; target: unknown };
  type Measured = { route: string; ruleNodes: Record<string, number> };
  type Dropped = { route: string; count: number; rules: string[] };
  const violationsOf = (r: AuditResult | undefined): Violation[] =>
    (r?.details as { violations?: Violation[] } | undefined)?.violations ?? [];
  const blendOf = (r: AuditResult | undefined, route: string): string[] =>
    ((r?.details as { blendUnmeasured?: BlendRecord[] } | undefined)?.blendUnmeasured ?? [])
      .filter((b) => b.route === route)
      .map((b) => `${b.rule} ${JSON.stringify(b.target)} ${b.blendMode}`)
      .sort();
  const targetsOf = (r: AuditResult | undefined, id: string, route: string): string[] =>
    violationsOf(r)
      .filter((v) => v.id === id && v.route === route)
      .flatMap((v) => (v.nodes ?? []).map((n) => (n.target ?? []).join(" ")))
      .sort();

  it("does not fail a page whose only problem is the blend mode, and warns instead", () => {
    expect(violationsOf(grain)).toEqual([]);
    expect(grain?.status).toBe("warn");
  });

  it("records each element it could not measure, with the rule and the blend mode", () => {
    expect(blendOf(grain, "/grain")).toEqual([
      'color-contrast ["#over-grain"] plus-lighter',
      'color-contrast ["#over-grain-2"] plus-lighter',
    ]);
  });

  it("re-runs each crashed rule around its own crashes: color-contrast and link-in-text-block", () => {
    // The paragraph crashes color-contrast first; re-run around it, its link
    // crashes it next. link-in-text-block only ever checks the link.
    expect(blendOf(grain, "/grain-link")).toEqual([
      'color-contrast ["#grain-link"] plus-lighter',
      'color-contrast ["#link-para"] plus-lighter',
      'link-in-text-block ["#grain-link"] plus-lighter',
    ]);
  });

  it("re-runs around a blend mode other than plus-lighter, and names it", () => {
    expect(blendOf(grain, "/grain-darker")).toEqual([
      'color-contrast ["#darker-para"] plus-darker',
    ]);
    expect(grain?.summary).toContain(
      'element(s) not measured for color-contrast — axe has no "plus-darker" blend mode: /grain-darker (1)',
    );
  });

  it("names the count, the rule, the blend mode and the route on the summary line", () => {
    expect(grain?.summary).toContain(
      'element(s) not measured for color-contrast — axe has no "plus-lighter" blend mode: /grain (2), /grain-link (',
    );
    expect(grain?.summary).toContain(
      'element(s) not measured for link-in-text-block — axe has no "plus-lighter" blend mode: /grain-link (',
    );
  });

  it("leaves a blend crash inside a cross-origin frame to the frame split: counted, not re-run around", () => {
    expect(blendOf(grain, "/xo-grain")).toEqual([]);
    const dropped =
      (grain?.details as { frameNodesDropped?: Dropped[] } | undefined)?.frameNodesDropped ?? [];
    expect(dropped.find((d) => d.route === "/xo-grain")).toEqual({
      route: "/xo-grain",
      count: 1,
      rules: ["rule-errored"],
    });
    const measured = (grain?.details as { measured?: Measured[] } | undefined)?.measured ?? [];
    expect(
      measured.find((m) => m.route === "/xo-grain")?.ruleNodes["color-contrast"],
    ).toBeGreaterThanOrEqual(2);
  });

  it("still measures the rest of the page's contrast", () => {
    const measured = (grain?.details as { measured?: Measured[] } | undefined)?.measured ?? [];
    expect(
      measured.find((m) => m.route === "/grain")?.ruleNodes["color-contrast"],
    ).toBeGreaterThanOrEqual(2);
    expect(targetsOf(grainFaint, "color-contrast", "/grain-faint")).toEqual([
      "#faint",
      "#own-faint #faint-in-frame",
    ]);
    expect(targetsOf(grainFaint, "contrast-unmeasured", "/grain-faint")).toEqual(["#grain-fg"]);
    expect(grainFaint?.status).toBe("fail");
  });

  it("measures the text inside a crashed wrapper, and leaves only the wrapper's own text unmeasured", () => {
    expect(targetsOf(grainFaint, "color-contrast", "/grain-wrap")).toEqual([
      "#after-faint",
      "#wrap-faint",
    ]);
    // #wrap-lead, the first child, sits over the grain too, so it is excluded
    // and #wrap-faint is included again as the second child on its own.
    expect(blendOf(grainFaint, "/grain-wrap")).toEqual([
      'color-contrast ["#wrap"] plus-lighter',
      'color-contrast ["#wrap-lead"] plus-lighter',
    ]);
  });

  it("still fails a crash that is not the blend mode, found after the blend crash is re-run around", () => {
    const hero = violationsOf(grainFaint).filter((v) => v.route === "/grain-hero");
    expect(hero.map((v) => v.id)).toEqual(["rule-errored"]);
    expect(hero[0]?.help).toContain('Unable to parse color "color(--brand 0.205 0 0)"');
    expect(blendOf(grainFaint, "/grain-hero")).toEqual([
      'color-contrast ["#over-grain"] plus-lighter',
      'color-contrast ["#over-grain-2"] plus-lighter',
    ]);
  });

  it("does not re-run around a crash filed on a shadow host: excluding it would drop its shadow tree", () => {
    const shadow = violationsOf(grainFaint).filter((v) => v.route === "/grain-shadow");
    expect(shadow.map((v) => `${v.id} ${JSON.stringify(v.nodes?.map((n) => n.target))}`)).toEqual([
      'rule-errored [["#host"]]',
    ]);
    expect(shadow[0]?.help).toContain("blendFunctions[blendMode] is not a function");
    // The paragraph above crashes first and is re-run around; the host
    // crashes on the re-run, and stays a crash.
    expect(blendOf(grainFaint, "/grain-shadow")).toEqual([
      'color-contrast ["#shadow-lead"] plus-lighter',
    ]);
  });

  it("keeps the crash when a crashed node's selector no longer names that one node", () => {
    const late = violationsOf(grainFaint).filter((v) => v.route === "/grain-late");
    expect(late.map((v) => v.id)).toEqual(["rule-errored"]);
    expect(late[0]?.help).toContain("blendFunctions[blendMode] is not a function");
    expect(blendOf(grainFaint, "/grain-late")).toEqual([]);
  });

  it("keeps the crash when a crashed node's selector names a different node on the re-run", () => {
    const swap = violationsOf(grainFaint).filter((v) => v.route === "/grain-swap");
    expect(swap.map((v) => v.id)).toEqual(["rule-errored"]);
    expect(blendOf(grainFaint, "/grain-swap")).toEqual([]);
  });

  it("does not re-run a rule whose first blend crash is on a shadow host", () => {
    const first = violationsOf(grainFaint).filter((v) => v.route === "/grain-host-first");
    expect(first.map((v) => `${v.id} ${JSON.stringify(v.nodes?.map((n) => n.target))}`)).toEqual([
      'color-contrast [["#own-faint-2","#faint-in-frame"]]',
      'rule-errored [["#host-first"]]',
    ]);
    expect(blendOf(grainFaint, "/grain-host-first")).toEqual([]);
  });

  it("re-runs around 25 blend crashes on one route, and fails the 26th", () => {
    expect(blendOf(cap, "/grain-25")).toHaveLength(25);
    expect(violationsOf(cap).map((v) => `${v.id} on ${v.route}`)).toEqual([
      "rule-errored on /grain-26",
    ]);
    expect(violationsOf(cap)[0]?.help).toContain("blendFunctions[blendMode] is not a function");
    expect(blendOf(cap, "/grain-26")).toHaveLength(25);
    expect(cap?.status).toBe("fail");
  });
});

/**
 * #948, run for real. The axe scan used to run on `vite dev`, where it usually
 * measured the page before the bundle hydrated. It now runs on a build the
 * audit makes itself, with `VITE_REDDOOR_GATE_FIXTURES=1`, served by the
 * site's `preview` script. The throwaway site's server records which of its
 * two modes answered each path, and its build stamps what the flag was.
 *
 * The site starts with a stale build on disk whose guard let nothing through,
 * so a run that skipped `npm run build` would serve it and 404 every fixture.
 */
const SITE_948: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": plainPage("Fixtures"),
    "/dev/animate-in": plainPage("Animate-in"),
    "/": plainPage("Home"),
  },
};

type Served = { mode: string; path: string; browser: boolean };

async function readServed(site: string): Promise<Served[]> {
  const raw = await readFile(join(site, "served.jsonl"), "utf-8").catch(() => "");
  return raw
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Served);
}

describe("audits/a11y — the axe scan runs on the gate's own production build (#948)", () => {
  let site = "";
  let result: AuditResult | undefined;
  let served: Served[] = [];
  let stamp: { fixtures?: boolean; stale?: boolean } = {};

  beforeAll(async () => {
    site = await makeFixtureSite(SITE_948);
    await writeFile(
      join(site, "build-stamp.json"),
      JSON.stringify({ fixtures: false, stale: true }),
    );
    result = await a11yAudit({ site: { path: site }, spawn: livePlaywright });
    served = (await readServed(site)).filter((s) => s.browser);
    stamp = JSON.parse(await readFile(join(site, "build-stamp.json"), "utf-8"));
  }, 180_000);

  afterAll(async () => {
    if (site) await rm(site, { recursive: true, force: true });
  });

  it("passes, having scanned both fixtures", () => {
    expect(result?.status, result?.summary).toBe("pass");
    expect(result?.summary).toBe("a11y: 0 violations across 2 routes (+1 hydration smoke)");
  });

  // Browser requests only: the dev server's readiness probe polls
  // /dev/a11y-fixtures from Node, and that is not a scan.
  it("the browser opened every axe route on the preview, never on dev", () => {
    for (const path of ["/dev/a11y-fixtures", "/dev/animate-in"]) {
      expect(served).toContainEqual({ mode: "preview", path, browser: true });
      expect(served).not.toContainEqual({ mode: "dev", path, browser: true });
    }
  });

  it("built afresh with the fixture flag, over the stale build", () => {
    expect(stamp).toEqual({ fixtures: true });
  });

  it("keeps the hydration smoke on dev for a site that has not opted it onto the preview", () => {
    expect(served).toContainEqual({ mode: "dev", path: "/", browser: true });
    expect(served).not.toContainEqual({ mode: "preview", path: "/", browser: true });
  });
});

describe("audits/a11y — a /dev guard that ignores the gate's flag fails, and says so (#948)", () => {
  let site = "";
  let result: AuditResult | undefined;

  beforeAll(async () => {
    site = await makeFixtureSite({ ...SITE_948, guardIgnoresFlag: true });
    result = await a11yAudit({ site: { path: site }, spawn: livePlaywright });
  }, 180_000);

  afterAll(async () => {
    if (site) await rm(site, { recursive: true, force: true });
  });

  it("fails on both fixtures as missing routes, and names the guard and the flag", () => {
    expect(result?.status, result?.summary).toBe("fail");
    const missing = ((result?.details as { violations?: Violation[] }).violations ?? [])
      .filter((v) => v.id === "route-missing")
      .map((v) => v.route);
    expect(missing.sort()).toEqual(["a11y fixtures", "animate-in demo"]);
    expect(result?.summary).toContain(
      "the /dev fixtures 404 on the gate's build (a11y fixtures, animate-in demo)",
    );
    expect(result?.summary).toContain("VITE_REDDOOR_GATE_FIXTURES=1");
  });
});

describe("audits/a11y — gateServer preview: one production build serves the scan and the smoke (#948, #700)", () => {
  let site = "";
  let result: AuditResult | undefined;
  let served: Served[] = [];

  beforeAll(async () => {
    site = await makeFixtureSite({ ...SITE_948, reddoor: { gateServer: "preview" } });
    result = await a11yAudit({ site: { path: site }, spawn: livePlaywright });
    served = await readServed(site);
  }, 180_000);

  afterAll(async () => {
    if (site) await rm(site, { recursive: true, force: true });
  });

  it("passes, and no dev server answered anything", () => {
    expect(result?.status, result?.summary).toBe("pass");
    expect(result?.summary).toContain("hydration smoke on a production preview");
    expect(served.filter((s) => s.mode === "dev")).toEqual([]);
    expect(served).toContainEqual({ mode: "preview", path: "/", browser: true });
    expect(served).toContainEqual({ mode: "preview", path: "/dev/a11y-fixtures", browser: true });
  });
});

/**
 * P1-27, run for real. `findFreePort` releases its port before the webServer
 * binds it, and on 2026-09-30 #1066's `build` failed seven tests in this file
 * with `EADDRINUSE … port: 40937` on a docs-only head. Here the first port the
 * audit picks is already taken, the way a parallel test's server took it, and
 * the real fixture server dies on the real EADDRINUSE.
 */
describe("audits/a11y — a port taken between the pick and the bind is retried on a fresh one (P1-27)", () => {
  const squatters: Server[] = [];
  const sites: string[] = [];

  async function squat(): Promise<number> {
    const s = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      s.once("error", reject);
      s.listen(0, () => resolve());
    });
    squatters.push(s);
    return (s.address() as { port: number }).port;
  }

  function counting(): SpawnFn & { calls: number } {
    const spawn = Object.assign(
      (async (cmd, args, opts) => {
        spawn.calls += 1;
        return livePlaywright(cmd, args, opts);
      }) as SpawnFn,
      { calls: 0 },
    );
    return spawn;
  }

  afterAll(async () => {
    portPicks.length = 0;
    await Promise.all(squatters.map((s) => new Promise((r) => s.close(r))));
    await Promise.all(sites.map((site) => rm(site, { recursive: true, force: true })));
  });

  it("still scans when the preview port was taken", async () => {
    const site = await makeFixtureSite(SITE_948);
    sites.push(site);
    portPicks.push(await squat());
    const spawn = counting();
    const result = await a11yAudit({ site: { path: site }, spawn });
    expect(result.status, result.summary).toBe("pass");
    expect(spawn.calls).toBe(2);
    expect(await readServed(site)).toContainEqual({
      mode: "preview",
      path: "/dev/a11y-fixtures",
      browser: true,
    });
  }, 180_000);

  it("still scans when the dev server's port was taken", async () => {
    const site = await makeFixtureSite(SITE_948);
    sites.push(site);
    const free = await squat();
    await new Promise((r) => squatters.pop()!.close(r));
    portPicks.push(free, await squat());
    const spawn = counting();
    const result = await a11yAudit({ site: { path: site }, spawn });
    expect(result.status, result.summary).toBe("pass");
    expect(spawn.calls).toBe(2);
    expect(await readServed(site)).toContainEqual({ mode: "dev", path: "/", browser: true });
  }, 180_000);

  it("fails at once, without a retry, when the server fails for any other reason", async () => {
    const site = await makeFixtureSite(SITE_948);
    sites.push(site);
    await writeFile(
      join(site, "build.mjs"),
      'console.error("fixture: the build broke"); process.exit(1);',
    );
    const spawn = counting();
    const result = await a11yAudit({ site: { path: site }, spawn });
    expect(result.status).toBe("fail");
    expect(result.summary).toContain("no results written");
    expect(spawn.calls).toBe(1);
  }, 180_000);
});

/**
 * #948's residual race, closed. #948 moved the scan onto a production preview,
 * but nothing between `page.goto` and axe waited for the bundle to hydrate:
 * `goto` resolves at `load`, and SvelteKit hydrates after it, from a dynamic
 * import. On roalson-interests' `/dev/a11y-fixtures` the preview gate read 208
 * twelve times and 217 twice, the two 217s scanned mid-hydration, while a
 * variant that waited for the marker read 208 ten times out of ten
 * (docs/workJournal.md, 2026-09-30, #948). The 191s were the dev gate's.
 *
 * A page here "hydrates" 2 s after `load`, the way a slow bundle would: it
 * makes two of its three faint (#aaa on white, 2.32:1) paragraphs legible and
 * then writes the starter's `html[data-hydrated]` (reddoor-starter#184), as the
 * root layout's `onMount` does, after every child has mounted. So the
 * server-rendered page has 3 contrast nodes and the hydrated page has 1
 * (`#stays-faint`). Two such routes, because a wait on the first route only
 * would pass on one. The two `/dev` fixtures write the marker at once, as
 * every route of a site that writes it does.
 *
 * The site's CSP has no 'unsafe-eval', like the starter's. Playwright evals a
 * string predicate inside the page, so a wait written as a string is refused
 * in milliseconds there and returns without waiting: measured on this page,
 * 35 ms and still faint, against 2003 ms and hydrated for a function.
 */
const HYDRATE_AFTER_LOAD_MS = 2000;

function hydratingPage(title: string, delayMs: number): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>body { margin: 0; background: #fff; color: #111; font: 16px/1.5 sans-serif; } .faint { color: #aaa; }</style></head>
<body><main><h1>${title}</h1>
<p id="fixed-a" class="faint">${T}</p>
<p id="fixed-b" class="faint">${T}</p>
<p id="stays-faint" class="faint">${T}</p>
</main>
<script>
  addEventListener("load", () => setTimeout(() => {
    for (const id of ["fixed-a", "fixed-b"]) document.getElementById(id).classList.remove("faint");
    document.documentElement.setAttribute("data-hydrated", "");
  }, ${delayMs}));
</script></body></html>`;
}

const SITE_HY: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": hydratingPage("Fixtures", 0).replaceAll('class="faint"', ""),
    "/dev/animate-in": hydratingPage("Animate-in", 0).replaceAll('class="faint"', ""),
    "/": plainPage("Home"),
    "/hydrates-late": hydratingPage("Hydrates late", HYDRATE_AFTER_LOAD_MS),
    "/hydrates-late-too": hydratingPage("Hydrates late too", HYDRATE_AFTER_LOAD_MS),
  },
  a11yRoutes: ["/hydrates-late", "/hydrates-late-too"],
};

/** A site that never writes the marker: every route is the starter's from
 *  before reddoor-starter#184. */
const SITE_NM: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": plainPage("Fixtures"),
    "/dev/animate-in": plainPage("Animate-in"),
    "/": plainPage("Home"),
    "/faint": sitePage("Faint", `<p id="faint" style="color: #aaa">${T}</p>`),
  },
  a11yRoutes: ["/faint"],
};

/** Its first route hydrates only after the wait's 5 s cap, as a cold first load
 *  can (#1932): once axe is in the page, which is always after the wait. The rest
 *  hydrate late but inside it. */
const SITE_COLD: SiteConfig = {
  pages: {
    ...SITE_HY.pages,
    "/dev/a11y-fixtures": sitePage(
      "Fixtures",
      `<p>${T}</p><script>const t = setInterval(() => { if (!window.axe) return; clearInterval(t); document.documentElement.setAttribute("data-hydrated", ""); }, 20);</script>`,
    ),
  },
  a11yRoutes: ["/hydrates-late"],
};

/** Its first route cannot be asked for the marker at all: reading it throws. */
const SITE_REFUSED: SiteConfig = {
  pages: {
    ...SITE_HY.pages,
    "/dev/a11y-fixtures": sitePage(
      "Fixtures",
      `<p>${T}</p><script>const has = Element.prototype.hasAttribute; Element.prototype.hasAttribute = function (name) { if (name === "data-hydrated") throw new Error("not here"); return has.call(this, name); };</script>`,
    ),
  },
  a11yRoutes: ["/hydrates-late"],
};

type HydrationWait = { route: string; wait: string; ms: number; late?: true; error?: string };
const waitsOf = (r: AuditResult | undefined) =>
  (r?.details as { hydration?: HydrationWait[] } | undefined)?.hydration ?? [];

const contrastNodesByRoute = (r: AuditResult | undefined): Record<string, string[]> => {
  const out: Record<string, string[]> = {};
  for (const v of (r?.details as { violations?: Violation[] } | undefined)?.violations ?? []) {
    if (v.id !== "color-contrast") continue;
    out[v.route] = (v.nodes ?? []).map((n) => (n.target ?? []).join(" ")).sort();
  }
  return out;
};

describe("audits/a11y — the scan waits for html[data-hydrated] (#948's residual race)", () => {
  const COLD_RUNS = 3;
  const sites: string[] = [];
  const runs: AuditResult[] = [];
  let markerless: AuditResult | undefined;
  let coldFirst: AuditResult | undefined;
  let refusedFirst: AuditResult | undefined;

  beforeAll(async () => {
    // Each run is its own build, preview server and browser: cold, as #948's were.
    for (let i = 0; i < COLD_RUNS; i++) {
      const site = await makeFixtureSite(SITE_HY);
      sites.push(site);
      runs.push(await a11yAudit({ site: { path: site }, spawn: livePlaywright }));
    }
    const site = await makeFixtureSite(SITE_NM);
    sites.push(site);
    markerless = await a11yAudit({ site: { path: site }, spawn: livePlaywright });
    const cold = await makeFixtureSite(SITE_COLD);
    sites.push(cold);
    coldFirst = await a11yAudit({ site: { path: cold }, spawn: livePlaywright });
    const refused = await makeFixtureSite(SITE_REFUSED);
    sites.push(refused);
    refusedFirst = await a11yAudit({ site: { path: refused }, spawn: livePlaywright });
  }, 300_000);

  afterAll(async () => {
    for (const site of sites) await rm(site, { recursive: true, force: true });
  });

  it("gives the hydrated contrast count on every route, on every cold run", () => {
    expect(runs).toHaveLength(COLD_RUNS);
    for (const run of runs) {
      expect(contrastNodesByRoute(run)).toEqual({
        "/hydrates-late": ["#stays-faint"],
        "/hydrates-late-too": ["#stays-faint"],
      });
    }
  });

  it("records that each scanned route was waited for by its marker, not by the cap", () => {
    for (const run of runs) {
      const ms = expect.any(Number);
      expect(waitsOf(run)).toEqual([
        { route: "a11y fixtures", wait: "marker", ms },
        { route: "animate-in demo", wait: "marker", ms },
        { route: "/hydrates-late", wait: "marker", ms },
        { route: "/hydrates-late-too", wait: "marker", ms },
      ]);
      expect(run.summary).not.toContain("hydrating");
    }
  });

  it("still scans every route of a site that never writes the marker", () => {
    expect(contrastNodesByRoute(markerless)).toEqual({ "/faint": ["#faint"] });
    expect(markerless?.summary).toMatch(/across 3 routes/);
  });

  it("pays the cap once on a site without the marker, not once per route", () => {
    const waits = waitsOf(markerless);
    const ms = expect.any(Number);
    expect(waits).toEqual([
      { route: "a11y fixtures", wait: "settled", ms },
      { route: "animate-in demo", wait: "not-waited", ms },
      { route: "/faint", wait: "not-waited", ms },
    ]);
    expect(waits[0]?.ms).toBeGreaterThanOrEqual(4900);
    for (const w of waits.slice(1)) expect(w.ms).toBeLessThan(1000);
    expect(markerless?.summary).not.toContain("hydrating");
  });

  it("one slow first route does not turn the wait off for the rest, and is named (#1932)", () => {
    const ms = expect.any(Number);
    expect(waitsOf(coldFirst)).toEqual([
      { route: "a11y fixtures", wait: "settled", ms, late: true },
      { route: "animate-in demo", wait: "marker", ms },
      { route: "/hydrates-late", wait: "marker", ms },
    ]);
    expect(contrastNodesByRoute(coldFirst)).toEqual({ "/hydrates-late": ["#stays-faint"] });
    expect(coldFirst?.summary).toMatch(
      /; 1 route may have been scanned before hydrating: a11y fixtures \(not hydrated after 5\d{3} ms\)$/,
    );
  });

  it("a route that cannot be asked neither stops the run nor turns the wait off (#1932)", () => {
    const ms = expect.any(Number);
    expect(waitsOf(refusedFirst)).toEqual([
      { route: "a11y fixtures", wait: "refused", ms, error: expect.stringContaining("not here") },
      { route: "animate-in demo", wait: "marker", ms },
      { route: "/hydrates-late", wait: "marker", ms },
    ]);
    expect(contrastNodesByRoute(refusedFirst)).toEqual({ "/hydrates-late": ["#stays-faint"] });
  });
});

/**
 * A page that greets a first visit with an intro (reddoorla/julia-johnson#58). Its own page has
 * the faint text, so only a scan that gets past the intro finds it. It keeps something on every
 * visit, and once past the intro also as it is left. `/last` names what storage it was given.
 */
const SITE_INTRO: SiteConfig = {
  pages: {
    "/dev/a11y-fixtures": plainPage("Fixtures"),
    "/dev/animate-in": plainPage("Animate-in"),
    "/": plainPage("Home"),
    "/show": sitePage(
      "Show",
      `<p id="text">${T}</p><script>
        if (localStorage.getItem("intro-seen") === "1") {
          document.getElementById("text").style.color = "#aaa";
          localStorage.setItem("home", "opened");
          addEventListener("pagehide", () => localStorage.setItem("home-left", "1"));
        } else {
          for (const key of ["intro", "key", "length"]) localStorage.setItem(key, "played");
          navigator.serviceWorker.register("/worker.js");
        }
      </script>`,
    ),
    "/last": sitePage(
      "Last",
      `<p style="color: #aaa">${T}</p><script>
        const keys = Array.from({ length: Storage.prototype.__lookupGetter__("length").call(localStorage) }, (_, i) => Storage.prototype.key.call(localStorage, i));
        const worker = navigator.serviceWorker.controller ? "worker" : "none";
        document.querySelector("p").id = [worker, ...keys.sort()].join("-");
      </script>`,
    ),
    "/worker.js": `addEventListener("install", () => skipWaiting()); addEventListener("fetch", (e) => e.respondWith(fetch(e.request)));`,
  },
  reddoor: {
    a11yRoutes: ["/show", { path: "/show", localStorage: { "intro-seen": "1" } }, "/last"],
  },
};

describe("audits/a11y — a route scanned with localStorage set (reddoorla/julia-johnson#58)", () => {
  let site: string;
  let result: AuditResult | undefined;

  beforeAll(async () => {
    site = await makeFixtureSite(SITE_INTRO);
    result = await a11yAudit({ site: { path: site }, spawn: livePlaywright });
  }, 120_000);

  afterAll(async () => {
    await rm(site, { recursive: true, force: true });
  });

  it("scans the page behind the intro, and gives the next route storage as it was", () => {
    expect(contrastNodesByRoute(result)).toEqual({
      "/show (localStorage intro-seen=1)": ["#text"],
      "/last": ["#worker-intro-key-length"],
    });
    expect(result?.summary).toContain("across 5 routes");
  });

  it("sets it on a page of the audit's own, never asking the site for one", async () => {
    const served = await readFile(join(site, "served.jsonl"), "utf-8");
    expect(served).toContain('"/show"');
    expect(served).not.toContain("reddoor-a11y-storage");
  });

  // Chromium may still be on its way to about:blank after a failed load, and then the restore
  // fails too. Only sometimes, so here the restore always fails.
  const restoreFails: SpawnFn = async (cmd, args, opts) => {
    const path = join(
      opts!.cwd!,
      args.find((a) => a.endsWith(".spec.ts"))!,
    );
    const spec = await readFile(path, "utf-8");
    const from = "const seedLocalStorage = ";
    expect(spec.split(from)).toHaveLength(2);
    const failing = `${from}async () => async () => { throw new Error("not restored"); };\nvoid `;
    await writeFile(path, spec.replace(from, failing));
    return livePlaywright(cmd, args, opts);
  };

  it.each([
    [
      "the load error of such a route, not the failed restore after it",
      "DROPPED",
      /ERR_EMPTY_RESPONSE at \S+\/show/,
    ],
    ["a restore that failed after a good scan", SITE_INTRO.pages["/show"]!, /not restored/],
  ])(
    "reports %s",
    async (_what, page, summary) => {
      const path = await makeFixtureSite({
        pages: { ...SITE_INTRO.pages, "/show": page },
        reddoor: { a11yRoutes: [{ path: "/show", localStorage: { "intro-seen": "1" } }] },
      });
      try {
        const failed = await a11yAudit({ site: { path }, spawn: restoreFails });
        expect(failed.status).toBe("fail");
        expect(failed.summary).toMatch(summary);
      } finally {
        await rm(path, { recursive: true, force: true });
      }
    },
    120_000,
  );
});
