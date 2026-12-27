// Order questions in a conversation and the owner's Faire link, against the demo adapter (connections.md C-44, C-45).
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import type { ZsApi } from "../src/lib/api/types";
import { actAs, clickBtn, expectAlert, expectGone, expectTexts, expectVisible, shot, writes } from "./helpers";

const ID = "5e0c1a2b-7d3f-4c8a-9b1e-000000000001", NAME = /Marguerite Okafor/;
const store = (page: Page, toolkit: string) => page.evaluate(async (t) => {
  window.__zsDemo!.connectManagedNow(t as "etsy");
  await window.__zsQueryClient!.invalidateQueries();
}, toolkit);
const refetch = (page: Page) => page.evaluate(() => window.__zsQueryClient!.invalidateQueries());
const clean = async (page: Page) => {
  expect((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
};
const thread = async (page: Page) => {
  await page.goto(`/inbox/c_${ID}`);
  await expect(page.getByRole("heading", { name: NAME }).first()).toBeVisible();
};

test("C-45: looks an order up from the conversation and says only whether it matched", async ({ page }, info) => {
  await thread(page);
  const card = page.getByTestId("order-question"), number = card.getByLabel("Order number");
  await expectGone(card);
  await store(page, "etsy");
  await expect(card).toBeVisible();
  await clickBtn(card, "Look up order");
  await expectAlert(card, /Enter an order number/);
  await expect(number).toBeFocused();
  await number.fill("9999");
  await clickBtn(card, "Look up order");
  await expect(card.getByTestId("order-outcome")).toContainText("could not match order 9999");
  await expect(number).toHaveValue("");
  await number.fill("#1042");
  await number.press("Enter");
  await expect(card.getByTestId("order-outcome")).toContainText("Order 1042 matches this customer");
  await expect(page.getByText("Here is what we have for your order 1042").filter({ visible: true }).first()).toBeVisible();
  expect(await writes(page, "inbox.order-reply.draft")).toHaveLength(2);
  await card.scrollIntoViewIfNeeded();
  await shot(page, "60-order-question", info.project.name);
  await clean(page);
});

test("C-44: the owner links a Faire retailer, sees who it is first, and can end it", async ({ page }, info) => {
  await page.goto(`/customers/${ID}`);
  const card = page.getByTestId("faire-link"), number = card.getByLabel("Order number");
  await expect(page.getByRole("heading", { name: NAME }).first()).toBeVisible();
  await expectGone(card);
  await store(page, "faire");
  await expect(card).toBeVisible();
  await number.fill("FR000");
  await clickBtn(card, "Find retailer");
  await expect(card.getByRole("alert")).toBeVisible();
  await number.fill("FR7K2M9QXA");
  await clickBtn(card, "Find retailer");
  await expectTexts(card.getByTestId("faire-link-facts"), ["Is this customer Juniper Lane Gifts?", "marguerite.okafor@example.com"]);
  await expect(card.getByRole("group", { name: "Is this customer Juniper Lane Gifts?" })).toBeFocused();
  expect(await writes(page, "connection.buyer-link.create")).toHaveLength(0);
  await card.scrollIntoViewIfNeeded();
  await shot(page, "61-faire-link-confirm", info.project.name);
  await clean(page);
  await clickBtn(card, "Not them");
  await expect(number).toBeFocused();
  await clickBtn(card, "Find retailer");
  await clickBtn(card, "Link retailer");
  await expectTexts(card, ["Linked", "Linked to marguerite.okafor@example.com until"]);
  await expect(card.getByText("Juniper Lane Gifts", { exact: true })).toBeFocused();
  await shot(page, "62-faire-link-linked", info.project.name);
  await clickBtn(card, "End link");
  const dialog = page.getByRole("dialog").or(page.getByRole("alertdialog"));
  await expectTexts(dialog, ["Replies drafted through this link are withdrawn"]);
  await clickBtn(dialog, "End link");
  await expect(number).toBeFocused();
  await page.evaluate(() => window.__zsDemo!.actAs("staff"));
  await refetch(page);
  await expectGone(card);
});

test("C-44: a refused confirmation and a changed address send the owner back to the number", async ({ page }) => {
  await page.goto(`/customers/${ID}`);
  const card = page.getByTestId("faire-link"), number = card.getByLabel("Order number");
  await expect(page.getByRole("heading", { name: NAME }).first()).toBeVisible();
  await store(page, "faire");
  const move = (email: string) => page.evaluate(([id, to]) => window.__zsDemo!.moveBuyerAddress(id!, to!), [ID, email]);
  await number.fill("FR7K2M9QXA");
  await clickBtn(card, "Find retailer");
  await expect(card.getByTestId("faire-link-facts")).toBeVisible();
  await move("m.okafor@example.com");
  await clickBtn(card, "Link retailer");
  await expect(card.getByRole("alert")).toBeVisible();
  await expectGone(card.getByTestId("faire-link-facts"));
  await expect(number).toBeFocused();
  await clickBtn(card, "Find retailer");
  await expectTexts(card.getByTestId("faire-link-facts"), ["m.okafor@example.com"]);
  await clickBtn(card, "Link retailer");
  await expect(card.getByText("Linked", { exact: true })).toBeVisible();
  await move("new@example.com");
  await refetch(page);
  await expectVisible(card.getByText("Not in use"), card.getByTestId("faire-link-stale"), card.getByRole("button", { name: "End link" }));
});

test("C-44: an expired link asks for an order again, and can be ended", async ({ page }, info) => {
  await page.goto(`/customers/${ID}`);
  const card = page.getByTestId("faire-link");
  await expect(page.getByRole("heading", { name: NAME }).first()).toBeVisible();
  await store(page, "faire");
  await card.getByLabel("Order number").fill("FR7K2M9QXA");
  await clickBtn(card, "Find retailer");
  await clickBtn(card, "Link retailer");
  await expect(card.getByRole("button", { name: "End link" })).toBeVisible();
  await page.evaluate((id) => window.__zsDemo!.expireBuyerLink(id), ID);
  await refetch(page);
  await expectVisible(card.getByText("Expired"), card.getByLabel("Order number"));
  await card.scrollIntoViewIfNeeded();
  await shot(page, "63-faire-link-expired", info.project.name);
  await clean(page);
  await clickBtn(card, "End link");
  await clickBtn(page.getByRole("dialog").or(page.getByRole("alertdialog")), "End link");
  await expectGone(card.getByText("Expired"));
  await expect(card.getByLabel("Order number")).toBeFocused();
});

test("C-45: staff can look an order up", async ({ page }) => {
  await thread(page);
  await actAs(page, "staff");
  await store(page, "etsy");
  const card = page.getByTestId("order-question");
  await card.getByLabel("Order number").fill("1042");
  await clickBtn(card, "Look up order");
  await expect(card.getByTestId("order-outcome")).toContainText("Order 1042 matches this customer");
});

test("C-45: a long number fits, and when the offer ends only the last answer stays", async ({ page }, info) => {
  await thread(page);
  await store(page, "faire");
  const card = page.getByTestId("order-question"), number = card.getByLabel("Order number"), long = "W".repeat(40);
  await expectGone(card);
  await page.evaluate(async (id) => {
    const demo = window.__zsDemo as unknown as ZsApi, shown = await demo.previewBuyerLink(id, "FR7K2M9QXA");
    await demo.createBuyerLink(id, { orderNumber: "FR7K2M9QXA", buyerId: shown.buyer.id, email: shown.email }, { idempotencyKey: crypto.randomUUID() });
  }, ID);
  await refetch(page);
  await number.fill(long);
  await number.press("Enter");
  await expect(card.getByTestId("order-outcome")).toContainText(long);
  await clean(page);
  await page.evaluate((id) => window.__zsDemo!.expireBuyerLink(id), ID);
  await refetch(page);
  await expectGone(number);
  await expect(card.getByTestId("order-outcome")).toContainText(long);
  await card.scrollIntoViewIfNeeded();
  await shot(page, "64-order-question-ended", info.project.name);
  await clean(page);
});

test("C-46: after a miss the owner sends a code, and the customer's digits bring the draft", async ({ page }, info) => {
  await thread(page);
  await store(page, "etsy");
  const card = page.getByTestId("order-question"), number = card.getByLabel("Order number"), panel = card.getByTestId("order-code");
  const code = card.getByLabel("Code for order 1043"), offer = card.getByTestId("order-code-offer");
  await expect(card).toBeVisible();
  await expectGone(offer);
  await number.fill("1043");
  await number.press("Enter");
  await expect(offer).toBeVisible();
  await expectGone(panel);
  await offer.scrollIntoViewIfNeeded();
  await shot(page, "65-order-code-offer", info.project.name);
  await clean(page);
  await clickBtn(offer, "Email a code");
  await expect(panel.getByRole("status")).toHaveText("If order 1043 exists, a code is on its way to the email on it.");
  await expect(code).toBeFocused();
  await expectGone(offer);
  await panel.scrollIntoViewIfNeeded();
  await shot(page, "66-order-code-sent", info.project.name);
  await clean(page);
  await clickBtn(panel, "Check code");
  await expectAlert(panel, /Enter the 8 digits/);
  await expect(code).toBeFocused();
  await code.fill("0000 0000");
  await code.press("Enter");
  await expect(panel.getByRole("alert")).toContainText("That code did not work");
  await panel.scrollIntoViewIfNeeded();
  await shot(page, "67-order-code-wrong", info.project.name);
  await clean(page);
  await clickBtn(panel, "Send a new code");
  await expect(code).toHaveValue("");
  await expect(code).toBeFocused();
  await expectGone(panel.getByRole("alert"));
  await number.fill("77"); // The next question, typed in between, is neither what is checked nor lost.
  await code.fill("4821-3906");
  await code.press("Enter");
  await expect(card.getByTestId("order-outcome")).toHaveText("The code is right. The draft with the details of order 1043 is in the conversation.");
  await expectGone(panel);
  await expect(number).toBeFocused();
  await expect(number).toHaveValue("77");
  expect(await writes(page, "inbox.order-code.send")).toHaveLength(2);
  await card.scrollIntoViewIfNeeded();
  await shot(page, "68-order-code-right", info.project.name);
  await clean(page);
});

test("C-46: an open code waits for staff too, who cannot send one, and the daily limit is said", async ({ page }, info) => {
  await thread(page);
  await store(page, "etsy");
  const card = page.getByTestId("order-question"), number = card.getByLabel("Order number"), panel = card.getByTestId("order-code");
  await number.fill("9999");
  await number.press("Enter");
  await clickBtn(card, "Email a code");
  await clickBtn(panel, "Send a new code");
  await expect.poll(async () => (await writes(page, "inbox.order-code.send")).length).toBe(2);
  await clickBtn(panel, "Send a new code");
  await expect.poll(async () => (await writes(page, "inbox.order-code.send")).length).toBe(3);
  await clickBtn(panel, "Send a new code");
  await expect(panel.getByRole("alert")).toContainText("No more codes can be sent for this today");
  await panel.scrollIntoViewIfNeeded();
  await shot(page, "69-order-code-limit", info.project.name);
  await clean(page);
  await actAs(page, "staff");
  await refetch(page);
  await expect(card.getByLabel("Code for order 9999")).toBeVisible();
  await expectGone(card.getByRole("button", { name: "Send a new code" }));
  await number.fill("8888");
  await number.press("Enter");
  await expect(card.getByTestId("order-outcome")).toContainText("could not match order 8888");
  await expectGone(card.getByTestId("order-code-offer"));
  await panel.scrollIntoViewIfNeeded();
  await shot(page, "70-order-code-staff", info.project.name);
  await clean(page);
});
