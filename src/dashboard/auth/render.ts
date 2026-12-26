import { escapeHtml } from "../../util/html.js";
import { FAVICON_LINK } from "../favicon.js";

/**
 * The sign-in page, and the "signed in as …" fragment the dashboard pages
 * carry in their headers.
 *
 * A page rather than a bare redirect to Google, on purpose: a stale bookmark
 * should not fling someone at an account chooser with no explanation, and
 * "that account is not authorised" needs somewhere to be said.
 */

/**
 * Failure codes the login page knows how to explain.
 *
 * Query text is never echoed into the page — an unknown code falls back to the
 * generic message. Same discipline as `STAGE_FAILED_MESSAGE` in the prospect
 * report: a fixed lookup, so a crafted `?error=` cannot put attacker-chosen
 * prose (or markup) in front of an operator.
 */
export const LOGIN_ERROR_MESSAGE: Record<string, string> = {
  state: "That sign-in link expired or was already used. Try again.",
  exchange: "Google could not complete the sign-in. Try again.",
  userinfo: "Google signed you in but would not share a verified address.",
  unverified: "That Google account's email address is not verified.",
  config: "Sign-in is not configured on this deploy.",
};

const GENERIC_ERROR = "Sign-in did not complete. Try again.";

/** Resolve a code to a message, never trusting the code itself as text. */
export function loginErrorMessage(code: string | null | undefined): string | null {
  if (!code) return null;
  return LOGIN_ERROR_MESSAGE[code] ?? GENERIC_ERROR;
}

/** The theme script from cockpit/src/app.html: the stored choice is applied before any
 *  stylesheet or paint, and no choice leaves the system to the tokens. Kept the same as
 *  app.html's, which the style gate checks, so a stored "light" or "dark" holds here too. */
const THEME_SCRIPT = `(function () {
  try {
    var t = localStorage.getItem("cockpit-theme");
    if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t);
  } catch (e) {}
})();`;

/** The guide's two font families, loaded as app.html loads them: without blocking first
 *  paint, and swapped in once they arrive. */
const FONT_LINKS = `<link rel="preconnect" href="https://use.typekit.net" crossorigin />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link rel="stylesheet" href="https://use.typekit.net/noj4tji.css" media="print" onload="this.media = 'all'" />
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Besley:wght@400&display=swap" media="print" onload="this.media = 'all'" />`;

/** The page's own rules. Colours are tokens only (tokens.css, inlined ahead of these), so
 *  the page follows the stored theme and the system the way the cockpit does. */
const STYLES = `
body { margin: 4rem auto; max-width: 26rem; padding: 0 1rem; font-family: var(--font-sans); font-weight: var(--weight-text); font-size: 16px; line-height: 1.5; color: var(--ink); background: var(--ground); }
h1 { margin: 0 0 0.25rem; font-family: var(--font-serif); font-weight: 400; font-size: 1.5rem; }
.meta { margin: 0 0 1.5rem; color: var(--ink-muted); }
.card { padding: 1.5rem; border: 1px solid var(--rule); border-radius: var(--radius-control); background: var(--surface); }
.google { display: block; padding: 0.7rem 1rem; border: 1px solid var(--ink); border-radius: var(--radius-control); background: var(--ink); color: var(--on-ink); font: inherit; font-weight: var(--weight-bold); text-align: center; text-decoration: none; }
.google:hover { background: var(--ink-dark); border-color: var(--ink-dark); }
.notice { margin-bottom: 1.25rem; padding: 0.7rem 0.9rem; border: 1px solid var(--ink); border-radius: var(--radius-control); background: var(--band); color: var(--ink); font-size: 0.92rem; }
.notice-denied { font-weight: var(--weight-bold); }
a { color: var(--ink); text-decoration: underline; }
.alt { margin: 1.25rem 0 0; font-size: 0.85rem; color: var(--ink-muted); text-align: center; }
`;
export type LoginPageInput = {
  /** The cockpit's token sheet (tokens.css) as text. The cockpit's endpoint imports it
   *  the way its Shell does, so this page and the app share one set of tokens. */
  tokensCss: string;
  /** Where to send the operator once signed in. Already sanitised by
   *  `safeReturnTo` — this renderer escapes but does not validate. */
  returnTo: string;
  /** The account authenticated but is not on the allowlist. */
  denied?: boolean;
  /** A failure code from {@link LOGIN_ERROR_MESSAGE}. */
  errorCode?: string | null;
  /** Whether `DASHBOARD_PASSWORD` is set on this deploy. Controls only whether
   *  the shared-password link is offered — it gates nothing. */
  basicFallbackAvailable: boolean;
};

export function renderLoginPageHtml(input: LoginPageInput): string {
  const returnTo = encodeURIComponent(input.returnTo);
  const error = loginErrorMessage(input.errorCode);

  // "Try a different account" restarts with prompt=select_account. Without it,
  // someone whose browser has cached the wrong Google account is stuck being
  // silently re-authenticated as the account that just got refused.
  const notice = input.denied
    ? `<div class="notice notice-denied">That Google account is not on the cockpit's list. Ask Tucker to add it, or <a href="/auth/login?returnTo=${returnTo}&amp;switch=1">try a different account</a>.</div>`
    : error
      ? `<div class="notice notice-error">${escapeHtml(error)}</div>`
      : "";

  const alt = input.basicFallbackAvailable
    ? `<p class="alt"><a href="/auth/basic?returnTo=${returnTo}">Use the shared password instead</a><br />Deploy previews only — Google sign-in needs the production URL.</p>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex, nofollow" />
  ${FAVICON_LINK}
  <title>Sign in — Reddoor cockpit</title>
  <script>${THEME_SCRIPT}</script>
  ${FONT_LINKS}
  <style>${input.tokensCss}${STYLES}</style>
</head>
<body>
  <h1>Reddoor cockpit</h1>
  <p class="meta">Operator access only.</p>
  <div class="card">
    ${notice}
    <a class="google" href="/auth/login?returnTo=${returnTo}&amp;start=1">Sign in with Google</a>
    ${alt}
  </div>
</body>
</html>`;
}
