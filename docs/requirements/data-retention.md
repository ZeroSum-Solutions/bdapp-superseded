# Data retention and deletion

Status: revision 7 (2026-12-24, ZSB-31, backlog B14). Built: every numbered rule, and of DR-17 the rows that say
"built". Revision 2 says how the typed name is compared (DR-13) and that
the columns only the worker uses come with the worker. Revision 3 says which open proposals end and where a deleted
customer still shows a name (DR-8), adds rejected requests (DR-7), says when a text names an address and when it does not
(DR-7), empties proposals more strictly (DR-3), adds "lost" outreach emails to the list (DR-10) and row IDs to what the second pass gets
(DR-11), and splits the eraser from its worker (Slices). Revision 4 replaces the lease by a claim that counts, has the second pass clear
what the first one kept, and says who is a new customer between the passes (DR-11). Revision 5 puts the steps of DR-15 in the order in which they are
built, takes every way in together with the check, names the reasons to stop (DR-14), and adds to the list of DR-16 what the build found. Revision 6
says how long owners are told that a deletion stopped (DR-14), and what the pages show while deletions are switched off (DR-20). Revision 7
builds the two periods of DR-17 that are this file's own, and says exactly what age leaves alone and what it changes. Code follows this
file; a change to a numbered rule needs a new
revision of this file first.

Scope: what personal data the hub stores and for how long; how an owner deletes one customer, or the whole
business; who applies it; and what stays afterwards. It serves `docs/direction.md` F6 and trust rule 10, and
`docs/vision.md` D-7.

Out of scope: a deletion that the customer starts themselves (the owner starts it for them), deleting by
staff, a token or an agent, importing data again, refunds, closing accounts at other companies, and
hand-written operator deletes. Shopify's own deletion requests keep their rules (`connections.md` C-24,
C-34).

## Evidence and decisions

- **A receipt cannot change, and holds no text.** The ticket says receipts are "redacted in place". The run
  plan says the rule that receipts cannot change is never loosened. Both hold when the receipt is named
  exactly. A row of `actions` has two parts. The *receipt* is who, what, on which record, under which
  approval, when, and the outcome word. It holds IDs, fixed words and a time, and it is all the action log
  ever shows. The *working copy* beside it (`payload`, `result`, `idempotency_key`) exists so that a
  repeated request gets the same answer. It can hold a customer's words, and the log never shows it. Erasing
  empties the working copy and leaves the receipt alone (DR-2, DR-3).
- **Stricter than today.** Now the service role may update or delete any `actions` row. DR-2 takes that away
  in the database, for every role.
- **Rejected: a second table for the working copy.** It gives the same result, but moves the whole
  production history and every reader of it.
- **The customer's row stays, without the customer.** Bookings, deals, replies, deliveries and requests
  point at the contact with foreign keys, and the business needs its past calendar and its deal totals. So
  the contact becomes "Deleted customer" and the linked rows lose their text. Only rows that are nothing but
  personal data are deleted.
- **Unknown text goes.** The working copies hold many shapes, and new ones appear. The eraser keeps what it
  knows to be harmless (IDs, numbers, times, fixed words) and erases every other string. A shape nobody
  thought of then loses too much, never too little.
- **A wait before the end.** A deletion cannot be undone, and the backups are not a way back for one
  customer. A day for a customer and a week for the business let an owner take back a mistake.
- **A worker, not the request.** The API's login can delete almost nothing, on purpose. The request only
  records the owner's decision. A worker with the service login applies it.

## Rules

### Receipts

**DR-1. The two parts of an `actions` row.**

| Part | Columns | Can hold text |
|---|---|---|
| Receipt | `tenant_id`, `id`, `actor_id`, `action_type`, `target`, `approval_reference`, `created_at`, and in `result` the words `outcome`, `status`, `notice`, `customerNotice`, `changed`, `applied` and the IDs `id`, `approvalId` and `contact.id` | No: IDs, action names, fixed words, booleans and one time |
| Working copy | `payload`, everything else in `result`, `idempotency_key` | Yes |

The action log, the receipt screen and the export read the receipt only
(`packages/core/src/actions/log.ts`).

**DR-2. A receipt never changes.** The database refuses, for every role, the service role and the table's
owner included: an update of a receipt column or of one of the words and IDs in `result`, a delete, and a
truncate. The service role loses its DELETE on `actions`. A deletion of a customer or of the business does
not remove a receipt either.

