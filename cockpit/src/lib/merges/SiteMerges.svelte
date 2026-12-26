<script lang="ts">
  import { liveBoard } from "./live-board.svelte.js";
  import { siteBadge } from "./view.js";

  // A site page's line about the Merges page: what of this site's waits there. It
  // draws nothing until the answer is in, and nothing when the site has no row.
  let { source, slug }: { source: string; slug: string } = $props();
  const live = liveBoard(() => source);
  const badge = $derived(live.board === null ? null : siteBadge(live.board, slug));
</script>

{#if badge !== null}<div class="site-merges">
    <a href="/merges" class={badge.quiet ? "muted" : "chip"}>{badge.text}</a>
  </div>{/if}
