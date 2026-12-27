# The companion: talk home, by hand or by voice

Status: contract, revision 7 (2026-12-27, ZSB-83 and ZSB-75). Code follows this file; a change to a numbered rule needs a new
revision of this file first. It serves `docs/vision.md` V-32 to V-34, V-38, D-7 and D-8, and ADR 0002.

Revision 8, after a review of slice 3's code: a written colon wins over "that" and "saying" (CP-3), and the same words said again
are a new sentence (CP-19).

Revision 7, before the code of slice 3: the owner can speak to the companion and hear the answer (CP-18 to CP-22), and a
reply can be said without a colon (CP-3).

Revision 6, after a review of slice 2's code: Agree is refused while the tenant is stopped, the check before a call locks the
agreement so a withdrawal cannot slip in between, a call whose request was cut off is still settled, and a name's apostrophe
joins its word (CP-13, CP-14, CP-16, CP-17).

Revision 5, before the code of slice 2: an owner's Agree also turns the kind on, the status answers one `model` object and a
report is an action that names its call (CP-16), what may differ from the member's words is written out (CP-14), and the API
itself holds the provider's key (CP-17).

Revision 4, after a review of the code: only a button that carries the `contactId` confirms a customer (CP-6), Undo looks at
every open proposal of the reply (CP-6), a draft card has no thread button when there is no thread (CP-9), and "my briefing"
and "my approvals" are phrases (CP-3).

Revision 3, after a look at the screen: the label of every choice under `help` is also a phrase (CP-3).

Revision 2, after a review of revision 1 and before any code: staff confirm a draft (CP-6), Undo is one action of its own
(CP-6), one caller key is one write and a retry never picks another customer (CP-8), the phrases and the name rule are written
out (CP-3, CP-7), refusals have one form (CP-10), record text is inert (CP-9), and slice 2 says how consent, cost and the
model's words are held (CP-13 to CP-17).

Scope: one owner or staff member types or speaks to the companion in `apps/owner` and gets cards back. Slice 1 (CP-1 to CP-12)
works with fixed phrases and no model. Slice 2 (CP-13 to CP-17) lets a model understand other wording.
Slice 3 (CP-18 to CP-22) is voice, as one more way to write a sentence.

Out of scope, each in a later revision: a voice of the companion's own (D-8), a wake word, first run and connect cards (V-37), the canvas (V-35), giving
tasks to agents by conversation, renaming the companion, and Undo for changes other than a reply draft.

## Decisions

- **A sentence becomes an intent, and only the server acts on it.** An intent is one entry of a closed list with IDs and
  plain values. A phrase, a tap on a card and later a model all end in the same intent, checked by the same schema. So
  there is one path to test.
- **No record of the talk.** The companion is not a chat log (V-32). The server stores no turn: what was done is already in
  `actions` and `approvals`. Nothing new holds a customer's words. Slice 2 stores who
  agreed to what and which answer was reported (CP-16).
- **A question is a card, not a state.** When a name fits two customers, each button of the card carries a complete intent.
  The server remembers nothing between turns.
- **Speech is typing with the mouth.** The phone turns sound into a sentence, and that sentence takes the route, the phrases,
  the key and the checks of a typed one. The server does not learn that it was spoken, so voice can do nothing that typing cannot.
- **The phone's own recognition, and only on the phone.** Rejected for the first version: a speech service (sound would leave
  the phone, and each minute costs), and Apple's newer `SpeechAnalyzer` (iOS 26 or later only, own native code, no Android).
  `docs/research/2026-12-27-voice-spike.md` has what was measured and what was not.
- **The server writes every status word.** Rejected: letting a model write the answer. A model that writes "sent" is the
  failure that V-38 forbids.

## Slice 1: phrases and cards

