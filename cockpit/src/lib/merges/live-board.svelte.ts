import { onMount } from "svelte";
import { fetchBoard } from "./fetch-board.js";
import type { MergesBoard } from "../../../../src/dashboard/merges.js";

/** How old a board may be when the operator comes back to its tab before it is read again. */
export const STALE_MS = 3 * 60_000;
/** The same for a failed read, or a board with a failed read in it: as long as the endpoint keeps one. */
export const RETRY_MS = 20_000;
const TICK_MS = 30_000;

/**
 * `GET /api/merges` for as long as the caller is on screen. A tab left open and
 * come back to reads again, so nothing stays "ready" from this morning, and `now`
 * moves so the page's ages do. A tab nobody returns to asks GitHub nothing. Call
 * it during component initialisation.
 */
export function liveBoard(source: () => string): {
  readonly board: MergesBoard | null;
  readonly now: Date;
} {
  let board = $state.raw<MergesBoard | null>(null);
  let now = $state.raw(new Date());

  onMount(() => {
    const abort = new AbortController();
    let dueAt = 0;
    let asking = false;
    const read = async () => {
      if (asking) return;
      asking = true;
      const answer = await fetchBoard(source(), abort.signal);
      asking = false;
      if (abort.signal.aborted) return;
      board = answer;
      now = new Date();
      // From when GitHub was read, not when this tab asked: the endpoint may answer from memory.
      dueAt =
        answer.kind === "ok" && answer.problems.length === 0
          ? Date.parse(answer.readAt) + STALE_MS
          : now.getTime() + RETRY_MS;
    };
    const back = () => {
      now = new Date();
      if (document.visibilityState === "visible" && Date.now() >= dueAt) void read();
    };
    const tick = setInterval(() => (now = new Date()), TICK_MS);
    document.addEventListener("visibilitychange", back);
    window.addEventListener("focus", back);
    void read();
    return () => {
      abort.abort();
      clearInterval(tick);
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("focus", back);
    };
  });

  return {
    get board() {
      return board;
    },
    get now() {
      return now;
    },
  };
}
