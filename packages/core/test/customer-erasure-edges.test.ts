// data-retention.md DR-7, DR-8, DR-10, DR-11: what a deletion must not touch, and what it must still find when other work is under way.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Transaction } from "@zs/db";
import { businessEvents } from "../src/automation/events.js";
import { blankText } from "../src/erasure/blank.js";
import { eraseCustomer, type CustomerTrace } from "../src/erasure/customer.js";
import { createFakeProvider, createVoiceSession } from "../src/index.js";
import { DAY, holdWork, openTwoTenant, uid, waitForLock } from "./edge-helpers.js";
import { makeDeliveryWorker } from "./kit.js";

const START = Date.parse("2026-12-24T09:00:00.000Z"), at = (ms: number) => new Date(START + ms), NOBODY = expect.stringMatching(/@erased\.invalid$/);
let env: Awaited<ReturnType<typeof openTwoTenant>>, owner: string, t: string, n = 0;
beforeAll(async () => {
  env = await openTwoTenant(START); t = env.a; owner = (await env.addMember(t, "owner")).userId;
  await env.exec("INSERT INTO wallets (tenant_id,balance,reserved,updated_at) VALUES ($1,10000,0,$2)", [t, at(0)]);
  await env.exec("INSERT INTO booking_pages (tenant_id,id,title,created_at) VALUES ($1,$2,'Page',$3)", [t, uid(), at(0)]);
});
afterAll(async () => { await env?.close(); });

