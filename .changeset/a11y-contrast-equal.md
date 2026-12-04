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

axe also measures 1:1 when it cannot see the real backdrop and falls through
to the page's white: white nav links over a hero photo, white text over a
fixed gradient layer behind the page. So each 1:1 node is now confirmed by
pixels. Its box is screenshotted twice with the text painted, then with only
the node's own text's paint hidden (a link or an icon inside it keeps its
paint), and the shots are compared where that text paints. It fails only when
hiding the text changes nothing, within 2 per channel (the most same-colour
text differs by, measured). An empty field is judged on a probe value (text,
or a digit for a number field), so an empty white field on white fails and
one over a dark backdrop does not.

Text that is visible is not failed: the artifact names it under
`equalRatioVisible`, with `drawn` (its text changes the pixels) or `unsettled`
(the box changed by itself between two painted screenshots) or `overflow`
(its text paints outside its own box, or none of it is left inside, as when
it is scrolled out of a scrolling row, so its screenshot cannot show it).
Text its own box clips (an ellipsis, a line clamp, a fixed-height excerpt) is
judged on the part that shows. A node in a frame, one that resolves to no element and one whose check errored stay
reported, with the same message. The check has a time budget of 90 seconds a
run; a node past it is named `unchecked` and the audit warns, never passes
clean.

The invisible nodes are one `serious` finding per route, `contrast-equal`,
beside `contrast-unmeasured` (#888), and go through the same cross-origin
frame split. A site with such text that passed before fails its a11y CI on
this version; the Renovate PR that brings it in is where that shows.

The summary line names the count, the colours axe measured and the
remedy, e.g. `contrast-equal on /contact (1 element(s) the same colour as the
background behind them (1:1 contrast: #ffffff on #ffffff), so they cannot be
seen — give the text a colour that contrasts with that background)`.

axe needs both colours resolved to report a 1:1 ratio (a colour it could not
determine gives no ratio at all), so the rule's other incomplete reasons (a
gradient, a background image, an overlapping box, a pseudo-element) stay out,
as before.

Text whose own fill is transparent also measures 1:1 in axe. When something
else draws it (an outline headline's thin `-webkit-text-stroke`, a solid
`background-clip: text`) the pixel check finds it visible and names it; when
nothing does (a bare `color: transparent`) it fails.
