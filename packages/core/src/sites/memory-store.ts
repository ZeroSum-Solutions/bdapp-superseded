import { createHash } from "node:crypto";
import type { SiteObjectLister, SiteObjectStore, SitePutCondition, SiteStoredObject } from "@zs/contracts";

export interface MemorySiteStore extends SiteObjectStore, SiteObjectLister {
  keys(): string[];
  reads(): string[];
  writes(): string[];
  resetLog(): void;
}

/** In-memory R2-shaped store with atomic conditional puts and copied bodies. */
export function createMemorySiteStore(): MemorySiteStore {
  const objects = new Map<string, { body: Uint8Array; contentType: string; etag: string }>();
  let writes = 0;
  let readLog: string[] = [];
  let writeLog: string[] = [];
  const holds = (key: string, cond: SitePutCondition | undefined) => {
    if (!cond) return true;
    const cur = objects.get(key);
    return "absent" in cond ? cur === undefined : cur?.etag === cond.etagMatches;
  };
  return {
    async get(key): Promise<SiteStoredObject | null> {
      readLog.push(key);
      const o = objects.get(key);
      return o ? { body: o.body.slice(), contentType: o.contentType, etag: o.etag } : null;
    },
    async head(key) {
      readLog.push(key);
      const o = objects.get(key);
      return o ? { etag: o.etag, size: o.body.byteLength } : null;
    },
    async put(key, body, options) {
      writeLog.push(key);
      if (!holds(key, options.onlyIf)) return null;
      const etag = createHash("sha256").update(`${++writes}\u0000`).update(body).digest("hex").slice(0, 32);
      objects.set(key, { body: body.slice(), contentType: options.contentType, etag });
      return { etag };
    },
    async list(prefix) { return [...objects.keys()].filter((key) => key.startsWith(prefix)).sort().slice(0, 1_000); },
    async delete(key) { writeLog.push(key); objects.delete(key); },
    keys: () => [...objects.keys()].sort(),
    reads: () => [...readLog],
    writes: () => [...writeLog],
    resetLog: () => { readLog = []; writeLog = []; },
  };
}
