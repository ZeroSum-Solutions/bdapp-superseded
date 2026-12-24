// data-retention.md DR-3, DR-4, DR-7, DR-8, DR-10: erases one customer from one business. Runs as the service role, in one transaction.
import { MESSAGE_SEND_REQUESTED, ORDER_REPLY_DRAFT_ACTION, type JsonValue } from "@zs/contracts";
import type { Transaction } from "@zs/db";
import { keepReceipt } from "../actions/receipt.js";
import { asObj, qAll, qFirst } from "../common.js";
import { serviceActor } from "../edge/dispatch-util.js";
import { lockContactEnrichment } from "../enrichment/rules.js";
import { heldReservationForJob, releaseReservation } from "../wallet/index.js";
import { DELETED_CUSTOMER, ERASED, blankText, isErasedAddress, rewriteRows } from "./blank.js";

export const erasureActorId = serviceActor("erasure");
/** What the first pass knows about the customer and the second needs: their addresses, and the IDs of their rows (DR-11). */
export interface CustomerTrace { readonly emails: readonly string[]; readonly phones: readonly string[]; readonly ids: readonly string[] }
export type ErasureCounts = Record<string, number>;
/** An address that no message can go to, in the shape that every address column asks for (DR-8). */
const nobody = (column = "id") => `${column}::text || '@erased.invalid'`;
const UUIDS = "([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|CA[0-9a-f]{32})";
/** An address inside a longer one is somebody else's: ann@ in joann@, or a number with one digit more. A line break in JSON ends in a letter. */
const EMAIL = (list: string) => `(?:(?<![a-z0-9._%+-])|(?<=\\\\[nrtbf]))(?:${list})(?![a-z0-9-]|\\.[a-z0-9])`, PHONE = (list: string) => `(?:${list})(?![0-9])`;
/** Records about the business itself: an owner who tests with their own address keeps them (DR-7). */
const OWN_RECORDS = ["tenant", "member", "site", "media_asset", "media_variant", "connection", "calendar_connection", "outreach_mailbox", "automation_token", "webhook_endpoint", "wallet_topup",
  "plan_checkout", "business_profile", "alert_device", "home_briefing", "document_intake_job", "message_template", "message_template_revision",
  "browser_target", "browser_run", "browser_credential"];

const uniq = (list: readonly (string | null | undefined)[]) => [...new Set(list.filter((v): v is string => !!v))];
const real = (list: readonly string[]) => list.filter((e) => !isErasedAddress(e));
const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&");

/**
 * DR-7 (1, 2): the customer's addresses, today's and those in the rows that point at them, without any that is somebody else's as well. By
 * the second pass, one of theirs can be a new customer's: the same person, back again (DR-11). `named` leaves out today's address too where
 * somebody shares it: a text that says only that can be about either.
 */
async function addressesOf(tx: Transaction, t: string, c: string, known: CustomerTrace) {
  const own = await qFirst<{ email: string | null; phone: string | null }>(tx,
    "SELECT normalized_email AS email, e164_phone AS phone FROM crm_contacts WHERE tenant_id=$1 AND id=$2", [t, c]);
  const older = await qAll<{ email: string | null; phone: string | null }>(tx,
    `SELECT submitted_email AS email, submitted_phone AS phone FROM intake_items WHERE tenant_id=$1 AND contact_id=$2
      UNION SELECT CASE WHEN channel='email' THEN a END, CASE WHEN channel='sms' THEN a END
        FROM message_deliveries CROSS JOIN LATERAL (VALUES (recipient_address),(bound_address)) x(a) WHERE tenant_id=$1 AND contact_id=$2
      UNION SELECT lower(from_address), NULL FROM inbound_emails WHERE tenant_id=$1 AND contact_id=$2
      UNION SELECT NULL, caller_e164 FROM voicemails WHERE tenant_id=$1 AND contact_id=$2
      UNION SELECT NULL, caller_e164 FROM voice_textback_consents WHERE tenant_id=$1 AND contact_id=$2`, [t, c]);
  const emails = real(uniq([own?.email, ...known.emails, ...older.map((r) => r.email)])), phones = uniq([own?.phone, ...known.phones, ...older.map((r) => r.phone)]);
  const others = new Set((await qAll<{ a: string }>(tx,
    `SELECT a FROM unnest($3::text[]) a WHERE EXISTS (SELECT 1 FROM crm_contacts o WHERE o.tenant_id=$1 AND o.id<>$2 AND (o.normalized_email=a OR o.e164_phone=a))
       OR EXISTS (SELECT 1 FROM tenant_members m WHERE m.tenant_id=$1 AND lower(m.email)=a)
       OR EXISTS (SELECT 1 FROM outreach_mailboxes b WHERE b.tenant_id=$1 AND lower(b.email)=a)
       OR EXISTS (SELECT 1 FROM sms_numbers s WHERE s.tenant_id=$1 AND s.phone_number=a) OR EXISTS (SELECT 1 FROM voice_numbers v WHERE v.tenant_id=$1 AND a IN (v.phone_number,v.forward_to_e164))
       OR EXISTS (SELECT 1 FROM business_profiles p WHERE p.tenant_id=$1 AND p.phone_e164=a)`,
    [t, c, [...emails, ...phones]])).map((r) => r.a)), alone = (a: string) => !others.has(a);
  return {
    emails: emails.filter((a) => a === own?.email || alone(a)), phones: phones.filter((a) => a === own?.phone || alone(a)),
    named: { emails: emails.filter(alone), phones: phones.filter(alone) },
  };
}

