# The companion: talk home, typed first

Status: contract, revision 1 (2026-12-27, ZSB-83). Code follows this file; a change to a numbered rule needs a new
revision of this file first. It serves `docs/vision.md` V-32 to V-34, V-38, D-7 and D-8, and ADR 0002.

Scope: one owner or staff member types to the companion in `apps/owner` and gets cards back. Slice 1 (CP-1 to CP-12)
works with fixed phrases and no model. Slice 2 (CP-13 to CP-17) lets a model understand other wording.

Out of scope, each in a later revision: voice (ZSB-75), first run and connect cards (V-37), the canvas (V-35), giving
tasks to agents by conversation, renaming the companion, and Undo for changes other than a reply draft.

## Decisions

- **A sentence becomes an intent, and only the server acts on it.** An intent is one entry of a closed list with IDs and
  plain values. A phrase, a tap on a card and later a model all end in the same intent, checked by the same schema. So
  there is one path to test.
- **No record of the talk.** The companion is not a chat log (V-32). The server stores no turn: what was done is already in
  `actions` and `approvals`. Nothing new holds a customer's words, so `data-retention.md` needs no new row.
- **A question is a card, not a state.** When a name fits two customers, each button of the card carries a complete intent.
  The server remembers nothing between turns.
- **The server writes every word.** Rejected: letting a model write the answer. A model that writes "sent" is the failure
  that V-38 forbids.

## Slice 1: phrases and cards

**CP-1 The turn.** `POST /v1/companion/turns` with an `Idempotency-Key`, for member sessions only. MCP, automation tokens
and agents have no such route. The body is `{ zone, say, about? }` or `{ zone, intent }`. `say` is 1 to 5,200 characters
after trimming. `zone` is an IANA zone. `about` is the contact ID of the customer card on the screen. The answer is
`{ intent, text, cards }`: the intent the server understood (null when it understood none), one line of text, and at most 4 cards.

**CP-2 Off by default.** Without `COMPANION=on` the route is 404. `GET /v1/companion` answers `{ on }` to a member, always, so the
app can hide the box.

**CP-3 The phrase match.** It is a pure function of the text and `about`. It lowers the case, folds curly quotes and spaces, and drops
"please" and end punctuation. The whole sentence must fit a pattern; a part of it never counts, so "don't stop the agents"
stops nothing. English only. The text after the colon of a reply is taken exactly as typed. A text that fits nothing gets
`intent: null`, says so, and shows a `choice` card with what can be asked. It never guesses.

**CP-4 Intents.**

| Intent | Values | Does | Permission |
|---|---|---|---|
| `help` | none | says what can be asked | member |
| `briefing` | none | reads the briefing (`inbox-home.md` H-9); does not open it (H-10) | `inbox.drafts` |
| `approvals` | none | reads what waits (`approvals.md` A-11) | member, own requests for staff |
| `inbox` | none | reads the latest threads, those that wait first | `inbox.drafts` |
| `bookings` | `day`: `today`, `tomorrow` or `week` (the next 7 local days) | reads confirmed bookings | `calendar` |
| `results` | none | reads this week against last week | `reports` |
| `customer` | `contactId`, or `name` | reads the customer, their next booking and thread | `customers` |
| `agents` | none | reads whether the agents are stopped | `inbox.drafts` |
| `stop_agents` | none | runs `agent.tenant.stop` at once (`agents.md` G-28) | `inbox.drafts` |
| `draft_reply` | `contactId` or `name`, and `body` | saves a reply draft and its proposal (`inbox-home.md` I-5) | `inbox.drafts` |
| `undo_draft` | `replyId` | discards that draft and withdraws its proposal (I-7) | `inbox.drafts` |

The member acts as themselves, through the session methods the dashboard uses. The companion has no login, role or
principal of its own. A member without the permission is told so, and no card shows what they may not see.

**CP-5 What never happens from words.** There is no intent that approves, sends, publishes, connects, pays, deletes, resumes the
agents or moves a booking. "Approve", "yes", "send it" and the like are the intent `approvals`: the cards, with the sentence that
only a tap on the exact card approves. No intent queues an `order_reply` task (`agents.md` G-24).

**CP-6 What runs at once.** Two writes only. `stop_agents` (D-7: queued work can be stopped at once); the way back is the
Resume button, which calls the existing route with the revision the card showed. `draft_reply` is private: nothing goes to the
customer before an owner taps Approve on the exact words. Its card shows Undo for 60 seconds, which is `undo_draft`; afterwards Discard
stays on the draft in its thread. Undo of a draft that was approved meanwhile is refused and says why.

