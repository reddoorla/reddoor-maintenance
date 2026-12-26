import type { Page } from "@playwright/test";

/**
 * Add `items` to `origin`'s localStorage before any page of it loads, and return what puts the
 * storage back as it was, so no later route sees them. localStorage can be reached only from a
 * document of that origin, so both steps open an empty one that the test itself serves.
 *
 * Injected into the generated spec by `toString()`: it can use nothing outside itself.
 */
export async function seedLocalStorage(
  page: Page,
  origin: string,
  items: Record<string, string>,
): Promise<() => Promise<void>> {
  const url = `${origin}/reddoor-a11y-storage`;
  const write = async (
    entries: [string, string][],
    clear: boolean,
  ): Promise<[string, string][]> => {
    await page.route(url, (route) =>
      route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Storage</title>" }),
    );
    try {
      await page.goto(url);
      return await page.evaluate(
        ([next, empty]) => {
          const before = Object.entries(localStorage) as [string, string][];
          if (empty) localStorage.clear();
          for (const [key, value] of next) localStorage.setItem(key, value);
          return before;
        },
        [entries, clear] as const,
      );
    } finally {
      await page.unroute(url);
    }
  };
  const before = await write(Object.entries(items), false);
  return async () => {
    await write(before, true);
  };
}
