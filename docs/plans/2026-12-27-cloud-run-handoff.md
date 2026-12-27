# Cloud run handoff, 27 December 2026

What the cloud run of `2026-12-23-cloud-run.md` left unfinished, where it is, and how to go on. Switchyard replaces
this project (see `AGENTS.md`), so none of this is planned work. It is here so that it can be picked up or reused.

State on 27 December 2026, 22:00 UTC: `main` is at `6f5aae7` and its checks are green. Everything the run built is on
GitHub, on `main` or on a branch below. The cloud ran none of the unfinished work against a hosted system.

## Open questions for the owner

1. **Retention periods.** Keep money records for 7 years and proof of consent to a text-back for 4 years? The builder
   chose both as defaults. They are not legal advice. The review of #200 wants them confirmed before slice 4 of the
   data deletion. The numbers are in `docs/requirements/data-retention.md` and, on the branch, in `delete-view.tsx`.
2. **Tester codes.** Should a bought plan win over a tester's 14 free days? Part 2 does this. No decision covers it.

## Unfinished work

The migrations of the data deletion, the website tasks, #206 and #207 are older than the newest one on `main`
(`20261227200000`). Give each a later time before it merges, unless it already ran in production under its old name.
Keep their order, and change the name in `apps/api/README.md` and `docs/requirements` too.

