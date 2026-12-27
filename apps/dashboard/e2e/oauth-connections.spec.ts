// Etsy, Klaviyo, Shippo and Faire on the Connections page, against the demo adapter (connections.md C-36..C-42).
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { shot } from "./helpers";

test("connects Etsy, shows the account to confirm, then disconnects it", async ({ page }, info) => {
  await page.goto("/account/connections");
  const card = page.getByTestId("etsy-card");
  for (const id of ["etsy", "klaviyo", "shippo", "faire"]) await expect(page.getByTestId(`${id}-card`)).toBeVisible();
  await expect(card.getByTestId("etsy-before")).toBeVisible();
  await shot(page, "14-connections-oauth", info.project.name);
  await card.getByTestId("etsy-connect").click();
  await expect(card.getByTestId("etsy-confirm-facts")).toContainText("haldenrowe.etsy.com");
  await expect(page.getByTestId("shopify-confirm-facts")).toHaveCount(0);
  await expect(card.getByTestId("etsy-confirm-question")).toBeFocused();
  await expect(card.getByTestId("etsy-confirm-question")).toBeInViewport();
  await shot(page, "15-connections-oauth-confirm", info.project.name);
  expect((await new AxeBuilder({ page }).analyze()).violations.map((v) => v.id)).toEqual([]);
  await card.getByRole("button", { name: "Connect shop" }).click();
  await expect(card.getByTestId("etsy-return")).toContainText("Etsy connected.");
  await expect(card.getByTestId("etsy-status")).toHaveText("Connected");
  await expect(card.getByTestId("etsy-connect")).toHaveCount(0);
  await shot(page, "16-connections-oauth-connected", info.project.name);
  await card.getByRole("button", { name: /^Disconnect/ }).click();
  await expect(page.getByTestId("etsy-disconnect-copy")).toContainText("asks Etsy to end our access");
  await shot(page, "17-connections-oauth-disconnect", info.project.name);
  await page.getByRole("dialog").or(page.getByRole("alertdialog")).getByRole("button", { name: "Disconnect" }).click();
  await expect(card.getByTestId("etsy-status")).toHaveText("Disconnecting");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("cancels a waiting Shippo account and says what is left to do there", async ({ page }) => {
  await page.goto("/account/connections");
  const card = page.getByTestId("shippo-card");
  await card.getByTestId("shippo-connect").click();
  await expect(card.getByTestId("shippo-confirm-question")).toBeFocused();
  await card.getByTestId("shippo-confirm").getByRole("button", { name: "Cancel" }).click();
  await expect(card.getByTestId("shippo-return")).toContainText("Shippo");
  await expect(card.getByTestId("shippo-confirm-facts")).toHaveCount(0);
  await expect(page.getByTestId("etsy-return")).toHaveCount(0);
  await expect(card.getByTestId("shippo-connect")).toBeVisible();
});

test("says on the card when a reconnect ended the old link but could not start the new one", async ({ page }) => {
  await page.goto("/account/connections");
  const card = page.getByTestId("etsy-card");
  await card.getByTestId("etsy-connect").click();
  await card.getByRole("button", { name: "Connect shop" }).click();
  await expect(card.getByTestId("etsy-status")).toHaveText("Connected");
  const id = (await card.getByTestId("etsy-row").getAttribute("aria-labelledby"))!.slice("etsy-".length, -"-name".length);
  await page.evaluate(async (connectionId) => {
    window.__zsDemo!.loseManagedConnectionAccess(connectionId);
    await window.__zsQueryClient!.invalidateQueries();
  }, id);
  await card.getByRole("button", { name: /^Reconnect/ }).click();
  await page.evaluate(() => window.__zsDemo!.setOfferedToolkits([]));
  await page.getByRole("dialog").or(page.getByRole("alertdialog")).getByRole("button", { name: "Reconnect" }).click();
  await expect(card.getByTestId("etsy-return")).toContainText("the new one did not start", { timeout: 15_000 });
  await expect(page.getByTestId("etsy-reconnect-copy")).toHaveCount(0);
  await expect(card.getByTestId("etsy-return")).toBeFocused();
});
