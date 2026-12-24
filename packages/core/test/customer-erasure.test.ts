// data-retention.md DR-3, DR-4, DR-7, DR-8, DR-10, DR-18: one customer in every table that can hold one, then a search of the whole database.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ActionLogEntry } from "@zs/contracts";
import { blankText } from "../src/erasure/blank.js";
import { eraseCustomer, erasureActorId } from "../src/erasure/customer.js";
import { createErasureSession } from "../src/erasure/session.js";
import { CUSTOMER_FATE } from "../src/erasure/tables.js";
import { DAY, HOUR, expectErr, holdWork, openTwoTenant, uid, waitForLock } from "./edge-helpers.js";
import { createFakeProvider } from "../src/index.js";
import { makeDeliveryWorker } from "./kit.js";

const START = Date.parse("2026-12-24T09:00:00.000Z"), at = (ms: number) => new Date(START + ms);
let env: Awaited<ReturnType<typeof openTwoTenant>>, owners: Record<string, string>, tables: string[], seq = 0;
beforeAll(async () => {
  env = await openTwoTenant(START); owners = {};
  for (const t of [env.a, env.b]) {
    owners[t] = (await env.addMember(t, "owner")).userId;
    await env.exec("INSERT INTO wallets (tenant_id,balance,reserved,updated_at) VALUES ($1,10000,0,$2)", [t, at(0)]);
    await env.exec("INSERT INTO voice_textback_disclosures (tenant_id,version,text,created_at) VALUES ($1,'v1','May we text you?',$2)", [t, at(0)]);
  }
  tables = (await env.database.pool.query<{ t: string }>("SELECT relname AS t FROM pg_class WHERE relkind IN ('r','p') AND relnamespace='public'::regnamespace ORDER BY 1"))
    .rows.map((r) => r.t);
});
afterAll(async () => { await env?.close(); });
const s = (t = env.a) => env.session(owners[t]!, t);
const put = async (table: string, row: Record<string, unknown>) => {
  const keys = Object.keys(row);
  await env.database.pool.query(`INSERT INTO ${table} (${keys.map((k) => `"${k}"`).join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")})`, Object.values(row));
};
/** Every table that still says one of these words, in any case. Read as the admin, because no role may read every column. */
const holding = async (words: readonly string[]) => {
  const pattern = words.map((w) => w.replace(/[.+]/g, "\\$&")).join("|"), out: string[] = [];
  for (const t of tables) if ((await env.database.pool.query(`SELECT 1 FROM ${t} x WHERE row_to_json(x)::text ~* $1 LIMIT 1`, [pattern])).rowCount) out.push(t);
  return out;
};
const digits = (n: number) => String(n).padStart(4, "0");