**CP-1 The turn.** `POST /v1/companion/turns` with an `Idempotency-Key`, for member sessions only. MCP, automation tokens
and agents have no such route. The body is `{ zone, say, about? }` or `{ zone, intent }`. `say` is 1 to 5,200 characters
after trimming. `zone` is an IANA zone. `about` is the contact ID of the customer card on the screen. The answer is
`{ intent, text, cards }`: the kind of the intent the server understood (null when it understood none), one line of text,
and at most 4 cards.

**CP-2 Off by default.** Without `COMPANION=on` the turn route is 404. `GET /v1/companion` answers `{ on }` to a member, always, so
the app can hide the box.

**CP-3 The phrase match.** It is a pure function of the text and `about`. The whole sentence must fit a pattern; a part of it
never counts, so "don't stop the agents" stops nothing. English only. A text that fits nothing gets `intent: null`, says
so, and shows a `choice` card with what can be asked. It never guesses.

First, a sentence that starts with a reply verb and has a colon is split at the first colon: the customer before it, the body
after it. A reply can also be said: the same verbs, then NAME, "that" or "saying", and BODY, split at the
first of the two words that has a word on both sides. The first letter of such a body is made a
capital, because speech has none. A colon anywhere in the sentence wins over this form, so "email All That Jazz: ready" goes to nobody else.
One between two digits is part of a time and does not count: "reply to Uma saying come at 10:30". "tell me …" is never a reply. The body is taken as typed; only the checks of `inbox-home.md` I-5 apply to it (outer space trimmed, 1 to 5,000
characters). A body that fails them is refused with the reason. Everything else is folded for the match: NFC, lower case,
straight quotes, single spaces, without "please" at either end and without end punctuation. The fixed phrases come before the
customer patterns, so a customer named "Results" is reached with "customer results".

| Intent | Phrases (parentheses are optional, a slash separates choices) |
|---|---|
| `draft_reply` | "reply to / write to / tell / message / text / email / answer / draft a reply to / write a reply to NAME: BODY" |
| `help` | "help", "what can you do", "what can I ask / say" |
| `briefing` | "(show (me) / read / open) (the / my) briefing", "brief me", "what's new", "good morning", "what needs me", "what needs my attention" |
| `approvals` | "(show (me)) (my / the) approvals", "what needs (my) approval", "what needs approving", "what's waiting (for me)", and every word of consent: "approve (it / that / this / all / everything / them)", "yes", "yes send it", "send it / that / this / them", "go ahead", "do it", "confirm", "reject it" |
| `inbox` | "(show (me)) (my / the) inbox / messages", "any new messages", "who is waiting (for a reply)", "who needs a reply" |
| `bookings` | "(show (me)) (my / the) bookings / appointments / calendar / schedule (for) (today / tomorrow / this week)", "what's on (my calendar) (…)", "who is coming (in) (…)", "today's / tomorrow's / this week's bookings / appointments"; no day means today |
| `results` | "(show (me)) (my / the) (this week's / weekly) results", "how did we do (this week)", "how are we doing (this week)", "how is / how's business" |
| `agents` | "(show (me)) (my / the) agents", "are the agents running / stopped / working / on / off", "agent status", "stop", "resume / start (the / my) agents" |
| `stop_agents` | "stop / pause (all) (the / my) agents", "stop everything" |
| `customer` | "show (me) / find / open / who is / look up / tell me about / customer NAME" |

"what's", "whats" and "what is" count alike, and so do the forms of "who is".

"stop" alone names nothing to stop, so it shows the `agents` card with its button. `undo_draft` has no phrase: it comes from a tap.

**CP-4 Intents.**

