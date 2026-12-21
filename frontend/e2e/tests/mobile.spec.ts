import { expect, test, type Page } from "@playwright/test";

import { login, seedProject } from "./helpers";

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

/** Nothing may make the page itself wider than the phone. */
async function expectNoSidewaysScroll(page: Page) {
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(390);
}

test("phone: tab bar, sections drawer and run pages fit the screen", async ({ page }) => {
  await login(page);
  const { project, cases } = await seedProject(page.request, [
    "Pay with a saved card and see the order confirmation",
    "Refund a paid order",
  ]);

  await page.goto(`/projects/${project.id}/cases`);
  const tabs = page.getByTestId("mobile-tabs");
  await expect(tabs).toBeVisible();
  await expect(page.getByTestId("case-row")).toHaveCount(2);
  await expectNoSidewaysScroll(page);

  // The sections live in a drawer; picking one closes it and lists its cases.
  await page.getByTestId("sections-drawer-trigger").click();
  const drawer = page.getByRole("dialog", { name: "Sections" });
  await drawer.getByRole("tree").getByText("Login").click();
  await expect(drawer).toBeHidden();
  await expect(page.getByTestId("sections-drawer-trigger")).toContainText("Login");

  // A run from the selected cases, then its page.
  const run = await (
    await page.request.post(`/api/projects/${project.id}/runs`, {
      data: { name: "Phone run", case_ids: cases.map((c) => c.id) },
    })
  ).json();
  await tabs.getByRole("link", { name: "Runs" }).click();
  await expect(page).toHaveURL(/\/runs$/);
  await expect(page.getByTestId("run-row")).toHaveCount(1);
  await expectNoSidewaysScroll(page);

  await page.goto(`/projects/${project.id}/runs/${run.id}`);
  await expect(page.getByTestId("run-case-row")).toHaveCount(2);
  await expectNoSidewaysScroll(page);

  for (const name of ["Dashboard", "Autotests", "Settings"]) {
    await tabs.getByRole("link", { name }).click();
    await expect(tabs.getByRole("link", { name })).toHaveAttribute("aria-current", "page");
    await expectNoSidewaysScroll(page);
  }
});