/** One person, known to the business in every way that it can know one. `tag` is in everything they or anyone wrote about them. */
async function person(t = env.a) {
  const n = seq += 1, tag = `Zmira${n}q`, email = `${tag.toLowerCase()}@example.test`, older = `${tag.toLowerCase()}.old@example.test`, phone = `+1555010${digits(n)}`;
  const me = owners[t]!, now = at(0), c = (await s(t).upsertContact({ displayName: `${tag} Halden`, email: email.toUpperCase(), phone }, uid())).result.contact.id;
  const [page, room, linked, waiting, rejected, website, byPhone, call, call2, voicemail, job, mail, mail2, dup, mailbox, campaign, activation, prospect, lookup, endpoint] =
    Array.from({ length: 20 }, () => uid());
  await put("booking_pages", { tenant_id: t, id: page, title: "Page", created_at: now });
  await env.exec("INSERT INTO booking_resources (tenant_id,id,name,time_zone,slot_length_minutes,slot_step_minutes,buffer_before_minutes,buffer_after_minutes,"
    + "minimum_notice_minutes,booking_horizon_minutes) VALUES ($1,$2,'Room','UTC',30,30,0,0,0,60)", [t, room]);
  const request = (id: string, o: object) => put("intake_items", { tenant_id: t, id, page_id: page, submitted_name: `${tag} H`, submitted_email: email, submitted_phone: phone,
    notes: `${tag} parking?`, created_at: at(-DAY), ...o });
  await request(linked!, { status: "new_contact", contact_id: c, submitted_email: older });
  await request(waiting!, { status: "possible_match" });
  await request(rejected!, { status: "rejected", submitted_email: older, reviewed_at: now, reviewed_by: me });
  await put("intake_item_consent", { tenant_id: t, intake_item_id: linked, channel: "email", status: "granted", purpose: "transactional", disclosure_version: "v1",
    disclosure_text: "We may write", source: "booking_page", recorded_at: now });
  const booking = (id: string, hours: number, o: object) => put("bookings", { tenant_id: t, id, resource_id: room, starts_at: at(hours * HOUR), ends_at: at((hours + 1) * HOUR),
    occupied_starts_at: at(hours * HOUR), occupied_ends_at: at((hours + 1) * HOUR), created_at: at(-DAY), ...o });
  await booking(website!, 48, { source: "website", intake_item_id: linked });
  await booking(byPhone!, 60, { status: "cancelled", cancelled_at: now, cancelled_by: me, cancel_reason: `${tag} is ill` });
  await put("booking_contacts", { tenant_id: t, booking_id: byPhone, contact_id: c, linked_by: me });

  // The words that people and agents wrote, through the real path, so the working copies, events and approvals hold them too.
  const { result: { id: deal } } = await s(t).createDeal({ contactId: c, title: `${tag} kitchen` } as never, uid()).catch(async () => {
    const [pipeline, stage] = [uid(), uid()], id = uid();
    await put("crm_pipelines", { tenant_id: t, id: pipeline, name: "Sales" }).catch(() => undefined);
    await put("crm_stages", { tenant_id: t, id: stage, pipeline_id: pipeline, name: "New", position: 0, outcome: "open" });
    await put("crm_deals", { tenant_id: t, id, contact_id: c, pipeline_id: pipeline, stage_id: stage, title: `${tag} kitchen`, revision: 1, created_at: now, updated_at: now });
    return { result: { id } };
  });
  const draft = (word: string, key = uid()) => s(t).draftReply({ contactId: c, subject: `Hello ${tag}`, body: `${tag}, ${word}` }, key).then((r) => r.result);
  const open = await draft("still a draft", `draft for ${email}` as never), queued = await draft("on its way"), gone = await draft("not wanted");
  await s(t).approveReply(queued.id, {}, uid()); await s(t).discardReply(gone.id, {}, uid());
  await s(t).requestApproval({ action: { actionType: "inbox.reply.discard", target: { type: "inbox_reply", id: open.id }, payload: { why: `${tag} asked` } },
    summary: `Drop the draft to ${tag}` } as never, uid());

  // A deal that somebody proposed for them, on no row of theirs yet.
  const proposed = uid();
  await put("approvals", { tenant_id: t, id: proposed, action_type: "crm.deal.create", target_type: "deal", target_id: uid(), payload: JSON.stringify({ contactId: c, title: `${tag} floor` }),
    summary: `A deal for ${tag}`, requested_by: me, requested_at: now, expires_at: at(DAY) });
  // An agent's own record points at the draft and its approval, which the deletion replaces (DR-4).
  const run = uid();
  await put("agent_runs", { tenant_id: t, id: run, started_at: now, max_decisions: 1 });
  await env.exec(`INSERT INTO agent_followups (tenant_id,id,run_id,intake_item_id,contact_id,outcome,reply_id,approval_id,created_at)
    SELECT $1,$2,$3,$4,$5,'drafted',$6,id,$7 FROM approvals WHERE tenant_id=$1 AND target_id=$6 AND action_type='inbox.reply.send'`, [t, uid(), run, linked, c, open.id, now]);

  // Messages that a worker already took: one sent for marketing, one unsent.
  const deliver = async (o: object) => {
    const action = uid();
    await put("actions", { tenant_id: t, id: action, actor_id: me, action_type: "template.send", target: JSON.stringify({ type: "contact", id: c }), payload: JSON.stringify({ line: `Hi ${tag}` }),
      idempotency_key: `sale-${email}-${action}`, result: JSON.stringify({ contactId: c, status: "queued", note: tag }), created_at: now });
    const [id, event, message] = [uid(), uid(), uid()];
    await put("outbox", { tenant_id: t, id: event, action_id: action, event_type: "message.send_requested", payload: JSON.stringify({ messageId: message, contactId: c,
      channel: "email", purpose: "marketing", subject: `Sale, ${tag}`, body: `${tag}, 10% off` }), created_at: now, processed_at: now });
    await put("message_deliveries", { tenant_id: t, id, outbox_id: event, message_id: message, channel: "email", purpose: "marketing", contact_id: c, action_id: action,
      subject: `Sale, ${tag}`, body: `${tag}, 10% off`, next_attempt_at: now, idempotency_key: `zsd-${id}`, created_at: now, updated_at: now, recipient_address: older,
      request: JSON.stringify({ subject: `Sale, ${tag}`, text: `${tag}, 10% off`, headers: {} }), last_error: `refused for ${older}`, ...o });
    return { id, event };
  };
  const sent = await deliver({ status: "sent", provider_message_id: `re_${uid()}` }), unsent = await deliver({ status: "pending", purpose: "transactional", bound_address: email });
  await put("webhook_endpoints", { tenant_id: t, id: endpoint, url: "https://hooks.example.test/x", scan_from: now, activated_at: now, created_by: me, created_at: now, updated_at: now });
  const hook = async (event: string, o: object) => {
    const id = uid();
    await put("webhook_deliveries", { tenant_id: t, id, endpoint_id: endpoint, outbox_id: event, event_type: "message.received", event_id: uid(),
      body: JSON.stringify({ data: { name: tag, email } }), next_attempt_at: now, created_at: now, updated_at: now, ...o });
    return id;
  };
  const hooks = [await hook(sent.event, {}), await hook(unsent.event, { status: "delivered", delivered_at: now })];

  // Calls, voicemail and received email.
  const sid = (id: string) => `CA${id.replace(/-/g, "")}`;
  for (const id of [call!, call2!]) await put("voice_calls", { tenant_id: t, call_sid: sid(id), from_e164: phone, to_e164: "+15550199999", incoming_twiml: "<Response/>", created_at: now });
  await put("voicemails", { tenant_id: t, id: voicemail, call_sid: sid(call!), caller_e164: phone, contact_id: n % 2 ? c : null, recording_sid: `RE${uid().replace(/-/g, "")}`,
    duration_seconds: 9, recorded_at: now, audio_expires_at: at(30 * DAY) });
  await put("voice_textback_consents", { tenant_id: t, call_sid: sid(call2!), contact_id: c, caller_e164: phone, disclosure_version: "v1", disclosure_text: "May we text you?", created_at: now });
  await put("transcription_jobs", { tenant_id: t, id: job, source_kind: "voicemail", source_id: voicemail, status: "completed", next_attempt_at: now, created_at: now, updated_at: now, completed_at: now });
  await put("transcripts", { tenant_id: t, id: uid(), job_id: job, source_kind: "voicemail", source_id: voicemail, attempt: 1, model_ids: "{}", language: "en", duration_ms: 900,
    speaker_count: 1, segments: JSON.stringify([{ text: `This is ${tag}` }]), created_at: now, expires_at: at(90 * DAY) });
  const address = (await env.rows<{ id: string }>("SELECT id FROM inbound_email_addresses WHERE tenant_id=$1 LIMIT 1", [t]))[0]?.id ?? uid();
  await env.database.pool.query("INSERT INTO inbound_email_addresses (tenant_id,id,handle,created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
    [t, address, uid().replace(/-/g, "").replace(/[0189]/g, "a").slice(0, 16), now]);
  const received = (id: string, o: object) => put("inbound_emails", { tenant_id: t, id, address_id: address, provider: "resend", provider_email_id: `em_${uid()}`, from_address: email,
    sender_key: uid(), from_name: tag, subject: `${tag} asks`, body_text: `${tag} here`, body_state: "full", status: "ready", kind: "message", review: "unmatched", match: "none",
    received_at: now, created_at: now, settled_at: now, ...o });
  await received(mail!, { contact_id: c, review: "matched", match: "address", from_address: older });
  await received(mail2!, {}); await received(dup!, { duplicate_of: mail2, from_address: `${tag.toLowerCase()}+x@example.test` });

  // Outreach, company details and where they came from.
  await put("outreach_mailboxes", { tenant_id: t, id: mailbox, email: `sales-${n}@halden.example`, display_name: "Sales", status: "disconnected", created_at: now, updated_at: now });
  await put("approvals", { tenant_id: t, id: activation, action_type: "outreach.campaign.activate", target_type: "outreach_campaign", target_id: campaign, payload: "{}", summary: "Start",
    requested_by: me, requested_at: now, expires_at: at(DAY), status: "approved", decided_by: me, decided_at: now });
  await put("outreach_campaigns", { tenant_id: t, id: campaign, name: "Winter", window_start_min: 540, window_end_min: 1020, content_digest: "a".repeat(64), created_by: me, status: "active",
    activation_approval_id: activation, created_at: now, updated_at: now });
  await put("outreach_campaign_mailboxes", { tenant_id: t, campaign_id: campaign, mailbox_id: mailbox });
  await put("outreach_prospects", { tenant_id: t, id: prospect, campaign_id: campaign, mailbox_id: mailbox, email, first_name: tag, last_name: tag, company: `${tag} Ltd`, industry: tag,
    website: `https://${tag}.example`, opener: `Hi ${tag}`, status: "active", next_step: 2, next_due_on: "2026-12-28", created_at: now, updated_at: now });
  await put("outreach_sends", { tenant_id: t, id: uid(), campaign_id: campaign, prospect_id: prospect, mailbox_id: mailbox, step_number: 1, status: "sent", recipient_address: email,
    subject: `Hi ${tag}`, body: `Hi ${tag}`, local_send_date: "2026-12-23", attempt_started_at: now, created_at: now, updated_at: now, gmail_message_id: `g${n}` });
  await put("crm_contact_consent", { tenant_id: t, contact_id: c, channel: "sms", status: "denied", source: `${tag} said so`, recorded_at: now });
  await put("crm_contact_profile", { tenant_id: t, contact_id: c, company_name: `${tag} Ltd`, updated_at: now });
  await put("enrichment_requests", { tenant_id: t, id: lookup, contact_id: c, domain: `${tag.toLowerCase()}.example`, price_cents: 25, status: "pending", next_attempt_at: now, created_at: now, updated_at: now });
  await put("enrichment_results", { tenant_id: t, id: uid(), request_id: lookup, contact_id: c, field: "name", value: `${tag} Ltd`, provider: "treg", treg_call_id: "x", fetched_at: now, expires_at: at(DAY) });
  await put("wallet_reservations", { tenant_id: t, id: uid(), amount: 25, status: "held", created_at: now, job_kind: "enrichment", job_id: lookup });
  await env.exec("UPDATE wallets SET reserved=reserved+25 WHERE tenant_id=$1", [t]);
  for (const [type, id] of [["contact", c], ["deal", deal], ["booking", byPhone], ["intake_item", linked]] as const)
    await put("source_records", { tenant_id: t, id: uid(), subject_type: type, subject_id: id, source: "typed", source_ref: `${tag} told us`, observed_at: now, recorded_by: me, recorded_at: now, updated_at: now });
  return { t, c, tag, email, older, phone, words: [tag, phone], deal, linked: linked!, waiting: waiting!, rejected: rejected!, website: website!, byPhone: byPhone!, voicemail: voicemail!, mail: [mail!, mail2!, dup!],
    prospect: prospect!, campaign: campaign!, activation: activation!, proposed, open: open.id as string, queued: queued.id as string, gone: gone.id as string, sent: sent.id, unsent: unsent.id, hooks };
}
type Person = Awaited<ReturnType<typeof person>>;
const erase = (p: Person, ms = 0, known?: { emails: readonly string[]; phones: readonly string[] }) =>
  env.service((tx) => eraseCustomer(tx, { tenantId: p.t, contactId: p.c, ...(known ? { known } : {}) }, at(ms)));
