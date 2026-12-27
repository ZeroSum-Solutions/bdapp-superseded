/** Sign-in for the owner app (POST /api/app/*, owner-app.md OA-1 to OA-7). It answers with tokens, so no browser may use it. */
import { appSignInBodySchema, appTokenBodySchema, appVerifyBodySchema, type AppSession, type AppSignInError } from "@zs/contracts";
import { z } from "zod";
import { readBoundedBody, type BodyTiming } from "./body";
import { emptyNoStore, fetchUpstream, isJsonRequest, parseJsonObject } from "./http";
import { jsonAnswer, publicOrigin, reportSetupProblem, type LiveConfig, type LiveSetup } from "./live-config";
import { clientAddress, type SignInLimiter } from "./rate-limit";
import { BODY_DEADLINE_MS, BODY_ERROR, MAX_BODY_BYTES, refusal } from "./sign-in";

const fail = (status: number, error: AppSignInError) => jsonAnswer(status, { error });
const unavailable = () => fail(502, "unavailable");
/** What Supabase answers with a session. The tenant claim is the one its access token carries. */
const Granted = z.object({
  access_token: z.string().min(1), refresh_token: z.string().min(1), expires_in: z.number().int().positive(),
  user: z.object({ app_metadata: z.object({ tenant_id: z.string().optional() }) }),
});
type Granted = z.infer<typeof Granted>;
const sessionOf = (g: Granted): AppSession => ({ accessToken: g.access_token, refreshToken: g.refresh_token, expiresInSeconds: g.expires_in });

/** OA-1, OA-2: what every route checks before anything is counted or read. */
function appConfig(req: Request, setup: LiveSetup | null): LiveConfig | Response {
  if (!setup) return jsonAnswer(404, { error: "not_found" });
  if (!setup.ok) { reportSetupProblem(setup.problem); return jsonAnswer(503, { error: "misconfigured" }); }
  if (req.method !== "POST") return jsonAnswer(405, { error: "method_not_allowed" }, { Allow: "POST" });
  if (req.headers.has("origin") || req.headers.has("sec-fetch-site")) return jsonAnswer(403, { error: "forbidden" });
  if (!isJsonRequest(req)) return jsonAnswer(415, { error: "unsupported_media_type" });
  return setup.config;
}
async function readBody<T extends z.ZodType>(req: Request, schema: T, bad: Response, timing: BodyTiming): Promise<z.output<T> | Response> {
  const raw = await readBoundedBody(req, { maxBytes: MAX_BODY_BYTES, deadlineMs: BODY_DEADLINE_MS, ...timing });
  if (!raw.ok) { const [status, error] = BODY_ERROR[raw.reason]; return jsonAnswer(status, { error }); }
  const parsed = schema.safeParse(parseJsonObject(raw.bytes));
  return parsed.success ? parsed.data : bad;
}
const auth = (config: LiveConfig, path: string, body: unknown, signal: AbortSignal | undefined, bearer = config.supabaseAnonKey) =>
  fetchUpstream(`${config.supabaseUrl}/auth/v1/${path}`, {
    method: "POST", cache: "no-store", body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", apikey: config.supabaseAnonKey, Authorization: `Bearer ${bearer}` },
  }, config.fetch, config.timeoutMs, signal);
const drop = (res: Response | null) => res?.body?.cancel().catch(() => undefined);

/** `refused`: Supabase looked at the code or the token and said no. A 401 is about our own key, so like any other failure it
 *  says nothing about them and must not sign a phone out. */
async function grant(res: Response | null): Promise<Granted | "refused" | "unavailable"> {
  if (res?.ok) {
    const read = Granted.safeParse(await res.json().catch(() => null));
    return read.success ? read.data : "unavailable";
  }
  await drop(res);
  return res && [400, 403, 422].includes(res.status) ? "refused" : "unavailable";
}
/** Ends one session. Supabase answers 403 or 404 when it had ended before. */
async function end(config: LiveConfig, accessToken: string): Promise<boolean> {
  const res = await auth(config, "logout?scope=local", {}, undefined, accessToken);
  await drop(res);
  return res !== null && (res.ok || [403, 404].includes(res.status));
}

export async function appSignIn(req: Request, setup: LiveSetup | null, limiter: SignInLimiter, timing: BodyTiming = {}): Promise<Response> {
  const config = appConfig(req, setup);
  if (config instanceof Response) return config;
  const refused = refusal(await limiter.admit(clientAddress(req, config.trustProxy), req.signal));
  if (refused) return refused;
  const body = await readBody(req, appSignInBodySchema, fail(400, "invalid_email"), timing);
  if (body instanceof Response) return body;
  // Asked for directly: the web's client would leave its own cookies on the answer. The link in the email works on the web.
  const back = encodeURIComponent(`${publicOrigin(req, config.trustProxy)}/auth/confirm?next=%2F`);
  const res = await auth(config, `otp?redirect_to=${back}`, { email: body.email, create_user: false }, req.signal);
  await drop(res);
  if (!res || res.status >= 500) return unavailable();
  // OA-4: a 429 and an unknown address answer as any other, so an answer never says who has an account.
  if (res.status === 429) console.warn("Supabase rate-limited an app code request; answered 204 like any other");
  return emptyNoStore(204);
}

export async function appVerify(req: Request, setup: LiveSetup | null, limiter: SignInLimiter, timing: BodyTiming = {}): Promise<Response> {
  const config = appConfig(req, setup);
  if (config instanceof Response) return config;
  const refused = refusal(await limiter.admit(clientAddress(req, config.trustProxy), req.signal));
  if (refused) return refused;
  const body = await readBody(req, appVerifyBodySchema, fail(401, "code"), timing);
  if (body instanceof Response) return body;
  const granted = await grant(await auth(config, "verify", { type: "email", email: body.email, token: body.code }, req.signal));
  if (typeof granted === "string") return granted === "refused" ? fail(401, "code") : unavailable();
  if (granted.user.app_metadata.tenant_id === undefined) {
    if (!(await end(config, granted.access_token))) console.warn("Supabase did not end the session of a person without a workspace");
    return fail(403, "no_workspace");
  }
  return jsonAnswer(200, sessionOf(granted));
}

export async function appRefresh(req: Request, setup: LiveSetup | null, timing: BodyTiming = {}): Promise<Response> {
  const config = appConfig(req, setup);
  if (config instanceof Response) return config;
  const body = await readBody(req, appTokenBodySchema, fail(401, "signed_out"), timing);
  if (body instanceof Response) return body;
  const granted = await grant(await auth(config, "token?grant_type=refresh_token", { refresh_token: body.refreshToken }, req.signal));
  if (typeof granted === "string") return granted === "refused" ? fail(401, "signed_out") : unavailable();
  return jsonAnswer(200, sessionOf(granted));
}

/** The app's access token may be old, so its refresh token names the session: one refresh, then the sign-out. */
export async function appSignOut(req: Request, setup: LiveSetup | null, timing: BodyTiming = {}): Promise<Response> {
  const config = appConfig(req, setup);
  if (config instanceof Response) return config;
  const body = await readBody(req, appTokenBodySchema, emptyNoStore(204), timing);
  if (body instanceof Response) return body;
  const granted = await grant(await auth(config, "token?grant_type=refresh_token", { refresh_token: body.refreshToken }, undefined));
  if (granted === "refused") return emptyNoStore(204);
  return granted !== "unavailable" && await end(config, granted.access_token) ? emptyNoStore(204) : unavailable();
}
