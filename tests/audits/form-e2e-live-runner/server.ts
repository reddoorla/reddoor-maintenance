import { beforeAll, afterAll, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { defaultFormRunner, type FormRunner } from "../../../src/audits/form-e2e.js";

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

export type Fixture = {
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
export let base: string;
let fixture: Fixture;
export let posts: Posted[];
export let healthReads = 0;
export let contactLoads = 0;
export let movedLoads = 0;
/** When the last page's blocking script was served, and when the last POST came. */
export let parsedAt = 0;
export let postedAt = 0;
/** What was typed on localhost, a host the probe must not touch (#2001). */
export let typedElsewhere: string[] = [];

/** One server and one runner slot per test file: vitest gives each file its own copy of this module. */
export function liveFormServer(): void {
  beforeAll(startServer);
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
  });
  afterEach(async () => {
    await runner?.close?.();
    runner = null;
  });
}

async function startServer() {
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
}

export let runner: FormRunner | null = null;

/** Importers cannot assign the live bindings above, so these four do it. */
export function setFixture(f: Fixture): void {
  fixture = f;
  contactLoads = 0;
}
export function clearPosts(): void {
  posts = [];
}
export function clearHealthReads(): void {
  healthReads = 0;
}
export function useRunner(r: FormRunner): FormRunner {
  runner = r;
  return r;
}

export const DECLARED = { ok: true, forms: { testMode: true, turnstile: false } };

export type RunnerOpts = NonNullable<Parameters<typeof defaultFormRunner>[0]>;

/**
 * The waits these fixtures can afford to shorten. The production defaults
 * (5 s hydration cap, 1200 ms settle, 30 s submit waits) are pinned without a
 * browser in form-e2e-runner-timing.test.ts; the tests that exercise a
 * default's own behaviour pass their values explicitly.
 * - hydrationTimeoutMs 500: contactPage never writes html[data-hydrated] and
 *   needs no hydration (its script runs inline before domcontentloaded), so the
 *   wait always runs to the cap. 500 still runs the wait rather than skipping it.
 * - settleMs 200: the fixtures have no bot-timing screen. The one thing the
 *   settle must outlast is resetSelect's setTimeout(0) revert, which the re-check
 *   after the settle has to see; 200 ms is far past a zero-delay task.
 */
export const FAST_SETTLE_MS = 200;
export const FAST: RunnerOpts = { hydrationTimeoutMs: 500, settleMs: FAST_SETTLE_MS };
/** For the two fixtures that must fail at the submit: the banner never shows,
 *  or the click never lands. 3 s instead of 30 s to reach that failure. */
export const FAST_FAIL: RunnerOpts = { ...FAST, submitTimeoutMs: 3000 };

export async function submit(f: Fixture, opts: RunnerOpts = FAST) {
  setFixture(f);
  clearPosts();
  movedLoads = 0;
  typedElsewhere = [];
  runner = await defaultFormRunner(opts);
  return runner.submit({ baseUrl: base, testMode: true, testSitekey: "1x00000000000000000000AA" });
}
