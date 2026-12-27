// Connections C-35..C-41: what one OAuth provider needs to say about itself. The worker owns the flow;
// a provider only describes requests and reads answers. Reads are GET on a fixed list of paths (C-40).
import type { z } from "zod";
import type { OauthToolkit, OrderStatus } from "@zs/contracts";

export interface OauthClient { readonly id: string; readonly secret: string }
export interface OauthTokens { readonly access: string; readonly refresh: string | null; readonly expiresInSeconds: number | null }
export interface OauthPost { readonly url: string; readonly headers: Readonly<Record<string, string>>; readonly body: string }
export type OauthQuery = Readonly<Record<string, string | number | boolean | undefined>>;
export interface OauthRead { readonly path: string; readonly query?: OauthQuery }
export interface OauthIdentity { readonly externalAccountId: string; readonly name: string; readonly domain: string }
/** One bounded read; undefined when the provider's answer is not usable. Throws the worker's own read error. */
export type OauthReader = (read: OauthRead) => Promise<unknown>;
export interface OauthTool {
  readonly name: string;
  readonly input: z.ZodType<Record<string, unknown>>;
  readonly read: (input: Record<string, unknown>, account: { readonly externalAccountId: string }, now: Date) => OauthRead;
  /** Undefined: the answer is malformed. `input` lets a tool cut a page the provider cannot cut. */
  readonly project: (data: unknown, input: Record<string, unknown>) => unknown;
  readonly listPath: readonly string[];
}
/** C-43: how one order is found by the number that a buyer sees. */
export interface OauthOrderLookup {
  /** Whether an order here can have this number at all. */ readonly known: (number: string) => boolean;
  readonly order: (number: string, externalAccountId: string) => OauthRead;
  /** Read when the order is not there: an account that is gone gives the same answer as an unknown order. */
  readonly account: (externalAccountId: string) => OauthRead;
  readonly isAccount: (data: unknown, externalAccountId: string) => boolean;
  /** Undefined: not a usable answer about this order. `placedBy: null`: the provider hides it from us. */
  readonly read: (data: unknown, number: string) => { readonly placedBy: string | null; readonly orderId: string; readonly order: OrderStatus } | undefined;
  /** Whether who placed it is who was asked about: an address, or Faire's own ID of the buyer (C-44). */
  readonly same: (placedBy: string, asked: string) => boolean;
  /** C-44: the public name behind `placedBy`, for an owner to recognise. */
  readonly buyer?: { readonly read: (id: string) => OauthRead; readonly name: (data: unknown, id: string) => string | undefined };
}
export interface OauthProvider {
  readonly toolkit: OauthToolkit;
  readonly pkce: boolean;
  readonly authorizeUrl: (input: { client: OauthClient; redirectUri: string; state: string; challenge: string; /** C-44. */ buyerLinks: boolean }) => string;
  readonly exchange: (input: { client: OauthClient; redirectUri: string; code: string; verifier: string; buyerLinks: boolean }) => OauthPost;
  readonly tokens: (data: unknown) => OauthTokens | undefined;
  readonly refresh: ((input: { client: OauthClient; refresh: string }) => OauthPost) | null;
  readonly revoke: {
    readonly request: (input: { client: OauthClient; access: string; refresh: string | null }) => OauthPost;
    /** Whether a 200 answer says the access ended. */
    readonly confirms: (data: unknown) => boolean;
  } | null;
  readonly api: { readonly origin: string; readonly paths: readonly RegExp[] };
  readonly headers: (input: { client: OauthClient; access: string }) => Readonly<Record<string, string>>;
  readonly identity: (read: OauthReader, access: string) => Promise<OauthIdentity | undefined>;
  readonly tools: readonly OauthTool[];
  readonly orderLookup?: OauthOrderLookup;
}

export class OauthPathRefused extends Error { constructor(toolkit: string) { super(`${toolkit}: path is not on the read list`); this.name = "OauthPathRefused"; } }

/** C-40: the only way a provider API address is made. The caller always sends GET. */
export function readUrl(provider: Pick<OauthProvider, "toolkit" | "api">, read: OauthRead): string {
  if (!provider.api.paths.some((p) => p.test(read.path))) throw new OauthPathRefused(provider.toolkit);
  const url = new URL(`${provider.api.origin}${read.path}`);
  // A path that a URL parser rewrites (dot segments, escapes) is not the path that was checked.
  if (url.origin !== new URL(provider.api.origin).origin || url.pathname !== read.path) throw new OauthPathRefused(provider.toolkit);
  for (const [k, v] of Object.entries(read.query ?? {})) if (v !== undefined) url.searchParams.append(k, String(v));
  return url.href;
}

const FORM = "application/x-www-form-urlencoded";
export const formPost = (url: string, fields: Readonly<Record<string, string>>, headers: Readonly<Record<string, string>> = {}): OauthPost =>
  ({ url, headers: { "content-type": FORM, accept: "application/json", ...headers }, body: new URLSearchParams(fields).toString() });
export const jsonPost = (url: string, value: unknown): OauthPost =>
  ({ url, headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(value) });
export const basicAuth = (client: OauthClient): string => `Basic ${Buffer.from(`${client.id}:${client.secret}`).toString("base64")}`;
export function authorizeAddress(base: string, query: Readonly<Record<string, string>>): string {
  const url = new URL(base);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return url.href;
}