const log = async (t: string) => (await s(t).listActions({ limit: 100 })).items as ActionLogEntry[];
const row = (table: string, id: string) => env.one(`SELECT * FROM ${table} WHERE id=$1`, [id]);

describe("the whole database (DR-18)", () => {
  it("has a class for every table", () => { expect(Object.keys(CUSTOMER_FATE).sort()).toEqual(tables); });

  it("holds the customer only where DR-10 says, and everybody else as before", async () => {
    const p = await person(), other = await person(), theirs = await person(env.b), before = await holding(p.words);
    // The search is worth something: the customer is in every table whose class says that one can be.
    expect(before).toEqual(tables.filter((t) => !["none", "ids"].includes(CUSTOMER_FATE[t]!) && t !== "suppressions"));
    const [mine, notMine, neighbour] = [await log(p.t), await holding(other.words), await holding(theirs.words)];
    const snapshot = (q: Person) => Promise.all(notMine.map((t) => env.database.pool.query(`SELECT to_jsonb(x) AS r FROM ${t} x WHERE row_to_json(x)::text ~* $1 ORDER BY 1`,
      [q.words.map((w) => w.replace(/[.+]/g, "\\$&")).join("|")]).then((r) => r.rows)));
    const [others, away] = [await snapshot(other), await snapshot(theirs)];

    const { counts, addresses } = await erase(p);
    expect(await holding(p.words)).toEqual(["suppressions", "voice_textback_consents"]);
    expect([await holding(other.words), await snapshot(other), await holding(theirs.words), await snapshot(theirs)]).toEqual([notMine, others, neighbour, away]);
    expect(addresses).toEqual({ emails: expect.arrayContaining([p.email, p.older]), phones: [p.phone] });
    expect(counts).toMatchObject({ contact: 1, deals: 1, bookings: 1, requests: 3, replies: 3, emails: 3, calls: 2, voicemails: 1, transcripts: 1, outreach: 2, messages: 2, webhooks: 2 });

    // The same log, in the same words. The approval of the message that had not left yet has ended, and nothing else has moved.
    const after = await log(p.t);
    expect(after.map(({ approval: _a, ...e }) => e)).toEqual(mine.map(({ approval: _a, ...e }) => e));
    expect(after.flatMap((e, i) => e.approval?.status === mine[i]!.approval?.status ? [] : [[mine[i]!.approval?.status, e.approval?.status]]))
      .toEqual([["approved", "revoked"]]);
    // A second pass over the same customer changes nothing.
    const again = await erase(p, 15 * 60_000, addresses);
    expect(Object.entries(again.counts).filter(([, n]) => n > 0)).toEqual([]);
  });
});

