// data-retention.md DR-3, DR-4, DR-7, DR-8, DR-10: erases one customer from one business. Runs as the service role, in one transaction.
import { MESSAGE_SEND_REQUESTED, ORDER_REPLY_DRAFT_ACTION, type JsonValue } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { keepReceipt } from "../actions/receipt.js";
import { asObj, qAll, qFirst } from "../common.js";
import { serviceActor } from "../edge/dispatch-util.js";
import { heldReservationForJob, releaseReservation } from "../wallet/index.js";
import { DELETED_CUSTOMER, ERASED, blankText, isErasedAddress, rewriteRows } from "./blank.js";

export const erasureActorId = serviceActor("erasure");
/** What the customer's own rows call them, kept on the request between the two passes (DR-11). */
export interface CustomerAddresses { readonly emails: readonly string[]; readonly phones: readonly string[] }
export type ErasureCounts = Record<string, number>;
/** An address that no message can go to, in the shape that every address column asks for (DR-8). */
const nobody = (column = "id") => `${column}::text || '@erased.invalid'`;
const UUIDS = "([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|CA[0-9a-f]{32})";
/** Records about the business itself: an owner who tests with their own address keeps them (DR-7). */
const OWN_RECORDS = ["tenant", "member", "site", "media_asset", "media_variant", "connection", "automation_token", "webhook_endpoint", "wallet_topup",
  "plan_checkout", "business_profile", "alert_device", "home_briefing", "document_intake_job", "message_template", "message_template_revision",
  "browser_target", "browser_run", "browser_credential"];

const uniq = (list: readonly (string | null | undefined)[]) => [...new Set(list.filter((v): v is string => !!v))];
const real = (list: readonly string[]) => list.filter((e) => !isErasedAddress(e));
const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");

