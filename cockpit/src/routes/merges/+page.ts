import type { PageLoad } from "./$types";

/** The page asks GitHub (through the cockpit) once it is on screen, so navigating to it waits on nothing. */
export const load: PageLoad = () => ({ source: "/api/merges" });
