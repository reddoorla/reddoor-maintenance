// Strips credential-shaped strings from third-party content before it is
// stored (reddoor-workspace P1-148). The capture and freeze pipelines copy
// other people's pages verbatim into public repos, and an old site's page
// carries its Google Maps key, sometimes worse. A stored reference only needs
// the page's shape, never a working key, so each match is replaced with a
// marker naming its kind and the value is never kept or logged.
//
// High-precision patterns only: a false positive here corrupts a reference
// page, so nothing generic ("token=…") is stripped. Kept in erasable
// TypeScript so scripts/webflow-capture/capture.mjs can import this file
// directly under Node's type stripping.

export interface SecretPattern {
  kind: string;
  re: RegExp;
}

export const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    kind: "private-key",
    re: /-----BEGIN[ A-Z0-9]*PRIVATE KEY-----[\s\S]*?-----END[ A-Z0-9]*PRIVATE KEY-----/g,
  },
  { kind: "gcp-api-key", re: /AIza[0-9A-Za-z_-]{35}/g },
  { kind: "aws-access-key-id", re: /\b(?:AKIA|ASIA|ABIA|ACCA|A3T[A-Z0-9])[A-Z2-7]{16}\b/g },
  { kind: "stripe-secret-key", re: /\b[rs]k_(?:live|test)_[0-9A-Za-z]{16,}\b/g },
  { kind: "github-token", re: /\b(?:gh[pousr]_[0-9A-Za-z]{36,}|github_pat_[0-9A-Za-z_]{40,})\b/g },
  { kind: "slack-token", re: /\bxox[abposr]-[0-9A-Za-z-]{10,}\b/g },
  {
    kind: "jwt",
    re: /\beyJ[0-9A-Za-z_-]{8,}\.eyJ[0-9A-Za-z_-]{8,}\.[0-9A-Za-z_-]{8,}\b/g,
  },
];

export interface Redaction {
  text: string;
  /** How many values were replaced, by kind. Never the values themselves. */
  counts: Record<string, number>;
}

export function redactSecrets(text: string): Redaction {
  const counts: Record<string, number> = {};
  let out = text;
  for (const { kind, re } of SECRET_PATTERNS) {
    out = out.replace(re, () => {
      counts[kind] = (counts[kind] ?? 0) + 1;
      return `REDACTED-${kind}`;
    });
  }
  return { text: out, counts };
}

/**
 * For a fetched body of any encoding: the same Buffer when nothing matched,
 * else the body with each match replaced. Decoded as latin1, which maps every
 * byte to one code unit and back, so bytes outside a match survive exactly
 * whatever the body's charset (UTF-8, Latin-1, binary); the patterns are ASCII.
 */
export function redactSecretsInBuffer(buf: Buffer): {
  buf: Buffer;
  counts: Record<string, number>;
} {
  const { text, counts } = redactSecrets(buf.toString("latin1"));
  return Object.keys(counts).length === 0
    ? { buf, counts }
    : { buf: Buffer.from(text, "latin1"), counts };
}