**DR-3. Erasing a working copy.** The service role alone does it. Every string in `payload` and `result`
becomes `[erased]`, except a UUID, an instant, and a fixed word under a key on a short list (`status`,
`channel`, `actionType`, `currency` and the like). Keys, numbers, booleans and nesting stay, and so does
what DR-1 calls the receipt. Below a key called `payload`, and in the payload of an approval, the rule is stricter,
because whoever made the proposal chose its shape: only UUIDs, booleans and null stay. `text_erased_at` marks the row. The dispatcher answers a late repeat of such a
request with the usual 409 and never with the emptied result. An `idempotency_key` with an email address or
phone number in it becomes `redacted:<action id>`, a prefix that no caller can use. That repeat is refused as well: the ID of
its approval, or of the record that it made, comes from the same key and is taken. Where the key alone names the customer and the action is about
somebody else, only the key goes.

The same eraser empties `outbox.payload`, `webhook_deliveries.body` and the payload of an approval. This is
the form of this worker only. The two Shopify erasures (C-24, C-34) keep theirs, and the database guard
checks DR-2 and nothing more.

**DR-4. Rows that keep their words by a guard.** No role may change the text of an `inbox_replies` or
`approvals` row, and that stays so. The eraser replaces such a row in one statement: it goes, and comes back
with the same ID, people, steps and times, and with `[erased]` for its text. C-34 does the same. One statement
matters: in two, the database refuses the first as soon as an agent's draft points at the row.

### Deleting one customer

**DR-5. The request.** An owner opens a contact, chooses "Delete customer", sees the name and what will
happen (DR-9, DR-10), and confirms on that card. `POST /v1/contacts/:id/erasure` with an `Idempotency-Key`
runs the action `customer.erasure.request` on that contact. It writes one `erasure_requests` row, due 24
hours later. Until then nothing changes, the contact shows when it will be deleted, and any owner can take
it back (`erasure.cancel`) on the same page. Once the worker has started, the page says so and offers nothing. A second request while one
is open returns the open one.

**DR-6. Who.** Only owners hold the new permission `erase`. It is read from the live membership in the
action's own transaction, on a replay too. `customer.erasure.request` and `business.erasure.request` are in
`NEVER_APPROVED_ACTIONS`, as is `erasure.cancel`: nobody can propose one for approval, and no approval can run one. The MCP and
automation surfaces have no erasure tool. Asking, and taking back, work on a read-only plan (`plans.md`
PL-8), and so do the two receipts of the worker (DR-12, DR-15), because a business that closes has often
ended its plan. Another tenant's contact or request is 404.

**DR-7. What counts as this customer.** The worker starts from the contact's ID, email and phone, and
collects:
1. every row that points at the contact, and every row that points at one of those rows;
2. the older addresses in those rows, from the columns that hold the customer's own address and from no
   text: what a request was sent with, where a message went, who called, who wrote. An address that another
   contact has, or that the business or a member uses, is left out, unless it is this contact's own today;
3. every row with one of these addresses that points at no contact: received email, calls, voicemails,
   outreach prospects, and requests that wait for a review or were rejected;
4. every working copy, event and approval that names an ID or address found so far. An ID counts as a whole
   value, not inside a sentence. An address counts wherever it stands, in any case, but not as part of a longer one:
   `ann@example.com` is not in `joann@example.com`. An address that somebody else or the business uses too is not
   looked for here, even when it is this contact's own today: a text with only that in it can be about either. The
   key of a request is searched less strictly, because a caller can put an address between any marks: the key of an
   action about `joe.ann@example.com` goes too. That action itself stays as it is.

A row that points at another contact is left alone, even with the same phone number: two people can share
one. So is received email that somebody linked to another contact (a duplicate of an email that goes is the same message, and goes with it), and a waiting request that has the phone
number of the customer but another email address: it stays in the Inbox, where the owner can decide. A name
alone is never used to find a row. Actions about the business itself (site, media, setup, team, plan,
wallet, connections, mailboxes, tokens, alerts) are left alone, so an owner who tests with their own address does not
lose their own records. So is the approval that started an outreach campaign: it covers everybody in it.

**DR-8. The rows.** What happens to each kind is in the inventory. In short:
- the contact keeps its ID, is called "Deleted customer", and has no phone or consent. Where a table needs
  an address, it gets `<row id>@erased.invalid`, which no message can go to. `erased_at` is set, and nobody
  can change the row again;
