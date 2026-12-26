// outreach-sequencer.md OS-26: totals per campaign, no person, a fixed reply horizon.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { outreachResultsSchema } from "@zs/contracts";
import { outreachResults, parseSealPrivateKey } from "../../src/index.js";
import { createRig, createWorld, DAY, HOUR, type World } from "./harness.js";

let w: World;
beforeAll(async () => { w = await createWorld(); }, 120_000);
afterAll(async () => { await w?.close(); });

it("counts replies only for people past the horizon and only inside it", async () => {
  const rig = await createRig(w, parseSealPrivateKey(w.seal.privateKey), [], { count: 7, activate: false });
  const now = new Date(w.time.ms + 60 * DAY), ago = (days: number) => new Date(now.getTime() - days * DAY);
  const people = await rig.prospects();
  const [early, late, quiet, fresh, edge, bounced, unsent] = people.map((p) => p.id) as [string, string, string, string, string, string, string];
  for (const [id, days] of [[early, 40], [late, 40], [quiet, 40], [fresh, 5], [edge, 21], [bounced, 30]] as const)
    await rig.seed(id, 1, "sent", { at: ago(days) });
  await rig.seed(unsent, 1, "rejected", { at: ago(40) });
  const inbound = (id: string, kind: string, at: Date) => rig.q(
    "INSERT INTO outreach_inbound_events (tenant_id,id,mailbox_id,gmail_message_id,prospect_id,kind,received_at,recorded_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$7)",
    randomUUID(), rig.mailboxes[0], randomUUID(), id, kind, at);
  await inbound(early, "reply", ago(30)); await inbound(early, "reply", ago(29)); // one person, two replies
  await inbound(late, "reply", ago(10)); // 30 days after the first email
  await inbound(quiet, "auto_reply", ago(39)); await inbound(fresh, "reply", ago(1));
  await inbound(edge, "reply", new Date(ago(0).getTime()));
  await rig.q("UPDATE outreach_prospects SET status='bounced' WHERE tenant_id=$1 AND id=$2", bounced);
  await rig.q("UPDATE outreach_prospects SET status='unsubscribed' WHERE tenant_id=$1 AND id=$2", quiet);
  const contact = randomUUID(), pipeline = randomUUID(), stage = randomUUID();
  await rig.q("INSERT INTO crm_contacts (tenant_id,id,display_name,normalized_email,created_at,updated_at) VALUES ($1,$2,'Pat',$3,now(),now())",
    contact, people.find((p) => p.id === early)!.email);
  await rig.q("INSERT INTO crm_pipelines (tenant_id,id,name) VALUES ($1,$2,'Sales')", pipeline);
  await rig.q("INSERT INTO crm_stages (tenant_id,id,pipeline_id,name,position,outcome) VALUES ($1,$2,$3,'New',0,'open')", stage, pipeline);
  const deal = (at: Date) => rig.q("INSERT INTO crm_deals (tenant_id,id,contact_id,pipeline_id,stage_id,title,revision,created_at,updated_at) "
    + "VALUES ($1,$2,$3,$4,$5,'Deal',1,$6,$6)", randomUUID(), contact, pipeline, stage, at);
  await deal(ago(50)); // before the first email: not this campaign's
  const read = (tenant: string, at = now) => w.database.db.tenant(tenant, (tx) => outreachResults(tx, tenant, at));
  expect((await read(rig.tenant)).items[0]!.deals).toBe(0);
  await deal(ago(20)); await deal(ago(19)); // one person counts once
  const out = outreachResultsSchema.parse(await read(rig.tenant));
  expect(out).toEqual({ asOf: now.toISOString(), horizonDays: 21, items: [{
    campaignId: rig.campaignId, name: "Spring outreach", status: "draft", firstSentAt: ago(40).toISOString(),
    prospects: 7, contacted: 6, matured: 5, maturedReplies: 2, bounced: 1, unsubscribed: 1, deals: 1 }] });
  expect(JSON.stringify(out)).not.toMatch(/@|Pat|Acme/);
  expect((await read(rig.tenant, new Date(now.getTime() - HOUR))).items[0]).toMatchObject({ matured: 4 });
  expect((await read(await w.tenant("Other"))).items).toEqual([]); // two tenants, runtime role
});

it("counts who unsubscribed or bounced after the sequence stopped, once and for the right campaign", async () => {
  const rig = await createRig(w, parseSealPrivateKey(w.seal.privateKey), [], { count: 7, activate: false });
  const now = new Date(w.time.ms + 60 * DAY), ago = (days: number) => new Date(now.getTime() - days * DAY);
  const people = await rig.prospects(), sends: string[] = [];
  for (const p of people) sends.push(await rig.seed(p.id, 1, "sent", { at: ago(30) }));
  const [done, replied, paused, active, elsewhere, early, bounced] = people;
  const status = (id: string, to: string) => rig.q("UPDATE outreach_prospects SET status=$3 WHERE tenant_id=$1 AND id=$2", id, to);
  const suppress = (email: string, reason: string, source: string, at: Date) => rig.q(
    "INSERT INTO suppressions (tenant_id,channel,address,reason,source,created_at) VALUES ($1,'email',$2,$3,$4,$5)", email, reason, source, at);
  const count = async () => { const { unsubscribed, bounced: b } = (await w.database.db.tenant(rig.tenant, (tx) => outreachResults(tx, rig.tenant, now))).items[0]!; return [unsubscribed, b]; };
  expect(await count()).toEqual([0, 0]);
  await status(done!.id, "completed"); await suppress(done!.email, "unsubscribe", `outreach:${sends[0]}`, ago(20));
  expect(await count()).toEqual([1, 0]);
  await status(replied!.id, "replied"); await suppress(replied!.email, "unsubscribe", `outreach:${sends[1]}`, ago(20));
  await suppress(paused!.email, "unsubscribe", "email:another-kind-of-mail", ago(20)); // still active, its campaign is paused
  expect(await count()).toEqual([3, 0]);
  await status(active!.id, "unsubscribed"); await suppress(active!.email, "unsubscribe", `outreach:${sends[3]}`, ago(20));
  expect(await count()).toEqual([4, 0]); // the status and the suppression are one person
  await status(elsewhere!.id, "unsubscribed"); await suppress(elsewhere!.email, "unsubscribe", `outreach:${randomUUID()}`, ago(20));
  await suppress(early!.email, "unsubscribe", "manual", ago(31)); // before the first email
  expect(await count()).toEqual([4, 0]);
  await status(bounced!.id, "completed"); await suppress(bounced!.email, "bounce", "outreach-bounce:m1", ago(29));
  await rig.q("INSERT INTO outreach_inbound_events (tenant_id,id,mailbox_id,gmail_message_id,prospect_id,kind,received_at,recorded_at) VALUES ($1,$2,$3,$4,$5,'bounce',$6,$6)",
    randomUUID(), rig.mailboxes[0], randomUUID(), bounced!.id, ago(29));
  expect(await count()).toEqual([4, 1]);
});
