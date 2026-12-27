import { z } from "zod";
import { contactEmailInputSchema } from "./crm.js";

/** The phone's sign-in (owner-app.md OA-1). Answers are loose, so an older app reads a newer server. */
export const APP_SIGN_IN_PATH = "/api/app/sign-in", APP_VERIFY_PATH = "/api/app/verify";
export const APP_REFRESH_PATH = "/api/app/refresh", APP_SIGN_OUT_PATH = "/api/app/sign-out";
export const appCodeSchema = z.string().trim().regex(/^\d{6,10}$/);
export const appSignInBodySchema = z.object({ email: contactEmailInputSchema });
export const appVerifyBodySchema = z.object({ email: contactEmailInputSchema, code: appCodeSchema });
export const appTokenBodySchema = z.object({ refreshToken: z.string().min(1).max(512).regex(/^[\w.~+/=-]+$/) });
export const appSessionSchema = z.object({
  accessToken: z.string().min(1), refreshToken: z.string().min(1), expiresInSeconds: z.number().int().positive(),
});
export type AppSession = z.infer<typeof appSessionSchema>;
export const APP_SIGN_IN_ERRORS = ["code", "no_workspace", "signed_out", "invalid_email", "rate_limited", "unavailable"] as const;
export type AppSignInError = (typeof APP_SIGN_IN_ERRORS)[number];