- text about the customer becomes `[erased]`, or "Deleted customer" where a name or title is needed;
- an open draft is discarded. An open approval is revoked when it is about one of the customer's rows or names an ID or
  address of theirs, such as a deal that somebody proposed for them. A message not yet sent finds no approval or no
  address, so the delivery worker ends it unsent and releases the money held for it (`delivery.md`, as after
  C-34). A message to somebody else that names the customer's address and is on its way still leaves. Its approval and event keep their words
  until then, and the deletion is not finished before they are empty (DR-11). One that an owner stopped (`delivery.md` D-12) is not on its
  way, because nothing but the owner ends that. Its approval goes, so it does not leave after a release either. The message itself belongs to
  the other customer;
- a webhook about one of the customer's rows that was not delivered yet ends as `customer_erased`, and nobody can replay it. A website
  request whose customer is deleted before its event is read makes no `lead.created`; its booking is still reported;
- a request that waited for review is closed as linked to the deleted customer;
- contacts, the Inbox and search leave the contact out, and its requests no longer count as waiting.
  Bookings and deals keep their place and say "Deleted customer", so a list of contacts that is asked for by ID still
  answers with that name, and so does the export. A waiting request no longer offers to link to them. Every action on the contact answers as for one that never was.

**DR-9. Upcoming bookings stay.** The time stays taken until someone cancels it. The confirm card says how
many there are, because after the deletion nobody can tell the customer.

**DR-10. What stays on purpose.** The confirm card names both:
- a **do-not-contact address** (`suppressions`). Without it, the next import could write to a person who
  said stop. It holds the address or number, the channel, the reason and the time, and no name. A "no" that
  is stored with the contact goes on this list first, and so does an address that ever got a marketing
  message or an outreach email, also one whose outcome is not known. Somebody who comes back later as a new customer is still on the list. The unsubscribe link in an old message then has nothing left to do, and
  answers that the business no longer has the address and sends no email to it;
- **proof of consent to a text-back** (`voice_textback_consents`): the number, the words the caller heard
  and the time. It is the answer to a later complaint about a text.

**DR-11. Two passes.** The worker claims a due request, and from then on nobody can take it back. It erases in
one transaction, in the lock order of C-34: approval, event, delivery, reply. A model draft, a call or a
delivery that was being saved at that moment can commit just after it. So the pass runs again, at least 15
minutes after the first, for every row but the contact's own. For the second pass the request row keeps a trace: the
collected addresses, and the row IDs, because the first pass took the addresses out of rows that name no contact, such as a
voicemail whose transcript is still being written. The transaction of the second pass clears it. While a message to
somebody else that names the customer is on its way (DR-8), the second pass is repeated at each next try and is not
the last one. The database holds both rules: a request
of a customer is not finished without two passes, 15 minutes apart, and has a trace only between them.

A claim counts up on the request and sets the time of the next try: 2 minutes later, then 4, up to about an
hour, for as long as it takes. So a crash needs no clean-up, one bad request holds up no other, and a run that
is slower than that finds that the request is no longer its own. Each pass is stored together with its counts, or
not at all.

Someone who writes to the business after the first pass, and is a contact again by the second, is a new
customer: an address that by then belongs to another contact is left alone. An email or a call in those 15 minutes
that no contact is linked to still goes.

**DR-12. The receipt of a deletion.** After the last pass the worker runs `customer.erasure.finish` as the
system actor `erasure`, through the one action path, on the same contact. The result holds the outcome
`completed` and one count per kind of record over both passes, and nothing else. The log then reads: an owner
asked, the system finished. No member, token, agent or approval can run it, and it is refused until the last
pass is done. Its key comes from the request, so a worker that stops between the receipt and the end of the request
gets the same receipt back.

### Deleting the business

**DR-13. The request.** Owners find "Delete this business" in the account menu, at `/account/delete`. The
page offers the export first (`data-export.md`), says what stays (DR-16) and asks for the business's name in
a text box. Case, extra spaces and curly quote marks do not matter there; another name is 409
`name_mismatch`. `POST /v1/erasures/business` runs `business.erasure.request` on the tenant, due 7 days later.
Every member sees a notice with the date from then on, and any owner can cancel it there. Until the due time
the business works as before.

**DR-14. Close these first.** The request is refused with 409 `close_first` and a list while the business
has a paid plan that will renew, or a connected store, calendar or mailbox. The first three have a screen that
ends them at the other company too; a mailbox is disconnected with the operator's command (`outreach-sequencer.md`), so the page
names support. The hub does not guess there. It is checked again at the due time: a
request that fails then ends as `stopped`, with the list in `stop_reason` (`plan`, `connection`, `calendar`, `mailbox`), and deletes
nothing. The owner closes those and asks again, which starts a new week. For 30 days, or until
somebody asks again, owners see on every page that it stopped, and on `/account/delete` why. A wallet balance does
not block. The page shows it, and says that it is lost and that a refund has to be asked for first.

