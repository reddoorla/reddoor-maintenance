<script lang="ts">
  import { onMount } from "svelte";
  import MergesBoard from "../../lib/merges/MergesBoard.svelte";
  import { fetchBoard } from "../../lib/merges/fetch-board.js";
  import { buildMergesView, type MergesView } from "../../lib/merges/view.js";
  import PageStyles from "../../lib/PageStyles.svelte";
  import healthCss from "../../lib/cockpit/health.css?inline";
  import mergesCss from "../../lib/merges/merges.css?inline";

  // Every open pull request that waits on the operator, with its CI on its newest
  // commit, and the sites whose staging is ahead with no promotion open. It only
  // reads: merging happens on GitHub.
  let { data }: { data: { source: string } } = $props();
  let view = $state<MergesView | null>(null);

  onMount(() => {
    const abort = new AbortController();
    void fetchBoard(data.source, abort.signal).then((board) => {
      if (!abort.signal.aborted) view = buildMergesView(board, new Date());
    });
    return () => abort.abort();
  });
</script>

<svelte:head>
  <title>Merges — Reddoor maintenance</title>
</svelte:head>
<PageStyles sheets={[healthCss, mergesCss]} />

<h1>Merges</h1>
<MergesBoard {view} />
