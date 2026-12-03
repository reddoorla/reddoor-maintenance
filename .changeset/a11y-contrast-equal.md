---
"@reddoorla/maintenance": minor
---

a11y audit: text the same colour as its ground is now a failure, not a clean page (#2322)

axe-core files a text node whose contrast ratio truncates to 1:1 under
`incomplete` (`messageKey: "equalRatio"`, "Element has a 1:1 contrast ratio
with the background") instead of failing it, so white text on a white page, or
black on black, passed the gate. That is the defect a theme swap or a palette
change makes most often: julia-johnson's `/contact` in its Day theme, with the
email link left `text-white` on a white page, read 0 violations.

Such nodes are now one `serious` finding per route, `contrast-equal`, beside
`contrast-unmeasured` (#888), and go through the same cross-origin frame
split. A site with such text that passed before fails its a11y CI on this
version; the Renovate PR that brings it in is where that shows.

The summary line names the count, the colours axe measured and the
remedy, e.g. `contrast-equal on /contact (1 element(s) the same colour as the
background behind them (1:1 contrast: #ffffff on #ffffff), so they cannot be
seen — give the text a colour that contrasts with that background)`.

axe needs both colours resolved to report a 1:1 ratio (a colour it could not
determine gives no ratio at all), so the rule's other incomplete reasons (a
gradient, a background image, an overlapping box, a pseudo-element) stay out,
as before. Short text and an empty field are reported when they measure 1:1
(typed text in a white-on-white field is invisible) and stay out otherwise.

Text whose own fill is transparent also measures 1:1 in axe, but something
else draws it: an outline headline's thin `-webkit-text-stroke`, a solid
`background-clip: text`, an editor's transparent overlay. Those nodes are
not failed; the artifact names them under `transparentFill`.
