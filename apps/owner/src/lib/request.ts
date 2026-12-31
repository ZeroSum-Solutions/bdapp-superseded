import { ApiError, defaultMessage } from "@zs/client";
import type { z } from "zod";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export interface Answer { status: number; headers: Headers; body: unknown }
export const REQUEST_TIMEOUT_MS = 20_000;

/** One request with a time limit that also covers reading the answer. It sends no cookie. No answer is a `network` error. */
export async function request(fetch: Fetch, url: string, init: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Answer> {
  const stop = new AbortController(), outer = init.signal, onAbort = () => stop.abort();
  const timer = setTimeout(onAbort, timeoutMs);
  if (outer?.aborted) onAbort();
  outer?.addEventListener("abort", onAbort);
  try {
    const res = await fetch(url, { ...init, signal: stop.signal, credentials: "omit", cache: "no-store" });
    const text = await res.text();
    let body: unknown;
    try { body = text === "" ? undefined : JSON.parse(text); } catch { body = null; }
    return { status: res.status, headers: res.headers, body };
  } catch (error) {
    if (outer?.aborted) throw error;
    throw new ApiError("network", defaultMessage("network"));
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onAbort);
  }
}

interface Known<T> { data: T; /** Paths of fields that this version of the app does not know, and left out. */ unknown: string[] }
/** An installed app outlives the server's version, so a field it does not know is dropped and named, not refused. */
export function readKnown<S extends z.ZodType>(schema: S, body: unknown): Known<z.output<S>> {
  const copy: unknown = body === undefined ? undefined : JSON.parse(JSON.stringify(body)), unknown: string[] = [];
  for (;;) {
    const read = schema.safeParse(copy);
    if (read.success) return { data: read.data, unknown };
    let dropped = false;
    for (const issue of read.error.issues) {
      if (issue.code !== "unrecognized_keys") continue;
      const at = issue.path.reduce<unknown>((o, k) => (o as Record<PropertyKey, unknown> | undefined)?.[k], copy);
      if (at === null || typeof at !== "object") continue;
      for (const key of issue.keys) if (Object.hasOwn(at, key)) {
        delete (at as Record<string, unknown>)[key]; unknown.push([...issue.path, key].join(".")); dropped = true;
      }
    }
    if (!dropped) throw new ApiError("invalid_response", defaultMessage("invalid_response"));
  }
}
