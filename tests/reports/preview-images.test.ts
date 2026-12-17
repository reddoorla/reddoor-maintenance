import { describe, it, expect } from "vitest";
import {
  dataUri,
  headerCidFor,
  headerCidsIn,
  resolvePreviewImages,
} from "../../src/reports/preview-images.js";

/**
 * 2026-12-16: the dashboard preview swaps the body's `cid:` images, which a
 * browser cannot load, for `data:` URIs. The endpoint's own test drives it with
 * a real database; these pin the rewrite's edges.
 */
describe("resolvePreviewImages", () => {
  const SOURCES = new Map([
    ["acme-header", "data:image/jpeg;base64,AAA"],
    ["rd-check-png", "data:image/png;base64,BBB"],
  ]);

  it("replaces every known cid, in every attribute it appears in", () => {
    const html =
      '<img src="cid:acme-header"><img src="cid:rd-check-png" alt="✓"><img src=\'cid:rd-check-png\'>';
    expect(resolvePreviewImages(html, SOURCES)).toBe(
      '<img src="data:image/jpeg;base64,AAA"><img src="data:image/png;base64,BBB" alt="✓"><img src=\'data:image/png;base64,BBB\'>',
    );
  });

  it("leaves an unknown cid exactly as it is", () => {
    const html = '<img src="cid:mystery"><img src="cid:acme-header">';
    expect(resolvePreviewImages(html, SOURCES)).toBe(
      '<img src="cid:mystery"><img src="data:image/jpeg;base64,AAA">',
    );
  });

  it("matches an id whole, never as the prefix of a longer one", () => {
    const html = '<img src="cid:acme-header2">';
    expect(resolvePreviewImages(html, SOURCES)).toBe(html);
  });

  it("changes nothing when there are no sources", () => {
    const html = '<img src="cid:acme-header">';
    expect(resolvePreviewImages(html, new Map())).toBe(html);
  });

  it("finds a cid inside a CSS url()", () => {
    expect(resolvePreviewImages("background:url(cid:acme-header)", SOURCES)).toBe(
      "background:url(data:image/jpeg;base64,AAA)",
    );
  });
});

describe("headerCidsIn", () => {
  it("reads the header ids the body references, once each", () => {
    const html =
      '<img src="cid:old-name-header"><img src="cid:rd-check-png"><img src="cid:old-name-header">';
    expect(headerCidsIn(html)).toEqual(["old-name-header"]);
  });

  it("finds none in a body with no header", () => {
    expect(headerCidsIn('<img src="cid:rd-check-png">')).toEqual([]);
  });
});

describe("headerCidFor / dataUri", () => {
  it("names the header as the send does", () => {
    expect(headerCidFor("Julia Johnson")).toBe("julia-johnson-header");
    expect(headerCidFor("Roalson Interests, Inc.")).toBe("roalson-interests-inc-header");
  });

  it("encodes bytes as base64 under their type", () => {
    expect(dataUri("image/png", new Uint8Array([1, 2, 3]))).toBe("data:image/png;base64,AQID");
  });
});
