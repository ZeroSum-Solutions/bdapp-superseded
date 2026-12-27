# Owner app: sign-in and the first screens on iOS and Android

Status: contract, revision 8 (2026-12-27, ZSB-84). Revision 2 adds OA-11 and OA-12, revision 3 OA-13, revision 4 the companion on Home, revision 7 the customers (OA-14; 5 and 6 are the order replies), revision 8 the calendar (OA-15). Code follows this file; a change to a numbered rule needs a
new revision of this file first. ADR 0001 decides one Expo app for the owner; this file says how the
first part of it works. The companion (ADR 0002) and store
releases come in later revisions.

Scope: `apps/owner`, the `/api/app/*` routes of the dashboard's server, and the answers they share in
`@zs/contracts`.

Out of scope: sign-up (`sign-up.md`), which stays on the web; the calls the app makes once signed in,
which are the same `/v1` API that the dashboard uses.

## Decisions

- **A code, not a link.** A link in an email opens a browser, and the session then belongs to the
  browser. A code typed into the app works on every phone and needs no associated domain.
- **The dashboard's server signs the phone in.** It already holds the Supabase settings and the shared
  attempt limiter, and masks who has an account. The app therefore holds no key of any kind, and there is one
  place to change when the limits change.
- **The app then calls the API itself** with the session's access token. The API checks that token on
  every call, as it does for the dashboard, so it needs no new trust.

## Rules

**OA-1 Routes.** All are `POST` with a JSON body of 2 KiB or less, answer `Cache-Control: no-store`, and never set or
read a cookie.

| Route | Body | Good answer |
|---|---|---|
| `/api/app/sign-in` | `email` | 204 |
| `/api/app/verify` | `email`, `code` | 200, a session |
| `/api/app/refresh` | `refreshToken` | 200, a session |
| `/api/app/sign-out` | `refreshToken` | 204 |

A session is `accessToken`, `refreshToken` and `expiresInSeconds`. The app counts from its own clock, so a phone
whose clock is wrong still refreshes on time.

**OA-2 Not for browsers.** A request with an `Origin` or `Sec-Fetch-Site` header gets 403 before anything
is counted or read. A page therefore cannot use these routes to get tokens it can read.

**OA-3 Limits.** `sign-in` and `verify` each take one attempt from the limiter that the web sign-in uses, for the
same client address and the same total, before the body is read. With the limiter off or
unreachable both are closed (502). The total for everyone (30 in 15 minutes by default) also bounds
how many codes can be guessed: a code has 6 to 10 digits and lasts at most an hour.

**OA-4 Who has an account stays hidden.** `sign-in` answers 204 for a known address, an unknown one and one
that asked too often. `verify` answers 401 `code` for a wrong code, an old code and an unknown address.

**OA-5 No workspace.** When the code is right and the person belongs to no business, `verify` ends the new session
and answers 403 `no_workspace`. The app says to finish on the web.

**OA-6 Refresh.** 401 `signed_out` means that the session is over, and only then does the app forget it. Any
other failure (429, 5xx, no answer) is 502 `unavailable`, and the app keeps its session and tries later. The app
sends one refresh at a time.

**OA-7 Sign-out.** The server ends the session at Supabase, for this phone only. A session that had already
ended counts as done. When Supabase cannot be reached the answer is 502 and the phone stays signed in, so the
owner knows it did not work. An access token already handed out stops working within the API's
session cache (5 seconds by default, 30 at most), because the API checks that its session is alive.

**OA-8 On the phone.** Tokens live only in the system's secure store (Keychain or Keystore), readable
only while this device is unlocked and never moved to another one in a backup. They are never logged. Signing
out, or a 401 `signed_out`, clears them together with everything that was read for that person.

**OA-9 The app decides nothing.** What waits, who may decide and what runs come from the server
(`approvals.md` A-7, A-12). An approval can be approved in the app only when its card shows everything that will happen;
any other card can only be rejected there. A decision keeps one idempotency key until the server
has answered it for good, so a lost answer never runs an action twice.

**OA-10 Look.** `design/DESIGN.md` is the source. Its values are in one module (`apps/owner/src/ui/theme.ts`), and a test
compares that module with the file.

**OA-11 Screens.** Six tabs and their pages: Home (the briefing, and the week's results for a member with the `reports`
permission), Inbox, Approvals, Calendar (OA-15), Customers (OA-14), Account, and a conversation. A member sees only the steps their permissions allow. When someone
else acted on a reply first, the app says so and shows the thread as it now is. Everything else opens on the web.
When the server says that the companion is on, Home also shows it (`companion.md` CP-11), and its answer takes the place of the
briefing and the results. A card kind that this version of the app does not know is left out, and the answer's text still shows.

