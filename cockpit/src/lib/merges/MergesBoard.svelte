<script lang="ts">
  import type { MergesView } from "./view.js";

  // The Merges page's board, drawn. `null` while the read is in flight.
  let { view }: { view: MergesView | null } = $props();
</script>

<!-- Always in the page, so a screen reader hears the answer arrive. -->
<div class="meta">
  <span role="status">{view === null ? "Reading GitHub…" : view.meta}</span>
  {#if view !== null && view.age !== null}<span>{view.age}</span>{/if}
</div>
{#if view === null}
  <!-- Nothing to draw yet. -->
{:else if view.kind === "unavailable"}
  <div class="merges-unavailable" role="alert">
    <strong>What is waiting on you is not known.</strong>
    {view.reason}
  </div>
{:else}
  {#if view.problems.length > 0}
    <div class="merges-unavailable" role="alert">
      <strong>Not everything could be read.</strong>
      <ul>
        {#each view.problems as p (p)}<li>{p}</li>{/each}
      </ul>
    </div>
  {/if}
  {#if view.noRepo !== null}<div class="empty">{view.noRepo}</div>{/if}
  {#if view.empty !== null}<div class="empty">{view.empty}</div>{/if}
  {#each view.groups as g (g.id)}
    <section class="merges-group" data-group={g.id} aria-labelledby="merges-{g.id}">
      <h2 id="merges-{g.id}">{g.label} ({g.rows.length})</h2>
      <ul class="merges-list">
        {#each g.rows as r (r.key)}
          <li class="merges-row" data-ref={r.ref}>
            <div class="merges-head">
              <span class="pill {r.pillClass}">{r.pill}</span>
              {#if r.site}<a href={r.site.href}><strong>{r.site.name}</strong></a>{/if}
              <a href={r.href}>{r.ref}</a>
              <span class="muted">{r.kind}</span>
            </div>
            <div class="merges-title">{r.title}</div>
            {#if r.held !== null}<div class="merges-held muted">
                {#if r.held.href !== null}<a href={r.held.href}>{r.held.text}</a>{:else}{r.held
                    .text}{/if}
              </div>{/if}
            <div class="merges-facts">
              {#each r.facts as fact, i (i)}<span>{fact}</span>{/each}
              {#if r.previewHref !== null}<a
                  href={r.previewHref}
                  rel="noopener noreferrer"
                  aria-label="Deploy preview for {r.ref}"
                >
                  Deploy preview
                </a>{/if}
              <span class="muted">{r.waiting}</span>
            </div>
          </li>
        {/each}
      </ul>
    </section>
  {/each}

  <section class="merges-group" data-group="ahead" aria-labelledby="merges-ahead">
    <h2 id="merges-ahead">Staging ahead, no promotion open ({view.ahead.length})</h2>
    {#if view.aheadEmpty !== null}<div class="empty">{view.aheadEmpty}</div>{/if}
    {#if view.ahead.length > 0}
      <ul class="merges-list">
        {#each view.ahead as a (a.key)}
          <li class="merges-row" data-ref={a.repo}>
            <div class="merges-head">
              <a href={a.site.href}><strong>{a.site.name}</strong></a>
              <a href={a.href}>Compare on GitHub: {a.repo}</a>
            </div>
            <div class="merges-facts">
              <span>{a.line}</span>
              {#if a.note !== null}<span class="muted">{a.note}</span>{/if}
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </section>
{/if}
