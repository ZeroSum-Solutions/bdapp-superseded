// companion.md CP-17: what the API needs to ask a model by itself. Apart from followup/config.ts, which is the workers' and stays out of the API bundle.
import { CEREBRAS_DEFAULT_MODEL, CEREBRAS_MODEL_PRICES } from "@zs/core";
import { assertLocalDatabaseUrl } from "@zs/db";
import { z } from "zod";
import { switchSchema } from "./env-schema.js";

export type CompanionModelEnv = { readonly provider: "fake" } | { readonly provider: "cerebras"; readonly apiKey: string; readonly model: string };
const envSchema = z.object({
  COMPANION: switchSchema, AGENT_MODEL_PERSONAL_DATA: z.string().optional(),
  CEREBRAS_API_KEY: z.string().trim().min(1).optional(), CEREBRAS_MODEL: z.string().min(1).max(200).optional(),
});
/** The answer has to fit in the request together with the reads around it. */
export const COMPANION_MIN_REQUEST_TIMEOUT_MS = 8_000;
const bad: (message: string) => never = (message) => { throw new Error(`Invalid environment: ${message}`); };
const isLoopback = (url: string) => { try { assertLocalDatabaseUrl(url); return true; } catch { return false; } };

export function parseCompanionModelEnv(
  env: Readonly<Record<string, string | undefined>>, server: { readonly databaseUrl: string; readonly requestTimeoutMs: number },
): CompanionModelEnv | null {
  const switched = switchSchema.safeParse(env.COMPANION_MODEL);
  if (!switched.success) return bad("COMPANION_MODEL is on or off");
  // Off: the other names may be there for a worker that shares this environment, and are not read.
  if (switched.data === "off") return null;
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) return bad(parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; "));
  const d = parsed.data;
  if (d.COMPANION !== "on") return bad("COMPANION_MODEL=on needs COMPANION=on");
  if (server.requestTimeoutMs < COMPANION_MIN_REQUEST_TIMEOUT_MS)
    return bad(`COMPANION_MODEL=on needs REQUEST_TIMEOUT_MS of at least ${COMPANION_MIN_REQUEST_TIMEOUT_MS}`);
  if (d.AGENT_MODEL_PERSONAL_DATA === "fake")
    return isLoopback(server.databaseUrl) ? { provider: "fake" } : bad("AGENT_MODEL_PERSONAL_DATA=fake needs a loopback database URL");
  if (d.AGENT_MODEL_PERSONAL_DATA !== "cerebras") return bad("COMPANION_MODEL=on needs AGENT_MODEL_PERSONAL_DATA (fake or cerebras)");
  if (d.CEREBRAS_API_KEY === undefined) return bad("COMPANION_MODEL=on needs CEREBRAS_API_KEY");
  const model = d.CEREBRAS_MODEL ?? CEREBRAS_DEFAULT_MODEL;
  if (!Object.hasOwn(CEREBRAS_MODEL_PRICES, model)) return bad(`CEREBRAS_MODEL is not a Cerebras model with a known price: ${model}`);
  return { provider: "cerebras", apiKey: d.CEREBRAS_API_KEY, model };
}