describe("what is left of each row (DR-8)", () => {
  it("keeps the business's calendar, totals and history, without the customer", async () => {
    const p = await person(), actor = erasureActorId(p.t), nobody = (id: string) => `${id}@erased.invalid`;
    await erase(p);
    expect(await row("crm_contacts", p.c)).toMatchObject({ display_name: "Deleted customer", normalized_email: nobody(p.c), e164_phone: null, erased_at: at(0) });
    expect(await row("crm_deals", p.deal)).toMatchObject({ title: "[erased]", contact_id: p.c });
    expect([await row("bookings", p.website), await row("bookings", p.byPhone)]).toMatchObject([{ status: "confirmed", starts_at: at(48 * HOUR) }, { status: "cancelled", cancel_reason: "[erased]" }]);
    expect([await row("intake_items", p.linked), await row("intake_items", p.waiting), await row("intake_items", p.rejected)]).toMatchObject([
      { status: "new_contact", submitted_name: "Deleted customer", submitted_email: nobody(p.linked), submitted_phone: null, notes: null },
      { status: "linked", contact_id: p.c, reviewed_by: actor }, { status: "rejected", contact_id: null, submitted_email: nobody(p.rejected) }]);
    expect([await row("inbox_replies", p.open), await row("inbox_replies", p.queued), await row("inbox_replies", p.gone)]).toMatchObject([
      { status: "discarded", discarded_by: actor, body: "[erased]", subject: "[erased]" }, { status: "failed" }, { status: "discarded", discarded_by: owners[p.t] }]);
    expect([await row("message_deliveries", p.sent), await row("message_deliveries", p.unsent)]).toMatchObject([
      { status: "sent", body: "[erased]", recipient_address: null, last_error: null, request: { text: "[erased]" } }, { status: "pending", bound_address: null }]);
    expect([await row("webhook_deliveries", p.hooks[0]!), await row("webhook_deliveries", p.hooks[1]!)]).toMatchObject([{ status: "dead", final_reason: "customer_erased", body: {} }, { status: "delivered", body: {} }]);
    expect(await row("outreach_prospects", p.prospect)).toMatchObject({ status: "stopped", email: nobody(p.prospect), first_name: "[erased]", next_step: null });
    expect(await row("voicemails", p.voicemail)).toMatchObject({ caller_e164: null, audio_expires_at: at(0) });
    expect(await env.rows("SELECT status, revoked_by, summary, payload FROM approvals WHERE tenant_id=$1 AND target_id=$2 ORDER BY action_type", [p.t, p.open]))
      .toEqual([{ why: "[erased]" }, { replyId: p.open, destination: "[erased]" }].map((payload) => ({ status: "revoked", revoked_by: actor, summary: "[erased]", payload })));
    expect(await row("approvals", p.proposed)).toMatchObject({ status: "revoked", summary: "[erased]", payload: { contactId: p.c, title: "[erased]" } });
    // The campaign's own approval is the business's: the other prospects still get their emails.
    expect(await row("approvals", p.activation)).toMatchObject({ status: "approved", summary: "Start" });
    expect(await env.rows("SELECT status FROM wallet_reservations WHERE tenant_id=$1 AND job_kind='enrichment' ORDER BY status", [p.t])).toContainEqual({ status: "released" });
    expect(await env.cnt("outbox", "tenant_id=$1 AND processed_at IS NULL AND payload->>'contactId'=$2", [p.t, p.c])).toBe(0);
  });

  it("puts a stored no and every address that got marketing on the do-not-contact list (DR-10)", async () => {
    const p = await person(); await erase(p);
    expect(await env.rows("SELECT channel::text, address, reason, source FROM suppressions WHERE tenant_id=$1 AND address=ANY($2) ORDER BY address", [p.t, [p.email, p.older, p.phone]]))
      .toEqual([[p.phone, "sms"], [p.older, "email"], [p.email, "email"]].map(([address, channel]) => ({ channel, address, reason: "manual", source: "customer_erasure" }))
        .sort((a, b) => (a.address! < b.address! ? -1 : 1)));
  });
});