Two tickets of the plan have no code to resume: Go live (ZSB-26, see #176) and the command box (ZSB-34; the owner app's
companion, #210, is the nearest thing to it).

### Data deletion and retention (ZSB-31)

The contract is on `main` (#200, `data-retention.md`). Six steps are built, tested and reviewed once. Each branch
contains the one before it, so `cloud/retention-periods` holds them all. No pull request is open.

| Slice | Branch | Head | Migration | Lines added |
|---|---|---|---|---|
| 2. Lock receipts, ask for a deletion | `cloud/erasure-requests` | `36db6e6` | `20261225090000` | 787, without the contract |
| 3. Delete one customer | `cloud/erase-customer` | `66cae86` | `20261225100000` | 1,188 |
| 4. Run it when the wait is over | `cloud/erasure-worker` | `62faccc` | `20261225110000` | 543 |
| 5. Delete a whole business | `cloud/erase-business` | `2b4ff41` | `20261225120000` | 991 |
| 6. The screens | `cloud/erasure-screens` | `38e5eeb` | none | 856 |
| 7. Old copies and unused sign-ups | `cloud/retention-periods` | `863c397` | `20261225130000` | 587 |

To go on:

1. Merge `main` into slice 2. Thirteen files conflict today, among them `plans.md`, `plan-gate.ts`, `policy.ts`,
   `session.ts`, `errors.ts`, `app.ts` and `permissions.test.ts`.
2. Run the db, core and API suites, open the pull request and land it. Then merge the finished slice's branch into the
   next one, and `main` after that. In the other order the same thirteen conflicts come back in every slice.
3. Slices 3 and 5 are well over the plan's 800 lines. Slice 5 splits into the database function with its tests, then the
   worker, API and docs.
4. Slice 6 was built before #195. Its review found that a tab opened for company A could delete company B. #195 stops
   such a tab on every page, so slice 6 has no fix of its own. After the merge, test that on the deletion screens.
5. Only slice 7 has `ZSB-31` in its title, because it completes the ticket.

Last checks: slice 7 passed 160 db, 1,531 core and 431 API tests at `2f21a55`. After its review fixes (`863c397`) only
the affected files ran. The layout and accessibility tests did not run again after the last fix to slice 6. A trial
business with 160,000 customers was deleted in 403 steps and 156 seconds.

To switch it on: `ERASURE_WORKER` with `ERASURE_CRON_SCHEDULE` first, then `ERASURES` (`apps/api/README.md` on the
branch). **Take a backup before that.** Even with `ERASURES` off, the worker's first call empties the request copies,
events, and message and webhook bodies of every business that are older than 90 days, and deletes the users of sign-ups
that nobody finished within 30 days. That cannot be undone.

### Tester codes, parts 2 to 4 (ZSB-69)

Part 1 is on `main` (#199). Branch `cloud/tester-codes`, head `5f35358`. All parts are built, reviewed once and fixed.

| Part | Commit | What |
|---|---|---|
| 2 | `8e81299` | A paid plan wins over a tester's grant. The plan page says what a trial charges, when, and how to stop it |
| 3 | `f28bb2c` | `db:tester-codes` and `db:hosted-tester-codes`: issue, list and revoke. A dry run prints a digest, and the apply needs it. The worker erases the address of an unused code 30 days after it expired |
| 4 | `5f35358` | The field "I have a tester code" on the plan page |

To go on:

1. Put one commit at a time on `main`, in order, each as its own pull request. Leave out `ded5255` and `bba37da`: they
   are #199.
2. Expect conflicts in `plans.md` (revision numbers) and `plan-gate.ts` (use its `entitledStatus` helper), and for part
   4 also in the demo adapter, `errors.ts` and `api-proxy.test.ts`.
3. Run `pnpm release:checks` after a change to `plan-gate.ts`. Each guard's text must occur once in its file.
4. Deploy part 2 in this order: the dashboard, then the API and the workers. An older dashboard refuses the new
   `source: "tester"`.
5. Last, on preview: a new sign-up is refused a draft, uses a code and gets one.

Known gap: if part 3's script is stopped by hand during the apply, its receipt stays empty. Look at `--list` then.

### Public sign-up, part 4 (ZSB-27)

Parts 1 to 3 are on `main` (#162, #198, #203, #204), switched off. Part 4 is the live browser test. It is on
`cloud/sign-up-live`, head `b075e83`, and completes the ticket.

1. Move only the last two commits (`66351ad`, `b075e83`) to `main`. The two before them are #204.
2. Three files conflict. `e2e/live/sign-up.spec.ts` exists on `main` with two tests for sign-up off: keep all tests in
   the one file. In `sign-up.md` keep both rows of the test table. The third is `e2e/live/fake-gotrue.ts`.
3. Run `pnpm --filter @zs/dashboard e2e:live`. It last passed before the final fix to #204: 73 passed, 9 skipped.

### Website tasks, follow-up to #180 (ZSB-28)

Branch `cloud/browser-small-limits`, two commits after `526aaeb`, head `4d37adb`. It closes the three accounting gaps
in the [review of #180](https://github.com/ZeroSum-Solutions/bdapp-superseded/pull/180#issuecomment-8020711541). **It
must land before a real model executor is connected.** Nothing depends on it before that.

The review of the branch left five small points, all still open:

1. `packages/core/src/browser/service.ts`, `closeStalledRuns`: one run that cannot be closed ends the whole sweep. Catch
   the error of each run, go on, and throw the first one after the loop. Test it with the older run's wallet locked.
2. `packages/core/src/agents/shared.ts`, `MAX_USAGE_TOKENS`: the comment says the database could not store more. That is
   true only above 2,147,483,647.
3. The text for the company's daily limit blames the plan after a day. Other agents may be using the limit up. It is in
   `browser-tasks.ts`, `agents.spec.ts` and `demo-browser.test.ts` of the dashboard.
4. `browser-tasks.md`, revision 4 and BT-9: "a step takes one bill at most" holds only for reports that come after the
   lease or the run ended.
5. `packages/core/test/edge-helpers.ts:216`: the comment says that real hooks fill in the last step. They no longer do.

Then `git rebase --onto origin/main 526aaeb` (one conflict today, `agents.md`), give `20261224090000` a later time, and
run the typecheck and the browser, agent and Python runner tests. Deploy the migration before the API.

### Closed because Switchyard replaces them

Closed on 27 December without a merge. Each pull request has its own description and tests, and all but #221 a deploy
order.

- Connections and order replies: #207, #214, #215, #216, #217 and #218, stacked in that order.
  `feat/order-code-screens` holds them all. #215 and #217 change rule C-31, which the owner has not accepted.
- The owner app's calendar: #221, `feat/owner-calendar`. Its description lists what nobody has checked.

### Still open

- #206, `claude/project-thread-viy795`: load a checked prospect package and read campaign totals without names. It is
  green and has no conflict. Its migration has to be in production before its code. As of 26 December it still needed
  the outside review, because it adds a token scope.

## Follow-ups on `main`

These block nothing today.

- The clears of
  [#195](https://github.com/ZeroSum-Solutions/bdapp-superseded/pull/195#issuecomment-8049587609),
  [#196](https://github.com/ZeroSum-Solutions/bdapp-superseded/pull/196#issuecomment-8049587994),
  [#197](https://github.com/ZeroSum-Solutions/bdapp-superseded/pull/197#issuecomment-8049441425),
  [#199](https://github.com/ZeroSum-Solutions/bdapp-superseded/pull/199#issuecomment-8049581463) and
  [#201](https://github.com/ZeroSum-Solutions/bdapp-superseded/pull/201#issuecomment-8049588384)
  each list small points, as of 24 December. Nobody has checked since then which of them are still true.
- `packages/core/test/shopify/native-worker.test.ts:219` measures real time, and failed once on a busy runner.
- Before the next model-assisted agent kind: gate `agent.kind.run.start` for it (`plans.md` PL-28, #167).
- Before the first `order_reply` task is queued: extend the Shopify erasure to `agent_tasks` (`agents.md` G-27, #181).
- Move ZSB-28 and ZSB-90 to Done by hand in Plane. Both merged while the link job was broken.

## Before go-live

The cloud cannot see what is deployed. Check that first.

1. Take a backup, then apply migrations before the code that needs them. The deploy order for the run is in
   [this comment on #195](https://github.com/ZeroSum-Solutions/bdapp-superseded/pull/195#issuecomment-8049333503). Also:
   - #166 and #169: migration, dashboard, then API (and for #166 the workers).
   - #173: dashboard, then API and workers together.
   - #208, #209 and #211: see "Before release" or "Release order" in the pull request. #210 has no migration, and
     `COMPANION=on` on the API switches it on.
2. Before #167 is deployed, count the Solo companies that have follow-ups on. They start to draft again. The query is in
   the pull request.
3. Sign-up: raise the hosted Supabase limit on emails per hour to at least 40 above what sign-in needs (SU-8). Set the
   variables of `apps/api/README.md` and `DASHBOARD_SIGN_UP=on`, then build the dashboard again. Preview only: production
   stays closed until ZSB-33. The preview Supabase project is paused.
4. Phone alerts: add the key pair, then try them on a real iPhone and a real Android phone.
5. Order replies: leave `ORDER_REPLIES` off until Shopify has granted access to protected customer data (Level 2), the
   listing's answers are in and the privacy page is live (`connections.md` C-32). Deploy the dashboard before the switch
   goes on, and turn it on in the workers before the API (#171).
6. After the deploy, open one real export in Microsoft Excel, and press "Read aloud" on the briefing on a phone.
7. Do not promote a commit from before #197 on its green release record alone (`release-checks.md`).

## Branches nobody needs

- `cloud/stale-company-tab`: a first version of the tab fix. #195 replaced it. Its one commit, `7dd4624`, is on no other
  branch, and nothing in it is needed.
- `cloud/erasure-requests`, `cloud/erase-customer`, `cloud/erasure-worker`, `cloud/erase-business` and
  `cloud/erasure-screens` only mark the slices. Their commits are all in `cloud/retention-periods`.
- The same holds for `feat/oauth-connections`, `feat/etsy-order-replies`, `feat/faire-order-replies`,
  `feat/order-reply-screens` and `feat/order-codes`. Their commits are all in `feat/order-code-screens`.
