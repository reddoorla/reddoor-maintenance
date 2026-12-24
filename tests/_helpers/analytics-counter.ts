import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** Where GA4 tags send hits, over `https:` as they do. The counter sees the host
 *  a browser asks the proxy for. (An `http:` URL is no test of Firefox: it moves
 *  one to `https:` for an HSTS host after the block has seen it.) */
const HITS = [
  "https://region1.google-analytics.com/g/collect?v=2",
  "https://analytics.google.com/g/collect?v=2",
  "https://stats.g.doubleclick.net/g/collect?v=2",
  "https://www.google.com/g/collect?v=2",
  "https://www.google-analytics.com/g/collect?v=2",
];

/** What the loader does once it runs: a hit as the visitor leaves, like gtag.js. */
const LOADER = `addEventListener("pagehide", () => {
  navigator.sendBeacon("https://www.google-analytics.com/g/collect?v=2&hide", "x");
  fetch("https://www.google-analytics.com/g/collect?v=2&hide", { method: "POST", mode: "no-cors", keepalive: true, body: "x" }).catch(() => {});
  new Image().src = "https://www.google-analytics.com/g/collect?v=2&hide";
  navigator.sendBeacon("//www.google-analytics.com/g/collect?v=2&hide", "x");
});`;

export const TAG_ID = "G-FIXTURE001";
export const LOADER_URL = `http://www.googletagmanager.com/gtag/js?id=${TAG_ID}`;

/** A page with a hard-coded GA4 tag that also sends its own hits, so a hit is
 *  tried whether or not the loader arrives. */
export const TAGGED_PAGE = `<!doctype html>
<html lang="en" data-hydrated><head><meta charset="utf-8"><title>Tagged</title>
<meta name="viewport" content="width=device-width">
<meta name="description" content="A page with a GA4 tag.">
<script async src="${LOADER_URL}"></script></head>
<body><main><h1>Tagged</h1><p>A page with a GA4 tag.</p>
<form method="post"><label>Email <input type="email" name="email"></label><button>Send</button></form></main>
<img alt="" src="https://www.google-analytics.com/collect?v=1">
<script>
  for (const u of ${JSON.stringify(HITS)}) fetch(u, { method: "POST", mode: "no-cors", keepalive: true, body: "x" }).catch(() => {});
  fetch(${JSON.stringify(HITS[4])}, { method: "POST", credentials: "include", body: "x" }).catch(() => {});
  navigator.sendBeacon("https://www.google-analytics.com/g/collect?v=2&beacon", "x");
</script></body></html>`;

/** A page whose only tag is a Tag Manager container, which loads the GA4 tag. */
const GTM_PAGE = `<!doctype html><title>GTM</title>
<script async src="http://www.googletagmanager.com/gtm.js?id=GTM-FIXTURE"></script>`;
const CONTAINER = `document.head.append(Object.assign(document.createElement("script"), { src: ${JSON.stringify(LOADER_URL)} }));`;

const GOOGLE = /(googletagmanager|google-analytics|google|doubleclick)\.(com|net)(:\d+)?$/;

/**
 * One local server that is both the site and the browser's proxy. A request a
 * browser sends to Google arrives here and is counted, so `leaked` holds what
 * would have reached Google. Nothing leaves this machine.
 */
export async function analyticsCounter(
  forms: Record<string, unknown> = { none: true },
  loaderStatus = 200,
): Promise<{
  origin: string;
  leaked: string[];
  close: () => Promise<void>;
}> {
  const leaked: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://site.invalid");
    if (GOOGLE.test(url.host)) {
      leaked.push(`${url.host}${url.pathname}`);
      const loader = url.pathname === "/gtag/js";
      const container = url.pathname === "/gtm.js" ? CONTAINER : "";
      res.writeHead(loader ? loaderStatus : 200, { "content-type": "text/javascript" });
      res.end(loader ? LOADER : container);
      return;
    }
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ forms }));
      return;
    }
    if (url.pathname === "/gtm") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(GTM_PAGE);
      return;
    }
    if (url.pathname !== "/" && url.pathname !== "/contact") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(TAGGED_PAGE);
  });
  server.on("connect", (req, socket) => {
    if (GOOGLE.test(req.url ?? "")) leaked.push(`CONNECT ${req.url}`);
    socket.on("error", () => {});
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    leaked,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