| Intent | Values | Does | Permission |
|---|---|---|---|
| `help` | none | says what can be asked | member |
| `briefing` | none | reads the briefing (`inbox-home.md` H-9); does not open it (H-10) | `inbox.drafts` |
| `approvals` | none | reads what waits (`approvals.md` A-11) | member, own requests for staff |
| `inbox` | none | reads the latest threads, those that wait first | `inbox.drafts` |
| `bookings` | `day`: `today`, `tomorrow` or `week` (the next 7 local days) | reads confirmed bookings | `calendar` |
| `results` | none | reads this week against last week | `reports` |
| `customer` | one of `contactId`, `name`, `about` | reads the customer, their next booking and thread | `customers` |
| `agents` | none | reads whether the agents are stopped | `inbox.drafts` |
| `stop_agents` | none | runs `agent.tenant.stop` at once (`agents.md` G-28) | `inbox.drafts` |
| `draft_reply` | one of `contactId`, `name`, `about`, and `body` | saves a reply draft and its proposal (`inbox-home.md` I-5) | `inbox.drafts`, and `customers` for a name |
| `undo_draft` | `replyId` | runs `inbox.reply.undo` (CP-6) | `inbox.drafts` |

The member acts as themselves, under the permission checks the dashboard uses. The companion has no login, role or
principal of its own. The order "those that wait first" and the name lookup are reads of the companion's own, scoped to the
tenant and behind the same checks. A member without the permission is told so, and no card shows what they may not see.

**CP-5 What never happens from words.** There is no intent that approves, sends, publishes, connects, pays, deletes, resumes the
agents or moves a booking. A word of consent is the intent `approvals`: the cards, with the sentence that
only a tap on the exact card approves. No intent queues an `order_reply` task (`agents.md` G-24).

**CP-6 What runs at once.** Two writes from sentences, plus Undo on a draft card.

- `stop_agents`, for owners and staff (D-7: queued work can be stopped at once). The way back is the Resume button, which
  calls the existing route with the revision the card showed.
- `draft_reply`, for an owner whose sentence names exactly one customer by the full display name, or by `about`. It is
  private: nothing goes to the customer before an owner taps Approve on the exact words. In every other case (staff, part of a name)
  the answer is a `choice` card with the customer and the exact body, and the tap saves the draft. Only an intent with
  the `contactId` counts as that tap; one with a name is treated as the sentence is.
- Undo is the action `inbox.reply.undo`. In one transaction, with the send approvals locked before the reply as every send
  does, it discards the draft and revokes every open proposal of it. It runs only for the member who drafted the reply, while the reply is a
  draft. One send approval that was approved refuses it, and so does one open proposal of somebody else when the member may
  not approve. A refusal changes nothing and says why. The app shows the button for 60 seconds; that is a matter of the
  screen, not of the rule. Afterwards Discard stays on the draft in its thread.

**CP-7 Which customer.** A name is 1 to 100 characters. It matches a contact when it is one or more complete, adjacent,
space-separated words of the display name, or all of it, without regard to case, the kind of apostrophe or punctuation at the end. No character is a wildcard. "them",
"him" and "her" mean `about`; without a customer on the screen the answer asks for a name. No match says so. One match is
used. Two to five give a `choice` card whose buttons carry the full intent with the `contactId`, the body included. More
than five ask for more of the name. A contact without a name is found in the Inbox only.

**CP-8 Keys.** One caller key makes at most one write. The key is checked once as any other; the write then uses a key derived
from the tenant, the member and that key under the reserved prefix `companion:`.

- A retry finds the stored write before it looks up a name. It goes to the customer of the stored draft, also when another
  customer with that name exists by now. Another body, another customer or another kind of write under the same key is refused
  as a reused key.
- A key whose first answer was a `choice` wrote nothing, so a retry looks the name up again.
- A draft and its proposal are two steps. A retry runs only the step that did not happen, and proposes only while the reply is
  still a draft without a proposal of this key.
- The answer to a retry comes from what the records say now: a draft that was discarded meanwhile is shown as discarded.
- A tap on a choice is a new turn with a new key.

**CP-9 Cards.** Each card has a `kind` and a strict schema in `@zs/contracts`, and the server parses every card before it answers.

