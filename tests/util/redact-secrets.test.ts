// Keys are generated at run time, so no key-shaped string is committed.
import { describe, it, expect } from "vitest";
import { randomInt } from "node:crypto";
import { redactSecrets, redactSecretsInBuffer } from "../../src/util/redact-secrets.js";

const pick = (alphabet: string, n: number) =>
  Array.from({ length: n }, () => alphabet[randomInt(alphabet.length)]).join("");
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
export const fakeKeys = {
  "gcp-api-key": () => "AIza" + pick(ALNUM + "_-", 35),
  "aws-access-key-id": () => "AKIA" + pick("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", 16),
  "stripe-secret-key": () => "sk_" + "live_" + pick(ALNUM, 24),
  "github-token": () => "ghp_" + pick(ALNUM, 36),
  "slack-token": () => "xoxb-" + pick("0123456789", 12) + "-" + pick(ALNUM, 24),
  jwt: () => ["eyJ" + pick(ALNUM, 20), "eyJ" + pick(ALNUM, 30), pick(ALNUM + "_-", 43)].join("."),
  "private-key": () =>
    `-----BEGIN RSA PRIVATE KEY-----\n${pick(ALNUM, 64)}\n${pick(ALNUM, 64)}\n-----END RSA PRIVATE KEY-----`,
} as const;

describe("redactSecrets", () => {
  for (const [kind, make] of Object.entries(fakeKeys)) {
    it(`strips a ${kind} and names its kind`, () => {
      const value = make();
      const page = `<script src="https://maps.example/js?v=3&k=${value}&callback=init"></script>\n<p>${value}</p>`;
      const { text, counts } = redactSecrets(page);
      expect(text).not.toContain(value);
      expect(text).toContain(`REDACTED-${kind}`);
      expect(counts).toEqual({ [kind]: 2 });
    });
  }

  it("leaves a page with no credential byte-for-byte alone", () => {
    const page = `<html data-wf-site="645ec08251dadc9000a072e5"><img src="/a_photo-p-500.jpg">
      <div data-sitekey="public-site-key" data-key="hero$e2a3f0b1"></div>
      <script>const token = "abc"; var AIzaShort = 1;</script></html>`;
    const r = redactSecrets(page);
    expect(r.text).toBe(page);
    expect(r.counts).toEqual({});
  });

  it("returns the same Buffer when nothing matched, so binary bytes are untouched", () => {
    const buf = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x41, 0x49]);
    expect(redactSecretsInBuffer(buf).buf).toBe(buf);
  });

  it("keeps the bytes of a non-UTF-8 body exact around a match", () => {
    const value = fakeKeys["gcp-api-key"]();
    // "café" and "naïve" in Latin-1: 0xe9 and 0xef are not valid UTF-8 alone.
    const head = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20]);
    const tail = Buffer.from([0x20, 0x6e, 0x61, 0xef, 0x76, 0x65, 0xff]);
    const buf = Buffer.concat([head, Buffer.from(value, "latin1"), tail]);
    const out = redactSecretsInBuffer(buf).buf;
    expect(out).toEqual(Buffer.concat([head, Buffer.from("REDACTED-gcp-api-key"), tail]));
  });
});
