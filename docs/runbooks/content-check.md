# content-check: hard-coded visitor-facing content (P1-120)

`reddoor-maint content-check` reads a SvelteKit site's `src/routes` and `src/lib` (`.svelte`, `.ts`, `.js`, and any `.json` file one of them imports, such as `site-config.json`) and reports what a visitor reads or sees that is written in code instead of coming from Prismic: copy, headings, button labels, images and their alt text, video IDs and posters, links, phone numbers, addresses, emails, hours, testimonials, team members, SEO titles and descriptions, and social links. The kinds are the phase-1 census's (workspace `audits/2026-11-21-p1-120-hardcoded-content-census/`).

## What it never reports

The operator's answers (workspace `decisions/2026-11-21-1841-p1-120-census-forks.md`):

- **Fallbacks behind a Prismic field.** `field || "x"`, `field ?? "x"` (in the template, only when the left reads a value the file does not work out itself, as for a ternary; and never when the left is a fetch response's body, `data?.error ?? "x"` with `data = await res.json()`); a ternary or `{#if}` branch shown only when a value is empty, whose other branch shows that value (the next section); `if (!x) x = "x"` and `x ||= "x"`; a local's literal that a field replaces only under that field's emptiness test (`let items = [placeholders]; if (testimonials.length > 0) items = testimonials`), when every assignment of the local is of that shape; a component's prop default (`$props()` or a Svelte 4 `export let`, never `export const`), or a literal behind `prop || "x"` where the left is exactly a prop (`sub`, `props.label`, `a || b` of props), when every file that renders the component passes that prop (any one of them, for `a || b`); a destructuring default over a field (`const { heading = "x" } = slice.primary`), but not a parameter's default (`seo({ title = "x" } = {})`, `(text = "x") => …`, unless the parameter is named `fallback…`/`default…`) or a default over an object written right there (`= {}`), which always show; media, links and `fallback…` props beside a `field=` prop (not `alt`: `<Img field alt="…">` may override the field; `fallbackAlt` is the fallback); an argument to a parameter named `fallback…`/`default…` (`text(d?.title, "Welcome")` where `text(value, fallback)`, across files); a call whose name ends in `Or`/`OrDefault`/`Fallback`/`WithDefault`; a snippet parameter's default when every `{@render}` of the snippet in the file passes that argument (or none renders it here); and a constant every read of which is one of those, in its own file or in any file that imports it. A read through a run-time key into a local (`const fallback = DEFAULTS[key]`, reddoor-website's funnel copy) is a fallback read when every read of that local, in the block that declares it, is one; `Object.keys(DEFAULTS)`, `typeof x` and a type (`typeof DEFAULTS` in a `type`) read nothing a visitor sees.
- **Legal pages and `/dev/*` routes**, by the route's first segment (route groups and `[[param]]` segments are skipped: `/privacy`, `/legal/terms`, not `/services/accessibility`), and components named for a legal page without ambiguity (`PrivacyPolicy`, `TermsOfService`; not `Disclaimer`).
- **Decorative labels**: fewer than two letters (`01`, `V`, `•`, `3/5`), unless a digit sits next to `$ % + , :` (`1,000+`, `$1,250`, `98%`, `9:00 – 5:00` are reported), or a roman numeral from II to XXXIX (`ID`, `MIX`, `MD`, `LLC` are words, and are reported).
- **iCalendar and vCard property lines** (`BEGIN:VCALENDAR`, `SUMMARY:${…}`, `DTSTART;TZID=…:…`, `X-WR-CALNAME:…`): a file format, not copy. Only the real property names count (`rules.ts`); `Q:What does it cost?`, `ADA:Accessible entrances` and `NOTE:Closed on Sundays` (NOTE is a vCard name too) are words, and so is a value after a space (`FAQ: Ask us anything`).
- **Requests made for a machine**: a tag manager or analytics URL (`googletagmanager.com`, `google-analytics.com`, the Meta pixel's `facebook.com/tr`), with every attribute of the element that loads it (a GTM `<iframe title="gtm">`), and the site's own endpoints (`/api/…`, `/.netlify/functions/…`).
- **Punctuation that joins a URL**: a link with no letter or digit (`"/"`, `"?"`, `"&"`) that is an arm of a ternary, an operand of `+` or a template's hole (`` `${origin}${src.startsWith("/") ? "" : "/"}${src}` ``). Whole, `href="/"` is the home page and is reported.
- **A CSS mask** (`mask-image: url(…)`, `-webkit-mask`): a shape the page is cut by.
- **Code SvelteKit's `dev` guards** (from `$app/environment` or the legacy `$app/env`) (`dev && …`, `dev ? … :`, `{#if dev}`): no visitor reaches it, so nothing in it is reported and no read in it counts.
- **Files only exempt files import**: Prismic seed data that only `scripts/seed*` and a `/dev/match` route read, and components only a `/dev` page renders, to any depth. A route file (`+page.svelte`, `+layout.ts`, …) is never exempted this way, since its URL reaches it, and a file nothing scanned imports is still scanned. An exported constant whose only importers are exempt is not reported either.
- **Fixtures**: `**/fixtures/**` and `*-fixture.ts` / `*.fixture.ts` (and `…fixtures`), the data tests and `/dev` pages feed components.
- Class names, styles (a `style:` value is never copy, though a `url(…)` image in a `style=` attribute is an image, and so is a `url(…)` with an image extension in a `<style>` block), ids, `data-*` attributes, comparisons, the string a method matches against (`href.startsWith("tel:")`), a constant read only in `class` or `style` (unless it is an image), types, import paths, `+server` endpoints, tests and `.d.ts` files.

## When a branch is a fallback

A branch of a ternary or an `{#if}` is a fallback only when all of these hold:

1. **The test asks whether a value is empty**: a value path (`doc.title`, or `data[key]` as a value of `data`), `isFilled.*(…)`, `asText(…)`, `x.trim()`, `x.length > 0`, `x != null`, `!x`, `x.length === 0`, `T ? x : null`, and `&&`/`||` of those, with `typeof x === "string"` allowed beside them as a guard on a value the branch shows (alone, `typeof src === "object"` chooses between two shapes, as in espada's `SubHero`), where **every** side of the `&&` or `||` is one: `slice.variation === "video" && slice.primary.vimeo_id` is a choice. A local stands for what it was computed from only when its initialiser is itself such a test (`const has = $derived(isFilled.keyText(doc.title))`); `const isMobile = $derived(w < 768)` stands for itself. A comparison with a literal (`theme === "dark"`, `status === 404`) is a choice, never an emptiness test. **In the template, the test must also read at least one value the file does not work out itself**: a test of `$state(…)`, a `let x;`, or a `$derived`/`const` of a call, a list or a sum (`rows = $derived(healthRows(view))`), but not of a Svelte context getter (`getContext(…)`, `getAppState()`, whose state other components fill from fields), is a choice about the file's own data, and both branches are reported. An alias of a path (`$derived(view.accessibility)`) still stands for the field. In script, `steps.length ? steps : DEFAULTS.steps` stays a fallback even when `steps` is computed from the field.
2. **The other branch is not words itself**: a literal, or words around holes (`` `${count} homes built` ``), makes the ternary a choice between two things the code says, and both are reported.
3. **The other branch shows that value**: in its text, a component's props, or the HTML attributes a visitor reads (`alt`, `title`, `aria-label`, `placeholder`, `src`, `href`, `content`, `value`, `label`, `poster`). Never an event handler, `bind:`, `class`, `style` or `aria-expanded`: a menu toggle's other branch is not a fallback. Each side of an `&&` test must be about a value the branch shows: `{#if video && playing}` waits on `playing` too, so its `{:else}` is a choice.
4. **An `{#if}` branch is a leaf substitute** (the ternary's value is one by its nature): one run of text, or one element holding one (a heading, a paragraph, an image, a `<picture>` or `<video>` with its sources), perhaps inside plain wrappers. A link, a button, a form, a `<nav>`, a list, a nested `{#if}` or `{#each}`, a component or a second element makes it an alternate template, and its words are reported: the starter `Nav`'s `{:else}` is the whole site-config menu. An `{:else if}` arm is its own block, judged by its own test.

## Known limits

- **A test of a prop, or of an alias of one, counts as a field test.** `{#if title}{title}{:else}Welcome{/if}` with `title` a prop is a component fallback and is not reported, and so neither is `{#if a.violationsTotal === 0}…{:else}…` with `a = $derived(view.accessibility)`: within one file the two look the same. 9 rows on reddoor-website's report (`Accessibility`, `GoalFit`, `ScoreBars`, `Standing`) stay hidden this way. Reporting them needs a rule that a test's value comes from a Prismic read, which would also report every component fallback; that is the operator's call (workspace `decisions/2026-11-22-2153-p1-120-emptiness-tests-and-prismic-roots.md`), and the round-4 reviewer asked for it before any site moves to fail mode.
- **An empty-state message for a computed list is reported** (`{#if images.length}…{:else}No images available{/if}` with `images` worked out in the file): the words are a visitor's when the list is empty.
- **A component nothing renders reports its prop defaults**, as dead code reports its text: with no call site, the default is all there is. A component also read by name anywhere but as a tag (`<svelte:component this={Hero} />`, `const C = Hero`) counts as rendered once with no props.
- **A link or a button standing in for an empty list is reported.** `{#if links.length}…{:else}<a href="/contact">Contact us</a>{/if}` is a fallback in intent, but the leaf rule cannot tell it from a whole alternate menu, so it goes in the baseline.
- **A returned literal is named by its function** (`get title() { return "…" }`, `function heading() { return "…" }`, `const subtitle = () => "…"`), and reported when that name is content-shaped. One returned from an unnamed callback, or from a function named for something else (`format()`), is not.
- A `{@render card("…")}` argument is reported when it holds a space and the snippet, if it is in the same file, shows that parameter rather than only styling with it.
- Words built in script and shown through a call are followed only into the template, and only when they hold a space: `{upper("Welcome home")}` is reported, `const t = upper("Welcome home")` is not, and neither is `toLocaleDateString("en-US")`.
- A local constant with no content-shaped name is reported only when the template shows it directly (`const greeting = "…"; <h1>{greeting}</h1>`), in the same file. A literal assigned to a local later (`error = "Please provide a valid email address."`, in a function or an arrow) and a snippet parameter's default are judged the same way.
- **A literal returned in an object is named by its key**, not followed to where a caller assigns it: reddoor-website's `InquiryModal` returns `{ ok: false, error: data?.error ?? "Something went wrong…" }`, and its caller's `submitError = r.error` does not reach back, so that one row stays hidden (review round 5).
- A barrel's re-exports (`export { SITE } from "./site"`, `export * from "./site"`) are followed one hop, not two.
- A prop passed through a spread it cannot see into (`<CtaBand {...props} />`, a rest, a computed object) counts as passed. A spread of an object literal, or of a `const` holding one, passes only its keys.
- **Words under a name no rule knows are not reported** unless they look like a phone, a URL or an asset, or the template shows them: `{ what: "Put the phone number…" }`, `detail:`. The keys are in `rules.ts`; `status` and `note` are left out on purpose (a code value; reddoor-website's CRM note). A local list shown through `{#each list as item}{item}` and a local handed to a content-named prop or a shown attribute (`<Hero subtitle={msg} />`, `alt={pic}`) are followed, in the same file.

- **SvelteKit's `error(404, "…")` message is reported as copy** when the site's error page shows it: a site with no `+error.svelte` (SvelteKit's default page shows the message), or one whose `+error.svelte` reads `page.error.message` (or `$page.error`). On erp-industrial and roalson, whose error pages show only the status, it is not. With several `+error.svelte` files, one that shows the message is enough.
- **An icon or a placeholder drawn as a CSS background is reported like a photo**: vida's select chevron (`background: … url("/icons/chevron-down.svg")`) and 29-navy's Webflow placeholder (`background-image: url("…/background-image.svg")`) are written exactly as 29-navy's hero photos are, so the check cannot tell them apart. They go in the baseline.
- `$lib`, `$components`, `$utils`, `$stores` and `$assets` (the aliases `createKitConfig` gives every site) are followed; any other alias a site adds is not.

## A site's two files

| file                          | what                                                                                                                                                     | who changes it                                               |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `content-check.json`          | `mode` (`"warn"` or `"fail"`), `exempt` (globs), `ignore` (literals, or `/regex/`), `fallbackHelpers` (call names whose literal arguments are fallbacks) | the site's PRs; `"mode": "fail"` only on the operator's word |
| `content-check.baseline.json` | the literals in code when the check arrived, counted per file, kind and text                                                                             | `--write-baseline`, when phase 3 moves literals into Prismic |

Only a literal beyond its baseline count is reported. Lines are not in the key, so moving code inside a file reports nothing; renaming a file reports its literals as new until `--write-baseline` re-records them. When the code holds fewer than the baseline, the run says how many entries are stale.

## The privacy placeholder gate

A separate rule from the literal scan, and not softened by `mode` (workspace `decisions/2026-12-10-1959-privacy-lawyer-wording-roalson-values-and-gate.md`, answer 3(a)). The starter's `/privacy` page reads the client's legal name, privacy contact email and effective date from `src/lib/site-config.json` `privacy`; when one is empty it prints `[client legal name]`, `[privacy contact email]` or `[effective date]` instead, as Roalson's live page did from 10-28 to 12-10. The literal scan cannot catch that: the page is exempt, and the bracketed fallbacks are in every site's source, filled or not.

So when a site has a `src/routes/**/privacy/+page.svelte`, the check reads `privacy.legalName`, `privacy.contactEmail` and `privacy.effectiveDate`. One that is empty, only spaces, missing, or (for the date) not a real `YYYY-MM-DD` day:

- **fails a pull request into `main`** (Actions sets `GITHUB_BASE_REF` to `main`), with an `::error` on `site-config.json` naming the fields and the placeholders they print;
- **warns** on a pull request into `staging`, on a push, and on a local run, so the gap shows before the promotion.

It skips, with a `note:` line, a site that has no `site-config.json` (MSOT's page takes its values from its identity and Prismic) and the two starter templates themselves (`GITHUB_REPOSITORY` `reddoorla/reddoor-starter` or `reddoorla/reddoor-starter-blux`), whose empty values are the template. A site made from a starter has its own repo name and is gated. A `site-config.json` that is not JSON is exit 2. `--all` never runs it.

## Commands

```sh
reddoor-maint content-check                   # report NEW literals (CI runs this)
reddoor-maint content-check --all             # every literal, baseline ignored: phase 3's worklist
reddoor-maint content-check --write-baseline  # re-record the baseline
reddoor-maint content-check --init            # write the workflow, content-check.json and the baseline
```

An `exempt` entry is a glob from the site's root. Write a route as it is on disk: `src/routes/[[preview=preview]]/(marketing)/promo/**`. An entry that matches nothing as a glob is tried again with `[`, `]`, `(` and `)` taken literally, so that works; one that still matches nothing is named in a `note:` line (`note: exempt entry "…" in content-check.json matches no file`), never a failure. `src/routes/**/promo/**` also works.

An `ignore` entry wrapped in slashes is always a regex: `"/about/"` hides every literal containing "about", "Learn about us" included; write `"about"` for the exact string. Only the flags `i`, `m`, `s` and `u` apply; `g` and `y` are dropped, and anything else, or a pattern that does not compile, is exit 2.

Exit codes: 0 in warn mode whatever it finds; 1 in fail mode when there is a new literal, and in any mode when the privacy gate fails a pull request into `main`; 2 when `content-check.json` or the baseline cannot be read as written, including a baseline count that is not a whole number above 0 (`--write-baseline` never writes one; an entry whose literals are gone is dropped, not set to 0). A leading byte-order mark in either file is read past. A file that does not parse is named in a `note:` line and skipped, never a failure; while it stays unparsed, any literal added to it goes unreported, so a `note:` line is worth fixing.

## Wiring a site

From the site's checkout, with the release that should run in its CI:

```sh
npx --yes --package=@reddoorla/maintenance@<version> -- reddoor-maint content-check --init
```

That writes `.github/workflows/content-check.yml`, which runs the check from that pinned version with `npx` (not the site's installed copy, which can be many minors behind), plus `content-check.json` in warn mode and the baseline. Re-running it from a newer release re-pins the workflow and keeps the site's settings and its baseline (add `--write-baseline` to re-record that too). It refuses to pin a release older than the first one with the command. One PR per site, to its base branch (`AUTONOMY.md` "Fleet-wide mutations").
