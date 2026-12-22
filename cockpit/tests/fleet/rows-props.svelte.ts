/**
 * The props the Sites rows test changes under a mounted page: a `$state` holder, so the page sees
 * a new `data` the way a SvelteKit re-read gives it one. A `.svelte.ts` module, because runes are
 * only allowed in one.
 */
export const fleet = $state<{ data: Record<string, unknown> }>({ data: {} });
