import { describe, it, expect } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromJsonFile } from "../../src/inventory/json.js";

async function withJsonFile(payload: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "reddoor-inv-"));
  const path = join(dir, "inventory.json");
  await writeFile(path, JSON.stringify(payload), "utf-8");
  return path;
}

describe("inventory/fromJsonFile", () => {
  it("returns parsed sites", async () => {
    const path = await withJsonFile([
      { name: "a", path: "/abs/a" },
      { name: "b", path: "/abs/b", repoUrl: "git@github.com:o/b.git", meta: { tier: "1" } },
    ]);
    const sites = await fromJsonFile(path)();
    expect(sites).toHaveLength(2);
    expect(sites[0]?.name).toBe("a");
    expect(sites[1]?.repoUrl).toBe("git@github.com:o/b.git");
  });

  it("carries a GA4 property, an explicit null, or nothing, and never conflates them", async () => {
    // The analytics audit reads absent as "no row read" and null as "the row
    // has none". A JSON inventory used to drop the field, so every JSON site
    // looked like a checkout with no row.
    const path = await withJsonFile([
      { path: "/abs/a", ga4PropertyId: "111111111" },
      { path: "/abs/b", ga4PropertyId: null },
      { path: "/abs/c", meta: { siteId: "rec1" } },
    ]);
    const [a, b, c] = await fromJsonFile(path)();
    expect(a?.ga4PropertyId).toBe("111111111");
    expect(b?.ga4PropertyId).toBeNull();
    expect(c).not.toHaveProperty("ga4PropertyId");
  });

  it("rejects with a clear message when the file isn't an array", async () => {
    const path = await withJsonFile({ name: "a", path: "/x" });
    await expect(fromJsonFile(path)()).rejects.toThrow(/array/i);
  });

  it("rejects MALFORMED JSON with the file path in the message (not a bare SyntaxError)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "reddoor-inv-"));
    const path = join(dir, "inventory.json");
    await writeFile(path, "{ bad json", "utf-8"); // not valid JSON
    const err = await fromJsonFile(path)().catch((e) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain(path); // operator can see WHICH file
    expect((err as Error).message).toMatch(/could not parse inventory file/i);
  });

  it("rejects with a clear message when a site is missing path", async () => {
    const path = await withJsonFile([{ name: "a" }]);
    await expect(fromJsonFile(path)()).rejects.toThrow(/path/i);
  });

  it("rejects entries with a relative path so cwd at invocation can't change meaning", async () => {
    const path = await withJsonFile([{ name: "a", path: "./relative/site" }]);
    await expect(fromJsonFile(path)()).rejects.toThrow(/absolute/i);
  });

  it("carries gitRepo and deployedUrl through so fleet recipes can clone/audit from them", async () => {
    const path = await withJsonFile([
      {
        name: "caltex",
        path: "/abs/caltex",
        gitRepo: " reddoorla/caltex ",
        deployedUrl: "https://caltex.example.com",
      },
    ]);
    const sites = await fromJsonFile(path)();
    expect(sites[0]?.gitRepo).toBe("reddoorla/caltex");
    expect(sites[0]?.deployedUrl).toBe("https://caltex.example.com");
  });

  it("drops a non-http(s) deployedUrl (SSRF / local-file gate) but keeps the site", async () => {
    const path = await withJsonFile([
      { name: "evil", path: "/abs/evil", deployedUrl: "file:///etc/passwd" },
      { name: "notaurl", path: "/abs/notaurl", deployedUrl: "notaurl" },
      { name: "ok", path: "/abs/ok", deployedUrl: "https://ok.example.com" },
    ]);
    const sites = await fromJsonFile(path)();
    expect(sites).toHaveLength(3);
    expect(sites[0]?.deployedUrl).toBeUndefined();
    expect(sites[1]?.deployedUrl).toBeUndefined();
    expect(sites[2]?.deployedUrl).toBe("https://ok.example.com");
  });
});