**OA-12 No tap lands on the wrong card.** When the list of approvals changes, its decision buttons do nothing for 800 ms,
so a second tap cannot decide the card that moved up. The approvals in an answer of the companion follow the same rule.

**OA-13 Alerts.** `approvals.md` A-21 holds the rules. A tap on an alert opens Approvals with that approval first, also after
a start of the app or a sign-in. One that no longer waits, or that this member cannot see, says so. The app takes an alert only
in the exact form of A-19, and each one once: after a sign-in it leads again only if the owner had not seen where it led. Account turns alerts on and off, and Home says when they are off.

**OA-14 Customers.** The tab lists the customers by name, a page at a time, and searches name, email and phone on the server.
A customer's page shows the record: how to reach them, their deals with the stage of each, the appointments that have not
ended, and what they said about marketing. Deals and appointments are read apart from the record, so one that this member may not
see, or that fails, says so in its own card and hides nothing else. What a member may no longer see leaves the screen. Each shows the first 20 and says when there are more.

A member can add a customer with an email or a phone number. The server finds or creates the record (`crm.md` C-5 to C-7), and
the app says which of the two it was. The save keeps one idempotency key until the server has answered it for good or the app is closed, so after a
lost answer the same details give the same result, and a customer who was new is not called an existing one. A result that comes
after the member left the form is said, and moves them nowhere. The app never records a marketing permission.

The pipeline board, new deals, company details, past appointments and the link to a Faire retailer stay on the web: the board and
the lookup need room or cost money, and the others are not daily work on a phone.

**OA-15 Calendar.** The tab shows one day of one calendar: its appointments and its open times. A week strip moves the day, and a
business with more than one calendar can switch between them. Days and times are those of the chosen calendar, not of the phone, and
the screen names the time zone when the phone is in another one. A day with more appointments than one page holds says so.

An appointment's page shows its time, its state and its customer. A member can mark it completed or a no-show once it has started,
and cancel it until it ends, with an optional reason and the choice to email the customer. The app says what the server
answered about that email, and never that an email arrived. A member with the `customers` permission can also set, change or remove the
customer, but not on an appointment that came from the website.

A member can book an open time from the server's list. The app says "Booked" only after the server's answer. Each time of a calendar keeps one
idempotency key until the server has answered it for good or the app is closed, so a lost answer never books twice. A time that someone else took is said, and the
open times are read again. The customer is linked after the booking, as a second step: when only that step fails, the app says that
the time is booked without the customer, and never sends the booking again. What a member may no longer see leaves the screen.

Opening hours, the booking page and its embed code, and calendar connections stay on the web: they are set up once, not used daily.

## Release steps

1. The Supabase "Magic Link" email template must also show the code (`{{ .Token }}`). Until it does, an owner
   gets the email and finds no code in it. The link in it keeps working for the web.
2. The dashboard's server must be deployed before an app build that uses these routes.
3. `EXPO_PUBLIC_DASHBOARD_URL` and `EXPO_PUBLIC_API_URL` are set at build time. Both are public addresses.
4. Alerts: apply the migration, deploy the workers with `APP_ALERTS=on`, then the API with `APP_ALERTS=on`, then ship the app. The store
   build needs its Apple push key and Google (FCM) key in the Expo project. `apps/api/README.md` ("Approval alerts") has the steps.

## Test map

| Rule | Test |
|---|---|
| OA-1 to OA-7 | `apps/dashboard/test/app-sign-in.test.ts` |
| OA-6, OA-8 | `apps/owner/test/session.test.ts` |
| OA-9 | `apps/owner/test/approvals.test.ts` |
| OA-10 | `apps/owner/test/theme.test.ts` |
| OA-11 | `apps/owner/test/api.test.ts`, `apps/owner/test/thread.test.ts`; the screens were checked by hand in the iOS simulator |
| OA-11 (companion) | `apps/owner/test/companion.test.ts`; the screen was checked by hand in the iOS simulator |
| OA-13 | `apps/owner/test/alerts.test.ts` |
| OA-14 | `apps/owner/test/customers.test.ts`; the screens were checked by hand in the iOS simulator |
| OA-15 | `apps/owner/test/calendar.test.ts`; the screens were checked by hand in the iOS simulator |
| OA-12 | None yet: it is in the screen, checked by hand |

## Known limits

- An attacker who fills the total limit stops new sign-ins for 15 minutes, on the web and in the app. People who are
  signed in notice nothing.
- `refresh` and `sign-out` are not counted. Their tokens cannot be guessed, but a flood of false ones uses the
  dashboard server's own allowance at Supabase, as a flood of false cookies already does.
- When a session ended (nobody signed out) and the owner of another business signs in and turns alerts on, the phone can get
  both businesses' alerts. They never say what they are about, and turning alerts off on the phone stops both.
