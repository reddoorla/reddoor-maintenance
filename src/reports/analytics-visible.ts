/** True when the GA user count is worth showing: a count exists AND the previous window is not a
 *  literal 0. A zero last period means the tag wasn't collecting for a full window yet (new
 *  property, mid-window install), so any count/trend is partial-window noise — suppress it until
 *  a real comparison exists. A zero can also mean no real visitors, since our own monitors are
 *  filtered out; hiding the block then is accepted (the operator, 2026-12-26, #2451). `previous ===
 *  undefined` (GA gave no prior window) still shows. PURE. */
export function gaCountVisible(opts: {
  current?: number | undefined;
  previous?: number | undefined;
}): boolean {
  return opts.current !== undefined && opts.previous !== 0;
}
