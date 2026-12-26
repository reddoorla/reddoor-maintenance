import { readFileSync } from "node:fs";

export type ServiceAccountKey = { client_email: string; private_key: string };

/** The service-account key at `keyPath`. A missing file keeps the filesystem's own error. A
 *  file that is not JSON gets a fixed message: the parser's own quotes part of the file, which
 *  is the key, and callers log or store an error's message (#2102). */
export function readServiceAccountKey(keyPath: string): ServiceAccountKey {
  const text = readFileSync(keyPath, "utf8");
  try {
    return JSON.parse(text) as ServiceAccountKey;
  } catch {
    throw new Error("GA key file unreadable");
  }
}
