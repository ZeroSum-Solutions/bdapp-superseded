// API connections variables (connections.md C-3..C-5, C-30), all or none. API-safe leaf; never reads process.env.
import { OAUTH_TOOLKITS, type OauthToolkit } from "@zs/contracts";
import { z } from "zod";
import { formatIssues, optPair, secureUrlVariable, signingSecretVariable } from "../calendar/google-env.js";
import { switchSchema } from "../env-schema.js";

const REQUIRED = "is required when any of its CONNECTIONS_ variables is set";
const secret = () => signingSecretVariable(REQUIRED);
const urlVar = (name: string) => secureUrlVariable(name, REQUIRED);

const apiSchema = z.object({
  CONNECTIONS_WORKER_URL: urlVar("CONNECTIONS_WORKER_URL").refine((value) => {
    try {
      const u = new URL(value);
      return u.pathname === "/" && u.search === "" && u.hash === "" && u.username === "";
    } catch { return false; }
  }, "must be an origin with no path, query, fragment or credentials"),
  CONNECTIONS_ENV: z.enum(["production", "preview"], { error: "must be production or preview" }),
  CONNECTIONS_INTERNAL_SECRET: secret(),
  CONNECTIONS_INTERNAL_PREVIOUS_SECRET: secret().optional(),
  CONNECTIONS_STATE_SECRET: secret(),
  CONNECTIONS_STATE_PREVIOUS_SECRET: secret().optional(),
  CONNECTIONS_RETURN_URL: urlVar("CONNECTIONS_RETURN_URL"),
  CONNECTIONS_EMBEDDED_ADDRESS_SECRET: secret().optional(),
});
/** C-32, C-44, C-46: switches, not among the all-or-none variables. The worker reads the same ones. */
const switches = z.object({ ORDER_REPLIES: switchSchema, ORDER_REPLY_LINKS: switchSchema, ORDER_REPLY_CODES: switchSchema });
/** C-42: which oauth toolkits an owner can connect here. Existing connections work whatever it says. */
const parseOffered = (value: string | undefined): readonly OauthToolkit[] => {
  const names = (value ?? "").split(",").map((n) => n.trim()).filter((n) => n !== "");
  if (names.some((n) => !(OAUTH_TOOLKITS as readonly string[]).includes(n)))
    throw new Error(`Invalid environment: CONNECTIONS_OAUTH_TOOLKITS is a comma list of ${OAUTH_TOOLKITS.join(", ")}`);
  return OAUTH_TOOLKITS.filter((t) => names.includes(t));
};
const SECRET_VARS = [
  "CONNECTIONS_INTERNAL_SECRET", "CONNECTIONS_INTERNAL_PREVIOUS_SECRET",
  "CONNECTIONS_STATE_SECRET", "CONNECTIONS_STATE_PREVIOUS_SECRET", "CONNECTIONS_EMBEDDED_ADDRESS_SECRET",
] as const;
export const CONNECTIONS_API_VARIABLES: readonly string[] = Object.freeze(Object.keys(apiSchema.shape));

export interface ConnectionsApiEnv {
  readonly workerUrl: string; readonly env: "production" | "preview"; readonly internalSecret: string;
  readonly stateSecrets: { readonly current: string; readonly previous?: string };
  readonly returnUrl: string; readonly embeddedAddressSecret: string | null; readonly orderReplies: boolean; readonly orderReplyLinks: boolean;
  readonly orderReplyCodes: boolean;
  readonly oauthToolkits: readonly OauthToolkit[];
}

export function parseConnectionsApiEnv(env: Readonly<Record<string, string | undefined>>): ConnectionsApiEnv | null {
  const given = CONNECTIONS_API_VARIABLES.filter((n) => env[n] !== undefined && env[n] !== "");
  const oauthToolkits = parseOffered(env["CONNECTIONS_OAUTH_TOOLKITS"]);
  if (given.length === 0) return null;
  const parsed = apiSchema.safeParse(Object.fromEntries(given.map((n) => [n, env[n]])));
  if (!parsed.success) throw new Error(formatIssues(parsed.error));
  const on = switches.safeParse({
    ORDER_REPLIES: env["ORDER_REPLIES"] || undefined, ORDER_REPLY_LINKS: env["ORDER_REPLY_LINKS"] || undefined,
    ORDER_REPLY_CODES: env["ORDER_REPLY_CODES"] || undefined });
  if (!on.success) throw new Error(formatIssues(on.error));
  const d = parsed.data, secrets = SECRET_VARS.filter((n) => d[n] !== undefined);
  // C-6: every configured secret must be distinct across roles and rotation slots.
  for (const [i, first] of secrets.entries())
    for (const second of secrets.slice(i + 1))
      if (d[first] === d[second]) throw new Error(`Invalid environment: ${second} must differ from ${first}`);
  return {
    workerUrl: d.CONNECTIONS_WORKER_URL, env: d.CONNECTIONS_ENV, internalSecret: d.CONNECTIONS_INTERNAL_SECRET,
    stateSecrets: optPair(d.CONNECTIONS_STATE_SECRET, d.CONNECTIONS_STATE_PREVIOUS_SECRET),
    returnUrl: d.CONNECTIONS_RETURN_URL, embeddedAddressSecret: d.CONNECTIONS_EMBEDDED_ADDRESS_SECRET ?? null,
    orderReplies: on.data.ORDER_REPLIES === "on", orderReplyLinks: on.data.ORDER_REPLY_LINKS === "on",
    orderReplyCodes: on.data.ORDER_REPLY_CODES === "on", oauthToolkits,
  };
}
