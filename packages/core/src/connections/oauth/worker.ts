// Connections C-35..C-40: the worker side of the `oauth` tier. It alone opens tokens and calls the four
// providers. No transaction is held across a provider call. Reports carry IDs, codes and statuses only.
import { createHash, randomBytes } from "node:crypto";
import { contactEmailInputSchema, normalizeAccountLabel, type ConnectorCompleteResponse, type OauthToolkit, type OrderStatus } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { asObj, qFirst, safeReport } from "../../common.js";
import { endLinksOfConnection } from "../link-state.js";
import { SHOP_DISCONNECTED, eraseOrderReplies } from "../../shopify/order-erasure.js";
import { SealError, openToken, sealToken, type SealKeys, type Sealed } from "../../shopify/seal.js";
import type { ConnectorLinkResult } from "../port.js";
import { HOUR, MINUTE, PassLimit, SECOND, createWorkerStore, fetchBounded, sqlCols, type PassContext } from "../shared.js";
import { CONNECT_ATTEMPT_LIFETIME_MS } from "../tokens.js";
import { oauthProvider, oauthTool } from "./index.js";
import { readUrl, type OauthClient, type OauthOrderLookup, type OauthPost, type OauthProvider, type OauthRead, type OauthTokens } from "./provider.js";

const CALL_TIMEOUT_MS = 6 * SECOND, CODE_LEASE_MS = 8 * SECOND, ROW_LEASE_MS = MINUTE, LOCK_MS = 15 * SECOND;
const REFRESH_AHEAD_MS = 5 * MINUTE, REVOKE_GIVE_UP_MS = 24 * HOUR, BUSY_POLL_MS = 250, BUSY_POLLS = 20, RESEAL_MAX = 100;
const TOKEN_BYTES = 64 * 1024, READ_BYTES = 4 * 1024 * 1024;
const OPEN_ATTEMPT = "status IN ('started','verified','cancelling')";
const BLANK = "verifier_sealed=NULL, verifier_key_id=NULL, access_sealed=NULL, access_key_id=NULL, refresh_sealed=NULL, refresh_key_id=NULL";

export interface OauthConnectionRow {
  readonly tenant_id: string; readonly id: string; readonly toolkit: string; readonly external_account_id: string;
  readonly claimed_until: Date | null; readonly updated_at: Date;
}
export const OAUTH_CONNECTION_FIELDS = ["tenant_id", "id", "toolkit", "external_account_id", "claimed_until", "updated_at"] as const;
interface SealedPair {
  access_sealed: string | null; access_key_id: string | null; access_expires_at: Date | null;
  refresh_sealed: string | null; refresh_key_id: string | null;
}
interface AttemptRow extends SealedPair {
  tenant_id: string; id: string; connection_id: string; toolkit: string; state_hash: string;
  status: "started" | "verified" | "confirmed" | "cancelling" | "cancelled" | "swept"; session_presented_at: Date | null;
  verifier_sealed: string | null; verifier_key_id: string | null;
  external_account_id: string | null; account_domain: string | null; account_label: string | null;
  revoke_outcome: "revoked" | "failed" | null; claimed_until: Date | null; expires_at: Date;
}
interface CredentialRow extends SealedPair { access_sealed: string; access_key_id: string; held_until: Date | null; generation: string }
const PAIR = ["access_sealed", "access_key_id", "access_expires_at", "refresh_sealed", "refresh_key_id"] as const;
const ATTEMPT_FIELDS = ["tenant_id", "id", "connection_id", "toolkit", "state_hash", "status", "session_presented_at", "verifier_sealed",
  "verifier_key_id", ...PAIR, "external_account_id", "account_domain", "account_label", "revoke_outcome", "claimed_until", "expires_at"] as const;
const ATTEMPT_COLUMNS = sqlCols(ATTEMPT_FIELDS), CREDENTIAL_COLUMNS = `${sqlCols(PAIR)}, held_until, generation::text AS generation`;

export type OauthStep = "exchange" | "refresh" | "revoke" | "read";
export type OauthWorkerReport =
  | { readonly kind: "oauth_call_failed"; readonly toolkit: string; readonly step: OauthStep; readonly status: number }
  | { readonly kind: "oauth_refreshed" | "oauth_unsealable"; readonly tenantId: string; readonly connectionId: string }
  | { readonly kind: "oauth_not_configured"; readonly toolkit: string };
export interface OauthWorkerDeps {
  readonly service: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
  readonly clock: { now(): Date }; readonly newId: () => string; readonly sleep: (ms: number) => Promise<void>;
  readonly config: {
    readonly clients: Partial<Readonly<Record<OauthToolkit, OauthClient>>>;
    /** Null when the tier is not set up: what is left is still given up on and cleaned after 24 hours. */
    readonly sealKeys: SealKeys | null;
    /** C-5: the one callback every provider has registered. */
    readonly callbackUrl: string;
    /** C-44: both switches are on, so Faire is also asked for `READ_RETAILER`. Off by default. */ readonly buyerLinks?: boolean;
  };
  readonly fetch?: typeof fetch; readonly report?: (event: OauthWorkerReport) => void;
}

