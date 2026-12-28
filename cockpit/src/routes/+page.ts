import type { PageLoad } from "./$types";
import { fromSnapshot } from "../lib/snapshot.js";
import { overviewFromSnapshot } from "../lib/overview/view.js";

// P1-78g: the overview takes `/`; the triage page stays at /triage. `clockOffsetMs` is the layout's
// offset for this snapshot, so the page's clock reads the same one (#2091).
export const load: PageLoad = async ({ parent }) => {
  const { clockOffsetMs } = await parent();
  const view = await fromSnapshot("overview", parent, (snapshot, now) =>
    overviewFromSnapshot(snapshot, now),
  );
  return { view, clockOffsetMs };
};