/** DR-7 (1, 2): the customer's addresses, today's and those in the rows that point at them, without any that is somebody else's as well. */
async function addressesOf(tx: Transaction, t: string, c: string, known: CustomerAddresses): Promise<CustomerAddresses> {
  const own = await qFirst<{ email: string | null; phone: string | null }>(tx,
    "SELECT normalized_email AS email, e164_phone AS phone FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [t, c]);
  const older = await qAll<{ email: string | null; phone: string | null }>(tx,
    `SELECT submitted_email AS email, submitted_phone AS phone FROM intake_items WHERE tenant_id=$1 AND contact_id=$2
      UNION SELECT CASE WHEN channel='email' THEN a END, CASE WHEN channel='sms' THEN a END
        FROM message_deliveries CROSS JOIN LATERAL (VALUES (recipient_address),(bound_address)) x(a) WHERE tenant_id=$1 AND contact_id=$2
      UNION SELECT lower(from_address), NULL FROM inbound_emails WHERE tenant_id=$1 AND contact_id=$2
      UNION SELECT NULL, caller_e164 FROM voicemails WHERE tenant_id=$1 AND contact_id=$2
      UNION SELECT NULL, caller_e164 FROM voice_textback_consents WHERE tenant_id=$1 AND contact_id=$2`, [t, c]);
  // By the second pass, one of theirs can be a new customer's: the same person, back again (DR-11).
  const emails = uniq([...known.emails, ...older.map((r) => r.email)]), phones = uniq([...known.phones, ...older.map((r) => r.phone)]);
  const others = new Set((await qAll<{ a: string }>(tx,
    `SELECT a FROM unnest($3::text[]) a WHERE EXISTS (SELECT 1 FROM crm_contacts o WHERE o.tenant_id=$1 AND o.id<>$2 AND (o.normalized_email=a OR o.e164_phone=a))
       OR EXISTS (SELECT 1 FROM tenant_members m WHERE m.tenant_id=$1 AND lower(m.email)=a)
       OR EXISTS (SELECT 1 FROM outreach_mailboxes b WHERE b.tenant_id=$1 AND lower(b.email)=a)
       OR EXISTS (SELECT 1 FROM sms_numbers s WHERE s.tenant_id=$1 AND s.phone_number=a) OR EXISTS (SELECT 1 FROM voice_numbers v WHERE v.tenant_id=$1 AND a IN (v.phone_number,v.forward_to_e164))
       OR EXISTS (SELECT 1 FROM business_profiles p WHERE p.tenant_id=$1 AND p.phone_e164=a)`,
    [t, c, [...emails, ...phones]])).map((r) => r.a));
  const mine = (today: string | null | undefined, list: readonly string[]) => real(uniq([today, ...list.filter((a) => !others.has(a))]));
  return { emails: mine(own?.email, emails), phones: mine(own?.phone, phones) };
}

/** One pass over one customer. A second pass finds only what was committed during the first, so its counts add up with the first's. */
export async function eraseCustomer(
  tx: Transaction, { tenantId: t, contactId: c, known = { emails: [], phones: [] } }: { readonly tenantId: string; readonly contactId: string; readonly known?: CustomerAddresses },
  now: Date,
): Promise<{ counts: ErasureCounts; addresses: CustomerAddresses }> {
  const actor = erasureActorId(t), addresses = await addressesOf(tx, t, c, known), { emails, phones } = addresses;
  const ids = async (sql: string, ...params: unknown[]) => (await qAll<{ id: string }>(tx, sql, [t, ...params])).map((r) => r.id);
  const counts: ErasureCounts = {};
  const run = async (name: string, sql: string, ...params: unknown[]) => {
    counts[name] = (counts[name] ?? 0) + ((await tx.query(sql, [t, ...params])).rowCount ?? 0);
  };

  // DR-7 (1, 3): the rows that point at the customer, and those with an address of theirs that point at nobody.
  const requests = await ids(`SELECT id FROM intake_items WHERE tenant_id=$1
    AND (contact_id=$2 OR (status IN ('possible_match','rejected') AND submitted_email=ANY($3)))`, c, emails);
  const bookings = await ids(`SELECT b.id FROM bookings b WHERE b.tenant_id=$1 AND (b.intake_item_id=ANY($3)
    OR EXISTS (SELECT 1 FROM booking_contacts l WHERE l.tenant_id=b.tenant_id AND l.booking_id=b.id AND l.contact_id=$2))`, c, requests);
  const deals = await ids("SELECT id FROM crm_deals WHERE tenant_id=$1 AND contact_id=$2", c);
  const replies = await ids("SELECT id FROM inbox_replies WHERE tenant_id=$1 AND contact_id=$2", c);
  const voicemails = await ids("SELECT id FROM voicemails WHERE tenant_id=$1 AND (contact_id=$2 OR (contact_id IS NULL AND caller_e164=ANY($3)))", c, phones);
  const calls = await ids(`SELECT v.call_sid AS id FROM voice_calls v WHERE v.tenant_id=$1 AND (v.from_e164=ANY($3)
      OR EXISTS (SELECT 1 FROM voicemails m WHERE m.tenant_id=v.tenant_id AND m.call_sid=v.call_sid AND m.id=ANY($4)))
    AND NOT EXISTS (SELECT 1 FROM voicemails m WHERE m.tenant_id=v.tenant_id AND m.call_sid=v.call_sid AND m.contact_id<>$2)
    AND NOT EXISTS (SELECT 1 FROM voice_textback_consents k WHERE k.tenant_id=v.tenant_id AND k.call_sid=v.call_sid AND k.contact_id<>$2)`, c, phones, voicemails);
  const jobs = await ids("SELECT id FROM transcription_jobs WHERE tenant_id=$1 AND source_kind='voicemail' AND source_id=ANY($2::uuid[])", voicemails);
  const received = await ids(`WITH RECURSIVE mine AS (
      SELECT id FROM inbound_emails WHERE tenant_id=$1 AND (contact_id=$2 OR (contact_id IS NULL AND lower(from_address)=ANY($3)))
      UNION SELECT e.id FROM inbound_emails e JOIN mine ON e.duplicate_of=mine.id WHERE e.tenant_id=$1) SELECT id FROM mine`, c, emails);
  const prospects = await ids("SELECT id FROM outreach_prospects WHERE tenant_id=$1 AND email=ANY($2)", emails);
  const lookups = await ids("SELECT id FROM enrichment_requests WHERE tenant_id=$1 AND contact_id=$2", c);
  const deliveries = await qAll<{ id: string; message_id: string }>(tx, "SELECT id, message_id FROM message_deliveries WHERE tenant_id=$1 AND contact_id=$2", [t, c]);
  const own = uniq([c, ...requests, ...bookings, ...deals, ...replies, ...voicemails, ...calls, ...jobs, ...received, ...prospects, ...lookups,
    ...deliveries.flatMap((d) => [d.id, d.message_id])]);

  // DR-7 (4). An ID is looked up as a whole word, an address wherever it stands, in any case.
  const words = [...emails, ...phones].map(escapeRe).join("|") || null;
  const names = (text: string, list: string) =>
    `(${text} ~* $3 OR EXISTS (SELECT 1 FROM regexp_matches(${text}, '${UUIDS}', 'g') m WHERE m[1]=ANY(${list}::text[])))`;

  // Lock order everywhere: approval, event, delivery, reply (connections.md C-34). A proposal that was committed while this waited is
  // not in the list it read, so it reads again until it has locked them all.
  let proposals: string[] = [];
  for (let before = -1; proposals.length !== before;) {
    before = proposals.length;
    proposals = await ids(`SELECT x.id FROM approvals x WHERE x.tenant_id=$1 AND x.target_type<>ALL($4) AND (x.target_id::text=ANY($2::text[])
      OR ${names("(x.payload::text || x.summary || coalesce(x.decision_note,'') || coalesce(x.revoke_note,''))", "$2")}) ORDER BY x.id FOR UPDATE`, own, words, OWN_RECORDS);
  }
  // An open proposal ends. One that has run keeps its standing, unless its message is still on the way: no approval, no further try.
  await tx.query(`UPDATE approvals a SET status='revoked', revoked_by=$3, revoked_at=$4 WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND (status='pending' OR (status='approved'
      AND (NOT EXISTS (SELECT 1 FROM actions x WHERE x.tenant_id=a.tenant_id AND x.approval_reference->>'id'=a.id::text)
        OR EXISTS (SELECT 1 FROM inbox_replies r WHERE r.tenant_id=a.tenant_id AND r.id=a.target_id AND r.status='approved')
        OR EXISTS (SELECT 1 FROM actions x JOIN message_deliveries d ON d.tenant_id=x.tenant_id AND d.action_id=x.id
          WHERE x.tenant_id=a.tenant_id AND x.approval_reference->>'id'=a.id::text AND d.status IN ('pending','leased','uncertain')))))`, [t, proposals, actor, now]);
  counts["approvals"] = (await rewriteRows<{ id: string; payload: unknown; decision_note: string | null; revoke_note: string | null }>(tx, "approvals",
    `x.id=ANY($2::uuid[]) AND x.summary<>'${ERASED}'`, [t, proposals],
    (r) => ({ payload: blankText(r.payload), summary: ERASED, decision_note: r.decision_note && ERASED, revoke_note: r.revoke_note && ERASED }))).length;
  const about = [...own, ...proposals];

  // DR-10: whoever said no, and every address that ever got marketing, goes on the list before what says so is gone.
  await tx.query(`INSERT INTO suppressions (tenant_id, channel, address, reason, source, created_at)
    SELECT DISTINCT $1::uuid, x.channel, x.address, 'manual', 'customer_erasure', $4::timestamptz FROM (
      SELECT k.channel, CASE k.channel WHEN 'email' THEN p.normalized_email WHEN 'sms' THEN p.e164_phone END AS address
        FROM crm_contact_consent k JOIN crm_contacts p ON p.tenant_id=k.tenant_id AND p.id=k.contact_id WHERE k.tenant_id=$1 AND k.contact_id=$2 AND k.status='denied'
      UNION SELECT channel, recipient_address FROM message_deliveries WHERE tenant_id=$1 AND contact_id=$2 AND purpose='marketing'
      UNION SELECT 'email', s.recipient_address FROM outreach_sends s WHERE s.tenant_id=$1 AND s.prospect_id=ANY($3::uuid[]) AND s.status IN ('sending','sent','uncertain')
    ) x WHERE x.address IS NOT NULL AND x.address NOT LIKE '%@erased.invalid' ON CONFLICT DO NOTHING`, [t, c, prospects, now]);

  // An event that no worker took in never will be: its message has no words any more.
  const events = await qAll<{ id: string; payload: unknown }>(tx,
    `SELECT o.id, o.payload FROM outbox o JOIN actions x ON x.tenant_id=o.tenant_id AND x.id=o.action_id
      WHERE o.tenant_id=$1 AND x.target->>'type'<>ALL($4) AND (x.target->>'id'=ANY($2::text[]) OR ${names("o.payload::text", "$2")}) ORDER BY o.id FOR UPDATE OF o`,
    [t, about, words, OWN_RECORDS]);
  const emptied = events.map((e) => ({ id: e.id, was: JSON.stringify(e.payload), payload: blankText(e.payload) })).filter((e) => JSON.stringify(e.payload) !== e.was);
  await run("events", `UPDATE outbox o SET payload=x.payload, processed_at=CASE WHEN o.event_type=$3 THEN coalesce(o.processed_at,$4) ELSE o.processed_at END
    FROM jsonb_to_recordset($2::jsonb) AS x(id uuid, payload jsonb) WHERE o.tenant_id=$1 AND o.id=x.id`, JSON.stringify(emptied), MESSAGE_SEND_REQUESTED, now);
  await run("webhooks", `UPDATE webhook_deliveries SET body='{}'::json, last_error=NULL, updated_at=$3, lease_token=NULL, lease_owner=NULL, lease_expires_at=NULL,
      final_reason=CASE WHEN status IN ('pending','leased') THEN 'customer_erased' ELSE final_reason END, status=CASE WHEN status IN ('pending','leased') THEN 'dead' ELSE status END
    WHERE tenant_id=$1 AND outbox_id=ANY($2::uuid[]) AND body::text<>'{}'`, events.map((e) => e.id), now);
  // The delivery worker ends one that is still on its way, and gives the money back: it finds no address and no approval.
  const taken = await ids(`UPDATE message_deliveries SET subject=NULL, body=$3, recipient_address=NULL, bound_address=NULL, last_error=NULL, updated_at=$4,
      request=CASE WHEN request IS NULL THEN NULL ELSE $5::json END WHERE tenant_id=$1 AND contact_id=$2 AND body<>$3 RETURNING message_id AS id`,
  c, ERASED, now, JSON.stringify({ subject: null, text: ERASED, headers: {} }));
  counts["messages"] = taken.length;
  const unsent = new Set(await ids("SELECT message_id AS id FROM message_deliveries WHERE tenant_id=$1 AND contact_id=$2 AND status IN ('pending','leased','uncertain')", c));
  // One that is still open, or that no delivery will settle any more, ends here: `[erased]` is never approved or sent.
  counts["replies"] = (await rewriteRows<{ id: string; status: string }>(tx, "inbox_replies", `x.contact_id=$2 AND x.body<>'${ERASED}'`, [t, c], (r) => ({
    subject: ERASED, body: ERASED, ...(r.status === "draft" ? { status: "discarded", discarded_by: actor, discarded_at: now }
      : r.status === "approved" && !unsent.has(r.id) ? { status: "failed", settled_at: now } : {}),
  }))).length;

  const copies = await qAll<{ id: string; type: string; key: string; payload: unknown; result: unknown }>(tx,
    `SELECT x.id, x.action_type AS type, x.idempotency_key AS key, x.payload, x.result FROM actions x WHERE x.tenant_id=$1 AND x.text_erased_at IS NULL
      AND x.target->>'type'<>ALL($4) AND (x.target->>'id'=ANY($2::text[]) OR ${names("(x.payload::text || x.result::text || x.idempotency_key)", "$2")}) ORDER BY x.id FOR UPDATE`,
    [t, about, words, OWN_RECORDS]);
  const named = words === null ? null : new RegExp(words, "i");
  await run("actions", `UPDATE actions a SET idempotency_key=x.key, payload=x.payload, result=x.result, text_erased_at=$3
    FROM jsonb_to_recordset($2::jsonb) AS x(id uuid, key text, payload jsonb, result jsonb) WHERE a.tenant_id=$1 AND a.id=x.id`, JSON.stringify(copies.map((a) => ({
    id: a.id, key: a.key.includes("@") || named?.test(a.key) ? `redacted:${a.id}` : a.key, payload: blankText(a.payload), result: emptiedResult(a),
  }))), now);

  for (const id of lookups) {
    const hold = await heldReservationForJob(tx, t, "enrichment", id);
    if (hold) await releaseReservation(tx, { tenantId: t, reservationId: hold.id, now });
  }
  await run("details", "DELETE FROM enrichment_requests WHERE tenant_id=$1 AND contact_id=$2", c);
  await run("details", "DELETE FROM enrichment_results WHERE tenant_id=$1 AND contact_id=$2", c);
  await run("details", "DELETE FROM source_records WHERE tenant_id=$1 AND subject_id::text=ANY($2::text[])", [c, ...requests, ...bookings, ...deals]);
  await run("details", "DELETE FROM crm_contact_profile WHERE tenant_id=$1 AND contact_id=$2", c);
  await run("details", "DELETE FROM crm_contact_consent WHERE tenant_id=$1 AND contact_id=$2", c);
  await run("deals", "UPDATE crm_deals SET title=$3, updated_at=$4 WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND title<>$3", deals, ERASED, now);
  await run("bookings", "UPDATE bookings SET cancel_reason=$3 WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND cancel_reason<>$3", bookings, ERASED);
  await run("requests", `UPDATE intake_items SET submitted_name=$3, submitted_email=${nobody()}, submitted_phone=NULL, notes=NULL,
      status=CASE status WHEN 'possible_match' THEN 'linked' ELSE status END, contact_id=CASE status WHEN 'possible_match' THEN $4 ELSE contact_id END,
      reviewed_by=CASE status WHEN 'possible_match' THEN $5 ELSE reviewed_by END, reviewed_at=CASE status WHEN 'possible_match' THEN $6 ELSE reviewed_at END
    WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND submitted_email<>${nobody()}`, requests, DELETED_CUSTOMER, c, actor, now);
  await run("emails", "DELETE FROM inbound_emails WHERE tenant_id=$1 AND id=ANY($2::uuid[])", received);
  await run("calls", "UPDATE voice_calls SET from_e164=NULL WHERE tenant_id=$1 AND call_sid=ANY($2::text[]) AND from_e164 IS NOT NULL", calls);
  await run("voicemails", "UPDATE voicemails SET caller_e164=NULL, audio_expires_at=least(audio_expires_at,$3) WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND (caller_e164 IS NOT NULL OR audio_expires_at>$3)", voicemails, now);
  await run("transcripts", "DELETE FROM transcripts WHERE tenant_id=$1 AND job_id=ANY($2::uuid[])", jobs);
  await run("outreach", `UPDATE outreach_sends SET recipient_address=${nobody()}, subject=$3, body=$3, updated_at=$4 WHERE tenant_id=$1 AND prospect_id=ANY($2::uuid[]) AND body<>$3`,
    prospects, ERASED, now);
  await run("outreach", `UPDATE outreach_prospects SET email=${nobody()}, first_name=$3, last_name=NULL, company=$3, industry=NULL, website=NULL, opener=NULL, updated_at=$4,
      next_step=CASE WHEN status IN ('pending','active') THEN NULL ELSE next_step END, next_due_on=CASE WHEN status IN ('pending','active') THEN NULL ELSE next_due_on END,
      stopped_at=CASE WHEN status IN ('pending','active') THEN $4 ELSE stopped_at END, status=CASE WHEN status IN ('pending','active') THEN 'stopped' ELSE status END
    WHERE tenant_id=$1 AND id=ANY($2::uuid[])`, prospects, ERASED, now);
  await run("contact", `UPDATE crm_contacts SET display_name=$3, normalized_email=${nobody()}, e164_phone=NULL, erased_at=$4, updated_at=$4
    WHERE tenant_id=$1 AND id=$2 AND erased_at IS NULL`, c, DELETED_CUSTOMER, now);
  return { counts, addresses };
}

/** DR-1, DR-3. An order reply's draft gives up its order as in C-34, so a later privacy request of the store does not look for it. */
function emptiedResult(a: { readonly type: string; readonly result: unknown }): JsonValue {
  const result = keepReceipt(a.result, blankText(a.result));
  return a.type === ORDER_REPLY_DRAFT_ACTION ? { ...asObj(result), connectionId: null, orderId: null } as JsonValue : result;
}