type FailCode = "auth" | "forbidden" | "not_found" | "bad_request" | "rate_limited" | "unavailable";
class CallFailed extends Error {
  constructor(readonly code: FailCode, readonly retryAfterSeconds?: number) { super(`oauth read ${code}`); this.name = "CallFailed"; }
}
export type OauthRunResult =
  | { readonly kind: "ok"; readonly projected: unknown }
  | { readonly kind: "error"; readonly retryAfterSeconds?: number; readonly code: "not_found" | "invalid_arguments"
    | "provider_rate_limited" | "provider_permission_denied" | "provider_unavailable" }
  /** `generation`: the stored tokens that were refused. Newer ones may have replaced them meanwhile. */
  | { readonly kind: "refused"; readonly generation: string };
type NoOrder = { readonly kind: "not_matched" | "permission_denied" | "rate_limited" | "unavailable" }
  | { readonly kind: "refused"; readonly generation: string };
export type OauthOrderResult = { readonly kind: "matched"; readonly orderId: string; readonly order: OrderStatus } | NoOrder;
/** C-46: for the worker itself. */
export type OauthPlacedResult = { readonly kind: "matched"; readonly orderId: string; readonly order: OrderStatus; readonly placedBy: string | null } | NoOrder;
export type OauthBuyerResult = { readonly kind: "matched"; readonly buyerId: string; readonly buyerName: string } | NoOrder;
export type OauthCancelResult = { readonly outcome: "cancelled"; readonly revokeFailed: boolean }
  | { readonly outcome: "not_found" | "unavailable" } | { readonly outcome: "in_progress"; readonly retryAfterSeconds: number };
export type OauthCheck = "ok" | "forbidden" | "rate_limited" | "unavailable" | "not_configured" | { readonly refused: string };

const sha = (v: string) => createHash("sha256").update(v, "utf8").digest("base64url");
const isTransient = (status: number) => status === 0 || status === 408 || status === 429 || status >= 500;
const failCode = (status: number): FailCode => status === 401 ? "auth" : status === 403 ? "forbidden"
  : status === 404 ? "not_found" : status === 429 ? "rate_limited" : status === 400 ? "bad_request" : "unavailable";
const retryAfter = (headers: Headers): number => {
  const n = Number(headers.get("retry-after"));
  return Number.isFinite(n) && n >= 1 ? Math.min(900, Math.ceil(n)) : 60;
};

