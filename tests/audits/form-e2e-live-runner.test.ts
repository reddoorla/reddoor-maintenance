import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium } from "@playwright/test";
import {
  declaredFormMissingDetail,
  leftSiteDetail,
  offSiteRedirectDetail,
  otherDeclaredFormMissingDetail,
  defaultFormRunner,
  formE2eAudit,
  FORM_E2E_TESTMODE_UNDECLARED_SUMMARY,
  SYNTHESIZE_REQUIRED_EXPR,
  type FormRunner,
} from "../../src/audits/form-e2e.js";

type Posted = Record<string, unknown>;

const contactPage = (opts: {
  banner: boolean;
  resetSelect: boolean;
  disabledSubmit: boolean;
  dropMarkerOnChange: boolean;
  dropMarkerAlways: boolean;
  statusOnError: boolean;
  statusFirst: boolean;
  beacon: boolean;
  encoding: Encoding;
  native: boolean;
  consent: Consent | undefined;
  vanish: boolean;
  breakAfterMarker: boolean;
  autoSubmit: boolean;
  clientError: boolean;
  offHost: boolean;
  statusVisible: boolean;
  upload: boolean;
  loadBeacon: boolean;
  pixel: boolean;
  copyTo: boolean;
}) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Contact</title></head>
<body>
  <form id="contact" method="POST"${opts.encoding === "file" && opts.native ? ' enctype="multipart/form-data"' : ""}>
    ${opts.encoding === "file" ? '<input type="file" name="resume">' : ""}
    <input type="hidden" name="ts" value="1">
    <input type="text" name="bot-field" tabindex="-1" autocomplete="off" style="display:none">
    <input type="text" name="name" required>
    <input type="email" name="email" required>
    <input type="tel" name="phone">
    <input type="text" name="company" required>
    <select name="interest" required>
      <option value="">Area of interest</option>
      <option value="closed" disabled>Closed</option>
      <option value="funds">Funds</option>
      <option value="other">Other</option>
    </select>
    <input type="checkbox" name="consent" required>
    <input type="radio" name="contactBy" value="email" required>
    <input type="radio" name="contactBy" value="phone" required>
    <input type="text" name="nickname">
    <select name="budget"><option value="">None</option><option value="big">Big</option></select>
    <textarea name="message" required></textarea>
    <button type="submit"${opts.disabledSubmit ? " disabled" : ""}>Send</button>
  </form>
  <p role="status" id="ok"${opts.statusVisible ? "" : " hidden"}>Thanks, we will be in touch.</p>
  <script>
    if (${opts.loadBeacon ? "true" : "false"}) fetch("/beacon", { method: "POST", body: "ping" });
    // A tracking pixel: a form of its own, sent to another host into a frame.
    if (${opts.pixel ? "true" : "false"}) {
      const p = document.createElement("form");
      p.method = "POST";
      p.action = location.origin.replace("127.0.0.1", "localhost") + "/beacon";
      p.target = "pixel";
      p.innerHTML = '<input type="hidden" name="uid" value="7">';
      document.body.insertAdjacentHTML("beforeend", '<iframe name="pixel" hidden></iframe>');
      document.body.append(p);
      p.submit();
      p.remove();
    }
    const state = {};
    const f = document.getElementById("contact");
    const note = (e) => {
      const el = e.target;
      if (!el.name) return;
      if (el.type === "checkbox") state[el.name] = el.checked;
      else if (el.type === "radio") { if (el.checked) state[el.name] = el.value; }
      else state[el.name] = el.value;
    };
    const onChange = ["select-one", "checkbox", "radio"];
    f.addEventListener("input", (e) => { if (!onChange.includes(e.target.type)) note(e); });
    f.addEventListener("change", (e) => { if (onChange.includes(e.target.type)) note(e); });
    if (!${opts.native ? "true" : "false"}) f.addEventListener("submit", async (e) => {
      e.preventDefault();
      const body = {
        ...state,
        testMode: f.querySelector('[name="testMode"]')?.value ?? null,
        cookieConsent: window.__consent ?? null,
        honeypot: f.querySelector('[name="bot-field"]').value,
      };
      const entries = () => Object.entries(body).map(([k, v]) => [k, String(v)]);
      const encode = {
        json: () => JSON.stringify(body),
        urlencoded: () => new URLSearchParams(entries()),
        multipart: () => { const d = new FormData(); for (const [k, v] of entries()) d.append(k, v); return d; },
        file: () => {
          const d = new FormData();
          for (const [k, v] of entries()) d.append(k, v);
          d.append("attachment", new File(["resume"], "resume.txt", { type: "text/plain" }));
          return d;
        },
      }[${JSON.stringify(opts.encoding)}];
      // #1668: a client-side error (Turnstile issued no token) is written into
      // the status region, and nothing is posted.
      if (${opts.clientError ? "true" : "false"}) {
        const s = document.getElementById("ok");
        s.textContent = "Please complete the captcha.";
        s.hidden = false;
        // A same-site keepalive with no body, which is not the form's action.
        if (${opts.beacon ? "true" : "false"}) await fetch("/beacon", { method: "POST" });
        if (${opts.upload ? "true" : "false"}) {
          const d = new FormData();
          d.append("shot", new File(["x".repeat(64)], "shot.png", { type: "image/png" }));
          await fetch("/beacon", { method: "POST", body: d });
        }
        return;
      }
      if (${opts.statusFirst ? "true" : "false"}) {
        const s = document.getElementById("ok");
        s.textContent = "Sending…";
        s.hidden = false;
      }
      if (${opts.beacon ? "true" : "false"}) await fetch("/beacon", { method: "POST", body: "ping" });
      // #1668 review: the action posts to another host than the one probed.
      const action = ${opts.offHost ? "true" : "false"}
        ? location.origin.replace("127.0.0.1", "localhost") + "/contact"
        : "/contact";
      // A copy of the lead for a CRM on another host, beside the site's own POST.
      if (${opts.copyTo ? "true" : "false"})
        fetch(location.origin.replace("127.0.0.1", "localhost") + "/beacon", {
          method: "POST",
          mode: "no-cors",
          body: new URLSearchParams(entries()),
        });
      const r = await fetch(action, { method: "POST", body: encode() }).catch(() => ({ ok: false, clone: () => ({ json: async () => ({}) }) }));
      const failed = !r.ok || (await r.clone().json().catch(() => ({}))).type === "failure";
      if (!failed && ${opts.banner ? "true" : "false"}) {
        const s = document.getElementById("ok");
        s.textContent = "Thanks, we will be in touch.";
        s.hidden = false;
      }
      if (failed && ${opts.statusOnError ? "true" : "false"}) {
        const s = document.getElementById("ok");
        s.textContent = "Sorry, something went wrong. Please try again.";
        s.hidden = false;
      }
    });
    if (${opts.resetSelect ? "true" : "false"}) {
      const sel = f.querySelector('[name="interest"]');
      let reset = false;
      sel.addEventListener("change", () => {
        if (reset) return;
        reset = true;
        setTimeout(() => {
          sel.value = "";
          state.interest = "";
        }, 0);
      });
    }
    const dropMarker = () => f.querySelectorAll('[name="testMode"]').forEach((el) => el.remove());
    if (${opts.dropMarkerOnChange ? "true" : "false"}) {
      f.addEventListener("change", () => queueMicrotask(dropMarker));
    }
    if (${opts.dropMarkerAlways ? "true" : "false"}) {
      new MutationObserver(dropMarker).observe(f, { childList: true });
    }
    // #1737: the form the probe found at domcontentloaded is gone by fill time.
    if (${opts.vanish ? "true" : "false"}) setTimeout(() => f.remove(), 200);
    // #1737's shape: the probe's own checks throw once its marker is on the form.
    if (${opts.breakAfterMarker ? "true" : "false"}) {
      new MutationObserver(() => {
        if (!f.querySelector('[name="testMode"]')) return;
        Document.prototype.querySelector = () => {
          throw new Error("page script broke querySelector");
        };
      }).observe(f, { childList: true });
    }
    // A site script that submits the form itself once the message is typed,
    // before the probe ever adds its marker (#1737 review).
    if (${opts.autoSubmit ? "true" : "false"}) {
      let sent = false;
      f.querySelector('[name="message"]').addEventListener("input", () => {
        if (sent) return;
        sent = true;
        if (${opts.native ? "true" : "false"}) f.submit();
        else f.dispatchEvent(new Event("submit", { cancelable: true }));
      });
    }
  </script>
  ${opts.consent === undefined ? "" : consentGate(opts.consent)}
