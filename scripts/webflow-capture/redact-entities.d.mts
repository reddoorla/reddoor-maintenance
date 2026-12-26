export function redactEntityEncoded(buf: Buffer): {
  buf: Buffer;
  counts: Record<string, number>;
};