export function createOauthWorker(deps: OauthWorkerDeps) {
  const { service, config } = deps, doFetch = deps.fetch ?? fetch;
  const now = () => deps.clock.now(), nowMs = () => now().getTime(), later = (ms: number) => new Date(nowMs() + ms);
  const db = createWorkerStore(service, now, ROW_LEASE_MS), report = (e: OauthWorkerReport) => safeReport(deps.report, e);

  const setup = (toolkit: string): { provider: OauthProvider; client: OauthClient } | null => {
    const provider = oauthProvider(toolkit), client = provider && config.clients[provider.toolkit];
    return provider && client && config.sealKeys ? { provider, client } : null;
  };
  // C-38: a sealed value opens only for its own tenant, connection and column.
  const sealContext = (tenantId: string, connectionId: string, column: "access" | "refresh" | "verifier") =>
    ({ shopId: `oauth:${tenantId.toLowerCase()}:${connectionId.toLowerCase()}`, column });
  const seal = (t: string, c: string, column: "access" | "refresh" | "verifier", value: string) => {
    if (!config.sealKeys) throw new SealError("No token key");
    return sealToken(config.sealKeys, sealContext(t, c, column), value);
  };
  function unseal(t: string, c: string, column: "access" | "refresh" | "verifier", text: string | null, keyId: string | null): string | null {
    if (text === null || keyId === null) return null;
    try {
      if (!config.sealKeys) throw new SealError("No token key");
      return openToken(config.sealKeys, sealContext(t, c, column), { text, keyId });
    } catch (e) {
      if (!(e instanceof SealError)) throw e;
      report({ kind: "oauth_unsealable", tenantId: t, connectionId: c });
      return null;
    }
  }
  const sealPair = (t: string, c: string, tokens: OauthTokens) => {
    const access = seal(t, c, "access", tokens.access), none: { text: null; keyId: null } = { text: null, keyId: null };
    const refresh: Sealed | typeof none = tokens.refresh === null ? none : seal(t, c, "refresh", tokens.refresh);
    return { access, refresh, expires: tokens.expiresInSeconds === null ? null : later(tokens.expiresInSeconds * SECOND) };
  };

  function count(pass: PassContext | undefined): void {
    if (!pass) return;
    if (nowMs() >= pass.deadline) throw new PassLimit("time");
    if (pass.calls >= pass.maxCalls) throw new PassLimit("calls");
    pass.calls += 1;
  }
  /** Status 0: no usable HTTP answer. */
  async function send(toolkit: string, step: "exchange" | "refresh" | "revoke", post: OauthPost, signal?: AbortSignal) {
    const res = await fetchBounded(doFetch, post.url, { method: "POST", headers: post.headers, body: post.body },
      { timeoutMs: CALL_TIMEOUT_MS, ...(signal ? { signal } : {}), maxBytes: TOKEN_BYTES });
    const status = res.ok ? res.status : 0;
    if (status !== 200) report({ kind: "oauth_call_failed", toolkit, step, status: res.status ?? 0 });
    return { status, data: res.ok && res.json.ok ? res.json.value : undefined, retryAfterSeconds: res.ok ? retryAfter(res.headers) : undefined };
  }
  async function get(p: OauthProvider, client: OauthClient, access: string, read: OauthRead, signal?: AbortSignal, absentOk = false): Promise<unknown> {
    const res = await fetchBounded(doFetch, readUrl(p, read), { method: "GET", headers: { accept: "application/json", ...p.headers({ client, access }) } },
      { timeoutMs: CALL_TIMEOUT_MS, ...(signal ? { signal } : {}), maxBytes: READ_BYTES, maxErrorBytes: TOKEN_BYTES });
    if (res.ok && res.status === 200 && res.json.ok) return res.json.value;
    // C-43: a line for an unknown order would tell it from another buyer's order in the log.
    if (!(absentOk && res.status === 404)) report({ kind: "oauth_call_failed", toolkit: p.toolkit, step: "read", status: res.status ?? 0 });
    if (!res.ok || res.status === 200) throw new CallFailed("unavailable");
    const code = failCode(res.status);
    throw new CallFailed(code, code === "rate_limited" ? retryAfter(res.headers) : undefined);
  }

  const has = (toolkit: string): boolean => setup(toolkit) !== null;

  async function link(input: {
    tenantId: string; toolkit: string; attemptId: string; connectionId: string; createdBy: string; browserHash: string;
  }): Promise<ConnectorLinkResult> {
    const s = setup(input.toolkit);
    if (!s) return { outcome: "refused", code: "not_found", beforeProvider: true };
    const at = now(), expiresAt = new Date(at.getTime() + CONNECT_ATTEMPT_LIFETIME_MS);
    const state = randomBytes(32).toString("base64url"), verifier = randomBytes(32).toString("base64url");
    const sealed = s.provider.pkce ? seal(input.tenantId, input.connectionId, "verifier", verifier) : null;
    await db.q(
      `INSERT INTO connection_oauth_attempts (tenant_id,id,connection_id,toolkit,created_by,browser_hash,state_hash,
         verifier_sealed,verifier_key_id,expires_at,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11)`,
      [input.tenantId, input.attemptId, input.connectionId, input.toolkit, input.createdBy, input.browserHash, sha(state),
        sealed?.text ?? null, sealed?.keyId ?? null, expiresAt, at]);
    return {
      outcome: "linked", composioAccountId: null, authConfigId: null, expiresAt: expiresAt.toISOString(),
      redirectUrl: s.provider.authorizeUrl({ client: s.client, redirectUri: config.callbackUrl, state, challenge: sha(verifier), buyerLinks: config.buyerLinks === true }),
    };
  }

  const hasAttempt = (tenantId: string, attemptId: string) =>
    db.qHit("SELECT 1 FROM connection_oauth_attempts WHERE tenant_id=$1 AND id=$2", [tenantId, attemptId]);
  const loadAttempt = (tx: Transaction, t: string, id: string) => qFirst<AttemptRow>(tx,
    `SELECT ${ATTEMPT_COLUMNS} FROM connection_oauth_attempts WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [t, id]);

  type Refused = Extract<ConnectorCompleteResponse, { outcome: "refused" }>;
  const refused = (reason: Refused["reason"]): Refused => ({ outcome: "refused", reason });

  async function complete(
    input: { tenantId: string; attemptId: string; oauth: { code: string | null; state: string } | null }, signal?: AbortSignal,
  ): Promise<ConnectorCompleteResponse> {
    let lease: Date | null = null;
    const gate = await service(async (tx): Promise<AttemptRow | Refused> => {
      const a = await loadAttempt(tx, input.tenantId, input.attemptId);
      if (!a || a.status === "cancelling" || a.status === "cancelled" || a.status === "swept") return refused("invalid_attempt");
      if (a.status === "confirmed") return refused("conflict");
      if (a.expires_at.getTime() <= nowMs()) return refused("expired");
      if (input.oauth && sha(input.oauth.state) !== a.state_hash) return refused("attempt_changed");
      // C-36: the owner's refusal stands, also when an earlier answer already brought a token. The attempt is ended with it.
      if (input.oauth?.code === null) return refused("not_connected");
      if (a.status === "verified" || a.access_sealed !== null) return a;
      if (a.claimed_until && a.claimed_until.getTime() > nowMs()) return refused("rate_limited");
      // C-36: a code is presented once, so an attempt that already sent one and kept no token is over.
      if (!input.oauth?.code || a.session_presented_at !== null) return refused("not_connected");
      // Before the code counts as sent: a missing setting must not use up the attempt.
      if (!setup(a.toolkit)) return refused("provider_unavailable");
      lease = later(CODE_LEASE_MS);
      await tx.query("UPDATE connection_oauth_attempts SET session_presented_at=$3, claimed_until=$4, updated_at=$3 WHERE tenant_id=$1 AND id=$2",
        [a.tenant_id, a.id, now(), lease]);
      return { ...a, claimed_until: lease };
    });
    if ("outcome" in gate) return gate;
    if (gate.status === "verified") return verifiedAnswer(gate);
    const s = setup(gate.toolkit);
    if (!s) return refused("provider_unavailable");
    let access: string | null;
    if (lease !== null) {
      try {
        const got = await exchangeCode(gate, s, input.oauth!.code!, signal);
        if (typeof got !== "string") return got;
        access = got;
      } finally { await db.release("connection_oauth_attempts", gate); }
    } else access = unseal(gate.tenant_id, gate.connection_id, "access", gate.access_sealed, gate.access_key_id);
    if (access === null) return refused("not_connected");
    const token = access;
    let who;
    try { who = await s.provider.identity((read) => get(s.provider, s.client, token, read, signal), token); } catch (e) {
      if (!(e instanceof CallFailed)) throw e;
      if (e.code === "rate_limited") return refused("rate_limited");
      // The code is spent and its token is stored, so the browser asks again instead of starting over.
      if (e.code === "unavailable") return { outcome: "pending" };
    }
    // C-37: no account to name. The access is ended here; what fails is left to the pass.
    if (!who) {
      await endAttempt(input, ["started"], signal);
      return (await storedAnswer(gate)) ?? refused("not_connected");
    }
    const label = normalizeAccountLabel(who.name) ?? who.domain;
    const moved = await db.qOne(
      `UPDATE connection_oauth_attempts SET status='verified', external_account_id=$3, account_domain=$4, account_label=$5, updated_at=$6
       WHERE tenant_id=$1 AND id=$2 AND status='started' AND access_sealed IS NOT NULL`,
      [gate.tenant_id, gate.id, who.externalAccountId, who.domain, label, now()]);
    return moved ? verifiedAnswer({ external_account_id: who.externalAccountId, account_domain: who.domain, account_label: label })
      : (await storedAnswer(gate)) ?? refused("invalid_attempt");
  }
  /** Another callback for the same attempt may have named the account first. Its answer stands. */
  async function storedAnswer(a: Pick<AttemptRow, "tenant_id" | "id">): Promise<ConnectorCompleteResponse | null> {
    const row = await db.qRow<AttemptRow>(
      `SELECT ${ATTEMPT_COLUMNS} FROM connection_oauth_attempts WHERE tenant_id=$1 AND id=$2 AND status='verified'`, [a.tenant_id, a.id]);
    return row && verifiedAnswer(row);
  }
  const verifiedAnswer = (a: Pick<AttemptRow, "external_account_id" | "account_domain" | "account_label">): ConnectorCompleteResponse => ({
    outcome: "verified", composioAccountId: null, externalAccountId: a.external_account_id!, accountDomain: a.account_domain!, accountLabel: a.account_label!,
  });

  /** The tokens are stored before anything else can fail, also on an attempt cancelled meanwhile, so they can be revoked. */
  async function exchangeCode(
    a: AttemptRow, s: { provider: OauthProvider; client: OauthClient }, code: string, signal?: AbortSignal,
  ): Promise<string | Refused> {
    const verifier = s.provider.pkce ? unseal(a.tenant_id, a.connection_id, "verifier", a.verifier_sealed, a.verifier_key_id) : "";
    if (verifier === null) return refused("not_connected");
    const ans = await send(a.toolkit, "exchange", s.provider.exchange({ client: s.client, redirectUri: config.callbackUrl, code, verifier, buyerLinks: config.buyerLinks === true }), signal);
    if (ans.status !== 200) return refused(isTransient(ans.status) ? "provider_unavailable" : "not_connected");
    const tokens = s.provider.tokens(ans.data);
    if (!tokens) { report({ kind: "oauth_call_failed", toolkit: a.toolkit, step: "exchange", status: 200 }); return refused("provider_unavailable"); }
    if (s.provider.refresh && tokens.refresh === null) {
      // It would end within the hour with nothing to renew it.
      report({ kind: "oauth_call_failed", toolkit: a.toolkit, step: "exchange", status: 200 });
      if (s.provider.revoke) await send(a.toolkit, "revoke", s.provider.revoke.request({ client: s.client, ...tokens }), signal);
      return refused("not_connected");
    }
    const p = sealPair(a.tenant_id, a.connection_id, tokens);
    const status = (await db.qRow<{ status: string }>(
      `UPDATE connection_oauth_attempts SET access_sealed=$3, access_key_id=$4, refresh_sealed=$5, refresh_key_id=$6, access_expires_at=$7,
         verifier_sealed=NULL, verifier_key_id=NULL, updated_at=$8
       WHERE tenant_id=$1 AND id=$2 AND status IN ('started','cancelling') RETURNING status::text AS status`,
      [a.tenant_id, a.id, p.access.text, p.access.keyId, p.refresh.text, p.refresh.keyId, p.expires, now()]))?.status;
    if (status === "started") return tokens.access;
    if (status === undefined && s.provider.revoke) await send(a.toolkit, "revoke", s.provider.revoke.request({ client: s.client, ...tokens }), signal);
    return refused("invalid_attempt");
  }

  /** C-39: asks the provider to end the access. `retry` keeps the tokens for a later pass. */
  async function endAccess(
    ref: { tenantId: string; connectionId: string; toolkit: string }, pair: SealedPair, pass: PassContext | undefined, signal?: AbortSignal,
  ): Promise<"revoked" | "failed" | "retry"> {
    const provider = oauthProvider(ref.toolkit);
    if (!provider?.revoke) return "failed";
    const s = setup(ref.toolkit);
    if (!s) { report({ kind: "oauth_not_configured", toolkit: ref.toolkit }); return "retry"; }
    const access = unseal(ref.tenantId, ref.connectionId, "access", pair.access_sealed, pair.access_key_id);
    if (access === null) return "failed";
    const refresh = unseal(ref.tenantId, ref.connectionId, "refresh", pair.refresh_sealed, pair.refresh_key_id);
    count(pass);
    const ans = await send(ref.toolkit, "revoke", provider.revoke.request({ client: s.client, access, refresh }), signal);
    if (isTransient(ans.status)) return "retry";
    return ans.status === 200 && provider.revoke.confirms(ans.data) ? "revoked" : "failed";
  }

  /** The caller holds the lease on a `cancelling` or expired attempt. */
  async function removeAttempt(a: AttemptRow, done: "cancelled" | "swept", pass: PassContext | undefined, signal?: AbortSignal) {
    let outcome: "revoked" | "failed" | null = a.revoke_outcome;
    if (a.access_sealed !== null && outcome === null) {
      const ended = await endAccess({ tenantId: a.tenant_id, connectionId: a.connection_id, toolkit: a.toolkit }, a, pass, signal);
      if (ended === "retry" && nowMs() < a.expires_at.getTime() + REVOKE_GIVE_UP_MS) {
        await db.q("UPDATE connection_oauth_attempts SET last_error_code='delete_failed', updated_at=$3 WHERE tenant_id=$1 AND id=$2",
          [a.tenant_id, a.id, now()]);
        return "retry" as const;
      }
      outcome = ended === "retry" ? "failed" : ended;
    }
    // A code sent before the cancel can store its tokens while this runs. They were not revoked here, so they stay for the pass.
    const closed = await db.qHit(
      `UPDATE connection_oauth_attempts SET status=$3::connection_attempt_status, ${BLANK}, revoke_outcome=$4, claimed_until=NULL, updated_at=$5
       WHERE tenant_id=$1 AND id=$2 AND ${OPEN_ATTEMPT} AND access_sealed IS NOT DISTINCT FROM $6 RETURNING id`,
      [a.tenant_id, a.id, done, outcome, now(), a.access_sealed]);
    return closed ? outcome : "retry" as const;
  }

  const cancel = (input: { tenantId: string; attemptId: string }, signal?: AbortSignal) =>
    endAttempt(input, ["started", "verified", "cancelling"], signal);
  async function endAttempt(
    input: { tenantId: string; attemptId: string }, from: readonly AttemptRow["status"][], signal?: AbortSignal,
  ): Promise<OauthCancelResult> {
    const gate = await service(async (tx): Promise<AttemptRow | OauthCancelResult> => {
      const a = await loadAttempt(tx, input.tenantId, input.attemptId);
      if (!a || a.status === "confirmed") return { outcome: "not_found" };
      if (a.status === "cancelled" || a.status === "swept") return { outcome: "cancelled", revokeFailed: a.revoke_outcome === "failed" };
      if (!from.includes(a.status)) return { outcome: "not_found" };
      const leased = a.claimed_until !== null && a.claimed_until.getTime() > nowMs(), until = leased ? a.claimed_until : later(ROW_LEASE_MS);
      await tx.query("UPDATE connection_oauth_attempts SET status='cancelling', claimed_until=$3, updated_at=$4 WHERE tenant_id=$1 AND id=$2",
        [a.tenant_id, a.id, until, now()]);
      if (leased) return { outcome: "in_progress", retryAfterSeconds: Math.max(1, Math.ceil((until!.getTime() - nowMs()) / SECOND)) };
      return { ...a, status: "cancelling", claimed_until: until };
    });
    if ("outcome" in gate) return gate;
    try {
      const out = await removeAttempt(gate, "cancelled", undefined, signal);
      return out === "retry" ? { outcome: "unavailable" } : { outcome: "cancelled", revokeFailed: out === "failed" };
    } finally { await db.release("connection_oauth_attempts", gate); }
  }

  type Ref = Pick<OauthConnectionRow, "tenant_id" | "id" | "toolkit">;
  type Access = { kind: "ok"; token: string; generation: string; refreshed: boolean } | { kind: "reauth"; generation: string }
    | { kind: "unavailable"; retryAfterSeconds?: number };
  const loadCredential = (r: Pick<Ref, "tenant_id" | "id">) => db.qRow<CredentialRow>(
    `SELECT ${CREDENTIAL_COLUMNS} FROM connection_credentials WHERE tenant_id=$1 AND connection_id=$2`, [r.tenant_id, r.id]);
  const openAccess = (r: Ref, c: CredentialRow) => unseal(r.tenant_id, r.id, "access", c.access_sealed, c.access_key_id);
  const endsWithin = (c: CredentialRow, ms: number) => c.access_expires_at !== null && c.access_expires_at.getTime() - nowMs() <= ms;

  /** C-39: one holder per connection, for a refresh or a disconnect. */
  async function withLock<T>(r: Pick<Ref, "tenant_id" | "id">, work: (c: CredentialRow) => Promise<T>): Promise<T | "busy" | "none"> {
    const holder = deps.newId();
    const c = await db.qRow<CredentialRow>(
      `UPDATE connection_credentials SET held_until=$3, holder=$4 WHERE tenant_id=$1 AND connection_id=$2
         AND (held_until IS NULL OR held_until <= $5) RETURNING ${CREDENTIAL_COLUMNS}`, [r.tenant_id, r.id, later(LOCK_MS), holder, now()]);
    if (!c) return (await loadCredential(r)) ? "busy" : "none";
    try { return await work(c); } finally {
      await db.q("UPDATE connection_credentials SET held_until=NULL, holder=NULL WHERE tenant_id=$1 AND connection_id=$2 AND holder=$3",
        [r.tenant_id, r.id, holder]);
    }
  }

  /** `rejected`: the generation whose access token the provider answered 401 to. */
  async function access(r: Ref, s: { provider: OauthProvider; client: OauthClient }, rejected: string | null, pass?: PassContext, signal?: AbortSignal): Promise<Access> {
    const usable = (c: CredentialRow, ahead: number): Access | null => {
      if (c.generation === rejected || endsWithin(c, ahead)) return null;
      const token = openAccess(r, c);
      return token === null ? null : { kind: "ok", token, generation: c.generation, refreshed: rejected !== null };
    };
    const seen = await loadCredential(r);
    if (!seen) return { kind: "unavailable" };
    const fresh = usable(seen, REFRESH_AHEAD_MS);
    if (fresh) return fresh;
    // Only tokens that the provider refused or that ended ask for a reconnect. Ones that do not open are our problem.
    if (!s.provider.refresh || seen.refresh_sealed === null) {
      return usable(seen, 0) ?? (seen.generation === rejected || endsWithin(seen, 0)
        ? { kind: "reauth", generation: seen.generation } : { kind: "unavailable" });
    }
    const refreshRequest = s.provider.refresh;
    const out = await withLock(r, async (c): Promise<Access> => {
      const already = usable(c, REFRESH_AHEAD_MS);
      if (already) return already;
      const refresh = unseal(r.tenant_id, r.id, "refresh", c.refresh_sealed, c.refresh_key_id);
      if (refresh === null) return usable(c, 0) ?? { kind: "unavailable" };
      count(pass);
      const ans = await send(r.toolkit, "refresh", refreshRequest({ client: s.client, refresh }), signal);
      const tokens = ans.status === 200 ? s.provider.tokens(ans.data) : undefined;
      if (!tokens) {
        const dead = ans.status >= 400 && ans.status < 500 && asObj(ans.data)?.["error"] === "invalid_grant";
        return dead ? { kind: "reauth", generation: c.generation } : usable(c, 0)
          ?? { kind: "unavailable", ...(ans.status === 429 && ans.retryAfterSeconds !== undefined ? { retryAfterSeconds: ans.retryAfterSeconds } : {}) };
      }
      const p = sealPair(r.tenant_id, r.id, { ...tokens, refresh: tokens.refresh ?? refresh });
      const kept = await db.qRow<{ generation: string }>(
        `UPDATE connection_credentials SET access_sealed=$3, access_key_id=$4, refresh_sealed=$5, refresh_key_id=$6, access_expires_at=$7,
           generation=generation+1, updated_at=$8 WHERE tenant_id=$1 AND connection_id=$2 AND generation=$9 RETURNING generation::text AS generation`,
        [r.tenant_id, r.id, p.access.text, p.access.keyId, p.refresh.text, p.refresh.keyId, p.expires, now(), c.generation]);
      if (!kept) return { kind: "unavailable" };
      report({ kind: "oauth_refreshed", tenantId: r.tenant_id, connectionId: r.id });
      return { kind: "ok", token: tokens.access, generation: kept.generation, refreshed: true };
    });
    if (out === "none") return { kind: "unavailable" };
    if (out !== "busy") return out;
    // Someone else is renewing it. A token that still works will do; otherwise wait for theirs.
    const still = usable(seen, 0);
    if (still) return still;
    for (let asked = 0; asked < BUSY_POLLS && !signal?.aborted; asked += 1) {
      await deps.sleep(BUSY_POLL_MS);
      const c = await loadCredential(r), renewed = c && usable(c, 0);
      if (renewed) return renewed;
      if (!c || c.held_until === null || c.held_until.getTime() <= nowMs()) break;
    }
    return { kind: "unavailable" };
  }

  /** Runs reads with a live token. A first 401 on a token that can be renewed gets one refresh and one more try. */
  async function withAccess<T>(
    r: Ref, s: { provider: OauthProvider; client: OauthClient }, work: (get: (read: OauthRead, absentOk?: boolean) => Promise<unknown>, token: string) => Promise<T>,
    pass?: PassContext, signal?: AbortSignal,
  ): Promise<{ kind: "ok"; value: T } | { kind: "refused"; generation: string }
    | { kind: "failed"; code: Exclude<FailCode, "auth">; retryAfterSeconds?: number }> {
    let rejected: string | null = null;
    for (;;) {
      const a: Access = await access(r, s, rejected, pass, signal);
      if (a.kind === "reauth") return { kind: "refused", generation: a.generation };
      if (a.kind === "unavailable") {
        return a.retryAfterSeconds === undefined ? { kind: "failed", code: "unavailable" }
          : { kind: "failed", code: "rate_limited", retryAfterSeconds: a.retryAfterSeconds };
      }
      try {
        return { kind: "ok", value: await work((read, absentOk) => { count(pass); return get(s.provider, s.client, a.token, read, signal, absentOk); }, a.token) };
      } catch (e) {
        if (!(e instanceof CallFailed)) throw e;
        if (e.code === "auth") {
          if (a.refreshed || rejected !== null) return { kind: "refused", generation: a.generation };
          rejected = a.generation; continue;
        }
        return { kind: "failed", code: e.code, ...(e.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: e.retryAfterSeconds }) };
      }
    }
  }

  const RUN_CODES = {
    forbidden: "provider_permission_denied", not_found: "not_found",
    bad_request: "invalid_arguments", rate_limited: "provider_rate_limited", unavailable: "provider_unavailable",
  } as const;
  /** C-40, C-41: `args` were parsed by the tool's own input schema. */
  async function run(row: OauthConnectionRow, toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<OauthRunResult> {
    const tool = oauthTool(row.toolkit, toolName), s = setup(row.toolkit);
    if (!tool) return { kind: "error", code: "not_found" };
    if (!s) { report({ kind: "oauth_not_configured", toolkit: row.toolkit }); return { kind: "error", code: "provider_unavailable" }; }
    const read = tool.read(args, { externalAccountId: row.external_account_id }, now());
    const out = await withAccess(row, s, (call) => call(read), undefined, signal);
    if (out.kind === "refused") return out;
    if (out.kind === "failed") {
      return { kind: "error", code: RUN_CODES[out.code], ...(out.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: out.retryAfterSeconds }) };
    }
    const projected = tool.project(out.value, args);
    return projected === undefined ? { kind: "error", code: "provider_unavailable" } : { kind: "ok", projected };
  }

  /** C-43: reads one order and hands it to `use`. An order that is not there is told only once the account itself has answered. */
  async function withOrder<T>(
    row: OauthConnectionRow, number: string, signal: AbortSignal | undefined,
    use: (found: NonNullable<ReturnType<OauthOrderLookup["read"]>>, find: OauthOrderLookup, call: (read: OauthRead) => Promise<unknown>) => Promise<T> | T,
  ): Promise<T | NoOrder> {
    const s = setup(row.toolkit), find = s?.provider.orderLookup, account = row.external_account_id;
    if (!s) report({ kind: "oauth_not_configured", toolkit: row.toolkit });
    if (!s || !find) return { kind: "unavailable" };
    const out = await withAccess(row, s, async (call) => {
      let data: unknown;
      try { data = await call(find.order(number, account), true); } catch (e) {
        if (!(e instanceof CallFailed) || e.code !== "not_found") throw e;
        return { kind: find.isAccount(await call(find.account(account)), account) ? "not_matched" as const : "unavailable" as const };
      }
      const found = find.read(data, number);
      return found ? use(found, find, call) : { kind: "unavailable" as const };
    }, undefined, signal);
    if (out.kind === "refused") return out;
    if (out.kind === "failed") return { kind: out.code === "forbidden" ? "permission_denied" : out.code === "rate_limited" ? "rate_limited" : "unavailable" };
    return out.value;
  }
  /** C-43, C-44: who placed the order is compared here and goes no further: no answer, report or error has it. */
  const orderLookup = (row: OauthConnectionRow, number: string, asked: string, signal?: AbortSignal): Promise<OauthOrderResult> =>
    withOrder<OauthOrderResult>(row, number, signal, ({ placedBy, orderId, order }, find) => {
      if (placedBy === null) return { kind: "permission_denied" };
      return find.same(placedBy, asked) ? { kind: "matched", orderId, order } : { kind: "not_matched" };
    });
  /** C-46: the order with the address that placed it, for the code that is sent there. Written the way every address here is, so that
   *  it can be compared; null when it is no address. */
  const orderPlaced = (row: OauthConnectionRow, number: string, signal?: AbortSignal): Promise<OauthPlacedResult> =>
    withOrder<OauthPlacedResult>(row, number, signal, ({ placedBy, orderId, order }) =>
      placedBy === null ? { kind: "permission_denied" } : { kind: "matched", orderId, order, placedBy: contactEmailInputSchema.safeParse(placedBy).data ?? null });
  /** C-44: whose order it is, for an owner. */
  const orderBuyer = (row: OauthConnectionRow, number: string, signal?: AbortSignal): Promise<OauthBuyerResult> =>
    withOrder<OauthBuyerResult>(row, number, signal, async ({ placedBy }, { buyer }, call) => {
      if (placedBy === null || !buyer) return { kind: "permission_denied" };
      let data: unknown;
      // A retailer without a public profile is not an order that is not there.
      try { data = await call(buyer.read(placedBy)); } catch (e) { if (e instanceof CallFailed && e.code === "not_found") return { kind: "unavailable" }; throw e; }
      const name = buyer.name(data, placedBy);
      return name === undefined ? { kind: "unavailable" } : { kind: "matched", buyerId: placedBy, buyerName: name };
    });

  /** C-39: the daily check. It also keeps a 90-day refresh token in use. */
  async function check(row: OauthConnectionRow, pass: PassContext, signal?: AbortSignal): Promise<OauthCheck> {
    const s = setup(row.toolkit);
    if (!s) return "not_configured";
    const out = await withAccess(row, s, (call, token) => s.provider.identity(call, token), pass, signal);
    if (out.kind === "ok") return out.value ? "ok" : "unavailable";
    if (out.kind === "refused") return { refused: out.generation };
    return out.code === "forbidden" || out.code === "rate_limited" ? out.code : "unavailable";
  }

  /** C-39: revoke, then delete the tokens and close the row in one transaction, all under the lock: a read that waits
   *  for it cannot refresh in between. `updated_at` stays the time the owner asked. */
  async function finishDisconnect(row: OauthConnectionRow, pass: PassContext | undefined, signal?: AbortSignal): Promise<"pending" | "revoked" | "failed"> {
    const close = async (outcome: "revoked" | "failed") => {
      await service(async (tx) => {
        await tx.query("DELETE FROM connection_credentials WHERE tenant_id=$1 AND connection_id=$2", [row.tenant_id, row.id]);
        const ended = await tx.query(
          `UPDATE connections SET status='disconnected', account_label=NULL, revoke_outcome=$3, last_error_code=$4, last_checked_at=$5,
             claimed_until=NULL, updated_at=$5 WHERE tenant_id=$1 AND id=$2 AND status='disconnecting'`,
          [row.tenant_id, row.id, outcome, outcome === "failed" ? "revoke_failed" : null, now()]);
        // C-34: what we drafted from its orders goes with it.
        if (ended.rowCount === 1) await eraseOrderReplies(tx, { connections: [row], customer: null, note: SHOP_DISCONNECTED }, now());
        await endLinksOfConnection(tx, row.tenant_id, row.id, now()); // C-44
      });
      return outcome;
    };
    const ended = await withLock(row, async (c) => {
      const out = await endAccess({ tenantId: row.tenant_id, connectionId: row.id, toolkit: row.toolkit }, c, pass, signal);
      if (out === "retry" && nowMs() < row.updated_at.getTime() + REVOKE_GIVE_UP_MS) return "retry" as const;
      return close(out === "retry" ? "failed" : out);
    });
    if (ended === "busy") return "pending";
    if (ended === "retry") {
      await db.q("UPDATE connections SET last_error_code='delete_failed' WHERE tenant_id=$1 AND id=$2 AND status='disconnecting'", [row.tenant_id, row.id]);
      return "pending";
    }
    return ended === "none" ? close("failed") : ended;
  }

  /** C-9: cancelled attempts, and expired ones after the grace. `done` hears of each one, so a pass that runs out still counts them. */
  async function sweep(ctx: PassContext, graceMs: number, done: (outcome: "swept" | "failed") => void, signal?: AbortSignal): Promise<void> {
    await db.each<AttemptRow>(ctx, "connection_oauth_attempts", ATTEMPT_FIELDS,
      "status='cancelling' OR (status IN ('started','verified') AND expires_at + ($4::bigint * interval '1 millisecond') <= $2)",
      "expires_at, id", [graceMs], async (a) => {
        // From here a confirm finds no verified attempt, so tokens being revoked cannot become a connection.
        const held = await db.qRow<AttemptRow>(
          `UPDATE connection_oauth_attempts SET status='cancelling', updated_at=$3 WHERE tenant_id=$1 AND id=$2 AND ${OPEN_ATTEMPT}
           RETURNING ${ATTEMPT_COLUMNS}`, [a.tenant_id, a.id, now()]);
        if (!held) return; // confirmed meanwhile
        done((await removeAttempt(held, a.status === "cancelling" ? "cancelled" : "swept", ctx, signal)) === "retry" ? "failed" : "swept");
      });
  }

  /** C-38: moves what the previous key sealed to the current one, so the previous key can be retired. */
  async function reseal(ctx: PassContext): Promise<void> {
    const old = config.sealKeys?.previous?.id;
    if (old === undefined) return;
    const { rows } = await db.q<{ tenant_id: string; id: string }>(
      `SELECT tenant_id, connection_id AS id FROM connection_credentials WHERE access_key_id=$1 OR refresh_key_id=$1
       ORDER BY updated_at, connection_id LIMIT ${RESEAL_MAX}`, [old]);
    for (const { tenant_id: t, id } of rows) {
      if (nowMs() >= ctx.deadline) throw new PassLimit("time");
      await withLock({ tenant_id: t, id }, async (c) => {
        const access = unseal(t, id, "access", c.access_sealed, c.access_key_id);
        const refresh = unseal(t, id, "refresh", c.refresh_sealed, c.refresh_key_id);
        if (access === null || (c.refresh_sealed !== null && refresh === null)) {
          // No configured key opens it. To the back of the line, so it cannot hold up the ones that can move.
          await db.q("UPDATE connection_credentials SET updated_at=$3 WHERE tenant_id=$1 AND connection_id=$2 AND generation=$4", [t, id, now(), c.generation]);
          return;
        }
        const p = sealPair(t, id, { access, refresh, expiresInSeconds: null });
        await db.q(
          `UPDATE connection_credentials SET access_sealed=$3, access_key_id=$4, refresh_sealed=$5, refresh_key_id=$6, updated_at=$7
           WHERE tenant_id=$1 AND connection_id=$2 AND generation=$8`,
          [t, id, p.access.text, p.access.keyId, p.refresh.text, p.refresh.keyId, now(), c.generation]);
      });
    }
  }

  return { has, link, hasAttempt, complete, cancel, run, orderLookup, orderPlaced, orderBuyer, check, finishDisconnect, sweep, reseal };
}
export type OauthWorker = ReturnType<typeof createOauthWorker>;
