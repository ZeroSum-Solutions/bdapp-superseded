import {
  APP_REFRESH_PATH, APP_SIGN_IN_ERRORS, APP_SIGN_IN_PATH, APP_SIGN_OUT_PATH, APP_VERIFY_PATH, appSessionSchema,
  type AppSession, type AppSignInError,
} from "@zs/contracts";
import { isApiError } from "@zs/client";
import { request, type Fetch } from "./request";

/** `offline` is the phone's own answer: the request got none. */
export type AuthReason = AppSignInError | "offline";
export class AuthError extends Error {
  constructor(readonly reason: AuthReason, readonly retryAfterSeconds: number | null = null) { super(reason); this.name = "AuthError"; }
}
export interface AuthClient {
  sendCode(email: string): Promise<void>;
  verify(email: string, code: string): Promise<AppSession>;
  refresh(refreshToken: string): Promise<AppSession>;
  signOut(refreshToken: string): Promise<void>;
}

const known = new Set<string>(APP_SIGN_IN_ERRORS);
/** `signed_out` ends the session on the phone, so it counts only with its own status (OA-6). */
function reasonOf(status: number, body: unknown): AppSignInError {
  const said = body !== null && typeof body === "object" && "error" in body ? body.error : null;
  if (typeof said !== "string" || !known.has(said) || (said === "signed_out" && status !== 401)) return status === 429 ? "rate_limited" : "unavailable";
  return said as AppSignInError;
}

export function createAuthClient({ baseUrl, fetch }: { baseUrl: string; fetch: Fetch }): AuthClient {
  async function post(path: string, body: unknown): Promise<unknown> {
    const answer = await request(fetch, `${baseUrl}${path}`, {
      method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" }, body: JSON.stringify(body),
    }).catch((error: unknown) => { throw isApiError(error, "network") ? new AuthError("offline") : error; });
    if (answer.status >= 200 && answer.status < 300) return answer.body;
    const wait = Number(answer.headers.get("Retry-After") ?? "");
    throw new AuthError(reasonOf(answer.status, answer.body), Number.isFinite(wait) && wait > 0 ? wait : null);
  }
  const session = (body: unknown): AppSession => {
    const read = appSessionSchema.safeParse(body);
    if (!read.success) throw new AuthError("unavailable");
    return read.data;
  };
  return {
    sendCode: async (email) => void await post(APP_SIGN_IN_PATH, { email }),
    verify: async (email, code) => session(await post(APP_VERIFY_PATH, { email, code })),
    refresh: async (refreshToken) => session(await post(APP_REFRESH_PATH, { refreshToken })),
    signOut: async (refreshToken) => void await post(APP_SIGN_OUT_PATH, { refreshToken }),
  };
}

export function authMessage(error: unknown): string {
  if (!(error instanceof AuthError)) return "Something went wrong. Try again.";
  const minutes = error.retryAfterSeconds === null ? null : Math.ceil(error.retryAfterSeconds / 60);
  switch (error.reason) {
    case "code": return "That code did not work. Check it, or ask for a new one.";
    case "no_workspace": return "That address is not on a business yet. Finish setting up on the web, then sign in here.";
    case "invalid_email": return "Enter your email address, like name@example.com.";
    case "rate_limited": return `Too many requests. Wait ${minutes === null ? "a few minutes" : minutes === 1 ? "1 minute" : `${minutes} minutes`}, then try again.`;
    case "signed_out": return "Your session ended. Sign in again.";
    case "offline": return "You look offline. Check your connection and try again.";
    case "unavailable": return "Sign-in is not working right now. Try again in a minute.";
  }
}
