import type { MergesBoard } from "../../../../src/dashboard/merges.js";

/** Past the endpoint's own slowest answer. Without it a request that never ends would stop every later one. */
const TIMEOUT_MS = 40_000;

/** `GET /api/merges`; any failure is an `unavailable` board that says what failed. */
export async function fetchBoard(source: string, signal: AbortSignal): Promise<MergesBoard> {
  try {
    const res = await fetch(source, {
      headers: { accept: "application/json" },
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
    if (res.status === 401) {
      return { kind: "unavailable", reason: "Signed out: reload the page to sign in." };
    }
    if (!res.ok) return { kind: "unavailable", reason: `The read failed (HTTP ${res.status}).` };
    return (await res.json()) as MergesBoard;
  } catch {
    return { kind: "unavailable", reason: "The read failed: no answer from the cockpit." };
  }
}
