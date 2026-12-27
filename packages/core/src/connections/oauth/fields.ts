// Connections C-10, C-41: small projections shared by the oauth providers. Bad items are dropped one by one.
import { z } from "zod";
import { SHOPIFY_MAX_RANGE_MS } from "@zs/contracts";
import { asObj } from "../../common.js";
import type { OauthTokens } from "./provider.js";

export const text = z.string().max(2000).nullish().transform((v) => v ?? null);
export const count = z.number().int().nullish().transform((v) => v ?? null);
export const flag = z.boolean().nullish().transform((v) => v ?? null);
export const idText = z.union([z.string().min(1).max(64), z.number().int().nonnegative()]).transform(String);
export const lower = z.string().max(80).nullish().transform((v) => v?.toLowerCase() ?? null);
/** Epoch seconds as an ISO instant. */
export const epoch = z.number().int().min(0).max(4_102_444_800).nullish().transform((v) => (v == null ? null : new Date(v * 1000).toISOString()));

export function each<T>(schema: z.ZodType<T>, value: unknown, max: number): T[] {
  if (!Array.isArray(value)) return [];
  const out: T[] = [];
  for (const item of value) {
    if (out.length >= max) break;
    const p = schema.safeParse(item);
    if (p.success) out.push(p.data);
  }
  return out;
}
/** Undefined when `key` holds no list, so a changed answer is an error and not an empty result. */
export function listOf<T>(schema: z.ZodType<T>, data: unknown, key: string, max: number): T[] | undefined {
  const list = asObj(data)?.[key];
  return Array.isArray(list) ? each(schema, list, max) : undefined;
}

/** C-6: at most 92 days, ending now unless told otherwise. */
export function dateWindow(input: Record<string, unknown>, now: Date): { start: Date; end: Date } {
  const after = typeof input["createdAfter"] === "string" ? Date.parse(input["createdAfter"]) : undefined;
  const before = typeof input["createdBefore"] === "string" ? Date.parse(input["createdBefore"]) : undefined;
  const end = before ?? (after === undefined ? now.getTime() : Math.min(after + SHOPIFY_MAX_RANGE_MS, Math.max(now.getTime(), after + 1000)));
  return { start: new Date(after ?? end - SHOPIFY_MAX_RANGE_MS), end: new Date(end) };
}
export const limitOf = (input: Record<string, unknown>, fallback: number): number =>
  typeof input["limit"] === "number" ? input["limit"] : fallback;

const tokenText = z.string().regex(/^[\x21-\x7e]{1,2000}$/);
const tokenAnswer = z.object({
  access_token: tokenText, refresh_token: tokenText.nullish(), expires_in: z.number().int().min(1).max(10 * 365 * 86_400).nullish(),
});
export const readTokens = (data: unknown): OauthTokens | undefined => {
  const p = tokenAnswer.safeParse(data);
  return p.success ? { access: p.data.access_token, refresh: p.data.refresh_token ?? null, expiresInSeconds: p.data.expires_in ?? null } : undefined;
};
/** For providers whose access tokens end: an answer that does not say when is not usable. */
export const readRenewableTokens = (data: unknown): OauthTokens | undefined => {
  const t = readTokens(data);
  return t && t.expiresInSeconds !== null ? t : undefined;
};
