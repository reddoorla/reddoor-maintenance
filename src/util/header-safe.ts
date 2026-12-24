/**
 * Throws, with a message that leaves `secret` out, when a header cannot carry it. Fetch
 * and the Resend client refuse such a value too, but their error quotes the whole header,
 * and callers log, return and email their errors. It asks `Headers` itself, whose
 * refusal is the one that quotes; what only fetch refuses later, it does not quote.
 */
export function assertHeaderSafe(secret: string, name: string): void {
  try {
    new Headers({ authorization: `Bearer ${secret}` });
  } catch {
    throw new Error(`${name} holds a line break or another character a header cannot carry`);
  }
}