**DR-15. The order.** The worker takes these steps. Each is a transaction of its own and can be repeated, so a crash or the end
of a run loses nothing, and a large business can take several runs:
1. it checks DR-14 again. In the same transaction it keeps what the last steps need in the request's trace, which only the worker can read:
   the public host names, and the user IDs of the members and of everybody whom a receipt names. And it takes every way in:
   connections, access tokens, members and host names go, and webhooks are switched off. So nobody can open again what the check found closed;
2. the site goes offline: the pointer of each host name says that it is retired. A publish that was under way cannot undo that;
3. the other rows go, at most about 2,000 of each kind at a time, and children before their parents. There is no pass per customer: their rows go
   with the rest. What stays (DR-16) gives up its text, about 2,000 rows of each kind at a time too, the tenant is renamed "Deleted business" and
   loses its owner's email address, and an open deletion of one of its customers ends as `stopped` with the reason `business`. Money that was held
   in the wallet for work that is gone is released. The hold of a message ends with the message: from step 1 on the delivery worker sends nothing
   for this business (`delivery.md` D-6), and ends what is open as unsent;
4. the files go: every object under the tenant's own prefix in the store;
5. at least 15 minutes later steps 2 to 4 run once more, for what was being saved during the first pass;
6. the sign-in users of its people go, also of those who had left the team before, so that a person can sign up again. A user is found by ID,
   never by email. One who is in another team, or whose token does not name this business, stays;
7. the receipt `business.erasure.finish` is written, with counts, and the request is finished. A plan that has ended does not stop it (PL-8).

Rows are deleted by one database function, `erase_business_rows`, that only the service role may call. The database itself checks
that this tenant's own deletion is running. Outside of one, append-only tables stay append-only for every
role, and for every other tenant they do so during one. The function has no table that it does not name, and a test compares it with the
database's catalog, so a new table fails the build until somebody decides whether it goes or stays.

**DR-16. What stays of a deleted business.**
- receipts, with empty working copies, and the event of the last one;
- money: the plan, invoice, checkout and wallet records, for 7 years, for tax and disputes;
- proof of consent to a text-back, for 4 years, the time in which a person in the United States can sue over
  a text;
- the rows these three point at, without any text: a contact, a call, the wording version it heard, a
  delivery and its event;
- the tenant row and the deletion requests, with the contact that one names;
- in the store, one small file for each public host name. It says that the name is retired, and nothing about whose it was.

Shopify's record of an installed app names a shop and no tenant. Disconnecting the store (DR-14) ends it, and Shopify's own request
deletes what is left 48 hours after the app is removed (`connections.md` C-24).

The plan's record keeps the shop domain that a plan sold through Shopify is billed to, because that is who paid.

A tester code that the business used stays used and names it by ID, as `tenant_plans.tester_code_id` names the
code. Neither holds an address by then. An unused code belongs to no business, so no deletion reaches it, even
when it was made for somebody who owns one: its address goes on the day PL-29 says.

### Everything else

**DR-17. Periods.** Unless an owner deletes earlier. Each is a default in the worker's settings, so the
owner of the hub can change it later. They hold for every business, whether its owner can ask for deletions or not. The two that are
this file's own run in the worker of DR-11, in the time that the deletions of a call leave (`ERASURE_COPY_DAYS`, `ERASURE_SIGN_UP_DAYS`).

| What | Period | Then | State |
|---|---|---|---|
| Customer records (contacts, bookings, deals, requests, replies, calls) | while the business uses the hub | nothing by itself | this contract |
| Working copies of actions, events, delivery and webhook bodies | 90 days | emptied (DR-3), with the exceptions below | built, closes ZSB-64 |
| Received email that matched nobody, or was rejected | 90 days | text erased (`inbound-email.md` IE-35) | contracted there |
| Transcripts; uploaded audio | 90 days; 30 days | deleted (`transcription.md` X-8) | contracted there |
| Voicemail audio at Twilio | 30 days | deleted (`twilio.md` T-13) | contracted there |
| Company details found by research, not applied | their expiry | deleted (`enrichment.md` E-15) | built |
| Uploaded price lists and menus (PDF) | 30 days | deleted (`document-intake.md`) | built |
| Token usage rows | 30 days | deleted (`hub-access.md`) | built |
| Image versions nobody approved | their expiry | deleted (`image-port.md`) | built |
| Sign-in users who asked to sign up and never used their link | 30 days | deleted (`sign-up.md` SU-4) | built |
| The address that an unused tester code is bound to | until the code is used or revoked, or 30 days after it expires | erased (`plans.md` PL-29) | contracted there |
| Request nonces, rate-limit buckets, provider push notices | hours to days | deleted | built |
| Money records; proof of consent | 7 years; 4 years after the text | deleted | nothing is old enough before 2030, so not planned yet |