describe("whose rows they are (DR-7)", () => {
  /** A request of their own, one call and one email from each address, all linked to nobody. */
  async function loose(email: string, phone: string, linkedTo: string | null = null) {
    const [request, sid, mail, page] = [uid(), `CA${uid().replace(/-/g, "")}`, uid(), uid()], t = env.a;
    await put("booking_pages", { tenant_id: t, id: page, title: "Page", created_at: at(0) });
    await put("intake_items", { tenant_id: t, id: request, page_id: page, submitted_name: "Visitor", submitted_email: email, submitted_phone: phone, status: "possible_match", created_at: at(0) });
    await put("voice_calls", { tenant_id: t, call_sid: sid, from_e164: phone, to_e164: "+15550199999", incoming_twiml: "<Response/>", created_at: at(0) });
    const [address] = await env.rows<{ id: string }>("SELECT id FROM inbound_email_addresses WHERE tenant_id=$1", [t]);
    await put("inbound_emails", { tenant_id: t, id: mail, address_id: address!.id, provider: "resend", provider_email_id: `em_${uid()}`, from_address: email, sender_key: uid(), body_text: "Hello", body_state: "full",
      status: "ready", kind: "message", match: "none", received_at: at(0), created_at: at(0), settled_at: at(0),
      ...(linkedTo ? { review: "linked", contact_id: linkedTo, linked_by: owners[t], linked_at: at(0) } : { review: "unmatched" }) });
    return { request: async () => (await row("intake_items", request))["submitted_name"], caller: async () => (await env.one("SELECT from_e164 FROM voice_calls WHERE call_sid=$1", [sid]))["from_e164"],
      mail: () => env.cnt("inbound_emails", "id=$1", [mail]), sid };
  }
  const customer = async (email: string | null, phone: string | null, displayName = "Somebody") => (await s().upsertContact({ displayName, email, phone }, uid())).result.contact.id as string;
  const gone = (contactId: string) => env.service((tx) => eraseCustomer(tx, { tenantId: env.a, contactId }, at(0)));

  it("finds what an older address of theirs left behind, and leaves an address that is somebody else's too", async () => {
    await person();
    const me = await customer("now@example.test", "+15550120001"), friend = await customer("friend@example.test", "+15550120002");
    const before = await loose("before@example.test", "+15550120001"), theirs = await loose("friend@example.test", "+15550120002"), team = await loose("sales-1@halden.example", "+15550120003");
    // Requests they once sent with the old address, with the friend's, and with the business's own.
    for (const [email, phone] of [["before@example.test", null], ["friend@example.test", "+15550120002"], ["sales-1@halden.example", null]] as const)
      await env.exec(`INSERT INTO intake_items (tenant_id,id,page_id,submitted_name,submitted_email,submitted_phone,status,contact_id,created_at)
        SELECT tenant_id,$2,id,'Me',$3,$4,'new_contact',$5,$6 FROM booking_pages WHERE tenant_id=$1 LIMIT 1`, [env.a, uid(), email, phone, me, at(-DAY)]);
    const { addresses } = await gone(me);
    expect(addresses).toEqual({ emails: ["now@example.test", "before@example.test"], phones: ["+15550120001"] });
    expect([await before.request(), await before.caller(), await before.mail()]).toEqual(["Deleted customer", null, 0]);
    for (const x of [theirs, team]) expect([await x.request(), await x.mail()]).toEqual(["Visitor", 1]);
    expect(await theirs.caller()).toBe("+15550120002");
    expect(await row("crm_contacts", friend)).toMatchObject({ normalized_email: "friend@example.test", erased_at: null });
  });

  it("leaves a row that somebody linked to another customer, and a request with only the phone number in common", async () => {
    const me = await customer("mine@example.test", "+15550120011"), wife = await customer("wife@example.test", null);
    const linked = await loose("mine@example.test", "+15550120011", wife), shared = await loose("wife2@example.test", "+15550120011");
    await put("voicemails", { tenant_id: env.a, id: uid(), call_sid: linked.sid, caller_e164: "+15550120011", contact_id: wife, recording_sid: `RE${uid().replace(/-/g, "")}`,
      duration_seconds: 5, recorded_at: at(0), audio_expires_at: at(DAY) });
    await gone(me);
    expect([await linked.mail(), await linked.caller(), await linked.request()]).toEqual([1, "+15550120011", "Deleted customer"]);
    expect([await shared.request(), await shared.caller(), await shared.mail()]).toEqual(["Visitor", null, 1]);
  });
});

