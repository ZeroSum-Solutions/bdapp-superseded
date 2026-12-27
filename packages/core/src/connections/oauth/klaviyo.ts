// Connections C-37..C-41: Klaviyo API, revision 2026-10-15 (developers.klaviyo.com, read 2026-12-26).
import { z } from "zod";
import { KLAVIYO_TOOLKIT, klaviyoListCampaignsInputSchema, klaviyoListListsInputSchema, klaviyoListMetricsInputSchema } from "@zs/contracts";
import { dateWindow, flag, idText, limitOf, listOf, readRenewableTokens, text } from "./fields.js";
import { authorizeAddress, basicAuth, formPost, type OauthProvider } from "./provider.js";

const REVISION = "2026-10-15", TOKEN_URL = "https://a.klaviyo.com/oauth/token", REVOKE_URL = "https://a.klaviyo.com/oauth/revoke";
const account = z.object({ data: z.array(z.object({
  id: z.string().regex(/^[A-Za-z0-9]{1,32}$/),
  attributes: z.object({ contact_information: z.object({ organization_name: z.string().min(1).max(500) }) }),
})).length(1) });
const campaign = z.object({ id: idText, attributes: z.object({
  created_at: text, updated_at: text, definition: z.object({ name: text, archived: flag }),
}) }).transform((v) => ({
  id: v.id, name: v.attributes.definition.name, archived: v.attributes.definition.archived,
  createdAt: v.attributes.created_at, updatedAt: v.attributes.updated_at,
}));
const list = z.object({ id: idText, attributes: z.object({ name: text, created: text, updated: text, opt_in_process: text }) })
  .transform((v) => ({ id: v.id, name: v.attributes.name, optIn: v.attributes.opt_in_process, createdAt: v.attributes.created, updatedAt: v.attributes.updated }));
const metric = z.object({ id: idText, attributes: z.object({ name: text, created: text, updated: text }) })
  .transform((v) => ({ id: v.id, name: v.attributes.name, createdAt: v.attributes.created, updatedAt: v.attributes.updated }));

export const klaviyo: OauthProvider = {
  toolkit: KLAVIYO_TOOLKIT,
  pkce: true,
  authorizeUrl: ({ client, redirectUri, state, challenge }) => authorizeAddress("https://www.klaviyo.com/oauth/authorize", {
    response_type: "code", client_id: client.id, redirect_uri: redirectUri, scope: "accounts:read campaigns:read lists:read metrics:read", state,
    code_challenge: challenge, code_challenge_method: "S256",
  }),
  exchange: ({ client, redirectUri, code, verifier }) => formPost(TOKEN_URL,
    { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri }, { authorization: basicAuth(client) }),
  tokens: readRenewableTokens,
  refresh: ({ client, refresh }) => formPost(TOKEN_URL, { grant_type: "refresh_token", refresh_token: refresh }, { authorization: basicAuth(client) }),
  revoke: {
    request: ({ client, access, refresh }) => formPost(REVOKE_URL,
      { token: refresh ?? access, token_type_hint: refresh ? "refresh_token" : "access_token" }, { authorization: basicAuth(client) }),
    confirms: () => true,
  },
  api: { origin: "https://a.klaviyo.com", paths: [/^\/api\/(?:accounts|campaigns|lists|metrics)$/] },
  headers: ({ access }) => ({ authorization: `Bearer ${access}`, revision: REVISION }),
  async identity(read) {
    const p = account.safeParse(await read({ path: "/api/accounts" })), found = p.success ? p.data.data[0] : undefined;
    return found && { externalAccountId: found.id, name: found.attributes.contact_information.organization_name, domain: "klaviyo.com" };
  },
  tools: [
    {
      name: "klaviyo_list_campaigns", input: klaviyoListCampaignsInputSchema as unknown as z.ZodType<Record<string, unknown>>, listPath: ["campaigns"],
      read(input, _account, now) {
        const { start, end } = dateWindow(input, now);
        return { path: "/api/campaigns", query: {
          filter: `greater-or-equal(created_at,${start.toISOString()}),less-or-equal(created_at,${end.toISOString()})`,
          "page[size]": limitOf(input, 50), sort: "-created_at",
        } };
      },
      project: (data) => { const campaigns = listOf(campaign, data, "data", 50); return campaigns && { campaigns }; },
    },
    {
      name: "klaviyo_list_lists", input: klaviyoListListsInputSchema as unknown as z.ZodType<Record<string, unknown>>, listPath: ["lists"],
      read: (input) => ({ path: "/api/lists", query: { "page[size]": limitOf(input, 10), sort: "-created" } }),
      project: (data) => { const lists = listOf(list, data, "data", 10); return lists && { lists }; },
    },
    {
      // Klaviyo gives metrics no page size, so the page is cut here.
      name: "klaviyo_list_metrics", input: klaviyoListMetricsInputSchema as unknown as z.ZodType<Record<string, unknown>>, listPath: ["metrics"],
      read: () => ({ path: "/api/metrics" }),
      project: (data, input) => { const metrics = listOf(metric, data, "data", limitOf(input, 50)); return metrics && { metrics }; },
    },
  ],
};
