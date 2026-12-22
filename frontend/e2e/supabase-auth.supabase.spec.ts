import { expect, test } from "@playwright/test";

test("supabase hosted mode shows auth screen when signed out", async ({ page }) => {
  await page.goto("/");

  await expect(page.getByText("Log in", { exact: true })).toBeVisible();
  await expect(page.getByPlaceholder("Email")).toBeVisible();
  await expect(page.getByPlaceholder("Password")).toBeVisible();
  await expect(page.getByRole("button", { name: "Let's go!" })).toBeVisible();
});