Age empties less than a deletion does, because it is about nobody in particular:

- **The receipt, the record and the address stay.** The action log reads the same. The reply in the Inbox is the customer's record. A
  delivery keeps its address, by which a later deletion finds the customer's older ones (DR-7). Approvals stay whole: they are what an
  owner said yes to.
- **Three things are still read, so they stay whole:** the draft of an order reply that still has its text (Shopify names the order
  when it asks for an erasure, C-34), the request that applied a setup template, and a message that is not settled: no worker has taken
  it, an owner stopped it, or nobody knows yet whether it left, also when the worker gave up on it and an operator has to look it up at the
  provider (`delivery.md` D-7, D-8). A webhook delivery that is still waiting stays whole too.
- **A key that holds an address or a full phone number goes; every other key stays**, so a request that comes again after 90 days is
  refused (409) and never runs twice. A later deletion still reads the keys that stayed.
- **A repeated click on an unsubscribe link** answers that it is done, whatever its age, as long as the address is still on the list.
- **A dead webhook delivery** whose body is gone cannot be sent again.

A sign-up is unused when nobody ever signed in as that user, it has no business, and neither the sign-up nor the last link asked for is
younger than 30 days. It stays when a business has invited the address, or when an operator has made a business for it. The worker looks every six
hours at most, and reads the user again just before it deletes them.

A step of this that fails is an alert of its own, whatever else the call did. It never hides that a deletion fails, and no deletion hides it.

**DR-18. Every table has a class.** The inventory below exists in code too
(`packages/core/src/erasure/tables.ts`), as one list that names each
table of the `public` schema and what a deletion does to it. A test compares the list with the database's
own catalog, so a new table fails the build until somebody decides. A second test deletes a customer who has
a row in every table that can hold one, and then searches every row of every table for the name, the
address, the number and the words they wrote. It finds them only where DR-10 says.

**DR-19. No text in the trace.** The request, the receipts, the outbox events, errors and log lines of a
deletion hold IDs, counts and fixed words. The one exception is the address list of DR-11, in a column that
only the worker can read, until the last pass. A log line says which step failed, never for whom.

**DR-20. Off by default.** The worker (`ERASURE_WORKER=on`) and the API routes (`ERASURES=on`) are off until
set. With the routes off they answer 404. Then a contact and the account menu show nothing about a deletion, and
`/account/delete` says that it is not switched on yet.

## Inventory

All 111 tables of the `public` schema on 2026-12-24, and `tester_codes`, which `plans.md` PL-29 adds: 112, by
what they hold about people. "Erased" means that the text becomes `[erased]`, null or "Deleted customer" and the
row stays. Every row of a tenant table that is
not named under DR-16 is deleted with the business.

### Customers

| Table | Holds about a person | When the customer is deleted |
|---|---|---|
| `crm_contacts` | name, email, phone | erased; `erased_at` set (DR-8) |
| `crm_contact_consent`, `crm_contact_profile` | consent per channel and its source; company details | deleted |
| `enrichment_requests`, `enrichment_results` | company domain; details found | deleted; money held for a lookup that is still open is released |
| `source_records` | where a detail came from, in the words of whoever stored it | deleted for the contact and for its deals, bookings and requests |
| `crm_deals` | a title the owner typed | title erased; value, stage and dates stay |
| `bookings`, `booking_contacts` | cancel reason; which contact | reason erased; time, state and link stay |
| `intake_items` | name, email, phone, notes from the website | erased; time, kind and state stay |
| `intake_item_consent` | the consent text shown, and the choice | stays: it names nobody |
| `inbox_replies` | subject and body, drafts too | erased; drafts discarded |
| `inbound_emails` | sender, subject, text, attachment names | deleted: every row from the customer's addresses, except one that is linked to another contact |
| `voice_calls` | the caller's number | number erased |
| `voicemails` | the caller's number; the recording's ID at Twilio | number erased; the recording is due for deletion at once |
| `voice_textback_consents` | number, words shown, time | stays (DR-10) |
| `transcription_jobs`, `transcripts` | what was said | transcript of a voicemail deleted; the job stays: IDs and codes |
| `suppressions` | address or number to leave alone | stays (DR-10) |
| `outreach_prospects`, `outreach_sends` | name, email, company, opening line; subject and body sent | erased; the prospect is stopped |
| `outreach_inbound_events` | mailbox message IDs and a kind | stays: IDs only |

