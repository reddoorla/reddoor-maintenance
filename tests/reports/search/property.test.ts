import { describe, it, expect } from "vitest";
import {
  normalizeSearchConsoleProperty,
  propertyCovers,
} from "../../../src/reports/search/property.js";

describe("normalizeSearchConsoleProperty", () => {
  it.each([
    ["sc-domain:acme.com", "sc-domain:acme.com"],
    ["  SC-Domain:Acme.COM ", "sc-domain:acme.com"],
    ["sc-domain:shop.acme.co.uk", "sc-domain:shop.acme.co.uk"],
    ["https://www.acme.com/", "https://www.acme.com/"],
    ["https://www.acme.com", "https://www.acme.com/"],
    ["http://acme.com/blog", "http://acme.com/blog/"],
    ["https://ACME.com/", "https://acme.com/"],
  ])("accepts %j as %j", (raw, want) => {
    expect(normalizeSearchConsoleProperty(raw)).toBe(want);
  });

  it.each([
    "acme.com",
    "none",
    "sc-domain:",
    "sc-domain:acme",
    "sc-domain:https://acme.com",
    "sc-domain:acme.com/",
    "ftp://acme.com/",
    "https://acme.com/?q=1",
    "https://acme.com/#top",
    "https://user:pw@acme.com/",
    "https://localhost/",
  ])("refuses %j", (raw) => {
    expect(normalizeSearchConsoleProperty(raw)).toBeNull();
  });
});

describe("propertyCovers", () => {
  it.each<[string, boolean]>([
    ["sc-domain:acme.com", true],
    ["SC-DOMAIN:ACME.COM", true],
    ["https://acme.com/", true],
    ["https://www.acme.com/", false],
    ["http://acme.com/", false],
    ["https://acme.com/blog/", false],
    ["https://old-acme.com/", false],
    ["sc-domain:me.com", false],
  ])("%s covers https://acme.com/: %s", (property, covers) => {
    expect(propertyCovers(property, "https://acme.com/")).toBe(covers);
  });

  it("a Domain property covers its subdomains", () => {
    expect(propertyCovers("sc-domain:acme.com", "https://shop.acme.com/")).toBe(true);
  });

  it("is false for an address or a property that does not parse", () => {
    expect(propertyCovers("sc-domain:acme.com", "acme")).toBe(false);
    expect(propertyCovers("acme.com", "https://acme.com/")).toBe(false);
  });
});
