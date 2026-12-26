// A key written with numeric character entities (`key=AIza&#45;…`) matches no
// pattern in the raw bytes, but its reference decodes to the key: the asset is
// stored under the redacted name, and check.mjs would re-derive the unredacted
// one from the page (#2391). So the body is decoded once, each pattern is
// matched on the decoded text, and only the raw span of a match is replaced.
// The decode keeps the offset of each entity, not of each character, so a
// large binary costs one string and no per-character arrays.
import { SECRET_PATTERNS } from "../../src/util/redact-secrets.ts";

// A numeric entity; the semicolon is optional, as HTML reads it (the digits
// or hex run ends where the next character cannot extend the number).
const ENTITY = /&#(?:x([0-9a-f]+)|(\d+));?/gi;
const HAS_ENTITY = /&#(?:x[0-9a-f]+|\d+)/i;

/** For a body of any encoding: the same Buffer when nothing matched, else the
 *  body with each match replaced, and counts by kind. */
export function redactEntityEncoded(buf) {
  const raw = buf.toString("latin1");
  const counts = {};
  if (!HAS_ENTITY.test(raw)) return { buf, counts };

  // Decoded text, and for each entity where it sits in both texts.
  const ents = [];
  let decoded = "";
  let last = 0;
  for (const m of raw.matchAll(ENTITY)) {
    const code = m[1] === undefined ? Number(m[2]) : parseInt(m[1], 16);
    if (code > 0x10ffff) continue;
    const ch = String.fromCodePoint(code);
    decoded += raw.slice(last, m.index) + ch;
    ents.push({
      dec: decoded.length - ch.length,
      decLen: ch.length,
      rawAt: m.index,
      rawLen: m[0].length,
    });
    last = m.index + m[0].length;
  }
  if (ents.length === 0) return { buf, counts };
  decoded += raw.slice(last);

  // Index of the last entity starting at or before decoded offset d, or -1.
  const find = (d) => {
    let lo = 0;
    let hi = ents.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (ents[mid].dec <= d) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return found;
  };
  // Raw offset of a decoded offset d that lies outside every entity.
  const literal = (d, i) =>
    i < 0 ? d : ents[i].rawAt + ents[i].rawLen + (d - ents[i].dec - ents[i].decLen);
  // Raw [start, end) of a decoded match [a, b).
  const startRaw = (a) => {
    const i = find(a);
    return i >= 0 && a < ents[i].dec + ents[i].decLen ? ents[i].rawAt : literal(a, i);
  };
  const endRaw = (b) => {
    const c = b - 1;
    const i = find(c);
    return i >= 0 && c < ents[i].dec + ents[i].decLen
      ? ents[i].rawAt + ents[i].rawLen
      : literal(c, i) + 1;
  };

  const spans = [];
  for (const { kind, re } of SECRET_PATTERNS)
    for (const m of decoded.matchAll(re))
      spans.push({ kind, a: startRaw(m.index), b: endRaw(m.index + m[0].length) });
  if (spans.length === 0) return { buf, counts };
  spans.sort((x, y) => x.a - y.a);

  const out = [];
  let pos = 0;
  for (const s of spans) {
    if (s.a < pos) continue;
    out.push(raw.slice(pos, s.a), `REDACTED-${s.kind}`);
    pos = s.b;
    counts[s.kind] = (counts[s.kind] ?? 0) + 1;
  }
  out.push(raw.slice(pos));
  return { buf: Buffer.from(out.join(""), "latin1"), counts };
}