### Messages and actions

| Table | Holds about a person | When the customer is deleted |
|---|---|---|
| `actions` | receipt: nothing. Working copy: anything that was sent in | working copy erased (DR-3) |
| `outbox` | a copy of the action's result | erased; an event nobody took yet is closed |
| `approvals` | the proposed action, its summary, the owner's notes | erased; an open one is revoked |
| `message_deliveries` | address, subject, body, the request to the provider, last error | erased; one not sent yet ends unsent (DR-8) |
| `webhook_deliveries` | the body sent to the owner's own system | erased; one not sent yet ends unsent |
| `message_delivery_attempts`, `webhook_delivery_attempts`, `webhook_ingest_marks`, `sms_status_events` | IDs, codes, times | stays |
| `erasure_requests` | IDs, times, a state, counts; the customer's addresses and row IDs between the two passes (DR-11) | stays: the record that it was asked for |
| `approval_alerts` | IDs, a state | goes with the approval row that is replaced (DR-4) |

### Agents

| Table | Holds about a person | When the customer is deleted |
|---|---|---|
| `agent_model_calls` | nothing: model, tokens, cost and the ID of the request. What was asked and what the model answered are not stored | stays |
| `agent_runs`, `agent_decisions`, `agent_followups`, `agent_tasks`, `agent_send_holds` | IDs, fixed words, counts | stays |
| `agent_settings`, `agent_stops`, `agent_global_switch` | settings; a note on a stop | stays: the business's or operator's own |
| `browser_runs`, `browser_run_events`, `browser_run_artifacts`, `browser_targets`, `browser_task_settings`, `browser_credentials` | supplier pages and invoice files; a reference to a password, never the password | stays |

### The business and its team

| Table | Holds | When the customer is deleted |
|---|---|---|
| `tenants`, `tenant_members`, `tenant_setups`, `business_profiles` | business name, team emails and roles, address, hours | stays |
| `booking_pages`, `booking_page_disclosures`, `booking_page_resources`, `booking_resources`, `booking_external_blocks` | opening hours, consent wording, busy times without titles | stays |
| `crm_pipelines`, `crm_stages`, `message_templates`, `message_template_revisions` | names and wording the owner chose | stays |
| `sites`, `site_hosts`, `site_pointers`, `site_releases`, `site_release_files`, `site_activations`, `media_assets`, `image_variants` | the public site and its pictures | stays (Known limits) |
| `catalog_items`, `knowledge_entries`, `document_intake_jobs`, `document_intake_rows` | products, prices, facts | stays |
| `home_briefings`, `alert_devices` | counts; the push address of an owner's phone | stays |
| `automation_tokens`, `automation_token_sites`, `automation_token_usage`, `webhook_endpoints` | token names, scopes, counts, a URL | stays |
| `sms_numbers`, `voice_numbers`, `voice_textback_disclosures`, `inbound_email_addresses` | the business's own numbers, addresses and wording | stays |

### Connections

| Table | Holds | When the customer is deleted |
|---|---|---|
| `connections`, `connection_attempts`, `calendar_connections`, `outreach_mailboxes`, `outreach_campaigns`, `outreach_campaign_steps`, `outreach_campaign_mailboxes` | account labels, sealed tokens, campaign wording | stays |
| `calendar_pushes` | IDs; the calendar event has a fixed title and no customer name | stays |
| `shopify_claims`, `shopify_installs`, `shopify_locks`, `shopify_webhook_events` | store name and domain, sealed tokens | stays; removed by Shopify's own request (C-24) |

### Money

