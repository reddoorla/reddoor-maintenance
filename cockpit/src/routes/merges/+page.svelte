<script lang="ts">
  import MergesBoard from "../../lib/merges/MergesBoard.svelte";
  import { liveBoard } from "../../lib/merges/live-board.svelte.js";
  import { buildMergesView } from "../../lib/merges/view.js";
  import PageStyles from "../../lib/PageStyles.svelte";
  import healthCss from "../../lib/cockpit/health.css?inline";
  import mergesCss from "../../lib/merges/merges.css?inline";

  // Every open pull request that waits on the operator, with its CI on its newest
  // commit, and the sites whose staging is ahead with no promotion open. It only
  // reads: merging happens on GitHub.
  let { data }: { data: { source: string } } = $props();
  const live = liveBoard(() => data.source);
  const view = $derived(live.board === null ? null : buildMergesView(live.board, live.now));
</script>

<svelte:head>
  <title>Merges — Reddoor maintenance</title>
</svelte:head>
<PageStyles sheets={[healthCss, mergesCss]} />

<h1>Merges</h1>
<MergesBoard {view} />