describe("what the app shows afterwards (DR-8)", () => {
  it("leaves the customer out of contacts, search and the Inbox, and keeps the deal and the booking", async () => {
    const p = await person(), other = await person(), me = s(), waiting = async () => (await me.homeBriefing({ zone: "UTC" })).lines.find((l) => l.kind === "threads")?.count ?? 0;
    const inbox = async () => (await me.listThreads({ limit: 100 })).items.map((i) => i.id), before = [await waiting(), await inbox()] as const;
    expect(before[1]).toEqual(expect.arrayContaining([`c_${p.c}`, `v_${p.waiting}`, `v_${p.rejected}`]));
    await erase(p);
    const found = async (q: object) => (await me.listContacts({ limit: 100, ...q })).items.map((c) => [c.id, c.displayName]);
    expect((await found({})).map(([id]) => id)).toEqual(expect.arrayContaining([other.c]));
    for (const q of [{}, { search: "Deleted" }, { search: "erased" }, { sort: "name" }]) expect((await found(q)).map(([id]) => id)).not.toContain(p.c);
    // A deal asks for names by ID, so there the row still answers.
    expect(await found({ ids: p.c })).toEqual([[p.c, "Deleted customer"]]);
    await expectErr(me.getContact(p.c), "NotFound");
    expect((await inbox()).filter((id) => [p.c, p.waiting].some((x) => id.endsWith(x)))).toEqual([]);
    expect((await inbox())).toContain(`c_${other.c}`);
    await expectErr(me.getThread(`c_${p.c}`), "NotFound");
    // The request that waited for a review, and the email that nobody had linked. The customer's own thread was answered.
    expect(before[0] - await waiting()).toBe(2);
    expect((await me.listDeals({ limit: 100 })).items.find((d) => d.id === p.deal)).toMatchObject({ title: "[erased]", contactId: p.c });
    expect(JSON.stringify(await me.getBooking(p.website))).toContain("Deleted customer");
  });

  it("answers every action on the customer as for one that never was, and lets the same person come back as a new one", async () => {
    const p = await person(), other = await person(), me = s(), [pipeline, stage] = await env.one<{ pipeline_id: string; stage_id: string }>(
      "SELECT pipeline_id, stage_id FROM crm_deals WHERE id=$1", [p.deal]).then((d) => [d.pipeline_id, d.stage_id]);
    await erase(p);
    const e = createErasureSession(env.deps(), { tenantId: env.a, actorId: owners[env.a]! });
    await expectErr(me.draftReply({ contactId: p.c, subject: "Hi", body: "Hi" }, uid()), "TenantDenied");
    await expectErr(me.createDeal({ contactId: p.c, pipelineId: pipeline!, stageId: stage!, title: "Again" }, uid()), "TenantDenied");
    await expectErr(me.linkIntakeItem(other.waiting, { contactId: p.c }, uid()), "TenantDenied");
    await expectErr(me.linkBookingContact(other.byPhone, { contactId: p.c, expectedRevision: 1 }, uid()), "NotFound");
    await expectErr(me.observeSource({ subject: { type: "contact", id: p.c }, source: "typed" }, uid()), "TenantDenied");
    await expectErr(e.requestCustomer(p.c, uid()), "NotFound"); await expectErr(e.customerState(p.c), "NotFound");
    const { contact, created } = (await me.upsertContact({ displayName: "Back again", email: p.email, phone: p.phone }, uid())).result;
    expect([created, contact.id === p.c]).toEqual([true, false]);
  });
});