| Table | Holds | When the customer is deleted |
|---|---|---|
| `plan_checkouts`, `plan_invoices`, `plan_subscriptions`, `tenant_plans` | plan, amounts, Stripe IDs, the shop that a Shopify plan is billed to | stays, also after the business is deleted (DR-16) |
| `wallets`, `wallet_ledger`, `wallet_reservations`, `wallet_topups`, `wallet_billing_events` | amounts, IDs, an operator's note | the same |
| `tester_codes` | the hash of a code; the email of the person it was made for, until it is used, revoked or 30 days past its expiry; operators' names; the ID of the business that used it. No tenant until then | stays, also after the business is deleted (DR-16) |
| `stripe_events` | whole messages from Stripe about the owner's billing and the agency's own sales, with a payer's name, email and address; an error text. No tenant | stays (Known limits) |

### Running the service (no tenant)

`calendar_push_notifications`, `connector_request_nonces`, `cron_alerts`, `rate_limit_buckets`,
`rate_limit_receipts` and `runner_heartbeats` hold job names, hashes, times and, for a failed job, a short
error text. They are for the operator, and all but the last alert of a job have their own short periods.

### Outside the database

| Where | What | When a customer is deleted | When the business is deleted |
|---|---|---|---|
| Site and media storage | pages, pictures, uploaded price lists | stays | deleted (DR-15) |
| Supabase Auth | sign-in users of members | no customer is one | deleted |
| Database backups | everything, as it was | stay until they age out (Known limits) | the same |
| Resend, Twilio | messages sent, call and text logs, recordings | recordings only; the rest ages out there | the same |
| The model provider | the text of a request while it answers | under that provider's terms | the same |
| The owner's mailbox, calendar, store, webhook receivers and export files | what they received | the owner's own to delete | the same |
| Server logs | IDs, codes and times | hold no text | the same |

## Data model

Each slice brings its own migration: `20261225090000_erasure_requests.sql` holds DR-2 and the request; the columns
that only the worker uses come with the worker.

- `actions` gets `text_erased_at` and the guard of DR-2.
- `crm_contacts` gets `erased_at` and a guard: a row with it set never changes, and only the service role sets it
  (`20261225100000_customer_erasure.sql`). `webhook_deliveries` gets the final reason `customer_erased`.
- `erasure_requests`: `tenant_id`, `id`, `scope` (`customer` or `business`), `contact_id` (set exactly for a
  customer), `status` (`waiting`, `erasing`, `finished`, `cancelled`, `stopped`), `requested_by`,
  `requested_at`, `due_at`, `cancelled_by`, `cancelled_at`, `first_pass_at`, `last_pass_at`, `finished_at`,
  `counts`, `trace` (DR-11), `attempts` and `next_attempt_at` (`20261225110000_erasure_worker.sql`). Slice 5
  adds `stop_reason` (DR-14), the functions of DR-15, and the service role's right to delete from 39 more tables, each behind a trigger that asks for a running
  deletion (`20261225120000_business_erasure.sql`). A business keeps its trace (DR-15) until the request is finished. At most one open request per contact and one per
  business. Forced RLS. The API's login can read its tenant's rows, insert a waiting one and cancel a
  waiting one. It can do nothing else, and it reads by column: not the trace, nor a column that comes
  later.
- `outbox`, `message_deliveries` and `webhook_deliveries` get `text_erased_at` too, and all four an index on the age of what is not
  emptied yet (`20261225130000_retention_periods.sql`).

## Slices

Each is one small pull request, in this order.

1. This contract.
2. The receipt guard, the request table, the three owner actions with their permission, and the API routes.
3. The eraser of one customer, what the app shows afterwards, and the tests of DR-18. It revises `inbox-home.md`
   I-4 (DR-4), `booking-customer.md` BC-7 (the link to the contact stays) and `inbound-email.md` IE-35 (received
   email of a deleted customer goes with the rest, so the hand-run delete is not needed).
4. The worker that runs it when a request is due, twice (DR-11), with its cron job and the receipt of DR-12.
5. The worker for a whole business.
6. The screens: the confirm card on a contact, the account page and the notice.
7. The 90 days for working copies, and the sweep of unused sign-ups.

## Tests