const s = () => env.session(owner, t);
const put = async (table: string, row: Record<string, unknown>) => {
  const keys = Object.keys(row);
  await env.database.pool.query(`INSERT INTO ${table} (${keys.map((k) => `"${k}"`).join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")})`, Object.values(row));
};
const row = (table: string, id: string) => env.one(`SELECT * FROM ${table} WHERE id=$1`, [id]);
const contact = async (email: string | null, phone: string | null = null, displayName = "Somebody") => (await s().upsertContact({ displayName, email, phone }, uid())).result.contact.id as string;
const erase = (contactId: string, known?: CustomerTrace) => env.service((tx) => eraseCustomer(tx, { tenantId: t, contactId, ...(known ? { known } : {}) }, at(0)));
const reply = async (contactId: string, body: string, send = true) => {
  const { id } = (await s().draftReply({ contactId, subject: "Hi", body }, uid())).result;
  if (send) await s().approveReply(id, {}, uid());
  return id as string;
};
const approvalsOf = (target: string) => env.rows("SELECT status, summary, payload FROM approvals WHERE tenant_id=$1 AND target_id=$2 ORDER BY requested_at, id", [t, target]);
/** An outreach campaign with one prospect. */
async function outreach(email: string) {
  const [mailbox, campaign, activation, prospect] = [uid(), uid(), uid(), uid()], now = at(0), box = `sales-${n += 1}@halden.example`;
  await put("outreach_mailboxes", { tenant_id: t, id: mailbox, email: box, display_name: "Sales", status: "disconnected", created_at: now, updated_at: now });
  await put("approvals", { tenant_id: t, id: activation, action_type: "outreach.campaign.activate", target_type: "outreach_campaign", target_id: campaign, payload: "{}", summary: `Start, from ${box} to ${email}`,
    requested_by: owner, requested_at: now, expires_at: at(DAY), status: "approved", decided_by: owner, decided_at: now });
  await put("outreach_campaigns", { tenant_id: t, id: campaign, name: "Winter", window_start_min: 540, window_end_min: 1020, content_digest: "a".repeat(64), created_by: owner, status: "active",
    activation_approval_id: activation, created_at: now, updated_at: now });
  await put("outreach_campaign_mailboxes", { tenant_id: t, campaign_id: campaign, mailbox_id: mailbox });
  await put("outreach_prospects", { tenant_id: t, id: prospect, campaign_id: campaign, mailbox_id: mailbox, email, first_name: "Nola", company: "Nola Ltd", status: "active", next_step: 1,
    next_due_on: "2026-12-28", created_at: now, updated_at: now });
  const send = (o: object) => ({ tenant_id: t, id: uid(), campaign_id: campaign, prospect_id: prospect, mailbox_id: mailbox, step_number: 1, recipient_address: email, subject: "Hi Nola", body: "Hi Nola",
    local_send_date: "2026-12-23", attempt_started_at: now, created_at: now, updated_at: now, ...o });
  return { box, campaign, activation, prospect, send };
}
/** Two steps of one transaction: `other` starts after the first and must be waiting for it before the second runs. */
async function between<T>(first: (tx: Transaction) => Promise<unknown>, second: (tx: Transaction) => Promise<unknown>, other: () => Promise<T>): Promise<T> {
  let release!: () => void, held!: (pid: number) => void;
  const go = new Promise<void>((r) => { release = r; }), pid = new Promise<number>((r) => { held = r; });
  const work = env.service(async (tx) => {
    await first(tx); held((await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid); await go; await second(tx);
  });
  const holder = await pid, started = other();
  try { await waitForLock(env.database.pool, holder); } finally { release(); }
  await work;
  return started;
}

describe("somebody else's records", () => {
  it("does not take an address for one that only ends or starts like it", async () => {
    const [ann, joann, long, dash] = [await contact("ann@halden.test", "+4912345678"), await contact("joann@halden.test", "+49123456789"), await contact("ann@halden.test.example"), await contact("jo-ann@halden.test")];
    const kept = await Promise.all([joann, long, dash].map((c) => reply(c, "See you at 9")));
    const actions = () => env.rows("SELECT * FROM actions WHERE tenant_id=$1 AND (payload::text ~ 'joann@|jo-ann@|test[.]example|456789') ORDER BY id", [t]), before = await actions();
    expect(before.length).toBe(6);
    // The address itself is found wherever it stands: after a line break, in a sentence, in capitals, and in a key.
    const words = ["Write to\nann@halden.test", "(ANN@halden.test)", "Ask ann@halden.test.", "Call +4912345678, please"], partner = await contact("partner@halden.test");
    for (const body of words) await reply(partner, body, false);
    await s().draftReply({ contactId: partner, subject: "Hi", body: "Nothing here" }, "follow-up:ann@halden.test:1");
    await erase(ann);
    expect(await actions()).toEqual(before);
    expect(await Promise.all(kept.map(async (id) => [(await row("inbox_replies", id))["status"], (await approvalsOf(id)).map((a) => a["status"])]))).toEqual(kept.map(() => ["approved", ["approved"]]));
    expect(await env.cnt("outbox", "event_type='message.send_requested' AND processed_at IS NULL AND payload->>'body'='See you at 9'", [])).toBe(3);
    expect(await env.cnt("actions", "tenant_id=$1 AND (payload::text ~* '[^o-]ann@halden[.]test[^.]' OR payload::text LIKE '%+4912345678,%' OR idempotency_key LIKE '%ann@%')", [t])).toBe(0);
    // A key that named them is gone, and what it asked for, about somebody else, is still there.
    expect(await env.rows("SELECT idempotency_key=('redacted:'||id) AS gone, text_erased_at FROM actions WHERE tenant_id=$1 AND payload->>'body'='Nothing here'", [t])).toEqual([{ gone: true, text_erased_at: null }]);
  });

  it("lets a message to somebody else leave, although it names the customer", async () => {
    const provider = createFakeProvider({ clock: env.clk.clock }), w = makeDeliveryWorker({ ...env, clock: env.clk.clock } as never, provider, { settle: true });
    const mira = await contact("mira@example.test"), partner = await contact("partner2@halden.test");
    const id = await reply(partner, "Please write to mira@example.test");
    await env.exec("UPDATE approvals SET summary='Tell the partner to write to mira@example.test' WHERE target_id=$1", [id]);
    const { trace } = await erase(mira);
    for (let i = 0; i < 12; i += 1) await w.runOnce();
    expect([(await row("inbox_replies", id))["status"], JSON.stringify(provider.calls).includes("Please write to mira@example.test")]).toEqual(["sent", true]);
    // By the second pass it has left, so its event gives up the words. The reply itself is the partner's.
    await erase(mira, trace);
    expect(await env.cnt("outbox", "payload::text LIKE '%mira@example.test%'", [])).toBe(0);
    expect(await approvalsOf(id)).toMatchObject([{ status: "approved", summary: "[erased]" }]);
    expect((await row("inbox_replies", id))["body"]).toBe("Please write to mira@example.test");
  });

  it("says that a message to somebody else is still on its way, and empties what is left of it once it has gone (DR-8)", async () => {
    const provider = createFakeProvider({ clock: env.clk.clock }), w = makeDeliveryWorker({ ...env, clock: env.clk.clock } as never, provider, { settle: true });
    const [mira, partner] = [await contact("mirab@example.test"), await contact("partner3@halden.test")];
    const id = (await s().draftReply({ contactId: partner, subject: "Meet mirab@example.test", body: "They are here at 9" }, uid())).result.id as string;
    await s().approveReply(id, {}, uid());
    const left = async () => [await env.cnt("outbox", "payload::text LIKE '%mirab@example.test%'", []), (await approvalsOf(id)).map((a) => [a["status"], /mirab@/.test(`${a["summary"]}`)])];
    // Nobody has read its event yet; then the provider does not answer, and it waits for the next try.
    const first = await erase(mira);
    expect([first.waiting, await left()]).toEqual([true, [1, [["approved", true]]]]);
    provider.queue("timeout"); for (let i = 0; i < 12; i += 1) await w.runOnce();
    expect((await env.one("SELECT status FROM message_deliveries WHERE message_id=$1", [id]))["status"]).toBe("uncertain");
    const second = await erase(mira, first.trace);
    expect([second.waiting, await left()]).toEqual([true, [0, [["approved", true]]]]);
    await env.exec("UPDATE message_deliveries SET status='pending', outcome_unknown=false, next_attempt_at=$2 WHERE message_id=$1", [id, at(0)]);
    await w.runOnce();
    expect([JSON.stringify(provider.calls).includes("They are here at 9"), (await row("inbox_replies", id))["status"]]).toEqual([true, "sent"]);
    expect([(await erase(mira, first.trace)).waiting, await left(), (await row("inbox_replies", id))["subject"]]).toEqual([false, [0, [["approved", false]]], "Meet mirab@example.test"]);
  });

  it("does not wait for a message to somebody else that an owner stopped, and it never leaves (DR-8)", async () => {
    const provider = createFakeProvider({ clock: env.clk.clock }), w = makeDeliveryWorker({ ...env, clock: env.clk.clock } as never, provider, { settle: true });
    for (let i = 0; i < 6; i += 1) await w.runOnce(); // What the tests above left.
    const [mira, partner] = [await contact("mirah@example.test"), await contact("partner4@halden.test")];
    const id = (await s().draftReply({ contactId: partner, subject: "Meet mirah@example.test", body: "They are here at 10" }, uid())).result.id as string;
    await s().approveReply(id, {}, uid());
    // What "stop the agents" writes for an agent's message (agents.md G-28).
    await env.database.pool.query("INSERT INTO agent_send_holds (tenant_id,message_id,action_id,held_at) SELECT tenant_id,$2::uuid,action_id,$3 FROM outbox WHERE tenant_id=$1 AND payload->>'messageId'=$2::uuid::text", [t, id, at(0)]);
    // Its event is read whether it is stopped or not, so until then the deletion waits for that.
    const first = await erase(mira);
    expect(first.waiting).toBe(true);
    await w.runOnce();
    const words = async () => [await env.cnt("outbox", "payload::text LIKE '%mirah@example.test%'", []), (await approvalsOf(id)).map((a) => [a["status"], a["summary"]])];
    // The provider may have one whose outcome nobody knows. The worker finds that out, stopped or not, so it still counts.
    await env.exec("UPDATE message_deliveries SET status='uncertain', outcome_unknown=true WHERE message_id=$1", [id]);
    expect((await erase(mira, first.trace)).waiting).toBe(true);
    await env.exec("UPDATE message_deliveries SET status='pending', outcome_unknown=false WHERE message_id=$1", [id]);
    expect([(await erase(mira, first.trace)).waiting, await words()]).toEqual([false, [0, [["revoked", "[erased]"]]]]);
    await env.database.pool.query("UPDATE agent_send_holds SET decision='released', decided_at=$2, decided_by=$1 WHERE message_id=$1", [id, at(0)]);
    await env.exec("UPDATE message_deliveries SET next_attempt_at=$2 WHERE message_id=$1", [id, at(0)]);
    await w.runOnce();
    expect([provider.calls.filter((c) => JSON.stringify(c).includes("They are here at 10")).length, (await row("inbox_replies", id))["status"]]).toEqual([0, "failed"]);
  });

  it("keeps the business's own records when the customer is an owner who tests with the business's address", async () => {
    const o = await outreach("prospect@example.test"), me = await contact(o.box), private_ = await contact("boss@example.test");
    // The mailbox and the calendar it says this about can be gone by now, and then only the kind of record tells.
    const connect = async (type: string, email: string) => {
      const id = uid();
      await put("actions", { tenant_id: t, id, actor_id: owner, action_type: `${type}.connect`, target: JSON.stringify({ type, id: uid() }), payload: JSON.stringify({ email }), idempotency_key: uid(), result: "{}", created_at: at(0) });
      return id;
    };
    const records = [await connect("outreach_mailbox", o.box), await connect("site_note", o.box), await connect("outreach_mailbox", "boss@example.test"), await connect("calendar_connection", "boss@example.test")];
    const before = await Promise.all(records.map((id) => row("actions", id)));
    await erase(me); await erase(private_);
    expect(await Promise.all(records.map((id) => row("actions", id)))).toEqual(before);
    expect(await approvalsOf(o.campaign)).toMatchObject([{ status: "approved", summary: `Start, from ${o.box} to prospect@example.test` }]);
    // Nor does one prospect's deletion stop the campaign for the others.
    await erase(await contact("prospect@example.test"));
    expect(await approvalsOf(o.campaign)).toMatchObject([{ status: "approved" }]);
    expect(await row("outreach_prospects", o.prospect)).toMatchObject({ status: "stopped", email: NOBODY });
  });

  it("leaves the same person alone when they are a new customer by the second pass (DR-11)", async () => {
    const first = await contact("back@example.test", "+15550130001"), { trace } = await erase(first), again = await contact("back@example.test", "+15550130001");
    const [item, mail, address] = [uid(), uid(), (await env.one("SELECT id FROM inbound_email_addresses WHERE tenant_id=$1", [t]))["id"]];
    await env.exec("INSERT INTO intake_items (tenant_id,id,page_id,submitted_name,submitted_email,status,matched_contact_ids,created_at) SELECT tenant_id,$2,id,'Back','back@example.test','possible_match',$3,$4 FROM booking_pages WHERE tenant_id=$1 LIMIT 1",
      [t, item, [again], at(0)]);
    await put("inbound_emails", { tenant_id: t, id: mail, address_id: address, provider: "resend", provider_email_id: `em_${uid()}`, from_address: "back@example.test", sender_key: uid(), body_text: "Hello",
      body_state: "full", status: "ready", kind: "message", review: "unmatched", match: "none", received_at: at(0), created_at: at(0), settled_at: at(0) });
    const sent = await reply(again, "Welcome back"), look = async () => [await row("crm_contacts", again), await row("intake_items", item), await row("inbound_emails", mail), await row("inbox_replies", sent), await approvalsOf(sent),
      await env.rows("SELECT * FROM actions WHERE tenant_id=$1 AND payload::text LIKE '%back@example.test%'", [t]), await env.rows("SELECT * FROM outbox WHERE payload->>'body'='Welcome back'", [])];
    const before = await look();
    const { counts } = await erase(first, trace);
    expect([Object.entries(counts).filter(([, k]) => k > 0), await look()]).toEqual([[], before]);
  });

  it("offers no deleted customer to link a waiting request to", async () => {
    const [gone, here, item] = [await contact("gone@example.test", "+15550130002"), await contact("here@example.test"), uid()];
    await env.exec(`INSERT INTO intake_items (tenant_id,id,page_id,submitted_name,submitted_email,submitted_phone,status,matched_contact_ids,created_at)
      SELECT tenant_id,$2,id,'Visitor','visitor@example.test','+15550130002','possible_match',$3,$4 FROM booking_pages WHERE tenant_id=$1 LIMIT 1`, [t, item, [gone, here], at(0)]);
    const matched = async () => (await s().listIntakeItems({ limit: 100 })).items.find((i) => i.id === item)?.matchedContactIds;
    expect(await matched()).toEqual([gone, here]);
    await erase(gone);
    expect(await matched()).toEqual([here]);
  });
});

describe("what is still found", () => {
  it("takes the address of an order reply whose words the store had erased already", async () => {
    const c = await contact("order@example.test"), [action, event, message, id] = [uid(), uid(), uid(), uid()], now = at(0);
    await put("actions", { tenant_id: t, id: action, actor_id: owner, action_type: "inbox.reply.send", target: JSON.stringify({ type: "inbox_reply", id: message }), payload: "{}", idempotency_key: uid(), result: "{}", created_at: now });
    await put("outbox", { tenant_id: t, id: event, action_id: action, event_type: "message.send_requested", payload: "{}", created_at: now, processed_at: now });
    await put("inbox_replies", { tenant_id: t, id: message, contact_id: c, channel: "email", subject: "About your order", body: "[erased]", status: "failed", drafted_by: owner, created_at: now,
      approved_by: owner, approved_at: now, settled_at: now });
    await put("message_deliveries", { tenant_id: t, id, outbox_id: event, message_id: message, channel: "email", purpose: "transactional", contact_id: c, action_id: action, subject: "About your order", body: "[erased]",
      status: "blocked", final_reason: "opted_out", next_attempt_at: now, idempotency_key: `zsd-${id}`, created_at: now, updated_at: now, recipient_address: "order@example.test", bound_address: "order@example.test" });
    await erase(c);
    expect(await row("message_deliveries", id)).toMatchObject({ recipient_address: null, bound_address: null, subject: null });
    expect(await row("inbox_replies", message)).toMatchObject({ subject: "[erased]", status: "failed" });
  });

  it("waits for an outreach email that is being started, and puts its address on the do-not-contact list (DR-10)", async () => {
    const c = await contact("nola@example.test"), o = await outreach("nola@example.test"), lost = await outreach("nola.old@example.test");
    const send = o.send({ status: "sending" }), sql = `INSERT INTO outreach_sends (${Object.keys(send).join(",")}) VALUES (${Object.keys(send).map((_, i) => `$${i + 1}`).join(",")})`;
    await put("outreach_sends", lost.send({ status: "lost", settled_at: at(0) }));
    await env.exec("INSERT INTO intake_items (tenant_id,id,page_id,submitted_name,submitted_email,status,contact_id,created_at) SELECT tenant_id,$2,id,'Nola','nola.old@example.test','new_contact',$3,$4 FROM booking_pages WHERE tenant_id=$1 LIMIT 1",
      [t, uid(), c, at(0)]);
    // The gate holds the prospect (outreach.md), and writes the send last.
    await between((tx) => tx.query("SELECT 1 FROM outreach_prospects WHERE id=$1 FOR UPDATE", [o.prospect]),
      (tx) => tx.query(sql, Object.values(send)), () => erase(c));
    expect([await row("outreach_sends", send.id), await row("outreach_prospects", o.prospect)]).toMatchObject([{ recipient_address: NOBODY, subject: "[erased]", body: "[erased]" }, { email: NOBODY }]);
    expect(await env.rows("SELECT address, reason FROM suppressions WHERE tenant_id=$1 AND address LIKE 'nola%' ORDER BY address", [t]))
      .toEqual([{ address: "nola.old@example.test", reason: "manual" }, { address: "nola@example.test", reason: "manual" }]);
  });

  it("gives back the money of a lookup that started while it waited, whichever way the locks were taken", async () => {
    const lookup = (id: string, c: string) => put("enrichment_requests", { tenant_id: t, id, contact_id: c, domain: "nola.example", price_cents: 25, status: "pending", next_attempt_at: at(0), created_at: at(0), updated_at: at(0) });
    const hold = async (tx: Transaction, id: string) => {
      await tx.query("INSERT INTO wallet_reservations (tenant_id,id,amount,status,created_at,job_kind,job_id) VALUES ($1,$2,25,'held',$3,'enrichment',$4)", [t, uid(), at(0), id]);
      await tx.query("UPDATE wallets SET reserved=reserved+25 WHERE tenant_id=$1", [t]);
    };
    const settled = async (id: string) => [await env.cnt("enrichment_requests", "id=$1", [id]), (await env.one("SELECT status FROM wallet_reservations WHERE job_id=$1", [id]))["status"]];
    const [c, late] = [await contact("lookup@example.test"), uid()], draft = await reply(c, "Hello", false);
    const deciding = await holdWork(env.service, (tx) => tx.query("SELECT 1 FROM approvals WHERE target_id=$1 FOR UPDATE", [draft])), first = erase(c);
    try { await waitForLock(env.database.pool, deciding.pid); await lookup(late, c); await env.service((tx) => hold(tx, late)); } finally { deciding.release(); await deciding.done; }
    await first;
    expect(await settled(late)).toEqual([0, "released"]);
    // The lookup worker holds the job, then the wallet (wallet/index.ts).
    const [d, job] = [await contact("lookup2@example.test"), uid()];
    await lookup(job, d);
    await between((tx) => tx.query("SELECT 1 FROM enrichment_requests WHERE id=$1 FOR UPDATE", [job]), (tx) => hold(tx, job), () => erase(d));
    expect(await settled(job)).toEqual([0, "released"]);
    expect(await env.cnt("wallet_reservations", "tenant_id=$1 AND job_kind='enrichment' AND status='held'", [t])).toBe(0);
  });

  it("does not deadlock with somebody who changes the customer's details", async () => {
    const c = await contact("details@example.test");
    await put("crm_contact_profile", { tenant_id: t, contact_id: c, company_name: "Halden", updated_at: at(0) });
    await between((tx) => tx.query("SELECT 1 FROM crm_contacts WHERE id=$1 FOR UPDATE", [c]), (tx) => tx.query("UPDATE crm_contact_profile SET company_name='Rowe' WHERE contact_id=$1", [c]), () => erase(c));
    expect(await env.cnt("crm_contact_profile", "contact_id=$1", [c])).toBe(0);
  });

  it("finds, by the second pass, the transcript of a caller whom nobody had linked, and starts no new one", async () => {
    const c = await contact("caller@example.test", "+15550130003"), now = at(0);
    const voicemail = async (status: string) => {
      const [id, job, sid] = [uid(), uid(), `CA${uid().replace(/-/g, "")}`];
      await put("voice_calls", { tenant_id: t, call_sid: sid, from_e164: "+15550130003", to_e164: "+15550199999", incoming_twiml: "<Response/>", created_at: now });
      await put("voicemails", { tenant_id: t, id, call_sid: sid, caller_e164: "+15550130003", recording_sid: `RE${uid().replace(/-/g, "")}`, duration_seconds: 9, recorded_at: now, audio_expires_at: at(DAY) });
      await put("transcription_jobs", { tenant_id: t, id: job, source_kind: "voicemail", source_id: id, status, next_attempt_at: now, created_at: now, updated_at: now });
      return job;
    };
    const [queued, done] = [await voicemail("queued"), await voicemail("completed")], { trace } = await erase(c);
    await put("transcripts", { tenant_id: t, id: uid(), job_id: done, source_kind: "voicemail", source_id: (await row("transcription_jobs", done))["source_id"], attempt: 1, model_ids: "{}", language: "en",
      duration_ms: 900, speaker_count: 1, segments: JSON.stringify([{ text: "This is Nola" }]), created_at: now, expires_at: at(90 * DAY) });
    expect(await row("transcription_jobs", queued)).toMatchObject({ status: "dead_letter", last_error_code: "customer_erased" });
    expect([(await erase(c, trace)).counts["transcripts"], await env.cnt("transcripts", "job_id=$1", [done])]).toEqual([1, 0]);
  });

  it("finds, by the second pass, the voicemail that was being left during the first", async () => {
    const c = await contact("talking@example.test", "+15550130004"), sid = `CA${uid().replace(/-/g, "")}`, now = at(0), job = uid();
    await put("voice_calls", { tenant_id: t, call_sid: sid, from_e164: "+15550130004", to_e164: "+15550199999", dial_status: "no-answer", offered: false, offer_reason: "disabled", mailbox_open: true,
      incoming_twiml: "<Response/>", created_at: now });
    const { trace } = await erase(c);
    await createVoiceSession(env.deps(), { webhookBaseUrl: "https://hub.example", limiter: { take: async () => ({ ok: true }) } as never })
      .recording(t, { CallSid: sid, RecordingSid: `RE${uid().replace(/-/g, "")}`, RecordingStatus: "completed", RecordingDuration: "9" }, undefined);
    const mail = await env.one("SELECT id, contact_id, caller_e164 FROM voicemails WHERE call_sid=$1", [sid]);
    expect(mail).toMatchObject({ contact_id: null, caller_e164: null });
    await put("transcription_jobs", { tenant_id: t, id: job, source_kind: "voicemail", source_id: mail["id"], status: "completed", next_attempt_at: now, created_at: now, updated_at: now });
    await put("transcripts", { tenant_id: t, id: uid(), job_id: job, source_kind: "voicemail", source_id: mail["id"], attempt: 1, model_ids: "{}", language: "en",
      duration_ms: 900, speaker_count: 1, segments: JSON.stringify([{ text: "This is Tal" }]), created_at: now, expires_at: at(90 * DAY) });
    expect((await erase(c, trace)).counts).toMatchObject({ voicemails: 1, transcripts: 1 });
    expect([await env.cnt("transcripts", "job_id=$1", [job]), (await row("voicemails", mail["id"] as string))["audio_expires_at"]]).toEqual([0, now]);
  });
});

describe("what other systems hear (DR-8)", () => {
  it("tells no webhook about a deleted visitor as a new lead, and still tells it about the booking", async () => {
    const [item, booking, room, page] = [uid(), uid(), uid(), (await env.one("SELECT id FROM booking_pages WHERE tenant_id=$1", [t]))["id"]], c = await contact("lead@example.test");
    await put("intake_items", { tenant_id: t, id: item, page_id: page, submitted_name: "Lead", submitted_email: "lead@example.test", notes: "Parking?", status: "new_contact", contact_id: c, created_at: at(0) });
    const [action, event] = [uid(), uid()], payload = { actionId: action, result: { bookingId: booking, intakeItemId: item, contactId: c, outcome: "new_contact", resourceId: room,
      startsAt: "2026-12-26T09:00:00.000Z", endsAt: "2026-12-26T10:00:00.000Z" }, note: "lead@example.test" };
    await put("actions", { tenant_id: t, id: action, actor_id: owner, action_type: "booking.public_request", target: JSON.stringify({ type: "booking", id: booking }), payload: "{}", idempotency_key: uid(), result: "{}", created_at: at(0) });
    await put("outbox", { tenant_id: t, id: event, action_id: action, event_type: "booking.public_request", payload: JSON.stringify(payload), created_at: at(0) });
    // As the webhook worker reads it: the stored event, with the words that the deletion left in it.
    const types = async () => { const stored = await row("outbox", event); return env.service(async (tx) => (await businessEvents(tx, stored as never)).map((e) => e.type)); };
    expect(await types()).toEqual(["lead.created", "booking.created", "message.received"]);
    await erase(c);
    expect([await types(), ((await row("outbox", event))["payload"] as { note: string }).note]).toEqual([["booking.created"], "[erased]"]);
  });
});

describe("what stays of a proposal (DR-3)", () => {
  it("keeps IDs and yes or no below a payload, because its caller chose the rest", () => {
    const id = uid(), payload = { role: "Zelda", born: "1990-05-01", phone: 15550177003, yes: true, none: null, id, list: [7, id] };
    const left = { role: "[erased]", born: "[erased]", phone: "[erased]", yes: true, none: null, id, list: ["[erased]", id] };
    expect(blankText({ action: { actionType: "deal.create", payload }, at: "2026-12-24", n: 7 })).toEqual({ action: { actionType: "deal.create", payload: left }, at: "2026-12-24", n: 7 });
    expect(blankText(payload, "payload")).toEqual(left);
  });
});
