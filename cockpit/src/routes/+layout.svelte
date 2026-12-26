<script lang="ts">
  import type { Snippet } from "svelte";
  import { onMount, untrack } from "svelte";
  import { afterNavigate } from "$app/navigation";
  import Shell from "../lib/Shell.svelte";
  import { reloadOnNextNavigation, reloadsOnNextNavigation, setOwnWrite } from "../lib/post.js";
  import { startFreshness, type FreshnessController } from "../lib/freshness.js";
  import { markIntroPlayed } from "../lib/overview/motion.js";
  import type { CockpitSnapshot } from "../../../src/dashboard/snapshot-views.js";

  let {
    data,
    children,
  }: {
    data: {
      email: string | null;
      path: string;
      page?: string;
      snapshot?: CockpitSnapshot | null;
    };
    children: Snippet;
  } = $props();

  // SvelteKit reads `data-sveltekit-reload` for links and GET forms, never for
  // Back and Forward, which would re-derive the page from the snapshot the change
  // made stale. So a history step taken while it is stale loads the page it
  // landed on in full, as each page was its own document before.
  afterNavigate(({ type }) => {
    if (type === "popstate" && reloadsOnNextNavigation()) location.reload();
  });

  // Freshness (the snapshot brief's PR 2, cut down to a notice by the operator's
  // decision 2026-10-22-1541): on coming back to the tab, on focus and about once
  // a minute while it is visible, ask whether the store changed since this
  // snapshot was read. If it has, say so; the page never changes under the
  // operator, and they reload when they choose (lib/freshness.ts).
  let newer = $state(false);
  let controller: FreshnessController | null = null;
  // The snapshot version the current controller started with.
  let controlledVersion: number | null = null;
  const startController = () => {
    controlledVersion = data.snapshot?.version ?? null;
    controller = startFreshness(
      () => data.snapshot ?? null,
      {
        fetch: (input, init) => fetch(input, init),
        signedOut: () => reloadOnNextNavigation(),
      },
      {
        isVisible: () => document.visibilityState === "visible",
        listen: (event, handler) => {
          const target = event === "focus" ? window : document;
          target.addEventListener(event, handler);
          return () => target.removeEventListener(event, handler);
        },
      },
      () => {
        newer = true;
        // A navigation from here reads the store afresh too.
        reloadOnNextNavigation();
      },
    );
    // The page's own posts do not raise the notice (#1700).
    setOwnWrite(controller.aroundOwnWrite);
  };
  onMount(() => {
    // P1-87 PR 8a: a full load of any page, not only the overview, has played its intro's chance
    // (a child's onMount runs before this one, so a full load of / still plays it).
    markIntroPlayed();
    startController();
    return () => {
      setOwnWrite(null);
      controller?.stop();
      controller = null;
    };
  });
  // P1-87 PR 5a, decision 5: the nightly bar re-reads the snapshot while a run is writing.
  // Once the version it re-read has changed, the notice is about a snapshot no longer on
  // the page: it is cleared, and the check starts again against the new version.
  $effect(() => {
    const version = data.snapshot?.version ?? null;
    untrack(() => {
      if (controller === null || version === controlledVersion) return;
      newer = false;
      controller.stop();
      startController();
    });
  });
</script>

<Shell email={data.email} path={data.path}>
  <!-- The live region is always there, so a screen reader announces what
       appears in it. -->
  <div class={newer ? "cockpit-newer" : undefined} role="status">
    {#if newer}
      Newer data is available.
      <button type="button" onclick={() => location.reload()}>Reload</button>
    {/if}
  </div>
  <!-- A fresh mount per page, as when every link was a full page load: no
       button's "working…" state or local filter carries over to the next page
       now that navigation stays in the browser (the snapshot). -->
  <!-- One <main> per page: the landmark a screen reader jumps to, and the one axe requires. -->
  <main>
    {#key data.page ?? data.path}
      {@render children()}
    {/key}
  </main>
</Shell>

<style>
  .cockpit-newer {
    position: fixed;
    right: 1rem;
    bottom: 1rem;
    z-index: 10;
    display: flex;
    gap: 0.75rem;
    align-items: center;
    padding: 0.5rem 0.75rem;
    border: 1px solid var(--control-border);
    background: var(--surface);
    color: var(--ink);
    font-size: 0.875rem;
  }
</style>
