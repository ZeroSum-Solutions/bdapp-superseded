// Connections C-37..C-41: Shippo API 2018-02-08 (docs.goshippo.com, read 2026-12-26). Its one scope, `*`, can
// also buy labels: the read list below is what keeps this token read-only.
import { createHash } from "node:crypto";
import { z } from "zod";
import { SHIPPO_TOOLKIT, shippoListShipmentsInputSchema, shippoTrackShipmentInputSchema } from "@zs/contracts";
import { dateWindow, each, idText, limitOf, listOf, lower, readTokens, text } from "./fields.js";
import { authorizeAddress, formPost, type OauthProvider } from "./provider.js";

const status = z.union([z.string().max(80), z.object({ status: z.string().max(80) }).transform((v) => v.status)])
  .nullish().transform((v) => v?.toLowerCase() ?? null);
const webAddress = z.string().max(2000).regex(/^https:\/\//).nullish().catch(null).transform((v) => v ?? null);
const label = z.object({
  object_id: idText, object_created: text, status: lower, tracking_number: text, tracking_status: status, tracking_url_provider: webAddress, eta: text,
}).transform((v) => ({
  id: v.object_id, createdAt: v.object_created, labelStatus: v.status, trackingNumber: v.tracking_number, trackingStatus: v.tracking_status,
  trackingUrl: v.tracking_url_provider, eta: v.eta,
}));
// `status_details` and `location` stay out: a carrier writes there who signed and where.
const step = z.object({ status: lower, status_date: text }).transform((v) => ({ status: v.status, at: v.status_date }));
const track = z.object({ carrier: text, tracking_number: z.string().min(1).max(100), eta: text, tracking_status: z.unknown().optional(), tracking_history: z.unknown().optional() })
  .transform((v) => ({
    carrier: v.carrier, trackingNumber: v.tracking_number, eta: v.eta, current: each(step, [v.tracking_status], 1)[0] ?? null,
    history: each(step, v.tracking_history, 100),
  }));

export const shippo: OauthProvider = {
  toolkit: SHIPPO_TOOLKIT,
  pkce: false,
  authorizeUrl: ({ client, redirectUri, state }) => authorizeAddress("https://goshippo.com/oauth/authorize", {
    response_type: "code", client_id: client.id, scope: "*", state, redirect_uri: redirectUri,
  }),
  exchange: ({ client, code }) => formPost("https://goshippo.com/oauth/access_token", {
    client_id: client.id, client_secret: client.secret, code, grant_type: "authorization_code",
  }),
  tokens: readTokens,
  refresh: null,
  revoke: null,
  api: { origin: "https://api.goshippo.com", paths: [/^\/carrier_accounts$/, /^\/transactions$/, /^\/tracks\/[a-z][a-z0-9_]{1,39}\/[A-Za-z0-9]{4,60}$/] },
  headers: ({ access }) => ({ authorization: `Bearer ${access}`, "Shippo-API-Version": "2018-02-08" }),
  async identity(read) {
    const p = z.object({ results: z.array(z.object({ object_owner: z.string().trim().min(1).max(320) })).min(1) })
      .safeParse(await read({ path: "/carrier_accounts", query: { results: 1, page: 1 } }));
    const owner = p.success ? p.data.results[0]?.object_owner : undefined;
    // The owner can be an email address, so only its digest is kept.
    return owner === undefined ? undefined : {
      externalAccountId: createHash("sha256").update(owner.toLowerCase()).digest("hex").slice(0, 32), name: "Shippo account", domain: "goshippo.com",
    };
  },
  tools: [
    {
      name: "shippo_list_shipments", input: shippoListShipmentsInputSchema as unknown as z.ZodType<Record<string, unknown>>, listPath: ["shipments"],
      read(input, _account, now) {
        const { start, end } = dateWindow(input, now);
        const tracking = input["trackingStatus"];
        return { path: "/transactions", query: {
          object_created_gte: start.toISOString(), object_created_lte: end.toISOString(), results: limitOf(input, 50), page: 1, object_status: "SUCCESS",
          tracking_status: typeof tracking === "string" ? tracking.toUpperCase() : undefined,
        } };
      },
      project: (data) => { const shipments = listOf(label, data, "results", 50); return shipments && { shipments }; },
    },
    {
      name: "shippo_track_shipment", input: shippoTrackShipmentInputSchema as unknown as z.ZodType<Record<string, unknown>>, listPath: ["tracking", "history"],
      read: (input) => ({ path: `/tracks/${String(input["carrier"])}/${String(input["trackingNumber"])}` }),
      project: (data) => { const p = track.safeParse(data); return p.success ? { tracking: p.data } : undefined; },
    },
  ],
};