</body></html>`;

/** Which answers the cookie-consent gate offers (#1736). */
type Consent = "both" | "acceptOnly" | "none" | "covered" | "lateButtons" | "accordion" | "form";

/** gallerysonder's gate, reduced: a full-screen `role="dialog"` named "Cookie
 *  consent" that mounts on a timer (3 s there) over the whole page, so it
 *  intercepts the submit click until the visitor answers it, then fades out
 *  inert for 600 ms, still in the DOM. The answer is
 *  posted with the form, so a test can see which button the probe chose. */
const consentGate = (offer: Consent) => `
  <script>
    setTimeout(() => {
      const gate = document.createElement("div");
      gate.setAttribute("role", "dialog");
      gate.setAttribute("aria-modal", "true");
      gate.setAttribute("aria-label", "Cookie consent");
      gate.style.cssText = "position:fixed;inset:0;z-index:50;background:rgba(0,0,0,.5)";
      gate.innerHTML = '<p>We use cookies to improve your experience.</p>' +
        // An accordion toggle whose name mentions "necessary", before the real answer.
        (${JSON.stringify(offer)} === "accordion"
          ? '<button type="button">Strictly necessary cookies ▸</button><button type="button" data-answer="reject">Reject all</button>' : "") +
        // "form": the answer is a form of its own, sent to the site (#1800).
        (${JSON.stringify(offer)} === "form"
          ? '<form><input type="hidden" name="cookies" value="no"><button type="submit" data-answer="reject">Reject</button></form>' : "") +
        (["none", "accordion", "lateButtons", "form"].includes(${JSON.stringify(offer)}) ? "" :
          '<button type="button" data-answer="accept">Accept</button>' +
          (${JSON.stringify(offer)} === "both" || ${JSON.stringify(offer)} === "covered"
            ? '<button type="button" data-answer="reject">Reject</button>' : "") +
          // "covered": a sheet over the gate's own buttons, so neither takes a click.
          (${JSON.stringify(offer)} === "covered"
            ? '<div style="position:absolute;inset:0;z-index:1"></div>' : ""));
      gate.addEventListener("click", (e) => {
        const answer = e.target.dataset?.answer;
        if (!answer) return;
        window.__consent = answer;
        // Svelte's outro: the gate stays in the DOM for its fade, inert, so a
        // second answer cannot land on it (gallerysonder's transition:fade).
        gate.inert = true;
        gate.style.opacity = "0.5";
        setTimeout(() => gate.remove(), 600);
      });
      gate.addEventListener("submit", (e) => {
        e.preventDefault();
        fetch("/consent", { method: "POST", body: new URLSearchParams(new FormData(e.target)) });
      });
      document.body.appendChild(gate);
      // The shell first, its buttons 300 ms later, as some consent managers mount.
      if (${JSON.stringify(offer)} === "lateButtons") setTimeout(() => {
        gate.insertAdjacentHTML("beforeend", '<button type="button" data-answer="reject">Reject</button>');
      }, 300);
    }, 300);
  </script>`;

/** A contact form with no required field, and a consent gate that mounts
 *  `gateAfterMs` after load, while the probe's submit click is already
 *  waiting on the button, as gallerysonder's does. With `reload`, answering it
 *  reloads the page (once per tab), as some consent managers do, so the click
 *  that follows meets a fresh form with no fills and no marker (#1736 review). */
const lateGatePage = (
  gateAfterMs: number,
  reload: boolean,
  forgets: boolean,
  slow: boolean,
  onTyped: boolean,
  hydratesAfterMs: number,
  leavesAfterMs: number | undefined,
) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Contact</title></head>
<body>
  <form id="contact" method="POST">
    <input type="text" name="name"><input type="email" name="email"><input type="tel" name="phone">
    <textarea name="message"></textarea><button type="submit" disabled>Send</button>
  </form>
  <p role="status" id="ok" hidden>Thanks, we will be in touch.</p>
  <script>
    const f = document.getElementById("contact");
    // Enabled 500 ms after the gate mounts, so the probe's click is already
    // waiting on it when the gate lands, as gallerysonder's 3 s gate meets it.
    setTimeout(() => (f.querySelector("button").disabled = false), ${gateAfterMs} + 500);
    const hydrate = () => f.addEventListener("submit", async (e) => {
      e.preventDefault();
      const body = Object.fromEntries(new FormData(f));
      const r = await fetch("/contact", { method: "POST", body: JSON.stringify(body) });
      if (r.ok) document.getElementById("ok").hidden = false;
    });
    if (${hydratesAfterMs} === 0) hydrate();
    else setTimeout(() => {
      hydrate();
      document.documentElement.dataset.hydrated = "";
    }, ${hydratesAfterMs});
    const mountGate = () => setTimeout(() => {
      const gate = document.createElement("div");
      gate.setAttribute("role", "dialog");
      gate.setAttribute("aria-label", "Cookie consent");
      gate.style.cssText = "position:fixed;inset:0;z-index:50;background:rgba(0,0,0,.5)";
      gate.innerHTML = '<p>We use cookies.</p><button type="button">Accept</button><button type="button">Reject</button>';
      gate.addEventListener("click", (e) => {
        if (e.target.tagName !== "BUTTON") return;
        if (!${forgets}) sessionStorage.setItem("answered", "1");
        if (${reload ? "true" : "false"}) location.reload();
        else gate.remove();
      });
      document.body.appendChild(gate);
    }, ${gateAfterMs});
    if (${leavesAfterMs !== undefined} && sessionStorage.getItem("answered"))
      setTimeout(() => (location = location.href.replace("127.0.0.1", "localhost")), ${leavesAfterMs ?? 0});
    if (!sessionStorage.getItem("answered")) {
      if (${onTyped}) f.querySelector("textarea").addEventListener("input", mountGate, { once: true });
      else mountGate();
    }
  </script>
  ${slow ? '<script src="/slow.js"></script>' : ""}
</body></html>`;

type Hydration = {
  delayMs: number;
  marker: boolean;
  rerenderAfterMs?: number;
};

const hydratingPage = (h: Hydration, banner: boolean) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Contact</title></head>
<body>
  <main id="app"><form method="POST"><input type="text" name="name" required><input type="email" name="email" required><input type="tel" name="phone"><textarea name="message" required></textarea><button type="submit">Send</button></form></main>
  <p role="status" id="ok" hidden>Thanks, we will be in touch.</p>
  <script>
    const app = document.getElementById("app");
    const serverHtml = app.innerHTML;
    const rendered = ["name", "email", "phone", "message", ""];
    window.__mounts = 0;
    const mount = () => {
      app.innerHTML = serverHtml;
      window.__mounts++;
      claim();
    };
    const claim = () => {
      const f = app.querySelector("form");
      f.addEventListener("submit", async (e) => {
        e.preventDefault();
        const body = Object.fromEntries(new FormData(f));
        const r = await fetch("/contact", { method: "POST", body: JSON.stringify(body) });
        if (r.ok && ${banner ? "true" : "false"}) document.getElementById("ok").hidden = false;
      });
    };
    let hydrated = false;
    const hydrate = () => {
      hydrated = true;
      const f = app.querySelector("form");
      const names = Array.from(f.children).map((el) => el.getAttribute("name") ?? "");
      const foreign = names.some((n) => !rendered.includes(n));
      if (foreign) {
        console.warn("https://svelte.dev/e/hydration_mismatch");
        mount();
      } else {
        claim();
      }
      if (${h.marker ? "true" : "false"}) document.documentElement.dataset.hydrated = "";
      if (${h.rerenderAfterMs === undefined ? "false" : "true"}) setTimeout(mount, ${h.rerenderAfterMs ?? 0});
    };
    const earliest = Date.now() + ${h.delayMs};
    let timer = setTimeout(hydrate, ${h.delayMs});
    document.addEventListener(
      "input",
      () => {
        if (hydrated) return;
        clearTimeout(timer);
        timer = setTimeout(hydrate, Math.max(400, earliest - Date.now()));
      },
      true,
    );
  </script>