/**
 * One pass over one customer. A second pass finds only what was committed during the first, so its counts add up with the first's.
 * `waiting` says that a message to somebody else names the customer and is still on its way, so its approval or event stays for now (DR-8).
 */
export async function eraseCustomer(
  tx: Transaction, { tenantId: t, contactId: c, known = { emails: [], phones: [], ids: [] } }: { readonly tenantId: string; readonly contactId: string; readonly known?: CustomerTrace },
  now: Date,
): Promise<{ counts: ErasureCounts; trace: CustomerTrace; waiting: boolean }> {
  const actor = erasureActorId(t), { emails, phones, named } = await addressesOf(tx, t, c, known), before = known.ids;
  const ids = async (sql: string, ...params: unknown[]) => (await qAll<{ id: string }>(tx, sql, [t, ...params])).map((r) => r.id);
  const counts: ErasureCounts = {};
  const run = async (name: string, sql: string, ...params: unknown[]) => {
    counts[name] = (counts[name] ?? 0) + ((await tx.query(sql, [t, ...params])).rowCount ?? 0);
  };

  // DR-7 (1, 3): the rows that point at the customer, and those with an address of theirs that point at nobody. The second pass knows the
  // latter by ID, because the first took the address out of them.
  const requests = await ids(`SELECT id FROM intake_items WHERE tenant_id=$1
    AND (contact_id=$2 OR id::text=ANY($4) OR (status IN ('possible_match','rejected') AND submitted_email=ANY($3)))`, c, emails, before);
  const bookings = await ids(`SELECT b.id FROM bookings b WHERE b.tenant_id=$1 AND (b.intake_item_id=ANY($3)
    OR EXISTS (SELECT 1 FROM booking_contacts l WHERE l.tenant_id=b.tenant_id AND l.booking_id=b.id AND l.contact_id=$2))`, c, requests);
  const deals = await ids("SELECT id FROM crm_deals WHERE tenant_id=$1 AND contact_id=$2", c);
  const replies = await ids("SELECT id FROM inbox_replies WHERE tenant_id=$1 AND contact_id=$2", c);
  // A voicemail that was being left during the first pass has neither a contact nor a number, only its call.
  const voicemails = await ids("SELECT id FROM voicemails WHERE tenant_id=$1 AND (contact_id=$2 OR id::text=ANY($4) OR (contact_id IS NULL AND (caller_e164=ANY($3) OR call_sid=ANY($4))))", c, phones, before);
  const calls = await ids(`SELECT v.call_sid AS id FROM voice_calls v WHERE v.tenant_id=$1 AND (v.from_e164=ANY($3)
      OR EXISTS (SELECT 1 FROM voicemails m WHERE m.tenant_id=v.tenant_id AND m.call_sid=v.call_sid AND m.id=ANY($4)))
    AND NOT EXISTS (SELECT 1 FROM voicemails m WHERE m.tenant_id=v.tenant_id AND m.call_sid=v.call_sid AND m.contact_id<>$2)
    AND NOT EXISTS (SELECT 1 FROM voice_textback_consents k WHERE k.tenant_id=v.tenant_id AND k.call_sid=v.call_sid AND k.contact_id<>$2)`, c, phones, voicemails);
  const jobs = await ids("SELECT id FROM transcription_jobs WHERE tenant_id=$1 AND source_kind='voicemail' AND source_id=ANY($2::uuid[])", voicemails);
  // A duplicate is the same message once more, so it goes with the first, wherever it is linked.
  const received = await ids(`WITH RECURSIVE mine AS (
      SELECT id FROM inbound_emails WHERE tenant_id=$1 AND (contact_id=$2 OR (contact_id IS NULL AND lower(from_address)=ANY($3)))
      UNION SELECT e.id FROM inbound_emails e JOIN mine ON e.duplicate_of=mine.id WHERE e.tenant_id=$1) SELECT id FROM mine`, c, emails);
  const prospects = await ids("SELECT id FROM outreach_prospects WHERE tenant_id=$1 AND (email=ANY($2) OR id::text=ANY($3))", emails, before);
  const lookups = await ids("SELECT id FROM enrichment_requests WHERE tenant_id=$1 AND contact_id=$2", c);
  const deliveries = await qAll<{ id: string; message_id: string }>(tx, "SELECT id, message_id FROM message_deliveries WHERE tenant_id=$1 AND contact_id=$2", [t, c]);
  const own = uniq([c, ...before, ...requests, ...bookings, ...deals, ...replies, ...voicemails, ...calls, ...jobs, ...received, ...prospects, ...lookups,
    ...deliveries.flatMap((d) => [d.id, d.message_id])]);

  // DR-7 (4). An ID is looked up as a whole value, an address as a whole address, in any case. The plain search comes first: it is a
  // quick no for almost every row of a long history, and the careful one is slow. `= ANY` looks an ID up in a hash; `&&` would compare each
  // word of each row with each ID, which takes minutes for a customer with a long history.
  const [mails, tels] = [named.emails, named.phones].map((list) => list.map(escapeRe).join("|")), plain = [mails, tels].filter(Boolean).join("|") || null;
  const exact = [mails && EMAIL(mails), tels && PHONE(tels)].filter(Boolean).join("|") || null;
  const names = (text: string, list: string, from: number) => `((${text} ~* $${from} AND ${text} ~* $${from + 1}) OR EXISTS (SELECT 1 FROM unnest(string_to_array(${text},'"')) v WHERE v=ANY(${list}::text[])))`;

  // Lock order everywhere: approval, event, delivery, reply (connections.md C-34); then booking, request, call; then lookup, wallet;
  // then contact, deal, prospect. A proposal that was committed while this waited is not in the list it read, so it reads again until it has
  // locked them all. One for a message to somebody else that is on its way stays, or that message would not leave. One that an owner stopped
  // (delivery.md D-12) is not on its way, and nothing ends that by itself: its approval goes, so it does not leave after a release either.
  let found: { id: string; leaving: boolean }[] = [];
  for (let locked = -1; found.length !== locked;) {
    locked = found.length;
    found = await qAll(tx, `SELECT x.id, EXISTS (SELECT 1 FROM inbox_replies r WHERE r.tenant_id=x.tenant_id AND r.id=x.target_id AND r.status='approved' AND r.contact_id<>$6
        AND (EXISTS (SELECT 1 FROM message_deliveries d WHERE d.tenant_id=r.tenant_id AND d.message_id=r.id AND d.status IN ('pending','leased','uncertain')
            AND (d.outcome_unknown OR NOT EXISTS (SELECT 1 FROM agent_send_holds h WHERE h.tenant_id=d.tenant_id AND h.message_id=d.message_id AND h.decision IS NULL)))
          OR EXISTS (SELECT 1 FROM outbox o WHERE o.tenant_id=r.tenant_id AND o.event_type=$7 AND o.processed_at IS NULL AND o.payload->>'messageId'=r.id::text))) AS leaving
      FROM approvals x WHERE x.tenant_id=$1 AND x.target_type<>ALL($5) AND (x.target_id::text=ANY($2::text[])
        OR ${names("concat_ws(' ',x.payload::text,x.summary,x.decision_note,x.revoke_note)", "$2", 3)})
      ORDER BY x.id FOR UPDATE OF x`, [t, own, plain, exact, [...OWN_RECORDS, "outreach_campaign"], c, MESSAGE_SEND_REQUESTED]);
  }
  const proposals = found.filter((x) => !x.leaving).map((x) => x.id);
  // An open proposal ends. One that has run keeps its standing, unless its message is still on the way: no approval, no further try.
  await tx.query(`UPDATE approvals a SET status='revoked', revoked_by=$3, revoked_at=$4 WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND (status='pending' OR (status='approved'
      AND (NOT EXISTS (SELECT 1 FROM actions x WHERE x.tenant_id=a.tenant_id AND x.approval_reference->>'id'=a.id::text)
        OR EXISTS (SELECT 1 FROM inbox_replies r WHERE r.tenant_id=a.tenant_id AND r.id=a.target_id AND r.status='approved')
        OR EXISTS (SELECT 1 FROM actions x JOIN message_deliveries d ON d.tenant_id=x.tenant_id AND d.action_id=x.id
          WHERE x.tenant_id=a.tenant_id AND x.approval_reference->>'id'=a.id::text AND d.status IN ('pending','leased','uncertain')))))`, [t, proposals, actor, now]);
  counts["approvals"] = (await rewriteRows<{ id: string; payload: unknown; decision_note: string | null; revoke_note: string | null }>(tx, "approvals",
    `x.id=ANY($2::uuid[]) AND x.summary<>'${ERASED}'`, [t, proposals],
    (r) => ({ payload: blankText(r.payload, "payload"), summary: ERASED, decision_note: r.decision_note && ERASED, revoke_note: r.revoke_note && ERASED }))).length;
  const about = [...own, ...proposals];

  // DR-10: whoever said no, and every address that ever got marketing, goes on the list before what says so is gone.
  const suppress = (from: string, ...params: unknown[]) => tx.query(`INSERT INTO suppressions (tenant_id, channel, address, reason, source, created_at)
    SELECT DISTINCT $1::uuid, x.channel::crm_consent_channel, x.address, 'manual', 'customer_erasure', $2::timestamptz FROM (${from}) x(channel, address)
     WHERE x.address IS NOT NULL AND x.address NOT LIKE '%@erased.invalid' ON CONFLICT DO NOTHING`, [t, now, ...params]);
  await suppress("SELECT channel, recipient_address FROM message_deliveries WHERE tenant_id=$1 AND contact_id=$3 AND purpose='marketing'", c);

  // An event that no worker took in never will be: its message has no words any more. A message to somebody else still leaves (above).
  const read = await qAll<{ id: string; payload: unknown; leaving: boolean }>(tx,
    `SELECT o.id, o.payload, (o.event_type=$6 AND o.processed_at IS NULL AND o.payload->>'contactId'<>$7) IS TRUE AS leaving FROM outbox o JOIN actions x ON x.tenant_id=o.tenant_id AND x.id=o.action_id
      WHERE o.tenant_id=$1 AND x.target->>'type'<>ALL($5) AND (x.target->>'id'=ANY($2::text[]) OR ${names("o.payload::text", "$2", 3)}) ORDER BY o.id FOR UPDATE OF o`,
    [t, about, plain, exact, OWN_RECORDS, MESSAGE_SEND_REQUESTED, c]), events = read.filter((e) => !e.leaving);
  const emptied = events.map((e) => ({ id: e.id, was: JSON.stringify(e.payload), payload: blankText(e.payload) })).filter((e) => JSON.stringify(e.payload) !== e.was);
  await run("events", `UPDATE outbox o SET payload=x.payload, processed_at=CASE WHEN o.event_type=$3 THEN coalesce(o.processed_at,$4) ELSE o.processed_at END
    FROM jsonb_to_recordset($2::jsonb) AS x(id uuid, payload jsonb) WHERE o.tenant_id=$1 AND o.id=x.id`, JSON.stringify(emptied), MESSAGE_SEND_REQUESTED, now);
  await run("webhooks", `UPDATE webhook_deliveries SET body='{}'::json, last_error=NULL, updated_at=$3, lease_token=NULL, lease_owner=NULL, lease_expires_at=NULL,
      final_reason=CASE WHEN status IN ('pending','leased') THEN 'customer_erased' ELSE final_reason END, status=CASE WHEN status IN ('pending','leased') THEN 'dead' ELSE status END
    WHERE tenant_id=$1 AND outbox_id=ANY($2::uuid[]) AND body::text<>'{}'`, events.map((e) => e.id), now);
  // The delivery worker ends one that is still on its way, and gives the money back: it finds no address and no approval.
  const taken = await ids(`UPDATE message_deliveries SET subject=NULL, body=$3, recipient_address=NULL, bound_address=NULL, last_error=NULL, updated_at=$4,
      request=CASE WHEN request IS NULL THEN NULL ELSE $5::json END WHERE tenant_id=$1 AND contact_id=$2
        AND (body<>$3 OR subject IS NOT NULL OR recipient_address IS NOT NULL OR bound_address IS NOT NULL OR last_error IS NOT NULL) RETURNING message_id AS id`,
  c, ERASED, now, JSON.stringify({ subject: null, text: ERASED, headers: {} }));
  counts["messages"] = taken.length;
  const unsent = new Set(await ids("SELECT message_id AS id FROM message_deliveries WHERE tenant_id=$1 AND contact_id=$2 AND status IN ('pending','leased','uncertain')", c));
  // One that is still open, or that no delivery will settle any more, ends here: `[erased]` is never approved or sent.
  counts["replies"] = (await rewriteRows<{ id: string; status: string }>(tx, "inbox_replies", `x.contact_id=$2 AND (x.body<>'${ERASED}' OR x.subject IS DISTINCT FROM '${ERASED}')`, [t, c], (r) => ({
    subject: ERASED, body: ERASED, ...(r.status === "draft" ? { status: "discarded", discarded_by: actor, discarded_at: now }
      : r.status === "approved" && !unsent.has(r.id) ? { status: "failed", settled_at: now } : {}),
  }))).length;

  // A key that somebody chose can hold an address between any marks, so a longer address that ends the same counts too (DR-7). The key goes,
  // and the copy only when that is about the customer. One that its age has emptied (DR-17) can still have such a key.
  const loose = plain && `(?<![a-z0-9])(?:${plain})(?![a-z0-9])`;
  const copies = await qAll<{ id: string; type: string; key: string; theirs: boolean; payload: unknown; result: unknown }>(tx, `WITH x AS MATERIALIZED (
      SELECT a.id, a.action_type AS type, a.idempotency_key AS key, a.text_erased_at IS NULL AND (a.target->>'id'=ANY($2::text[]) OR ${names("(a.payload::text || a.result::text)", "$2", 3)}
          OR EXISTS (SELECT 1 FROM regexp_matches(a.idempotency_key, '${UUIDS}', 'g') m WHERE m[1]=ANY($2::text[]))) AS theirs
        FROM actions a WHERE a.tenant_id=$1 AND a.target->>'type'<>ALL($5))
    SELECT x.id, x.type, x.key, coalesce(x.theirs,false) AS theirs, a.payload, a.result FROM x JOIN actions a ON a.tenant_id=$1 AND a.id=x.id
     WHERE x.theirs OR x.key ~* $6 ORDER BY x.id FOR UPDATE OF a`, [t, about, plain, exact, OWN_RECORDS, loose]);
  const inKey = loose === null ? null : new RegExp(loose, "i");
  await run("actions", `UPDATE actions a SET idempotency_key=x.key, payload=x.payload, result=x.result, text_erased_at=coalesce(a.text_erased_at, CASE WHEN x.theirs THEN $3::timestamptz END)
    FROM jsonb_to_recordset($2::jsonb) AS x(id uuid, key text, theirs boolean, payload jsonb, result jsonb) WHERE a.tenant_id=$1 AND a.id=x.id`, JSON.stringify(copies.map((a) => ({
    id: a.id, theirs: a.theirs, key: (a.theirs && a.key.includes("@")) || inKey?.test(a.key) ? `redacted:${a.id}` : a.key,
    ...(a.theirs ? { payload: blankText(a.payload), result: emptiedResult(a) } : { payload: a.payload, result: a.result }),
  }))), now);

  await run("bookings", "UPDATE bookings SET cancel_reason=$3 WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND cancel_reason<>$3", bookings, ERASED);
  await run("requests", `UPDATE intake_items SET submitted_name=$3, submitted_email=${nobody()}, submitted_phone=NULL, notes=NULL,
      status=CASE status WHEN 'possible_match' THEN 'linked' ELSE status END, contact_id=CASE status WHEN 'possible_match' THEN $4 ELSE contact_id END,
      reviewed_by=CASE status WHEN 'possible_match' THEN $5 ELSE reviewed_by END, reviewed_at=CASE status WHEN 'possible_match' THEN $6 ELSE reviewed_at END
    WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND submitted_email<>${nobody()}`, requests, DELETED_CUSTOMER, c, actor, now);
  await run("emails", "DELETE FROM inbound_emails WHERE tenant_id=$1 AND id=ANY($2::uuid[])", received);
  await run("calls", "UPDATE voice_calls SET from_e164=NULL WHERE tenant_id=$1 AND call_sid=ANY($2::text[]) AND from_e164 IS NOT NULL", calls);
  await run("voicemails", "UPDATE voicemails SET caller_e164=NULL, audio_expires_at=least(audio_expires_at,$3) WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND (caller_e164 IS NOT NULL OR audio_expires_at>$3)", voicemails, now);
  await tx.query(`UPDATE transcription_jobs SET status='dead_letter', last_error_code='customer_erased', lease_token=NULL, lease_expires_at=NULL, updated_at=$3
    WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND status IN ('queued','running','failed')`, [t, jobs, now]);
  await run("transcripts", "DELETE FROM transcripts WHERE tenant_id=$1 AND job_id=ANY($2::uuid[])", jobs);

  await lockContactEnrichment(tx, t, c);
  const stopped = await ids("DELETE FROM enrichment_requests WHERE tenant_id=$1 AND contact_id=$2 RETURNING id", c);
  counts["details"] = stopped.length;
  for (const id of stopped) {
    const hold = await heldReservationForJob(tx, t, "enrichment", id);
    if (hold) await releaseReservation(tx, { tenantId: t, reservationId: hold.id, now });
  }
  await run("details", "DELETE FROM enrichment_results WHERE tenant_id=$1 AND contact_id=$2", c);

  // Whoever changes the customer's details, or sends them an outreach email, holds this row first.
  await tx.query("SELECT 1 FROM crm_contacts WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [t, c]);
  await suppress(`SELECT k.channel, CASE k.channel WHEN 'email' THEN p.normalized_email WHEN 'sms' THEN p.e164_phone END
    FROM crm_contact_consent k JOIN crm_contacts p ON p.tenant_id=k.tenant_id AND p.id=k.contact_id WHERE k.tenant_id=$1 AND k.contact_id=$3 AND k.status='denied'`, c);
  await run("details", "DELETE FROM source_records WHERE tenant_id=$1 AND subject_id::text=ANY($2::text[])", [c, ...requests, ...bookings, ...deals]);
  await run("details", "DELETE FROM crm_contact_profile WHERE tenant_id=$1 AND contact_id=$2", c);
  await run("details", "DELETE FROM crm_contact_consent WHERE tenant_id=$1 AND contact_id=$2", c);
  await run("deals", "UPDATE crm_deals SET title=$3, updated_at=$4 WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND title<>$3", deals, ERASED, now);
  // A send that is being started holds its prospect, and is there once this has the lock.
  await tx.query("SELECT 1 FROM outreach_prospects WHERE tenant_id=$1 AND id=ANY($2::uuid[]) ORDER BY id FOR UPDATE", [t, prospects]);
  const sends = "s.tenant_id=$1 AND (s.prospect_id=ANY($3::uuid[]) OR s.recipient_address=ANY($4))";
  await suppress(`SELECT 'email', s.recipient_address FROM outreach_sends s WHERE ${sends} AND s.status IN ('sending','sent','uncertain','lost')`, prospects, emails);
  await run("outreach", `UPDATE outreach_sends s SET recipient_address=${nobody("s.id")}, subject=$2, body=$2, updated_at=$5 WHERE ${sends} AND s.body<>$2`, ERASED, prospects, emails, now);
  await run("outreach", `UPDATE outreach_prospects SET email=${nobody()}, first_name=$3, last_name=NULL, company=$3, industry=NULL, website=NULL, opener=NULL, updated_at=$4,
      next_step=CASE WHEN status IN ('pending','active') THEN NULL ELSE next_step END, next_due_on=CASE WHEN status IN ('pending','active') THEN NULL ELSE next_due_on END,
      stopped_at=CASE WHEN status IN ('pending','active') THEN $4 ELSE stopped_at END, status=CASE WHEN status IN ('pending','active') THEN 'stopped' ELSE status END
    WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND email<>${nobody()}`, prospects, ERASED, now);
  await run("contact", `UPDATE crm_contacts SET display_name=$3, normalized_email=${nobody()}, e164_phone=NULL, erased_at=$4, updated_at=$4
    WHERE tenant_id=$1 AND id=$2 AND erased_at IS NULL`, c, DELETED_CUSTOMER, now);
  return { counts, trace: { emails, phones, ids: own }, waiting: [...found, ...read].some((r) => r.leaving) };
}

/** DR-1, DR-3. An order reply's draft gives up its order as in C-34, so a later privacy request of the store does not look for it. */
export function emptiedResult(a: { readonly type: string; readonly result: unknown }): JsonValue {
  const result = keepReceipt(a.result, blankText(a.result));
  return a.type === ORDER_REPLY_DRAFT_ACTION ? { ...asObj(result), connectionId: null, orderId: null } as JsonValue : result;
}
