import { expect, test, type Page } from "@playwright/test";
import type { ZsApi } from "../src/lib/api";
import {
  actAs, btn, clickBtn, clickLnk, dlg, expectAlert, expectGone, expectIdle, expectInvalid, expectNoOverflow, h1, lnk, navTo, openAccountItem, openAccountMenu,
  openPage, region, seriousAxe, shot, tid, writes,
} from "./helpers";

// data-retention.md DR-5, DR-9, DR-13, DR-14: both requests with their way back, from the screens an owner uses.
const NAME = "Marguerite Okafor", BUSINESS = "Halden & Rowe Fine Jewelry", TITLE = "Delete this business";
const customer = (page: Page) => tid(page, "customer-erasure"), business = (page: Page) => tid(page, "business-erasure");
/** The browser says so too, because what a person presses offline must not wait there for the connection. */
const signal = (page: Page, name: "offline" | "online") => page.evaluate((event) => {
  window.__zsDemo!.setOffline(event === "offline"); window.dispatchEvent(new Event(event));
}, name);
/** Back in this tab after something else: it reads again. */
const comeBack = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
const OFFLINE = "You look offline. Check your connection and try again.";
async function openCustomer(page: Page) {
  await page.goto("/customers");
  await clickLnk(page.getByRole("main"), NAME);
  await expect(h1(page, NAME)).toBeVisible();
}

test("an owner asks for the deletion of a customer, and takes it back", async ({ page }, info) => {
  await openCustomer(page);
  // Whoever has an appointment to come, whatever the day of this run.
  const id = await page.evaluate(async () => {
    const api = window.__zsDemo as unknown as ZsApi;
    for (const c of (await api.listContacts()).items) if ((await api.getCustomerErasure(c.id))!.upcomingBookings > 0) return c.id;
    return "";
  });
  await page.goto(`/customers/${id}`);
  const NAME = (await page.getByRole("heading", { level: 1 }).textContent())!;
  const card = region(page, "Delete customer"), dialog = dlg(page, `Delete ${NAME}?`);
  await clickBtn(card, "Delete customer");
  await expect(dialog).toContainText("24 hours after you confirm");
  await expect(tid(page, "delete-customer-facts")).toContainText(/\d+ upcoming appointments? stays? in your calendar/);
  expect(await seriousAxe(page)).toEqual([]);
  await shot(page, "delete-customer", info.project.name);
  await clickBtn(dialog, "Keep customer");
  await expect(btn(card, "Delete customer")).toBeFocused();
  expect(await writes(page, "customer.erasure.request")).toHaveLength(0);

  // Offline it fails at once: a request that waits for the connection could go out after the person changed their mind.
  await clickBtn(card, "Delete customer");
  await signal(page, "offline");
  await clickBtn(dialog, "Delete customer");
  await expectAlert(dialog, OFFLINE);
  await signal(page, "online");
  await expectIdle(page);
  expect(await writes(page)).toEqual([]);
  await clickBtn(dialog, "Delete customer");
  await expect(customer(page)).toContainText(`${NAME} will be deleted on`);
  await expect(customer(page)).toBeFocused();
  await expectGone(dialog, card);
  await expectNoOverflow(page);
  await shot(page, "delete-customer-waiting", info.project.name);

  await actAs(page, "staff");
  await expect(customer(page)).toContainText("will be deleted on");
  await expectGone(btn(page, "Keep customer"));
  await actAs(page, "owner");
  await signal(page, "offline");
  await clickBtn(customer(page), "Keep customer");
  await expectAlert(customer(page), OFFLINE);
  await signal(page, "online");
  await expectIdle(page);
  expect(await writes(page, "erasure.cancel")).toEqual([]);
  await clickBtn(customer(page), "Keep customer");
  await expect(customer(page)).toHaveText(`${NAME} stays. Nothing was deleted.`);
  await expect(customer(page)).toBeFocused();
  await expect(btn(card, "Delete customer")).toBeVisible();
  expect((await writes(page)).map((w) => [w.operation, w.outcome])).toEqual([["customer.erasure.request", "applied"], ["erasure.cancel", "applied"]]);
});

test("an owner asks for the deletion of the business by its name, every page says so, and it can be taken back", async ({ page }, info) => {
  await page.goto("/");
  await openAccountItem(page, TITLE);
  await expect(lnk(page.getByRole("main"), "Export your data")).toBeVisible();
  await expect(tid(page, "erase-wallet")).toContainText("Your wallet holds $41.18.");
  await shot(page, "delete-business", info.project.name);
  const name = page.getByLabel("Type the name to confirm"), ask = btn(page.getByRole("main"), TITLE);
  await ask.click();
  await expectInvalid(name, "Type the name of this business.", true);
  await name.fill("Halden");
  await ask.click();
  await expectInvalid(name, /That is not the name of this business/, true);
  await name.fill(BUSINESS.toLowerCase());
  await signal(page, "offline");
  await name.press("Enter");
  await expectAlert(page.getByRole("main"), OFFLINE);
  await signal(page, "online");
  await expectIdle(page);
  expect((await writes(page, "business.erasure.request")).map((w) => w.outcome)).toEqual(["rejected"]);
  await name.press("Enter");
  await expect(business(page)).toContainText("This business and everything in it will be deleted on");
  await expect(business(page)).toBeFocused();
  await expectGone(name);
  await expectNoOverflow(page);
  expect(await seriousAxe(page)).toEqual([]);

  await navTo(page, "Customers");
  await expect(business(page)).toContainText("will be deleted on");
  await shot(page, "delete-business-waiting", info.project.name);
  await actAs(page, "staff");
  await expect(business(page)).toContainText("will be deleted on");
  await expectGone(btn(page, "Keep this business"));
  await openAccountMenu(page);
  await expectGone(page.getByRole("menuitem", { name: TITLE }));
  await page.keyboard.press("Escape");
  await actAs(page, "owner");
  await clickBtn(business(page), "Keep this business");
  await expect(business(page)).toHaveText("This business stays. Nothing was deleted.");
  await expect(business(page)).toBeFocused();
  await navTo(page, "Inbox");
  await expectGone(business(page));
  await openAccountItem(page, TITLE);
  await expect(name).toHaveValue("");
});

