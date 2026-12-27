import { ApiError, defaultMessage } from "@zs/client";
import type { AppSession } from "@zs/contracts";
import { AuthError, type AuthClient } from "./auth-client";

/** Where the phone keeps its refresh token (OA-8). The access token is never written: a start of the app asks for a new one. */
export interface SecretStore { read(): Promise<string | null>; write(value: string): Promise<void>; clear(): Promise<void> }
export type SessionStatus = "loading" | "unreadable" | "signed_out" | "signed_in";
/** `ended`: the session stopped without the owner asking, so the sign-in screen says why.
 *  `unsaved`: the phone refused to store a new sign-in, so the next start of the app asks for a code again. */
export interface SessionState { status: SessionStatus; ended: boolean; unsaved: boolean }
export interface Session {
  state(): SessionState;
  subscribe(listener: () => void): () => void;
  restore(): Promise<void>;
  verify(email: string, code: string): Promise<void>;
  /** A token that still works by the phone's own clock. `not`: one that the API just refused. */
  accessToken(not?: string): Promise<string>;
  signOut(): Promise<void>;
  /** For the screens and calls of this sign-in only. Work that outlives it must not go on as whoever signs in next. */
  bound(): Pick<Session, "accessToken" | "signOut">;
}
interface Held { refreshToken: string; access: { token: string; usableUntil: number } | null }
/** A new token is fetched this long before the old one ends, so one never ends on the way to the API. */
const EARLY_MS = 60_000;

export function createSession({ auth, store, now }: { auth: AuthClient; store: SecretStore; now: () => number }): Session {
  let state: SessionState = { status: "loading", ended: false, unsaved: false }, held: Held | null = null;
  let refreshing: Promise<string> | null = null, leaving: Promise<void> | null = null;
  let epoch = 0; // Goes up with every sign-in and every end of one.
  let stored = true; // Whether the store holds a token of this session, the latest or one before it.
  const listeners = new Set<() => void>();
  const set = (status: SessionStatus, ended = false) => { state = { status, ended, unsaved: status === "signed_in" && !stored }; for (const l of [...listeners]) l(); };

  /** The token in memory works even when the store refuses it. Supabase takes the one before it at the next start. */
  async function hold(s: AppSession) {
    held = { refreshToken: s.refreshToken, access: { token: s.accessToken, usableUntil: now() + s.expiresInSeconds * 1000 - EARLY_MS } };
    if (await store.write(s.refreshToken).then(() => true, () => false)) { if (!stored) { stored = true; if (state.status === "signed_in") set("signed_in"); } }
  }
  async function forget(ended: boolean) {
    held = null; epoch += 1;
    await store.clear().catch(() => undefined); // The token in it no longer works.
    set("signed_out", ended);
  }
  async function refresh(): Promise<string> {
    if (!held) throw new ApiError("unauthorized", defaultMessage("unauthorized"));
    try {
      const next = await auth.refresh(held.refreshToken);
      await hold(next);
      return next.accessToken;
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
      if (error.reason === "signed_out") { await forget(true); throw new ApiError("unauthorized", defaultMessage("unauthorized"), 401); }
      const kind = error.reason === "offline" ? "network" : error.reason === "rate_limited" ? "rate_limited" : "server";
      throw new ApiError(kind, defaultMessage(kind));
    }
  }

  const session: Session = {
    state: () => state,
    subscribe(listener) { listeners.add(listener); return () => void listeners.delete(listener); },
    async restore() {
      try {
        const refreshToken = await store.read();
        stored = true;
        if (refreshToken) held = { refreshToken, access: null };
        set(refreshToken ? "signed_in" : "signed_out");
      } catch { set("unreadable"); } // A locked phone, for one: it says nothing about the session.
    },
    async verify(email, code) { stored = false; await hold(await auth.verify(email, code)); epoch += 1; set("signed_in"); },
    async accessToken(not) {
      if (leaving) await leaving.catch(() => undefined);
      const access = held?.access;
      if (access && access.token !== not && now() < access.usableUntil) return access.token;
      return refreshing ??= refresh().finally(() => { refreshing = null; });
    },
    signOut: () => leaving ??= (async () => {
      await refreshing?.catch(() => undefined); // It may be replacing the token that names the session.
      if (held) await auth.signOut(held.refreshToken);
      await forget(false);
    })().finally(() => { leaving = null; }),
    bound() {
      const mine = epoch;
      const token = async (not?: string) => { const got = mine === epoch ? await session.accessToken(not) : null; if (got === null || mine !== epoch) throw new ApiError("unauthorized", defaultMessage("unauthorized")); return got; };
      return { accessToken: token, signOut: async () => { if (mine === epoch) await session.signOut(); } };
    },
  };
  return session;
}
