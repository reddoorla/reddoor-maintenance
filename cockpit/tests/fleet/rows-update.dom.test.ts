import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, unmount, flushSync } from "svelte";
import Page from "../../src/routes/fleet/+page.svelte";
import { load } from "../../src/routes/fleet/+page.js";
import { NOW, healthy, snapshot } from "../overview/fixtures.js";
import { fleet } from "./rows-props.svelte.js";

/**
 * P1-165: svelte 5.63 moved each row's `url`, card, facts and level from `{@const}` to declaration
 * tags. A declaration without `$derived` keeps its first value when the page's data is re-read
 * under the same keyed rows, so the row would show a stale link, signals, live check or level.
 * Each row after a re-read must equal the row a fresh mount of the new data draws.
 */
type Data = Parameters<typeof Page>[1]["data"];

const before = snapshot({
  sites: [
    healthy({ id: "recA", name: "Acme", url: "https://acme.example.com" }),
    healthy({ id: "recB", name: "Bravo", url: "https://bravo.example.com" }),
  ],
});
const after = snapshot({
  sites: [
    healthy({
      id: "recA",
      name: "Acme",
      url: "https://acme-renamed.example.com",
      reachableOk: "fail",
      deployStatus: "error",
      certDaysRemaining: 9,
    }),
    healthy({ id: "recB", name: "Bravo", url: "https://bravo.example.com" }),
  ],
});

async function dataOf(snap: ReturnType<typeof snapshot>): Promise<Data> {
  const data = (await (load as unknown as (e: unknown) => Promise<Data>)({
    url: new URL("/fleet", "https://dash.example"),
    parent: async () => ({ snapshot: snap, failure: null, clockOffsetMs: 0 }),
  })) as Data;
  return JSON.parse(JSON.stringify(data)) as Data;
}

let target: HTMLElement;
let apps: ReturnType<typeof mount>[] = [];

function mountInto(props: { data: unknown }): HTMLElement {
  const el = document.createElement("div");
  document.body.append(el);
  apps.push(mount(Page, { target: el, props: props as never }));
  flushSync();
  return el;
}

const rows = (el: HTMLElement) =>
  [...el.querySelectorAll<HTMLElement>("table.fleet tr.fleet-row")].map((tr) => tr.outerHTML);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  target = document.createElement("div");
});

afterEach(() => {
  for (const app of apps) unmount(app);
  apps = [];
  document.body.replaceChildren();
  vi.useRealTimers();
});

describe("Sites rows follow a re-read of the page's data (P1-165)", () => {
  it("draws each row from the new data, as a fresh mount of it does", async () => {
    fleet.data = (await dataOf(before)) as unknown as Record<string, unknown>;
    target = mountInto(fleet);
    const first = rows(target);

    fleet.data = (await dataOf(after)) as unknown as Record<string, unknown>;
    flushSync();
    const fresh = rows(mountInto({ data: await dataOf(after) }));

    expect(fresh[0], "the fixture changes Acme's row").not.toBe(first[0]);
    expect(fresh[1], "the fixture leaves Bravo's row as it was").toBe(first[1]);
    expect(rows(target)).toEqual(fresh);
  });
});