</body></html>`;

/** How the page encodes its action POST: JSON (a hand-rolled fetch), URL-encoded
 *  (SvelteKit use:enhance's default), multipart, or multipart with a File (whose
 *  body Playwright cannot read, postData() null). */
type Encoding = "json" | "urlencoded" | "multipart" | "file";

type Fixture = {
  health: unknown;
  /** The /health status (default 200). */
  healthStatus?: number;
  banner: boolean;
  resetSelect?: boolean;
  disabledSubmit?: boolean;
  dropMarkerOnChange?: boolean;
  dropMarkerAlways?: boolean;
  hydration?: Hydration;
  /** The action POST's status (default 200). */
  postStatus?: number;
  /** On a failed POST, the page writes its error into the same role="status" region. */
  statusOnError?: boolean;
  /** The page shows its role="status" region ("Sending…") before it posts. */
  statusFirst?: boolean;
  /** How long the server holds the action POST before answering. */
  postDelayMs?: number;
  /** The action answers 200 with a SvelteKit `fail()` body, as `use:enhance` receives it. */
  kitFailure?: boolean;
  /** A same-site POST to /beacon goes first, answering this status. */
  beaconStatus?: number;
  encoding?: Encoding;
  /** Route discovery: the contact form is served at this path instead, and
   *  /contact renders a page with no form (Williamson Construction's
   *  /join-the-team). */
  movedTo?: string;
  /** Paths /sitemap.xml lists (absent = /sitemap.xml 404s). */
  sitemap?: string[];
  /** Loaded on 127.0.0.1 (the host the probe loads), this path answers 302 to
   *  the same path on `localhost`, another host, where `movedTo` serves the
   *  known-good form: a careers link pointed off the site. */
  redirectAt?: string;
  /** No script handles the submit: the browser posts the form, the action answers
   *  303 to /thanks, and /thanks shows the status region. */
  native?: boolean;
  /** A cookie-consent gate mounts over the page 300 ms after load (#1736). */
  consent?: Consent;
  /** Serve lateGatePage instead: its gate mounts after this many ms. */
  lateGate?: {
    afterMs: number;
    reload: boolean;
    forgets?: boolean;
    slowScriptMs?: number;
    onTyped?: boolean;
    hydratesAfterMs?: number;
    /** After the reload, the page moves to localhost this long after it loads. */
    leavesAfterMs?: number;
  };
  /** The action answers 308 to /act on this host, which gives the real answer (#1817). */
  redirectPost?: "same" | "other";
  /** The role="status" region is visible from the start (#1818). */
  statusVisible?: boolean;
  /** With clientError: the page uploads a file to /beacon after it (#1820). */
  upload?: boolean;
  /** The page posts a beacon as it loads (#1803). */
  loadBeacon?: boolean;
  /** The page submits a form of its own to another host as it loads. */
  pixel?: boolean;
  /** The page also posts a copy of the lead to another host. */
  copyTo?: boolean;
  /** The form is removed 200 ms after load: on the first load of /contact
   *  only, or on every load (#1737). */
  vanish?: "once" | "always";
  /** The page breaks document.querySelector once the marker lands (#1737). */
  breakAfterMarker?: boolean;
  /** /contact answers 503 from its second load on (#1737 review). */
  failAfterFirstLoad?: boolean;
  /** The page submits the form itself when the message is typed (#1737 review). */
  autoSubmit?: boolean;
  /** The submit handler writes an error into role="status" and posts nothing (#1668). */
  clientError?: boolean;
  /** The action POST goes to localhost while the probe loads 127.0.0.1 (#1668 review). */
  offHost?: boolean;
  /** /contact answers 404, like 29 Navy's deleted route: the site has no form. */
  contactAbsent?: boolean;
  /** `/` serves a page with a contact form (with contactAbsent: a one-page site). */
  rootForm?: boolean;
  /** /contact and / both answer 503: the site is down, so nothing was looked at. */
  pagesDown?: boolean;
  /** `/` answers this status with a page carrying no form (200: a formless home page). */
  rootPlain?: number;
  /** Formless pages by path: the status each answers, or "hang" for no answer. */
  plain?: Record<string, number | "hang">;
  /** movedTo answers 503 this many times before it serves the form (#1999). */
  movedFails?: number;
  /** This path serves the contact form too, beside /contact (#2002). */
  alsoFormAt?: string;
  /** /contact's page moves itself to the same path on localhost, another host,
   *  this many ms after load (#2001). */
  leaveAfterMs?: number;
  /** /contact serves this body instead. */
  body?: string;
};

let server: Server;
let base: string;
let fixture: Fixture;
let posts: Posted[];
let healthReads = 0;
let contactLoads = 0;
let movedLoads = 0;
/** When the last page's blocking script was served, and when the last POST came. */
let parsedAt = 0;
let postedAt = 0;
/** What was typed on localhost, a host the probe must not touch (#2001). */
let typedElsewhere: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const plain = req.method === "GET" ? fixture.plain?.[req.url ?? ""] : undefined;
    if (plain === "hang") return;
    if (plain !== undefined) {
      res.writeHead(plain, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><p>About us.</p>");
      return;
    }
    if (req.method === "GET" && fixture.movedTo && req.url === fixture.movedTo) {
      movedLoads++;
      if (movedLoads <= (fixture.movedFails ?? 0)) {
        res.writeHead(503);
        res.end();
        return;
      }
    }
    if (req.method === "GET" && req.url === "/sitemap.xml" && fixture.sitemap) {
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(
        `<?xml version="1.0"?><urlset>${fixture.sitemap
          .map((p) => `<url><loc>${new URL(p, base).href}</loc></url>`)
          .join("")}</urlset>`,
      );
      return;
    }
    if (
      req.method === "GET" &&
      fixture.redirectAt &&
      req.url === fixture.redirectAt &&
      req.headers.host?.startsWith("127.0.0.1")
    ) {
      res.writeHead(302, {
        location: `${base.replace("127.0.0.1", "localhost")}${fixture.redirectAt.slice(1)}`,
      });
      res.end();
      return;
    }
    if (req.method === "GET" && fixture.movedTo && req.url === "/contact") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('<!doctype html><p>Call us.</p><a href="mailto:info@example.com">Email</a>');
      return;
    }
    if (req.method === "GET" && req.url && [fixture.movedTo, fixture.alsoFormAt].includes(req.url))
      req.url = "/contact";
    if (req.method === "GET" && req.url === "/health") {
      healthReads++;
      res.writeHead(fixture.healthStatus ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(fixture.health));
      return;
    }
    if (req.method === "GET" && fixture.pagesDown && (req.url === "/contact" || req.url === "/")) {
      res.writeHead(503);
      res.end();
      return;
    }
    if (req.method === "GET" && req.url === "/" && fixture.rootPlain !== undefined) {
      res.writeHead(fixture.rootPlain, { "content-type": "text/html; charset=utf-8" });
      res.end('<!doctype html><p>Call us, or <a href="mailto:a@b.test">email</a>.</p>');
      return;
    }
    if (req.method === "GET" && req.url === "/" && fixture.rootForm) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('<!doctype html><form><input type="email" name="email"><button>Send</button></form>');
      return;
    }
    if (req.method === "GET" && req.url === "/contact") {
      contactLoads++;
      if (fixture.contactAbsent) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (fixture.failAfterFirstLoad && contactLoads > 1) {
        res.writeHead(503);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      if (fixture.body) {
        res.end(fixture.body);
        return;
      }
      if (fixture.leaveAfterMs !== undefined && req.headers.host?.startsWith("127.0.0.1"))
        res.write(
          `<script>setTimeout(() => (location = location.href.replace("127.0.0.1", "localhost")), ${fixture.leaveAfterMs})</script>`,
        );
      if (fixture.leaveAfterMs !== undefined && !req.headers.host?.startsWith("127.0.0.1"))
        res.write(
          '<script>addEventListener("input", () => fetch("/typed", { method: "POST" }), true)</script>',
        );
      if (fixture.hydration) {
        res.end(hydratingPage(fixture.hydration, fixture.banner));
        return;
      }
      if (fixture.lateGate) {
        res.end(
          lateGatePage(
            fixture.lateGate.afterMs,
            fixture.lateGate.reload,
            fixture.lateGate.forgets ?? false,
            fixture.lateGate.slowScriptMs !== undefined,
            fixture.lateGate.onTyped ?? false,
            fixture.lateGate.hydratesAfterMs ?? 0,
            fixture.lateGate.leavesAfterMs,
          ),
        );
        return;
      }
      res.end(
        contactPage({
          banner: fixture.banner,
          resetSelect: fixture.resetSelect ?? false,
          disabledSubmit: fixture.disabledSubmit ?? false,
          dropMarkerOnChange: fixture.dropMarkerOnChange ?? false,
          dropMarkerAlways: fixture.dropMarkerAlways ?? false,
          statusOnError: fixture.statusOnError ?? false,
          statusFirst: fixture.statusFirst ?? false,
          beacon: fixture.beaconStatus !== undefined,
          encoding: fixture.encoding ?? "json",
          native: fixture.native ?? false,
          consent: fixture.consent,
          vanish: fixture.vanish === "always" || (fixture.vanish === "once" && contactLoads === 1),
          breakAfterMarker: fixture.breakAfterMarker ?? false,
          autoSubmit: fixture.autoSubmit ?? false,
          clientError: fixture.clientError ?? false,
          offHost: fixture.offHost ?? false,
          statusVisible: fixture.statusVisible ?? false,
          upload: fixture.upload ?? false,
          loadBeacon: fixture.loadBeacon ?? false,
          pixel: fixture.pixel ?? false,
          copyTo: fixture.copyTo ?? false,
        }),
      );
      return;
    }
    if (req.method === "GET" && req.url === "/slow.js") {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end("");
        parsedAt = Date.now();
      }, fixture.lateGate?.slowScriptMs ?? 0);
      return;
    }
    if (req.method === "GET" && req.url === "/thanks") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end('<!doctype html><p role="status">Thanks, we will be in touch.</p>');
      return;
    }
    if (req.method === "POST" && req.url === "/typed") {
      typedElsewhere.push("typed");
      res.writeHead(204);
      res.end();
      return;
    }
    if (req.method === "POST" && req.url === "/beacon") {
      req.resume();
      req.on("end", () => {
        res.writeHead(fixture.beaconStatus ?? 204);
        res.end();
      });
      return;
    }
    if (req.method === "POST" && req.url === "/consent") {
      req.resume();
      setTimeout(() => {
        res.writeHead(204);
        res.end();
      }, 600);
      return;
    }
    if (req.method === "POST" && req.url === "/contact" && fixture.redirectPost) {
      req.resume();
      const to = fixture.redirectPost === "same" ? base : base.replace("127.0.0.1", "localhost");
      res.writeHead(308, { location: `${to}act` });
      res.end();
      return;
    }
    if (req.method === "POST" && (req.url === "/contact" || req.url === "/act")) {
      let raw = "";
      req.on("data", (c) => (raw += c));
      postedAt = Date.now();
      req.on("end", () => {
        try {
          posts.push(JSON.parse(raw) as Posted);
        } catch {
          posts.push({ unparsed: raw });
        }
        if (fixture.native) {
          res.writeHead(303, { location: "/thanks" });
          res.end();
          return;
        }
        const answer = () => {
          const status = fixture.postStatus ?? 200;
          res.writeHead(status, { "content-type": "application/json" });
          if (fixture.kitFailure) res.end('{"type":"failure","status":502,"data":"[]"}');
          else res.end(status < 400 ? '{"ok":true}' : '{"error":"ingest failed"}');
        };
        if (fixture.postDelayMs) setTimeout(answer, fixture.postDelayMs);
        else answer();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

let runner: FormRunner | null = null;
afterEach(async () => {
  await runner?.close?.();
  runner = null;
});

const DECLARED = { ok: true, forms: { testMode: true, turnstile: false } };

type RunnerOpts = NonNullable<Parameters<typeof defaultFormRunner>[0]>;

/**
 * The waits these fixtures can afford to shorten. The production defaults
 * (5 s hydration cap, 1200 ms settle, 30 s submit waits) are pinned without a
 * browser in form-e2e-runner-timing.test.ts; the tests below that exercise a
 * default's own behaviour pass their values explicitly.
 * - hydrationTimeoutMs 500: contactPage never writes html[data-hydrated] and
 *   needs no hydration (its script runs inline before domcontentloaded), so the
 *   wait always runs to the cap. 500 still runs the wait rather than skipping it.
 * - settleMs 200: the fixtures have no bot-timing screen. The one thing the
 *   settle must outlast is resetSelect's setTimeout(0) revert, which the re-check
 *   after the settle has to see; 200 ms is far past a zero-delay task.
 */
const FAST_SETTLE_MS = 200;
const FAST: RunnerOpts = { hydrationTimeoutMs: 500, settleMs: FAST_SETTLE_MS };
/** For the two fixtures that must fail at the submit: the banner never shows,
 *  or the click never lands. 3 s instead of 30 s to reach that failure. */
const FAST_FAIL: RunnerOpts = { ...FAST, submitTimeoutMs: 3000 };

async function submit(f: Fixture, opts: RunnerOpts = FAST) {
  fixture = f;
  posts = [];
  contactLoads = 0;
  movedLoads = 0;
  typedElsewhere = [];
  runner = await defaultFormRunner(opts);
  return runner.submit({ baseUrl: base, testMode: true, testSitekey: "1x00000000000000000000AA" });
}

describe("form-e2e live runner — positive control", () => {
  it("passes a known-good form whose required set goes beyond name/email/phone/message", async () => {
    const out = await submit({ health: DECLARED, banner: true });
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(posts).toHaveLength(1);
  }, 90_000);

  it("delivers the testMode marker with the submission", async () => {
    await submit({ health: DECLARED, banner: true });
    expect(posts[0]?.testMode).toBe("true");
  }, 90_000);

  it("scores the same audit a pass end to end", async () => {
    fixture = { health: DECLARED, banner: true };
    posts = [];
    const r = await formE2eAudit({
      site: { path: "", name: "fixture", deployedUrl: base },
      formRunner: await defaultFormRunner(FAST),
    });
    expect(r.status).toBe("pass");
    expect((r.details as { ok?: string }).ok).toBe("pass");
  }, 90_000);
});

describe("form-e2e live runner — required fields outside the standard fill set (#779)", () => {
  it("picks the first real option of a required select, skipping placeholders and disabled ones", async () => {
    await submit({ health: DECLARED, banner: true });
    expect(posts[0]?.interest).toBe("funds");
  }, 90_000);

  it("fills a required text input, a required checkbox and one radio of a required group", async () => {
    await submit({ health: DECLARED, banner: true });
    expect(typeof posts[0]?.company).toBe("string");
    expect(String(posts[0]?.company).trim()).not.toBe("");
    expect(posts[0]?.consent).toBe(true);
    expect(posts[0]?.contactBy).toBe("email");
  }, 90_000);

  it("leaves optional fields and the honeypot alone", async () => {
    await submit({ health: DECLARED, banner: true });
    expect(posts[0]?.honeypot).toBe("");
    expect(posts[0]).not.toHaveProperty("nickname");
    expect(posts[0]).not.toHaveProperty("budget");
  }, 90_000);

  it("keeps the standard values for the standard fields", async () => {
    await submit({ health: DECLARED, banner: true });
    expect(posts[0]?.email).toBe("monitor+e2e@reddoorla.com");
    expect(posts[0]?.message).toBe("Synthetic end-to-end health check — please ignore.");
  }, 90_000);

  it("names the fields it synthesized, so a pass says what the probe chose", async () => {
    const out = await submit({ health: DECLARED, banner: true });
    expect(out).toMatchObject({ synthesized: ["company", "interest", "consent", "contactBy"] });
    expect(out).not.toHaveProperty("resynthesized");
  }, 90_000);
});

describe("form-e2e live runner — the verdict is the POST, not the banner (#1610)", () => {
  it("fails a POST that returned 500 even though the status region showed", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      postStatus: 500,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toMatch(
      /^the status region showed, but the submission failed — POST 500 \{"error":"ingest failed"\}/,
    );
    // The POST answered before the region showed, so the detail says nothing of "after".
    expect((out as { detail?: string }).detail).not.toMatch(/after the status/);
  });

  it("scores that run as not passing end to end", async () => {
    fixture = { health: DECLARED, banner: true, postStatus: 500, statusOnError: true };
    posts = [];
    runner = await defaultFormRunner(FAST);
    const r = await formE2eAudit({
      site: { name: "fixture", path: "/x", deployedUrl: base },
      formRunner: runner,
    });
    expect(r.status).not.toBe("pass");
    expect((r.details as { ok?: string }).ok).toBe("fail");
  });

  it.each([400, 422, 503])("a %i the page reports in the status region fails", async (code) => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      postStatus: code,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toContain(`POST ${code}`);
  });

  it.each(["urlencoded", "multipart", "file"] as const)(
    "a %s action POST is the one read: its 500 behind the status region fails",
    async (encoding) => {
      // The fleet's own encodings: use:enhance posts URL-encoded, a FormData fetch
      // multipart, and an attachment makes Playwright's postData() null.
      const out = await submit({
        health: DECLARED,
        banner: true,
        encoding,
        beaconStatus: 200,
        postStatus: 500,
        statusOnError: true,
      });
      expect(out).toMatchObject({ formPresent: true, success: false });
      expect((out as { detail?: string }).detail).toContain("POST 500");
    },
  );

  it("a URL-encoded SvelteKit fail() inside a 200 fails", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      encoding: "urlencoded",
      kitFailure: true,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
  });

  it("a native form whose action answers 303 to a thanks page passes", async () => {
    // A redirect response has no body to read; that must not turn a pass into a throw.
    const out = await submit({ health: DECLARED, banner: true, native: true });
    expect(out).toMatchObject({ formPresent: true, success: true });
  });

  it("a SvelteKit action's fail() inside a 200 fails", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      kitFailure: true,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toMatch(
      /^the status region showed, but the submission failed — POST 200 \{"type":"failure","status":502/,
    );
  });

  // #1669 (A14). The body is read for every status below 400, not only 200: a 201
  // whose body is a kit failure fails too, and a plain 201 still passes.
  it("a SvelteKit fail() inside a 201 fails", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      postStatus: 201,
      kitFailure: true,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toMatch(
      /^the status region showed, but the submission failed — POST 201 \{"type":"failure","status":502/,
    );
  });

  it("control: a 201 POST with an ordinary body and the thanks banner passes", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      postStatus: 201,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: true });
  });

  it("the region shown before the POST: a 500 that answers 800 ms later still fails", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      statusFirst: true,
      postDelayMs: 800,
      postStatus: 500,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
  });

  it("a POST still pending 10 s after the region showed is waited for, and passes once it answers", async () => {
    // #1668 changed this test's meaning: it pinned a 2 s settle that ended the wait
    // and passed on the region alone. The verdict is now the POST's answer, so the
    // run takes the POST's 10 s, under the 30 s submit cap.
    const started = Date.now();
    const out = await submit({
      health: DECLARED,
      banner: true,
      statusFirst: true,
      postDelayMs: 10_000,
    });
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(10_000);
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 30_000);

  it("a same-site beacon that 404s first does not fail a form whose action succeeded", async () => {
    const out = await submit({ health: DECLARED, banner: true, beaconStatus: 404 });
    expect(out).toMatchObject({ formPresent: true, success: true });
  });

  it("a same-site beacon that answers 200 first does not hide the action's 500", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      beaconStatus: 200,
      postStatus: 500,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toContain("POST 500");
  });

  it("control: a 200 POST with the thanks banner still passes", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      postStatus: 200,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: true });
  });
});

describe("form-e2e live runner — a pass needs the marker POST to have answered (#1668)", () => {
  it("the region shown first: a 500 at 2.5 s fails, and says it came after the status showed", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      statusFirst: true,
      postDelayMs: 2_500,
      postStatus: 500,
      statusOnError: true,
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toMatch(
      /^the status region showed, but the submission failed — POST 500 .*; it answered after the status showed/,
    );
  }, 20_000);

  it("an error in the status region with no POST fails, and says no POST was sent", async () => {
    const out = await submit({ health: DECLARED, banner: true, clientError: true }, FAST_FAIL);
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect(posts).toHaveLength(0);
    expect((out as { detail?: string }).detail).toMatch(
      /^the status region showed, but no POST was sent — no same-site POST: the submission never left the page/,
    );
  }, 20_000);

  it("a bodyless same-site keepalive is not taken for the action: an error with no POST still fails", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, clientError: true, beaconStatus: 200 },
      FAST_FAIL,
    );
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toMatch(
      /^the status region showed, but no POST was sent — /,
    );
  }, 20_000);

  it("judges the answer a 308 leads to, not the 308 (#1817)", async () => {
    const good = await submit({ health: DECLARED, banner: true, redirectPost: "same" });
    expect(good).toMatchObject({ success: true });
    const bad = await submit(
      {
        health: DECLARED,
        banner: true,
        statusOnError: true,
        redirectPost: "same",
        postStatus: 500,
      },
      FAST_FAIL,
    );
    expect(bad).toMatchObject({ success: false });
    expect((bad as { detail?: string }).detail).toContain("POST 500");
  }, 90_000);

  // A native form: for a fetch, Chromium drops the refused hop from its events in about
  // four runs of ten, so the host is not always known.
  it("names the host a 308 sent the POST to (#1817)", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, native: true, redirectPost: "other" },
      FAST_FAIL,
    );
    expect((out as { detail?: string }).detail).toMatch(/the marked POST went to localhost:/);
  }, 90_000);

  it("does not say the answer came late when the status region was always showing (#1818)", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, statusVisible: true, postStatus: 500, postDelayMs: 600 },
      FAST_FAIL,
    );
    expect((out as { detail?: string }).detail).toContain("POST 500");
    expect((out as { detail?: string }).detail).not.toContain("answered after the status showed");
  }, 90_000);

  it("a native multipart form with a file field passes (#1819)", async () => {
    const out = await submit({ health: DECLARED, banner: true, native: true, encoding: "file" });
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(posts).toHaveLength(1);
  }, 90_000);

  it("no banner and a POST that never answers: says it was sent (#1819)", async () => {
    const out = await submit({ health: DECLARED, banner: false, postDelayMs: 10_000 }, FAST_FAIL);
    expect((out as { detail?: string }).detail).toContain(
      "no success banner after submit — the POST was sent but got no answer",
    );
  }, 90_000);

  it("a file upload beside a form with no file field is not the action (#1820)", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, clientError: true, upload: true },
      FAST_FAIL,
    );
    expect(out).toMatchObject({ success: false });
    expect((out as { detail?: string }).detail).toContain("no POST was sent");
  }, 90_000);

  it("an unanswered POST is not blamed on a copy the page sent to another host", async () => {
    const out = await submit(
      { health: DECLARED, banner: false, postDelayMs: 10_000, copyTo: true },
      FAST_FAIL,
    );
    expect((out as { detail?: string }).detail).toContain("the POST was sent but got no answer");
  }, 90_000);

  it("a marked POST to another host fails, and the detail names that host", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, statusFirst: true, offHost: true },
      FAST_FAIL,
    );
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toMatch(
      /^the status region showed, but its POST went to another host — no same-site POST: the marked POST went to localhost:\d+, not the probed site/,
    );
  }, 20_000);

  it("the region shown first: a 200 at 2.5 s passes once it answers", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      statusFirst: true,
      postDelayMs: 2_500,
    });
    expect(out).toMatchObject({ formPresent: true, success: true });
  }, 20_000);

  it("a marker POST that never answers within the cap fails, and says it got no answer", async () => {
    const started = Date.now();
    const out = await submit(
      { health: DECLARED, banner: true, statusFirst: true, postDelayMs: 10_000 },
      FAST_FAIL,
    );
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toMatch(
      /^the status region showed, but its POST never answered — the POST was sent but got no answer/,
    );
    // Capped by submitTimeoutMs (3 s here), not the 10 s the POST takes; the clock
    // includes the launch and the fills, so the bound leaves room on a loaded runner.
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 20_000);
});

describe("form-e2e live runner — the instrument can fail, and the interlock holds", () => {
  it("reports a failure when the success banner never appears", async () => {
    const out = await submit({ health: DECLARED, banner: false, resetSelect: true }, FAST_FAIL);
    expect(out).toMatchObject({
      formPresent: true,
      success: false,
      synthesized: ["company", "interest", "consent", "contactBy"],
      resynthesized: ["interest"],
    });
    // A banner that never showed keeps its own diagnosis, not "the status region showed".
    expect((out as { detail?: string }).detail).toMatch(/^no success banner after submit — /);
  }, 90_000);

  it("submits NOTHING to a site whose /health does not declare forms.testMode", async () => {
    const out = await submit({ health: { ok: true, forms: { turnstile: false } }, banner: true });
    expect(out).toEqual({ testModeUndeclared: true });
    expect(posts).toHaveLength(0);
  }, 90_000);

  // P1-68: an unreadable /health refuses the submit like an undeclared one, but says so.
  it("submits NOTHING when /health answers 503, and names the status", async () => {
    healthReads = 0;
    const out = await submit({ health: DECLARED, healthStatus: 503, banner: true });
    expect(out).toEqual({ testModeUndeclared: true, healthUnreadable: "HTTP 503" });
    expect(healthReads).toBe(2);
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("submits NOTHING when /health declares testMode:false explicitly", async () => {
    const out = await submit({
      health: { ok: true, forms: { testMode: false, turnstile: false } },
      banner: true,
    });
    expect(out).toEqual({ testModeUndeclared: true });
    expect(posts).toHaveLength(0);
  }, 90_000);
});

describe("form-e2e live runner — a site that declares no form (forms.none)", () => {
  const NONE = { ok: true, forms: { testMode: false, turnstile: false, none: true } };

  it("looks, finds no form, and returns n/a without posting anything", async () => {
    const out = await submit({ health: NONE, banner: true, contactAbsent: true, rootPlain: 200 });
    expect(out).toEqual({
      formPresent: false,
      formsHealth: { testMode: false, turnstile: false, none: true },
      // The look goes on along the sitemap; this fixture has none to offer.
      discoveredLooked: 0,
    });
    expect(contactLoads).toBe(1);
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("does not believe the claim when a sitemap route has a form: uncovered, names it, posts nothing", async () => {
    const out = await submit({
      health: NONE,
      banner: true,
      rootPlain: 200,
      movedTo: "/join-the-team",
      sitemap: ["/", "/contact", "/join-the-team"],
    });
    expect(out).toEqual({
      testModeUndeclared: true,
      declaredNone: { formAt: `${base}join-the-team` },
    });
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("does not believe the claim when /contact has a form: uncovered, names it, posts nothing", async () => {
    const out = await submit({ health: NONE, banner: true });
    expect(out).toEqual({ testModeUndeclared: true, declaredNone: { formAt: `${base}contact` } });
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("finds a form on / when /contact is gone, so a one-page site cannot claim none", async () => {
    const out = await submit({ health: NONE, banner: true, contactAbsent: true, rootForm: true });
    expect(out).toEqual({ testModeUndeclared: true, declaredNone: { formAt: base } });
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("a /contact answering 410 is gone, like a 404: the look goes on and earns n/a (#1991)", async () => {
    const out = await submit({ health: NONE, banner: true, plain: { "/contact": 410, "/": 200 } });
    expect(out).toMatchObject({ formPresent: false, discoveredLooked: 0 });
  }, 90_000);

  it("a sitemap none of whose routes load is unverified, not n/a (#1997)", async () => {
    const out = await submit({
      health: NONE,
      banner: true,
      contactAbsent: true,
      sitemap: ["/", "/join"],
      plain: { "/": 200, "/join": 503 },
    });
    expect(out).toEqual({
      testModeUndeclared: true,
      declaredNone: { unverified: "/join did not load" },
    });
  }, 90_000);

  it("/contact gone and / answering 503 is unverified, not n/a", async () => {
    const out = await submit({ health: NONE, banner: true, contactAbsent: true, rootPlain: 503 });
    expect(out).toEqual({
      testModeUndeclared: true,
      declaredNone: { unverified: `${base} answered 503` },
    });
  }, 90_000);

  it("a 404 on / is unverified: a site always has a home page", async () => {
    const out = await submit({ health: NONE, banner: true, contactAbsent: true, rootPlain: 404 });
    expect(out).toEqual({
      testModeUndeclared: true,
      declaredNone: { unverified: `${base} answered 404` },
    });
  }, 90_000);

  it("a site whose routes answer 503 is unverified, never n/a", async () => {
    const out = await submit({ health: NONE, banner: true, pagesDown: true });
    expect(out).toEqual({
      testModeUndeclared: true,
      declaredNone: { unverified: `${base}contact answered 503` },
    });
  }, 90_000);

  it('reads only a strict true: none:"true" is undeclared and opens no page', async () => {
    const out = await submit({
      health: { ok: true, forms: { testMode: false, turnstile: false, none: "true" } },
      banner: true,
      contactAbsent: true,
    });
    expect(out).toEqual({ testModeUndeclared: true });
    expect(contactLoads).toBe(0);
  }, 90_000);

  it("scores the formless site n/a end to end, and the contradicted one as a self-skip", async () => {
    const audit = async (f: Fixture) => {
      fixture = f;
      contactLoads = 0;
      return formE2eAudit({
        site: { path: "", name: "formless", deployedUrl: base },
        formRunner: await defaultFormRunner(FAST),
      });
    };
    posts = [];
    const na = await audit({ health: NONE, banner: true, contactAbsent: true, rootPlain: 200 });
    // No form, no widget to verify: null, never the "fail" turnstile:false earns a testMode site.
    expect(na).toMatchObject({
      status: "skip",
      notApplicable: true,
      details: { ok: null, turnstileWidget: null },
    });
    expect(na.summary).toMatch(/^no contact form \(n\/a\)/);
    const contradicted = await audit({ health: NONE, banner: true });
    expect(contradicted.status).toBe("skip");
    expect(contradicted.summary.startsWith(FORM_E2E_TESTMODE_UNDECLARED_SUMMARY)).toBe(true);
    expect(contradicted.summary).toContain(`${base}contact has a contact form`);
    expect(posts).toHaveLength(0);
  }, 90_000);
});

describe("form-e2e live runner — a synthesized value reverted after the fill (#779 review)", () => {
  it("re-synthesizes a select the page reset during the settle, and still passes", async () => {
    const out = await submit({ health: DECLARED, banner: true, resetSelect: true });
    expect(out).toMatchObject({ formPresent: true, success: true, resynthesized: ["interest"] });
    expect(out).not.toHaveProperty("refilled");
    expect(posts[0]?.interest).toBe("funds");
    expect(posts[0]?.testMode).toBe("true");
  }, 90_000);
});

describe("form-e2e live runner — the marker is on the form at the click, or nothing is sent (#779 round 3)", () => {
  it("puts the marker back when re-setting a field makes the page drop it", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      resetSelect: true,
      dropMarkerOnChange: true,
    });
    expect(out).toMatchObject({ success: true, resynthesized: ["interest"] });
    expect(posts).toHaveLength(1);
    expect(posts[0]?.testMode).toBe("true");
  }, 90_000);

  it("refuses to click when the page keeps removing the marker, so no unmarked probe is sent", async () => {
    const out = await submit({ health: DECLARED, banner: true, dropMarkerAlways: true });
    expect(posts).toHaveLength(0);
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect((out as { detail?: string }).detail).toContain("testMode marker");
  }, 90_000);
});

describe("form-e2e live runner — the probe does not cause the wipe it reports (#1148)", () => {
  const PRE_HYDRATION = { delayMs: 700, marker: false };

  it("control: injecting before hydration makes the page re-mount, and the probe reports refilled", async () => {
    // Default settle on purpose: the re-mount lands ~700 ms in (or 400 ms after
    // the fills), so the settle must outlast it for the re-check to see the wipe.
    const out = await submit(
      { health: DECLARED, banner: true, hydration: PRE_HYDRATION },
      { hydrationTimeoutMs: 0 },
    );
    expect(out).toMatchObject({
      formPresent: true,
      success: true,
      refilled: true,
      hydrationUnconfirmed: true,
    });
    expect(posts).toHaveLength(1);
    expect(posts[0]?.testMode).toBe("true");
  }, 90_000);

  it("waits out hydration on a site without the marker, so a page with no real mismatch is not refilled", async () => {
    // The cap must outlast PRE_HYDRATION's 700 ms delay, since this fixture
    // writes no marker: 2500 leaves 1800 ms of margin on a slow runner.
    const out = await submit(
      { health: DECLARED, banner: true, hydration: PRE_HYDRATION },
      { hydrationTimeoutMs: 2500, settleMs: FAST_SETTLE_MS },
    );
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(out).not.toHaveProperty("refilled");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.testMode).toBe("true");
    expect(posts[0]?.email).toBe("monitor+e2e@reddoorla.com");
  }, 90_000);

  it("waits for html[data-hydrated] on a site that writes it, and no longer than that", async () => {
    const t0 = Date.now();
    const out = await submit(
      { health: DECLARED, banner: true, hydration: { delayMs: 2500, marker: true } },
      { hydrationTimeoutMs: 30_000, settleMs: FAST_SETTLE_MS },
    );
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(out).not.toHaveProperty("refilled");
  }, 90_000);

  it("still reports refilled for a real client re-render after hydration", async () => {
    // All defaults on purpose: the re-render lands 400 ms after the marker, so it
    // must fall inside the settle (the default 1200 ms) for the re-check to see it.
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        hydration: { delayMs: 300, marker: true, rerenderAfterMs: 400 },
      },
      {},
    );
    expect(out).toMatchObject({ formPresent: true, success: true, refilled: true });
    expect(out).not.toHaveProperty("hydrationUnconfirmed");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.testMode).toBe("true");
    expect(posts[0]?.email).toBe("monitor+e2e@reddoorla.com");
  }, 90_000);
});

describe("SYNTHESIZE_REQUIRED_EXPR — only fields it can actually fill", () => {
  const synthesize = async (html: string) => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(`data:text/html,${encodeURIComponent(html)}`);
      const names = (await page.evaluate(SYNTHESIZE_REQUIRED_EXPR)) as string[];
      const values = (await page.evaluate(
        "Object.fromEntries(Array.from(document.forms[0].elements).filter((e) => e.name).map((e) => [e.name, e.value]))",
      )) as Record<string, string>;
      return { names, values };
    } finally {
      await browser.close();
    }
  };

  it("does not claim a field whose type rejects the synthetic value", async () => {
    const { names } = await synthesize(
      `<form><input type="time" name="callback" required><input type="text" name="company" required></form>`,
    );
    expect(names).toEqual(["company"]);
  }, 30_000);

  it("leaves a required control inside a disabled fieldset alone", async () => {
    const { names, values } = await synthesize(
      `<form><fieldset disabled><input type="text" name="later" required></fieldset><input type="text" name="company" required></form>`,
    );
    expect(names).toEqual(["company"]);
    expect(values.later).toBe("");
  }, 30_000);

  it("fills the typed fields with values the browser accepts", async () => {
    const { names, values } = await synthesize(
      `<form><input type="url" name="site" required><input type="number" name="n" min="3" required><input type="date" name="d" required></form>`,
    );
    expect(names).toEqual(["site", "n", "d"]);
    expect(values).toEqual({ site: "https://reddoorla.com", n: "3", d: "2026-01-01" });
  }, 30_000);

  it("uses a date field's min, so a future-only date is accepted", async () => {
    const { names, values } = await synthesize(
      `<form><input type="date" name="d" min="2031-03-01" required></form>`,
    );
    expect(names).toEqual(["d"]);
    expect(values.d).toBe("2031-03-01");
  }, 30_000);

  it("cuts the synthetic text to a field's maxlength", async () => {
    const { values } = await synthesize(
      `<form><input type="text" name="company" maxlength="10" required></form>`,
    );
    expect(values.company).toHaveLength(10);
  }, 30_000);

  it("picks a real option when the selected placeholder is disabled and has no value attribute", async () => {
    const { names, values } = await synthesize(
      `<form><select name="service" required><option disabled selected>Select a service</option><option disabled>Closed</option><option>Implants</option></select></form>`,
    );
    expect(names).toEqual(["service"]);
    expect(values.service).toBe("Implants");
  }, 30_000);

  it("does not claim a field its synthetic value leaves invalid, and leaves it empty", async () => {
    const { names, values } = await synthesize(
      `<form><input type="text" name="zip" pattern="[0-9]{5}" required><input type="number" name="guests" max="0" required><input type="text" name="company" required></form>`,
    );
    expect(names).toEqual(["company"]);
    expect(values.zip).toBe("");
    expect(values.guests).toBe("");
  }, 30_000);
});

describe("form-e2e live runner — a cookie-consent gate over the form (#1736)", () => {
  it("answers the gate with Reject, so no analytics load, and the submission passes", async () => {
    const out = await submit({ health: DECLARED, banner: true, consent: "both" }, FAST_FAIL);
    expect(out).toMatchObject({ formPresent: true, success: true, consentAnswered: "Reject" });
    // Answered once: the gate fading out, inert, is not a second gate to answer.
    expect(out).not.toHaveProperty("consentUnanswered");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.cookieConsent).toBe("reject");
    expect(posts[0]?.testMode).toBe("true");
  }, 90_000);

  it("answers Accept when that is the only way past the gate", async () => {
    const out = await submit({ health: DECLARED, banner: true, consent: "acceptOnly" }, FAST_FAIL);
    expect(out).toMatchObject({ formPresent: true, success: true, consentAnswered: "Accept" });
    expect(posts[0]?.cookieConsent).toBe("accept");
  }, 90_000);

  it("a gate no visitor can answer still fails, and the detail names what blocked the click", async () => {
    const out = await submit({ health: DECLARED, banner: true, consent: "none" }, FAST_FAIL);
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect(posts).toHaveLength(0);
    const detail = (out as { detail?: string }).detail ?? "";
    expect(detail).toContain(
      "a cookie-consent dialog covered the page and the probe could not answer it",
    );
    expect(detail).toMatch(/intercepts pointer events/);
  }, 90_000);

  it("a gate that lands while the submit click waits is answered, and the click passes", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, lateGate: { afterMs: 1500, reload: false } },
      { ...FAST, submitTimeoutMs: 8000 },
    );
    expect(out).toMatchObject({ formPresent: true, success: true, consentAnswered: "Reject" });
    expect(posts).toHaveLength(1);
    expect(posts[0]?.testMode).toBe("true");
  }, 90_000);

  it("a late gate that reloads the page on its answer never lets an unmarked form through", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, lateGate: { afterMs: 1500, reload: true } },
      { ...FAST, submitTimeoutMs: 8000 },
    );
    // The reload emptied the form; it was filled again before the click (#1800).
    expect(out).toMatchObject({ success: true, consentAnswered: "Reject" });
    expect(out).not.toHaveProperty("refilled");
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ email: "monitor+e2e@reddoorla.com" });
    // Whatever the click sent after the reload, it carried the marker.
    for (const p of posts) expect(p.testMode).toBe("true");
    expect(posts.length).toBeGreaterThan(0);
  }, 90_000);

  // The gate mounts once the message is typed, so on a slow runner too it is the dry
  // run that meets it, not a fill.
  it("a reload that is still parsing is waited for, then hydration and the settle again (#1800)", async () => {
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        lateGate: { afterMs: 100, onTyped: true, reload: true, slowScriptMs: 1200 },
      },
      { hydrationTimeoutMs: 700, settleMs: 900, submitTimeoutMs: 8000 },
    );
    expect(out).toMatchObject({ success: true, consentAnswered: "Reject" });
    // 700 + 900 after the parse; the fixture writes no hydration marker.
    expect(postedAt - parsedAt).toBeGreaterThan(1550);
  }, 90_000);

  it("a gate already up when the fills start may reload the page: hydration is waited for again (#1800)", async () => {
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        lateGate: { afterMs: 50, reload: true, hydratesAfterMs: 1500 },
      },
      { hydrationTimeoutMs: 8000, settleMs: FAST_SETTLE_MS, submitTimeoutMs: 8000 },
    );
    expect(out).toMatchObject({ success: true, consentAnswered: "Reject" });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ email: "monitor+e2e@reddoorla.com", testMode: "true" });
  }, 90_000);

  it("a gate that reloads and forgets its answer is named, not reported as answered (#1800)", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, lateGate: { afterMs: 300, reload: true, forgets: true } },
      FAST_FAIL,
    );
    expect(out).toMatchObject({ success: false, consentUnanswered: true });
    expect((out as { detail?: string }).detail).toContain("came back after it was answered");
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("does not take the consent form's own POST for the action's (#1800)", async () => {
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        statusFirst: true,
        consent: "form",
        postStatus: 500,
        postDelayMs: 1500,
      },
      FAST_FAIL,
    );
    expect(out).toMatchObject({ success: false, consentAnswered: "Reject" });
    expect((out as { detail?: string }).detail).toContain("POST 500");
  }, 90_000);

  it("marks a form the site submits with form.submit(), which fires no event (#1800)", async () => {
    await submit(
      { health: DECLARED, banner: true, autoSubmit: true, native: true },
      { ...FAST_FAIL, fillTimeoutMs: 300 },
    );
    expect(String(posts[0]?.unparsed)).toContain("testMode=true");
  }, 90_000);

  it("a gate whose buttons arrive after its shell is still answered", async () => {
    const out = await submit({ health: DECLARED, banner: true, consent: "lateButtons" }, FAST_FAIL);
    expect(out).toMatchObject({ formPresent: true, success: true, consentAnswered: "Reject" });
    expect(posts[0]?.cookieConsent).toBe("reject");
  }, 90_000);

  it("presses Reject all, not an accordion toggle whose name mentions necessary cookies", async () => {
    const out = await submit({ health: DECLARED, banner: true, consent: "accordion" }, FAST_FAIL);
    expect(out).toMatchObject({ formPresent: true, success: true, consentAnswered: "Reject all" });
  }, 90_000);

  it("a gate whose buttons refuse the click fails without crashing the run", async () => {
    const t0 = Date.now();
    const out = await submit({ health: DECLARED, banner: true, consent: "covered" }, FAST_FAIL);
    expect(out).toMatchObject({ formPresent: true, success: false, consentUnanswered: true });
    // One 5 s try at the refused button, not one per retry of the click: 9 s
    // measured, 44 s when every retry tried again.
    expect(Date.now() - t0).toBeLessThan(25_000);
    expect(posts).toHaveLength(0);
    expect((out as { detail?: string }).detail).toContain(
      "a cookie-consent dialog covered the page and the probe could not answer it",
    );
  }, 90_000);
});

describe("form-e2e live runner — a refusal to click is retried once on a fresh load (#1737)", () => {
  /** Vida's stall was four fills each waiting out Playwright's 30 s default;
   *  half a second each finds the same nothing. */
  const NO_FIELD: RunnerOpts = { ...FAST_FAIL, fillTimeoutMs: 500 };

  it("a form gone by fill time on the first load only passes on the fresh load, and says so", async () => {
    const out = await submit({ health: DECLARED, banner: true, vanish: "once" }, NO_FIELD);
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(contactLoads).toBe(2);
    const retried = (out as { retried?: string }).retried ?? "";
    expect(retried).toContain("fills landed 0/4");
    expect(retried).toMatch(/page http:\/\/127\.0\.0\.1:\d+\/contact with 0 <form>/);
    expect(posts).toHaveLength(1);
    expect(posts[0]?.testMode).toBe("true");
  }, 90_000);

  it("a form gone on both loads still fails, sends nothing, and names what both saw", async () => {
    const out = await submit({ health: DECLARED, banner: true, vanish: "always" }, NO_FIELD);
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect(contactLoads).toBe(2);
    expect(posts).toHaveLength(0);
    const detail = (out as { detail?: string }).detail ?? "";
    expect(detail).toContain("testMode marker missing");
    expect(detail).toContain("on a fresh load too, the first: fills landed 0/4");
    expect(detail.match(/with 0 <form>/g)).toHaveLength(2);
  }, 90_000);

  it("a fresh load that finds no form at all is a failure, not n/a", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, vanish: "always", failAfterFirstLoad: true },
      NO_FIELD,
    );
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect(posts).toHaveLength(0);
    expect((out as { detail?: string }).detail).toContain(
      "on a fresh load no contact form was found at all; the first: fills landed 0/4",
    );
  }, 90_000);

  it("never retries after the page made a same-site POST, so nothing is sent twice", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, autoSubmit: true, dropMarkerAlways: true },
      NO_FIELD,
    );
    expect(out).toMatchObject({ formPresent: true, success: false });
    // The site's own submission, which the probe cannot stop, and no second one.
    expect(posts).toHaveLength(1);
    expect(contactLoads).toBe(1);
    expect((out as { detail?: string }).detail).toContain(
      "the page may already have sent the form, so no retry",
    );
  }, 90_000);

  it("still retries when the page's only POST was an analytics beacon (#1803)", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, vanish: "once", loadBeacon: true },
      NO_FIELD,
    );
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(out).toHaveProperty("retried");
    expect(posts).toHaveLength(1);
  }, 90_000);

  it("still retries when the page sent a tracking pixel's form to another host", async () => {
    const out = await submit(
      { health: DECLARED, banner: true, vanish: "once", pixel: true },
      NO_FIELD,
    );
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(posts).toHaveLength(1);
  }, 90_000);

  it("names the checks that threw, which a refusal used to swallow", async () => {
    const out = await submit({ health: DECLARED, banner: true, breakAfterMarker: true }, NO_FIELD);
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect(posts).toHaveLength(0);
    const detail = (out as { detail?: string }).detail ?? "";
    expect(detail).toContain(
      "wipe check threw: Error: page.evaluate: Error: page script broke querySelector",
    );
    expect(detail).toContain(
      "marker check threw: Error: page.evaluate: Error: page script broke querySelector",
    );
  }, 90_000);

  it("the audit's summary names the retry on a pass", async () => {
    fixture = { health: DECLARED, banner: true, vanish: "once" };
    posts = [];
    contactLoads = 0;
    const r = await formE2eAudit({
      site: { path: "", name: "fixture", deployedUrl: base },
      formRunner: await defaultFormRunner(NO_FIELD),
    });
    expect(r.status).toBe("pass");
    expect(r.summary).toContain("the first load refused to click, nothing sent (fills landed 0/4");
  }, 90_000);

  it("control: a form that stays put is not retried", async () => {
    const out = await submit({ health: DECLARED, banner: true });
    expect(out).toMatchObject({ success: true });
    expect(out).not.toHaveProperty("retried");
    expect(contactLoads).toBe(1);
  }, 90_000);
});

describe("form-e2e live runner — a probe that throws still says what it synthesized", () => {
  it("carries the synthesized names when the submit click itself fails", async () => {
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        disabledSubmit: true,
        resetSelect: true,
      },
      FAST_FAIL,
    );
    expect(out).toMatchObject({
      formPresent: true,
      success: false,
      synthesized: ["company", "interest", "consent", "contactBy"],
      resynthesized: ["interest"],
    });
    expect(posts).toHaveLength(0);
  }, 90_000);
});

describe("form-e2e live runner — a form off /contact: submitted when declared, only found when not", () => {
  const PATHS = {
    ok: true,
    forms: { testMode: true, turnstile: false, paths: ["/join-the-team"] },
  };
  const MOVED = {
    movedTo: "/join-the-team",
    sitemap: ["/", "/contact", "/about", "/join-the-team"],
  };

  it("submits the form at a declared forms.paths route with the marker, and names the route", async () => {
    const out = await submit({ health: PATHS, banner: true, ...MOVED });
    expect(out).toMatchObject({ formPresent: true, success: true, formAt: "/join-the-team" });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ testMode: "true" });
  }, 90_000);

  it("finds an undeclared form by route discovery, names it, and submits nothing", async () => {
    const out = await submit({ health: DECLARED, banner: true, ...MOVED });
    expect(out).toEqual({ undeclaredFormAt: "/join-the-team" });
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("control: with no sitemap entry for the route the site stays n/a, and says what it looked at", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      movedTo: "/join-the-team",
      sitemap: ["/", "/contact", "/about"],
      plain: { "/about": 200 },
    });
    expect(out).toEqual({
      formPresent: false,
      formsHealth: { testMode: true, turnstile: false },
      discoveredLooked: 1,
    });
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("counts only the discovered routes that loaded, and says how many there were (#1997)", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      movedTo: "/elsewhere",
      sitemap: ["/about", "/gone", "/slow"],
      plain: { "/about": 200, "/": 200, "/slow": 503 },
    });
    expect(out).toMatchObject({ formPresent: false, discoveredLooked: 1, discoveredTotal: 3 });
  }, 90_000);

  it("a sitemap of only stale entries (404) is still n/a", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      movedTo: "/elsewhere",
      sitemap: ["/gone"],
      plain: { "/": 200 },
    });
    expect(out).toMatchObject({ formPresent: false, discoveredLooked: 0, discoveredTotal: 1 });
  }, 90_000);

  it("a contact route or a whole sitemap that did not load is no n/a: it names them (#1997)", async () => {
    const plain = { "/": 200 } as const;
    expect(
      await submit({ health: DECLARED, banner: true, plain: { ...plain, "/contact": 503 } }),
    ).toEqual({ routesUnread: ["/contact"] });
    expect(
      await submit({
        health: DECLARED,
        banner: true,
        contactAbsent: true,
        sitemap: ["/join"],
        plain: { ...plain, "/join": 500 },
      }),
    ).toEqual({ routesUnread: ["/join"] });
  }, 90_000);

  it("stops discovery at its time budget, and calls what it did not reach unread (#2005)", async () => {
    const started = Date.now();
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        contactAbsent: true,
        sitemap: ["/a", "/b", "/c"],
        plain: { "/": 200, "/a": "hang", "/b": "hang", "/c": "hang" },
      },
      { ...FAST, discoveryBudgetMs: 1500 },
    );
    expect(out).toEqual({ routesUnread: ["/a", "/b", "/c"] });
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 90_000);

  it("one route that loaded does not make up for the routes the budget cut off", async () => {
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        contactAbsent: true,
        sitemap: ["/about", "/b", "/c"],
        plain: { "/": 200, "/about": 200, "/b": "hang", "/c": "hang" },
      },
      { ...FAST, discoveryBudgetMs: 3000 },
    );
    expect(out).toEqual({ routesUnread: ["/b", "/c"] });
  }, 90_000);

  it("looks at a declared route once more before it calls the form lost (#1999)", async () => {
    const out = await submit({ health: PATHS, banner: true, ...MOVED, movedFails: 1 });
    expect(out).toMatchObject({ formPresent: true, success: true, formAt: "/join-the-team" });
    expect(posts).toHaveLength(1);
  }, 90_000);

  it("submits a form whose email field is spelled Email with no type (#2000)", async () => {
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        body: `<!doctype html><form><input name="Email" required><button type="submit">Send</button></form>
        <p role="status" hidden>Thanks</p><script>
        document.forms[0].addEventListener("submit", async (e) => {
          e.preventDefault();
          await fetch("/contact", { method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(e.target))) });
          document.querySelector("[role=status]").hidden = false;
        });</script>`,
      },
      { ...FAST, fillTimeoutMs: 300 },
    );
    expect(out).toMatchObject({ formPresent: true, success: true });
    expect(posts[0]).toMatchObject({ Email: "monitor+e2e@reddoorla.com", testMode: "true" });
  }, 90_000);

  it("fills the field spelled email, not an EMAIL newsletter box above it (#2000)", async () => {
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        body: `<!doctype html><form><input name="EMAIL"><input name="email"><button type="submit">Send</button></form>
        <p role="status" hidden>Thanks</p><script>
        document.forms[0].addEventListener("submit", async (e) => {
          e.preventDefault();
          await fetch("/contact", { method: "POST", body: JSON.stringify(Object.fromEntries(new FormData(e.target))) });
          document.querySelector("[role=status]").hidden = false;
        });</script>`,
      },
      { ...FAST, fillTimeoutMs: 300 },
    );
    expect(out).toMatchObject({ success: true });
    expect(posts[0]).toMatchObject({ EMAIL: "", email: "monitor+e2e@reddoorla.com" });
  }, 90_000);

  it("says a declared route's form has no email field, not that there is no form (#2000)", async () => {
    const out = await submit({
      health: { ok: true, forms: { ...PATHS.forms, paths: ["/contact"] } },
      banner: true,
      body: "<!doctype html><form><input name=q></form>",
    });
    expect(out).toMatchObject({ success: false });
    expect("detail" in out && out.detail).toBe(
      declaredFormMissingDetail(["/contact"], ["/contact"]),
    );
    expect("detail" in out && out.detail).toMatch(/no email field/);
  }, 90_000);

  // localhost serves the known-good form too, so a probe that stayed on the page
  // would fill and post it there.
  it.each([
    ["before the fills", 150, { ...FAST, hydrationTimeoutMs: 2500 }],
    ["during the settle", 1500, { ...FAST, settleMs: 2500 }],
  ])(
    "does not type or click on a page that moved to another host %s (#2001)",
    async (_l, ms, opts) => {
      const out = await submit({ health: DECLARED, banner: true, leaveAfterMs: ms }, opts);
      expect(out).toMatchObject({ formPresent: true, success: false });
      expect("detail" in out && out.detail).toBe(leftSiteDetail(`localhost:${new URL(base).port}`));
      expect(posts).toHaveLength(0);
      expect(typedElsewhere).toEqual([]);
    },
    90_000,
  );

  it("does not click on a page that left during the settle after a reload (#2001)", async () => {
    const out = await submit(
      {
        health: DECLARED,
        banner: true,
        lateGate: { afterMs: 100, onTyped: true, reload: true, leavesAfterMs: 1500 },
      },
      { ...FAST, settleMs: 2500 },
    );
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect("detail" in out && out.detail).toBe(leftSiteDetail(`localhost:${new URL(base).port}`));
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("loads the other declared routes when /contact has a form, and submits only /contact (#2002)", async () => {
    const out = await submit({ health: PATHS, banner: true, alsoFormAt: "/join-the-team" });
    expect(out).toMatchObject({ success: true, declaredSeen: ["/join-the-team"] });
    expect(posts).toHaveLength(1);
  }, 90_000);

  it("fails when /contact works and another declared route lost its form (#2002)", async () => {
    const out = await submit({ health: PATHS, banner: true });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect("detail" in out && out.detail).toBe(
      otherDeclaredFormMissingDetail("/contact", ["/join-the-team"]),
    );
    expect(posts).toHaveLength(1);
  }, 90_000);

  it("fails, sending nothing, when the declared route has no form (here a 404)", async () => {
    const out = await submit({ health: PATHS, banner: true, movedTo: "/careers" });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect("detail" in out && out.detail).toBe(declaredFormMissingDetail(["/join-the-team"]));
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("refuses a declared route that redirects to another host, and submits nothing there", async () => {
    // The same path on localhost carries the known-good form, so a probe that
    // followed the redirect would find, fill and post it there.
    const out = await submit({
      health: PATHS,
      banner: true,
      ...MOVED,
      redirectAt: "/join-the-team",
    });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("fails, sending nothing, when /contact redirects to another host: not n/a", async () => {
    // localhost /contact carries the known-good form, so following the redirect
    // would post it; before the guard this was a failure, and it must stay one.
    const out = await submit({ health: DECLARED, banner: true, redirectAt: "/contact" });
    expect(out).toMatchObject({ formPresent: true, success: false });
    expect("detail" in out && out.detail).toBe(
      offSiteRedirectDetail(`localhost:${new URL(base).port}`),
    );
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("control: /contact redirecting to a formless page on another host stays n/a, as before the guard", async () => {
    const out = await submit({
      health: DECLARED,
      banner: true,
      movedTo: "/elsewhere",
      redirectAt: "/contact",
    });
    expect(out).toEqual({
      formPresent: false,
      formsHealth: { testMode: true, turnstile: false },
      discoveredLooked: 0,
    });
    expect(posts).toHaveLength(0);
  }, 90_000);

  it("still tests a declared route when /contact redirects off the site", async () => {
    const out = await submit({ health: PATHS, banner: true, ...MOVED, redirectAt: "/contact" });
    expect(out).toMatchObject({ formPresent: true, success: true, formAt: "/join-the-team" });
    expect(posts).toHaveLength(1);
  }, 90_000);

  it("scores both end to end: the declared form passes, the undeclared one is a skip that writes nothing", async () => {
    const audit = async (f: Fixture) => {
      fixture = f;
      contactLoads = 0;
      return formE2eAudit({
        site: { path: "", name: "moved", deployedUrl: base },
        formRunner: (runner = await defaultFormRunner(FAST)),
      });
    };
    posts = [];
    const declared = await audit({ health: PATHS, banner: true, ...MOVED });
    expect(declared.status).toBe("pass");
    expect(declared.details).toMatchObject({ ok: "pass", formPresent: true });
    expect(declared.summary).toContain("form at /join-the-team, declared in /health forms.paths");
    await runner?.close?.();
    const undeclared = await audit({ health: DECLARED, banner: true, ...MOVED });
    expect(undeclared.status).toBe("skip");
    expect(undeclared.notApplicable).toBeUndefined();
    expect(Object.keys(undeclared.details ?? {})).toEqual(["checkedAt"]);
    expect(undeclared.summary).toMatch(
      /^form at \/join-the-team is not declared in \/health forms\.paths/,
    );
    expect(posts).toHaveLength(1);
  }, 90_000);
});