| Kind | Shows | Buttons |
|---|---|---|
| `briefing` | the lines of H-9, or the setup step | each line opens its screen |
| `approvals` | how many wait, and the IDs of up to 3 | the decision card of the Approvals tab for each |
| `threads` | how many wait, and up to 5 thread summaries | opens the thread |
| `bookings` | up to 10 bookings in time order, and whether more exist | none |
| `results` | the week's results | none |
| `customer` | name, email, phone, next booking | opens the thread, when there is one |
| `agents` | running or stopped, since when, how many sends are held | Stop, or Resume for who may |
| `draft` | the customer, the exact subject and body, the reply's status, whether it waits for approval | opens the thread, when there is one; Undo |
| `choice` | up to 5 buttons, each a label and a complete intent, and the body when it is a draft | sends that intent |

Text from a record is shown as it is, as plain text: no markup is run, no link is made or followed. No card holds a word that
a model wrote as status or as a button. The app reads cards one at a time and leaves out a kind it does not know, so an
older app still shows the rest. The `approvals` card carries no decision data: the app reads each approval through its own
approval read, with the guard for unknown fields (OA-9), the 800 ms of stillness (OA-12) and the one shared state of
decisions. A decided card leaves.

**CP-10 True words.** `text` is written by the server after the read or the commit, from the record it returns. "Saved",
"stopped" and "discarded" are said only then. When the draft is saved and the proposal is not, the text says both. A figure in
`text` is the card's own figure.

A turn that the server understood and will not do answers 200 with `{ intent, text, cards: [] }`: no permission, no such
customer, a draft that cannot be undone, a customer without an email address, a plan that is read-only. A missing
session, the feature off, a body that fails the schema and a reused key are the usual HTTP errors.

**CP-11 The screen.** The companion is on Home, under the label "AI companion". Once per member and phone it says that it is an
AI and can make mistakes; sign-out forgets that. The answer takes the place of the briefing; it is not added
below older answers. A Back button brings the briefing back. While Home's briefing is hidden it is not opened (H-10). A
`briefing` card that is on the screen is opened with its own `asOf`, as Home does. The box keeps what was typed until the
server answered. While a turn runs, a second one cannot start. Sign-out clears the answer and the text. Every button is at
least 44 points, and a screen reader hears the new `text`.

**CP-12 No trace.** `say`, names and bodies are in no log line, error or metric. An error of the route names fixed words only.

## Slice 2: other wording

**CP-13 When a model is asked.** Only when the phrase match found nothing, `COMPANION_MODEL=on`, the member agreed (CP-16), the
kind is on, and neither the global switch (`agents.md` G-3), the kind's own stop nor the tenant's stop (G-28) is set. A
reply whose body fails its checks never goes to a model. An answer that arrives after a stop is thrown away. In every other
case the phrases work as in slice 1. Quiet hours do not apply, because the member asked just now.

**CP-14 What the model gets and gives.** It gets the member's sentence, the local date, whether a customer is on the screen, and the
list of intents without `undo_draft`. It gets no record: no names, notes, emails or IDs from the database. It gives one
intent of CP-4 or none, as one flat object whose unused fields are null. The server parses it with the same schema. An ID in it
is refused: the model may give `name` or `about: true`, and `about` only with a customer on the screen. A `name` and a `body` must
stand word for word in the member's sentence, from the start of a word to the end of one; anything else is refused as not
understood. Upper and lower case may differ, and then the member's own spelling is used. An apostrophe joins a word ("can" is not
part of "can't"), except before a last "s", and marks alone are no words.

**CP-15 A model never writes at once.** `stop_agents` and `draft_reply` from a model become a `choice` card, with the exact
customer and body for a draft. CP-7 finds the customer first, and each button carries the `contactId`. The tap runs it. Reads run
at once.