describe("work that is under way (DR-8, DR-11)", () => {
  const worker = (provider: ReturnType<typeof createFakeProvider>) => makeDeliveryWorker({ ...env, clock: env.clk.clock } as never, provider, { settle: true });

  it("ends a message that is waiting to leave, sends nothing, and gives the held money back", async () => {
    const provider = createFakeProvider({ clock: env.clk.clock }), w = worker(provider), me = s();
    const { id: c } = (await me.upsertContact({ displayName: "Quill", email: "quill@example.test" }, uid())).result.contact;
    while ((await env.cnt("message_deliveries", "status='pending' AND next_attempt_at<=$1", [at(0)])) + (await env.cnt("outbox", "event_type='message.send_requested' AND processed_at IS NULL")) > 0)
      await w.runOnce(); // What the tests above left.
    const reply = async (body: string) => { const r = (await me.draftReply({ contactId: c, subject: "Hi", body }, uid())).result; await me.approveReply(r.id, {}, uid()); return r.id as string; };
    const taken = await reply("Quill, one"); provider.queue("fail"); await w.runOnce();
    const unknown = await reply("Quill, maybe"); provider.queue("timeout"); await w.runOnce();
    const waits = await reply("Quill, two"), money = () => env.cnt("wallet_reservations", "status='held' AND delivery_id IN (SELECT id FROM message_deliveries WHERE message_id=$1)", [unknown]);
    const deliveries = () => env.rows("SELECT status, body FROM message_deliveries WHERE contact_id=$1 ORDER BY created_at, status", [c]);
    expect([(await deliveries()).map((d) => d["status"]).sort(), await money()]).toEqual([["pending", "uncertain"], 1]);
    await env.service((tx) => eraseCustomer(tx, { tenantId: env.a, contactId: c }, at(0)));
    const calls = provider.calls.length;
    try { env.clk.now = START + HOUR; for (let i = 0; i < 3; i += 1) await w.runOnce(); } finally { env.clk.now = START; }
    expect([provider.calls.length, await money()]).toEqual([calls, 0]);
    expect(await env.rows("SELECT id, status FROM inbox_replies WHERE contact_id=$1 ORDER BY created_at, id", [c])).toEqual(expect.arrayContaining([taken, unknown, waits].map((id) => ({ id, status: "failed" }))));
    expect(await deliveries()).toEqual([{ status: "blocked", body: "[erased]" }, { status: "blocked", body: "[erased]" }]);
    expect(await env.cnt("message_deliveries", "message_id=$1", [waits])).toBe(0);
    expect(await holding(["quill"])).toEqual([]);
  });

  it("waits for an approval that is being saved, and the second pass finds what was saved during the first", async () => {
    const me = s(), { id: c } = (await me.upsertContact({ displayName: "Ravel", email: "ravel@example.test" }, uid())).result.contact;
    const draft = (await me.draftReply({ contactId: c, subject: "Hi", body: "Ravel, one" }, uid())).result.id as string;
    const deciding = await holdWork(env.service, (tx) => tx.query("SELECT 1 FROM approvals WHERE target_id=$1 FOR UPDATE", [draft]));
    const first = env.service((tx) => eraseCustomer(tx, { tenantId: env.a, contactId: c }, at(0)));
    try { await waitForLock(env.database.pool, deciding.pid); } finally { deciding.release(); await deciding.done; }
    const { addresses } = await first;
    // A call and a reply that were being written meanwhile commit now, with the number and the words.
    await put("inbox_replies", { tenant_id: env.a, id: uid(), contact_id: c, channel: "email", subject: "Late", body: "Ravel, late", drafted_by: owners[env.a], created_at: at(1) });
    const [address] = await env.rows<{ id: string }>("SELECT id FROM inbound_email_addresses WHERE tenant_id=$1", [env.a]);
    await put("inbound_emails", { tenant_id: env.a, id: uid(), address_id: address!.id, provider: "resend", provider_email_id: `em_${uid()}`, from_address: "ravel@example.test", sender_key: uid(),
      status: "ready", kind: "message", review: "unmatched", match: "none", received_at: at(1), created_at: at(1), settled_at: at(1) });
    expect(await holding(["ravel"])).toEqual(["inbound_emails", "inbox_replies"]);
    const { counts } = await env.service((tx) => eraseCustomer(tx, { tenantId: env.a, contactId: c, known: addresses }, at(1)));
    expect(Object.entries(counts).filter(([, n]) => n > 0)).toEqual([["replies", 1], ["emails", 1]]);
    expect(await holding(["ravel"])).toEqual([]);
  });
});

describe("what stays of a working copy (DR-3)", () => {
  it("keeps IDs, instants, numbers and fixed words, and nothing else, in any shape", () => {
    const id = uid(), when = "2026-12-24T09:00:00.000Z";
    expect(blankText({ id, when, day: "2026-12-24", n: 7, yes: true, none: null, status: "queued", note: "queued", list: [id, "Mira", { type: "Mira Halden", kind: "reply" }],
      "mira@example.test": 1, [id]: "x", nested: { deep: { phone: "+15550100001" } } })).toEqual({ id, when, day: "2026-12-24", n: 7, yes: true, none: null, status: "queued",
      note: "[erased]", list: [id, "[erased]", { type: "[erased]", kind: "reply" }], "[erased]9": 1, [id]: "[erased]", nested: { deep: { phone: "[erased]" } } });
    expect(["Mira", 3, null, [["Mira"]]].map((v) => blankText(v))).toEqual(["[erased]", 3, null, [["[erased]"]]]);
  });
});