test("says what to close first, also when it was opened a moment ago, and why a deletion stopped", async ({ page }, info) => {
  await openPage(page, "/account/delete", TITLE);
  await page.evaluate(() => window.__zsDemo!.openElsewhere(["plan", "mailbox"]));
  await page.getByLabel("Type the name to confirm").fill(BUSINESS);
  await clickBtn(page.getByRole("main"), TITLE);
  const list = tid(page, "erase-close-first");
  await expect(list).toContainText("Your plan renews by itself. End it first.");
  await expect(list).toContainText("Contact support to disconnect it.");
  await expect(page.getByRole("heading", { name: "Close these first" })).toBeFocused();
  await expectGone(page.getByLabel("Type the name to confirm"));
  await shot(page, "delete-business-close-first", info.project.name);
  await clickLnk(list, "Open Plan");
  await expect(h1(page, "Plan")).toBeVisible();

  await page.evaluate(async (name) => {
    window.__zsDemo!.openElsewhere([]);
    await (window.__zsDemo as unknown as ZsApi).requestBusinessErasure(name, { idempotencyKey: crypto.randomUUID() });
    window.__zsDemo!.stopBusinessErasure(["plan"]);
  }, BUSINESS);
  await openAccountItem(page, TITLE);
  await expect(tid(page, "erasure-stopped")).toContainText("and nothing was deleted, because this was open: your plan.");
  await expectGone(tid(page, "business-erasure-stopped"));
  await navTo(page, "Customers");
  await clickLnk(tid(page, "business-erasure-stopped"), "See why");
  await expect(page.getByLabel("Type the name to confirm")).toBeVisible();
});

test("a deletion that has started cannot be taken back", async ({ page }) => {
  await openCustomer(page);
  await clickBtn(region(page, "Delete customer"), "Delete customer");
  await clickBtn(dlg(page, `Delete ${NAME}?`), "Delete customer");
  await expect(btn(customer(page), "Keep customer")).toBeVisible();
  await page.clock.setFixedTime(new Date(Date.now() + 25 * 3_600_000));
  await clickBtn(customer(page), "Keep customer");
  await expect(customer(page)).toContainText(`${NAME} is being deleted now. This cannot be taken back.`);
  await expectGone(btn(page, "Keep customer"));
  await expect(customer(page)).toBeFocused();
});

test("a request whose answer was lost can be taken back, and the next one is a new request", async ({ page }) => {
  await openCustomer(page);
  const card = region(page, "Delete customer"), dialog = dlg(page, `Delete ${NAME}?`);
  for (const time of [1, 2]) {
    await clickBtn(card, "Delete customer");
    if (time === 1) await page.evaluate(() => window.__zsDemo!.loseNextResponse());
    await clickBtn(dialog, "Delete customer");
    await expect(customer(page)).toContainText(`${NAME} will be deleted on`);
    await expect(customer(page)).toBeFocused();
    await expectGone(dialog, card);
    if (time === 1) await page.evaluate(() => window.__zsDemo!.loseNextResponse());
    await clickBtn(customer(page), "Keep customer");
    await expect(customer(page)).toHaveText(`${NAME} stays. Nothing was deleted.`);
    await expect(customer(page)).toBeFocused();
    // Nothing opens by itself.
    await expect(btn(card, "Delete customer")).toBeVisible();
    await expectGone(dialog);
  }
  expect((await writes(page)).map((w) => [w.operation, w.outcome]))
    .toEqual([1, 2].flatMap(() => [["customer.erasure.request", "applied"], ["erasure.cancel", "applied"]]));
});

test("follows what another owner does meanwhile", async ({ page }) => {
  await openCustomer(page);
  const card = region(page, "Delete customer"), dialog = dlg(page, `Delete ${NAME}?`), id = page.url().split("/").at(-1)!;
  const elsewhere = (what: "ask" | "keep") => page.evaluate(async ([contact, name]) => {
    const api = window.__zsDemo as unknown as ZsApi, options = { idempotencyKey: crypto.randomUUID() };
    if (name === "ask") await api.requestCustomerErasure(contact!, options);
    else await api.cancelErasure((await api.getCustomerErasure(contact!))!.request!.id, options);
  }, [id, what]);
  // They ask while the question is open here.
  await clickBtn(card, "Delete customer");
  await elsewhere("ask"); await comeBack(page);
  await expect(customer(page)).toContainText(`${NAME} will be deleted on`);
  await expect(customer(page)).toBeFocused();
  await expectGone(dialog, card);
  // They took it back first, and this page did not know.
  await elsewhere("keep");
  await clickBtn(customer(page), "Keep customer");
  await expect(customer(page)).toHaveText(`${NAME} stays. Nothing was deleted.`);
  await expect(customer(page)).toBeFocused();
  await expectGone(dialog);
  // They ask once more and it runs. This page says nothing false about somebody who is gone.
  await elsewhere("ask"); await comeBack(page);
  await expect(customer(page)).toContainText(`${NAME} will be deleted on`);
  await page.evaluate(() => window.__zsDemo!.switchErasures(false)); await comeBack(page);
  await expectGone(customer(page), card);
});