**CP-7 Which customer.** A name matches a contact when it equals the display name, or one or more whole words of it from the
start of a word, without regard to case. "them", "him" and "her" mean `about`. No match says so. One match is used. Two to five give a
`choice` card whose buttons carry the full intent with the `contactId`, the body included. More than five ask for more of the name.
For `draft_reply`, one match by part of a name also gives a `choice` card and saves nothing until the tap.

**CP-8 Keys.** A write uses a key derived from the caller's key with the reserved prefix `companion:`. A lost answer is asked
again with the same key and replays the write. A tap on a choice is a new turn with a new key.

**CP-9 Cards.** Each card has a `kind` and a strict schema in `@zs/contracts`, and the server parses every card before it answers.

| Kind | Shows | Buttons |
|---|---|---|
| `briefing` | the lines of H-9, or the setup step | each line opens its screen |
| `approvals` | how many wait, and up to 3 as the approval reads give them | the same decision card as the Approvals tab |
| `threads` | up to 5 thread summaries | opens the thread |
| `bookings` | up to 10 bookings in time order, and whether more exist | none |
| `results` | the week's results | none |
| `customer` | name, email, phone, next booking | opens the thread, when there is one |
| `agents` | running or stopped, since when, how many sends are held | Resume, for who may |
| `draft` | the customer, the exact subject and body, the reply's status | opens the thread; Undo |
| `choice` | up to 5 buttons, each a label and a complete intent | sends that intent |

No card holds HTML, a URL or a word from a model. The app reads cards one at a time and leaves out a kind it does not
know, so an older app still shows the rest.

**CP-10 True words.** `text` is written by the server after the read or the commit, from the record it returns. "Saved",
"stopped" and "discarded" are said only then. A failed step says that it failed and what is unchanged. A figure in `text` is the
card's own figure.

**CP-11 The screen.** The companion is on Home, under the label "AI companion", and says once per phone that it is an AI and
that it can make mistakes. The answer takes the place of the briefing; it is not added below older answers. A Back button
brings the briefing back. The box keeps what was typed until the server answered. While a turn runs, a second one cannot
start. Sign-out clears the answer and the text. Every button is at least 44 points, and a screen reader hears the new `text`.

**CP-12 No trace.** `say`, names and bodies are in no log line, error or metric. An error of the route names fixed words only.

## Slice 2: other wording

**CP-13 When a model is asked.** Only when the phrase match found nothing, `COMPANION_MODEL=on`, the member agreed (CP-16) and
the agents are not stopped. In every other case the phrases work as in slice 1.

**CP-14 What the model gets and gives.** It gets the member's sentence, the local date, whether a customer is on the screen, and the
list of intents. It gets no record: no names, notes, emails or IDs from the database. It gives one intent of CP-4 or none. The
server parses it with the same schema, and an ID in it is refused: the model may only give a `name`.

**CP-15 A model never writes at once.** `stop_agents` and `draft_reply` from a model become a `choice` card with that one
intent, and the exact words for a draft. The tap runs it. Reads run at once.

**CP-16 Agreement first.** Before the first call the app names the provider and says what is sent. The member taps Agree. It is
stored per member with its time and the wording version, and can be taken back in Account. Without it no sentence leaves the
hub. Each answer that used a model has "Report this answer", which sends a fixed reason and no text.

**CP-17 Cost and lane.** A new agent kind `companion` on the `personal_data` lane (`agents.md` G-14, G-18; that file gets its own
revision). Each call is reserved and settled under G-15 and G-22 with 300 output tokens at most and a time limit of 4 seconds. A
retry with the same key never pays twice. When a cap, a budget or the provider refuses, the answer is that of CP-3.

## Tests

Real Postgres under `zs_runtime` where a rule touches data.

- CP-3: a table of sentences and intents, with "don't stop the agents", "stop the agents tomorrow", a reply whose body holds a
  command, and a colon inside the body.
- CP-4: a tap and a phrase give the same answer and the same `actions` row. Staff get no results. Another tenant's contact ID is not found.
- CP-5: "approve", "yes, send it" and "approve all" change no approval. No intent of the list reaches a denied action.
- CP-6, CP-8: a repeated key saves one draft and one proposal; two at once too. Undo after an approval is refused.
- CP-7: none, one, two, six matches; a customer whose name is a command; "%" and "_" in a name.
- CP-9: every card parses; an unknown kind is left out by the app.
- CP-13 to CP-17 with the fake model only: no call while off, not agreed, stopped or over budget; an ID or an unknown intent from the
  model is refused; a write from the model runs nothing.

## Known limits

- English phrases only.
- A sentence with two requests is not understood in slice 1.
- An Undo that never reached the server leaves the draft; it is in the thread.
- Drafts from the companion go by email only, as every reply does.