| ID | Case |
|---|---|
| DR-2 | As the service role and as the table's owner: update of each receipt column and word, delete, truncate; all refused. Erasing a working copy succeeds, and the log entry is equal before and after, field by field, except the standing of an approval that was open |
| DR-3 | Nested, unknown and hostile shapes; numbers, dates and words in a proposal; a key with an address in it; a repeat of an erased request gets 409 and does not run; C-24 and C-34 still erase |
| DR-5, DR-6 | Two owners at once give one request; cancel against a worker that is claiming it; staff, a token, an agent and an approval are refused; an owner who lost the role is refused on a replay |
| Tenants | With two tenants, under the runtime role: neither sees, asks for, or cancels the other's. The same customer in both is erased in one only |
| DR-7 | A shared phone number, an older address, the business's own address in a reply, an unmatched email and one linked to somebody else, a request waiting for review; an address inside a longer one; the business's own mailbox address; a message to somebody else that names the customer, sent before and after the second pass |
| DR-10 | A stored "no", a past marketing message and an outreach email that is being started end up on the list; the old unsubscribe link answers |
| DR-8, DR-18 | After the deletion the customer's text is nowhere: replies, drafts, model call records, deliveries, events, approvals, working copies. The log lists the same actions in the same words |
| DR-11 | A draft, a call, a voicemail that is being left, a transcript and a delivery that commit during the first pass are gone after the second; the same person, back as a new customer, keeps everything; the addresses are cleared; a crash after each step, then a repeat |
| DR-14, DR-15 | Every reason to stop, and again at the due time; a business on a lapsed plan; a member who is in another team, one whose token names another business or none, and one who left before; what other workers send between two steps; a crash before and after the commit of every step; a run without time; a store and a sign-in service that do not answer; a message on its way; the neighbour's rows and files are unchanged; a delete outside a running deletion is refused |
| DR-16 | What is left of a deleted business is exactly the list, with no text in it |
| DR-17 | The last moment before 90 days and the first after it, in two businesses; the log before and after; a repeat of an old request, also of one whose key is gone; each thing that stays, and what it does once it is settled; a deal that is won later still has its value; an old unsubscribe link; a deletion after age; a row that somebody has; a kind that fails, next to a deletion that works, and the other way round; a call without time. Sign-ups: each reason to stay, one that is used while the worker looks, a list without its end or without time for it |
| Screens | On a phone and a desktop: both requests, and taking each back; the card with the upcoming bookings; an empty and a wrong name; something that was opened after the page; a request that has started; an answer that was lost, after which the next request is a new one; another owner who asks or takes back meanwhile; offline, where nothing is sent later; staff see the date and no button; a stopped deletion and its reason |

## Known limits

- **A long list of sign-in users.** The sweep reads the whole list first, 100 pages of 200 at most. Past that, or past the time of the call, it
  deletes nobody and reports an error with every try.
- **An event that no webhook has read for 90 days** is emptied like the rest. If the webhook worker was off for that long, a deal that was won
  before is announced with the title `[erased]`.
- **The first call empties everything that is older than 90 days**, and nothing brings it back. The operator takes a backup first.
- **A very long history.** Each pass reads every action, event and approval of the business once, because their text
  is not indexed. 50,000 actions take about a second here, whatever the customer's own share; at several hundred
  thousand a pass would reach the 15-second limit of a statement, fail and be reported. It then has to be cut into parts.
- **Words about the customer in somebody else's record.** A company fact, another customer's note, a page of
  the site, a picture, a stop note or the transcript of a recording that the owner uploaded can name them.
  The owner has to look for those. The confirm card says so.
- **A message that is already on its way still arrives**, as in C-34. The worker cannot take back a request
  to a provider.
- **Stripe's messages.** `stripe_events` is kept whole and names no tenant, so no deletion here reaches it.
  It is about people who paid, never about a tenant's customers. Emptying old ones is a job for `stripe.md`.
- **Backups.** They keep deleted data until they age out. Before a restore, the operator lists the requests
  finished since that backup and files them again afterwards.
- **Recordings at Twilio** go with the daily job of T-13, which is not built yet. Until then the receipt
  counts the recordings that wait for it. A deleted business keeps no row that names its recordings, so before voicemail
  goes live, T-13 has to delete them, or note their IDs, before the rows go.
- **Files under another prefix.** Step 4 of DR-15 lists the tenant's prefix of sites, media and price lists. Uploaded audio
  (`audio/…`) and the pictures of a browser run (`tenants/…/browser-runs/…`) have a prefix of their own and no store yet. Whoever connects one
  adds its prefix to that step.
- **Somebody who left the team and never did anything** in the hub is named by no receipt, so their sign-in user stays.
- **Phone numbers and store accounts at other companies** are not closed by DR-15. The operator releases a
  number.
- **Rows sent to an owner's own system** by a webhook, and files an owner exported, are out of reach.
- **An ID inside a sentence, and an address written in another form**, such as a phone number with spaces, are not found in a
  working copy that is about something else. It is emptied after 90 days like every other (DR-17).
- **An address nobody linked.** If no record ties an old address to the contact, rows under it are not
  found.
