// outreach-sequencer.md OS-26, OS-27 over HTTP: the results tool for tokens, and the loader against the real routes.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { outreachResultsSchema } from "@zs/contracts";
import { generateSealKeyPair } from "@zs/core";
import { createLoadApi, parseApiUrl, parseLoadArgs, runOutreachLoad } from "../src/outreach/load.js";
import { createApiHarness, type ApiHarness } from "./helpers.js";
import { mcpPost, mintAutomationToken, rpcMsg, rpcTool } from "./mcp-shared.js";
import { seedOutreachMailbox } from "./outreach-shared.js";

let h: ApiHarness;
const allowed: string[] = [], NOW = new Date("2026-12-26T12:00:00.000Z"), MAILBOX = "owner-a@zerosum-solutions.com";
beforeAll(async () => {
  h = await createApiHarness({ activepieces: {}, outreach: { tenants: allowed } }); allowed.push(h.a.tenantId);
  await seedOutreachMailbox(h, h.a.tenantId, MAILBOX, generateSealKeyPair().publicKey);
}, 120_000);
afterAll(async () => { await h?.close(); });

const steps = (subject: string) => [{ subject, body: "Hi {{first_name}}. Want the one-page check for {{company}}?", delayBusinessDays: 0 },
  { body: "Any thoughts?", delayBusinessDays: 3 }];
const pkg = () => ({
  experiment: "first-line", question: "Which subject gets more replies?", changes: "subject", window: { start: "08:00", end: "10:30" },
  dailyCapPerMailbox: 10, mailboxes: [MAILBOX],
  variants: [{ slug: "a", share: 50, steps: steps("AI answers") }, { slug: "b", share: 50, steps: steps("A question") }],
  prospects: Array.from({ length: 30 }, (_, i) => ({ email: `pat@shop${i}.example`, firstName: "Patience", company: `Shop ${i}`,
    website: `https://shop${i}.example`, country: "US",
    addressSource: { how: "published", url: `https://shop${i}.example/contact`, seenOn: "2026-12-20" } })),
});
const viaApp = ((url: string, init: RequestInit) => h.app.fetch(new Request(url, init))) as typeof fetch;
const tools = async (secret: string) =>
  (await (await mcpPost(h.app, secret, rpcMsg("tools/list"))).json()).result.tools.map((t: { name: string }) => t.name) as string[];

it("loads two drafts, asks for approval, sends nothing, repeats nothing and reports totals to a token", async () => {
  const lines: string[] = [], load = () => runOutreachLoad(pkg(), NOW, createLoadApi("http://hub.test", h.a.token, viaApp), (l) => lines.push(l));
  expect(await runOutreachLoad(pkg(), NOW, null, () => undefined)).toBe(true);
  const count = async (sql: string) => Number((await h.database.pool.query(`SELECT count(*) AS n FROM ${sql} WHERE tenant_id=$1`, [h.a.tenantId])).rows[0].n);
  expect(await count("outreach_campaigns")).toBe(0);
  expect(await load()).toBe(true); expect(await load()).toBe(true);
  expect([await count("outreach_campaigns"), await count("outreach_prospects"), await count("outreach_sends"), await count("approvals")])
    .toEqual([2, 30, 0, 2]);
  expect(lines.join("\n")).not.toMatch(/@|Patience/);
  const { rows } = await h.database.pool.query("SELECT status FROM outreach_campaigns WHERE tenant_id=$1", [h.a.tenantId]);
  expect(rows).toEqual([{ status: "draft" }, { status: "draft" }]);

  const { secret } = await mintAutomationToken(h, h.a, ["outreach:read"]);
  expect((await tools(secret)).sort()).toEqual(["get_proposal", "list_outreach_results", "whoami"]);
  const reply = (await (await mcpPost(h.app, secret, rpcTool("list_outreach_results"))).json()).result;
  const out = outreachResultsSchema.parse(JSON.parse(reply.content[0].text));
  expect(out.items.map((i) => i.name.split("/").slice(0, 3).join("/")).sort()).toEqual(["cold/first-line/a", "cold/first-line/b"]);
  expect(out.items.reduce((n, i) => n + i.prospects, 0)).toBe(30);
  expect(JSON.stringify(out)).not.toMatch(/@|Patience|Shop \d/);
});

it("offers the tool to no other scope and to no tenant off the allowlist", async () => {
  for (const [who, scope] of [[h.a, "results:read"], [h.b, "outreach:read"]] as const) {
    const { secret } = await mintAutomationToken(h, who, [scope]);
    expect(await tools(secret)).not.toContain("list_outreach_results");
    expect((await (await mcpPost(h.app, secret, rpcTool("list_outreach_results"))).json()).error.code).toBe(-32601);
  }
});

it("takes one file and one flag, keeps the token off plain HTTP, and hides what the hub answered", async () => {
  expect([parseLoadArgs(["p.json"]), parseLoadArgs(["p.json", "--apply"]), parseLoadArgs([]), parseLoadArgs(["p.json", "--send"])])
    .toEqual([{ file: "p.json", apply: false }, { file: "p.json", apply: true }, null, null]);
  expect(parseApiUrl("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
  for (const bad of ["http://hub.example", "https://u:p@hub.example", "https://hub.example/x"]) expect(() => parseApiUrl(bad)).toThrow();
  const refuse = (async () => Response.json({ error: { code: "ValidationFailed", message: "pat@shop.example" } }, { status: 400 })) as unknown as typeof fetch;
  await expect(createLoadApi("https://hub.example", "t", refuse).importProspects(randomUUID(), {}, "k"))
    .rejects.toThrow("POST /campaigns/:id/prospects answered 400 ValidationFailed");
});
