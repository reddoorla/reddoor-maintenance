// #2322: text the same colour as its ground, reported as clean. Serialized
// into the a11y audit's generated Playwright spec with
// `Function.prototype.toString()`, like contrast-unmeasured.ts, so each
// function stays self-contained: no import, no module-scope identifier, and
// no named inner helper.
//
// axe-core (4.14.1's color-contrast evaluate) computes the ratio, truncates it
// to two places, and when that is exactly 1 it leaves the node `incomplete`
// with `messageKey: "equalRatio"` ("Element has a 1:1 contrast ratio with the
// background") instead of failing it, on the theory that the text may be
// hidden on purpose. Text hidden on purpose is hidden from axe by other means
// (display, visibility, clipping), so on an audited route a 1:1 node is text
// that became invisible: white on white, black on black, the defect a theme
// swap or a palette change makes most often. julia-johnson's `/contact` in its
// Day theme (the email link left `text-white` on a white page) gave
// `violations: []` and one `equalRatio` node, and the gate read 0 violations.
//
// It needs both colours resolved: a colour axe could not determine gives a
// null ratio, which truncates to 0, never 1. So the rule's other incomplete
// reasons (bgImage, bgGradient, elmPartiallyObscured, colorParse, ...) never
// carry this key, and none of them is reported here.

/** The part of one axe check this reads. */
type AxeCheck = {
  data?: { messageKey?: unknown; fgColor?: unknown; bgColor?: unknown } | null;
} | null;

/** The part of one axe result node this reads. */
export type AxeEqualNode = {
  html?: string;
  target?: unknown;
  any?: AxeCheck[];
  all?: AxeCheck[];
  none?: AxeCheck[];
};

/**
 * The `color-contrast` nodes axe left `incomplete` because the text measured
 * 1:1 against its background. Empty when there are none, when the rule was
 * inapplicable, and when every incomplete node is incomplete for another reason.
 */
export function equalContrastNodes<N extends AxeEqualNode>(results: {
  incomplete?: Array<{ id: string; nodes?: N[] }>;
}): N[] {
  const rule = (results.incomplete ?? []).find((r) => r.id === "color-contrast");
  if (!rule) return [];
  return (rule.nodes ?? []).filter((n) =>
    [...(n.any ?? []), ...(n.all ?? []), ...(n.none ?? [])].some(
      (c) => !!c && !!c.data && c.data.messageKey === "equalRatio",
    ),
  );
}

/**
 * The `contrast-equal` finding's `help`, which is also its line in the CI
 * summary: the count, up to two of the colour pairs axe measured (what to look
 * for on the page), and the remedy.
 */
export function contrastEqualHelp(nodes: AxeEqualNode[]): string {
  const pairs: string[] = [];
  for (const n of nodes) {
    for (const c of [...(n.any ?? []), ...(n.all ?? []), ...(n.none ?? [])]) {
      const d = c && c.data ? c.data : null;
      if (!d || d.messageKey !== "equalRatio") continue;
      if (typeof d.fgColor !== "string" || typeof d.bgColor !== "string") continue;
      const pair = `${d.fgColor} on ${d.bgColor}`;
      if (!pairs.includes(pair)) pairs.push(pair);
    }
  }
  const named =
    pairs.length === 0
      ? ""
      : `: ${pairs.slice(0, 2).join(", ")}${pairs.length > 2 ? `, +${pairs.length - 2} more` : ""}`;
  return (
    `${nodes.length} element(s) the same colour as the background behind them (1:1 contrast${named}),` +
    " so they cannot be seen — give the text a colour that contrasts with that background"
  );
}
