<script lang="ts">
  import { onMount } from "svelte";
  import { fetchBoard } from "./fetch-board.js";
  import { siteBadge } from "./view.js";

  // A site page's line about the Merges page: what of this site's waits there. It
  // draws nothing until the answer is in, and nothing when the site has no row.
  let { source, slug }: { source: string; slug: string } = $props();
  let badge = $state<ReturnType<typeof siteBadge>>(null);

  onMount(() => {
    const abort = new AbortController();
    void fetchBoard(source, abort.signal).then((board) => {
      if (!abort.signal.aborted) badge = siteBadge(board, slug);
    });
    return () => abort.abort();
  });
</script>

{#if badge !== null}<div class="site-merges">
    <a href="/merges" class={badge.quiet ? "muted" : "chip"}>{badge.text}</a>
  </div>{/if}
