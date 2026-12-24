/**
 * Throws unless `token` can go in an HTTP header. A line break pasted inside one makes
 * Node's fetch throw an error that quotes the whole header, token included, and callers
 * log, return and email their errors.
 */
export function sendableToken(token: string): void {
  if (!/^[\x21-\x7e]+$/.test(token))
    throw new Error(
      "the GitHub token holds a line break, a space or another character no token has",
    );
}
