import { test, expect } from "@playwright/test";

test.describe("Operator card registry payment method column and filter", () => {
  test("displays Method column and filters by payment_method query param", async ({ page, request }) => {
    await page.goto("/operator/cards", { waitUntil: "networkidle" });

    await expect(page.locator("#filter-payment-method")).toBeVisible();
    await expect(page.locator("#cards-table")).toContainText("Method");

    const apiResp = await request.get("/operator/cards/data?payment_method=cashu");
    expect(apiResp.status()).toBe(200);
    const body = (await apiResp.json()) as { cards: Array<{ paymentMethod?: string | null }> };
    expect(Array.isArray(body.cards)).toBe(true);
    for (const card of body.cards) {
      expect(card.paymentMethod).toBe("cashu");
    }

    const dataReqPromise = page.waitForRequest((req) =>
      req.url().includes("/operator/cards/data") && req.url().includes("payment_method=cashu")
    );
    await page.selectOption("#filter-payment-method", "cashu");
    await dataReqPromise;
  });
});