**CP-16 Agreement first.** Before the first call the app names the provider and says what is sent. The member taps Agree. The
agreement is bound to the tenant, the member, the provider and the version of the wording. The server checks it in the
transaction that reserves the call, under a lock, and again before the answer is used, and asks again when the provider or the wording changes. It
can be taken back in Account. Without it no sentence leaves the hub.
- Who turns it on: every kind is off by default (`agents.md` G-14). An owner's Agree also turns the kind on, in the same
  transaction. Staff can agree once it is on; before that they are refused (`disabled`). A stopped kind refuses everyone
  (`tenant_killed`) until an owner resumes it, and so does the tenant's stop (G-28). An owner who takes their own agreement back leaves the kind on for the team. Turning
  it off for everyone is the kind's stop, `/v1/agents/companion/kill`. The settings route cannot turn the kind on
  (`kind_not_available`), because nobody has read the wording there.
- `GET /v1/companion` answers `model` when `COMPANION_MODEL=on`: `provider`, `wordingVersion`, `agreed`, and `state`, which is `on`,
  `off` (only an owner's Agree turns it on) or `stopped`. `POST /v1/companion/agreement` names the provider and the version the
  member read; other values than the current ones are refused (`disclosure_changed`). `DELETE /v1/companion/agreement` works
  with the switch off too. The app asks only when it knows the wording of that version. It asks under an
  answer that says it did not understand, and in Account. Agree there asks the same sentence again; "Not now" holds until the app
  starts anew or the member signs out.
- Each answer that used a model carries `reportId`, the `subject_id` of its request in `agent_model_calls`. The ID comes from the turn's
  random key, so only who saw the answer has it; the report names the member who sent it. "Report this answer" sends that ID
  and one reason of a closed list (`wrong_meaning`, `wrong_customer`, `harmful`, `other`) to `POST /v1/companion/reports`, and no
  text. The report is an action and is kept as actions are.
- A read-only plan may take an agreement back and report.
- `companion_agreements` holds the member, the provider, the version and the time. It has its row in `data-retention.md` DR-18 and
  goes with the member and the business.

**CP-17 Cost and lane.** A new agent kind `companion` on the `personal_data` lane (`agents.md` G-14, G-18, revision 9), under the
seat `chief_of_staff`. Its principal issues only its cost warning: every intent runs as the member.
Each call is reserved and settled under G-15, G-22 and the plan gate PL-27, with 300 output tokens at most and a time limit of
4 seconds. Nothing is awaited between the reservation and the call, and the settlement does not end with the member's request. The reservation is bound to the tenant, the member and the turn's key and is used once: a retry never pays
twice and gets the answer of CP-3. The same goes for a cap, a budget or a provider that refuses.
The member waits for this call, so the API makes it and not a worker. The API therefore holds `AGENT_MODEL_PERSONAL_DATA`,
`CEREBRAS_API_KEY` and `CEREBRAS_MODEL`, and refuses to start with `COMPANION_MODEL=on` and an incomplete set. Every other model
variable stays with the workers. The dashboard is deployed before `COMPANION_MODEL` is turned on: an older one does not know
the kind in the action log.

## Slice 3: voice

**CP-18 Listening.** A tap on Talk starts it, and nothing else does: no wake word, no listening in the background. The phone's own
recognition runs with the setting that forbids the network, in English. The app makes no recording, and neither sound nor words are
stored or logged. The box says it waits until the microphone is open, and gives up after 8 seconds if it never opens. While it listens
the box says so and shows the words as they are heard, with Done and Cancel.
- It ends by Done, by a pause (CP-19), after 60 seconds, or after 8 seconds without a word. Cancel, leaving Home, the app going to the
  background, a call or another interruption, and sign-out throw the words away and send nothing.
- The phone asks for the microphone at the first tap, not before. iOS asks for nothing else, because recognition on the phone needs no other
  permission. After a refusal the box says so and offers the phone's settings.
- Where the phone cannot do it, the box says why in one line and typing goes on: no recognition or no English on this phone, or on an
  iPhone possibly that Dictation is off. A build without the speech module shows no Talk button.
- The names on the screen are given to the recogniser as hints. They stay on the phone.

**CP-19 The sentence.** The app itself decides that the speaker is done: 700 ms after the last new word, or 1,600 ms when the words begin like a
reply, because people stop to think while they dictate. The words are then sent once, as a typed sentence is, with their own key;
"Try again" repeats them with that key; the same words said again are a new sentence. What stood in the box stays there. The answer shows "You said: …", and Edit puts those words in the box.
A name that was heard wrong finds nobody or gets a choice, as a typed one does (CP-7): the companion never picks the nearest name.
A draft is saved at once under the rule of CP-6 also when it was spoken: it is private, the exact words are on the card, and Undo is there.

**CP-20 Speaking.** The answer to a spoken sentence is read aloud, and no other. Only the server's `text` is read, never what is on a card
or what a customer wrote there, by a voice of the phone. A button stops it, and so do Talk, a new answer, leaving Home, the background and sign-out.
"Read answers aloud" in Account turns it off for the phone. It is silent while a screen reader is on, which reads the answer itself (CP-11).

**CP-21 No decision by voice.** "Yes", "approve it" and "send it" show the cards that wait, as when typed (CP-3, CP-5). Only a tap on the exact
card approves.

**CP-22 Speed.** The goal of ADR 0002 is a median below 800 ms from the end of speech to the first spoken word. The pause of
CP-19 is part of that time, so after a pause the goal is out of reach for now; with Done it is within reach. This is a known gap, not another
definition. The time is measured by hand on real phones for ZSB-75. The app measures nothing and reports nothing.

## Tests

Real Postgres under `zs_runtime` where a rule touches data.

- CP-3: a table of sentences and intents, with "don't stop the agents", "stop the agents tomorrow", a reply whose body holds a
  command, and a colon inside the body.
- CP-4: a tap and a phrase give the same answer and the same `actions` row. Staff get no results. Another tenant's contact ID is not found.
- CP-5: "approve", "yes, send it" and "approve all" change no approval. No intent of the list reaches a denied action.
- CP-6: staff save nothing from a sentence. Undo by another member, after an approval and beside an approval that runs at the
  same time: never a sent reply that says it was undone.
- CP-8: a repeated key saves one draft and one proposal; two at once too. A second customer with the same name between
  two tries changes nothing. Another body under the key is refused. A lost proposal is made by the retry.
- CP-7: none, one, two, six matches; a customer whose name is a command; "%" and "_" in a name.
- CP-3 and CP-19: sentences as a recogniser writes them, with and without marks: "Yes, send it." approves nothing, "10:30" in a body is no
  colon, "tell me about Uma" is no reply.
- CP-18 to CP-20 with a fake ear, mouth and clock: each way to end, a late word after Cancel, a refusal, sign-out while the phone still asks,
  one sentence sent once, silence with a screen reader or the setting off.
- CP-9: every card parses; an unknown kind is left out by the app.
- CP-13 to CP-17 with the fake model only: no call while off, not agreed, stopped or over budget; an ID, an invented body or an
  unknown intent from the model is refused; a write from the model runs nothing; a retry makes no second call, whether the first ended
  `ok`, `invalid` or `error`. Staff cannot turn the kind on. A crossing of 80% leaves the `agent.cost.warn` action.

## Known limits

- English phrases only, and voice in English only.
- Recognition cannot run in the iOS simulator, which has no speech model. It counts as working only after a run on a real iPhone and a
  real Android phone.
- Android, found in the source of the speech module 58.2.0 and to be tried on a phone: when the microphone cannot be opened at all, giving up can
  close the app; when it is lost in the middle of a sentence, the words heard until then are sent.
- Speech gives no address, code or unusual name reliably. Typing stays the way to write those.
- A sentence with two requests is not understood by the phrases, and a model gives one of them at most.
- When the answer of a model is lost on the way, the retry gets the answer of CP-3; the member asks again.
- An Undo that never reached the server leaves the draft; it is in the thread.
- Drafts from the companion go by email only, as every reply does.
- A proposal that another call makes just after an Undo stays pending, as after a discard; approving it is refused (`not_draft`).
