import { test, expect } from "@playwright/test";
import { createProvider } from "./providers/index.js";
import { operatorLogin, makeApiHelpers } from "./helpers.js";

const provider = createProvider();

test.describe(`Financial Flows (${provider.name} provider)`, () => {
  test.beforeEach(async ({ page }) => {
    await operatorLogin(page);
    await provider.setup(page);
    const api = makeApiHelpers(provider, page);
    const disc = await api.discoverCard();
    expect(disc.ok).toBeTruthy();
    expect(disc.data.tag).toBe("withdrawRequest");
  });

  test("top-up credits and verify balance", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    const topup = await api.topUp(10000);
    expect(topup.ok).toBeTruthy();
    expect(topup.data.success || topup.data.status === "OK").toBeTruthy();
    expect(topup.data.balance).toBe(10000);

    const bal = await api.balanceCheck();
    expect(bal.data.balance).toBe(10000);
  });

  test("POS charge with sufficient balance", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    await api.topUp(10000);

    const charge = await api.charge(3000);
    expect(charge.ok).toBeTruthy();
    expect(charge.data.success).toBeTruthy();
    expect(charge.data.balance).toBe(7000);
    expect(charge.data.txnId).toBeDefined();

    const bal = await api.balanceCheck();
    expect(bal.data.balance).toBe(7000);
  });

  test("POS charge with insufficient balance returns 402", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    await api.topUp(1000);

    const charge = await api.charge(5000);
    expect(charge.status).toBe(402);
    expect(charge.data.success).toBeFalsy();
  });

  test("full refund restores balance", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    await api.topUp(10000);
    await api.charge(3000);

    const refund = await api.refund(3000);
    expect(refund.ok).toBeTruthy();
    expect(refund.data.balance).toBe(10000);
  });

  test("partial refund credits proportional amount", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    await api.topUp(10000);
    await api.charge(3000);

    const refund = await api.refund(1000);
    expect(refund.ok).toBeTruthy();
    expect(refund.data.balance).toBe(8000);
  });

  test("void transaction restores balance and marks original voided", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    await api.topUp(10000);

    const charge = await api.charge(3000);
    expect(charge.ok).toBeTruthy();
    const txnId = charge.data.txnId;
    expect(txnId).toBeDefined();

    const voidResult = await api.void(txnId);
    expect(voidResult.ok, `Void failed: ${JSON.stringify(voidResult.data)}`).toBeTruthy();
    expect(voidResult.data.success).toBeTruthy();
    expect(voidResult.data.balance).toBe(10000);

    const txns = await api.voidTransactions();
    const voidedTxn = txns.data.transactions.find(
      (t: { id: number }) => t.id === txnId,
    );
    expect(voidedTxn).toBeUndefined();
  });

  test("multiple sequential charges track running balance", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    await api.topUp(20000);

    const c1 = await api.charge(3000);
    expect(c1.data.balance).toBe(17000);

    const c2 = await api.charge(2000);
    expect(c2.data.balance).toBe(15000);

    const c3 = await api.charge(1000);
    expect(c3.data.balance).toBe(14000);

    const bal = await api.balanceCheck();
    expect(bal.data.balance).toBe(14000);
  });

  test("void transactions list only shows unvoided charges", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    await api.topUp(20000);

    const c1 = await api.charge(3000);
    const c2 = await api.charge(2000);

    await api.void(c1.data.txnId);

    const txns = await api.voidTransactions();
    expect(txns.ok).toBeTruthy();
    const ids = txns.data.transactions.map((t: { id: number }) => t.id);
    expect(ids).toContain(c2.data.txnId);
    expect(ids).not.toContain(c1.data.txnId);
  });

  test("receipt endpoint returns valid plain-text receipt", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    await api.topUp(10000);

    const charge = await api.charge(3000);
    const txnId = charge.data.txnId;
    const keys = await provider.getCardInfo(page);

    const receipt = await api.receipt(txnId, keys.uid);
    expect(receipt.ok).toBeTruthy();
    expect(receipt.text).toContain("RECEIPT");
    expect(receipt.text).toContain(String(txnId));
  });

  test("top-up and charge both exceed single counter use", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    await api.topUp(5000);

    const charge = await api.charge(1000);
    expect(charge.ok).toBeTruthy();

    const bal = await api.balanceCheck();
    expect(bal.data.balance).toBe(4000);
  });

  // ─── Edge Cases ───

  test("double-void of same transaction returns error", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    await api.topUp(10000);

    const charge = await api.charge(3000);
    expect(charge.ok).toBeTruthy();
    const txnId = charge.data.txnId;

    // First void succeeds
    const v1 = await api.void(txnId);
    expect(v1.ok, `First void failed: ${JSON.stringify(v1.data)}`).toBeTruthy();

    // Second void should fail — already voided
    const v2 = await api.void(txnId);
    expect(v2.ok).toBeFalsy();
  });

  test("void then charge again preserves balance integrity", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    await api.topUp(10000);

    // Charge 3000 → balance 7000
    const c1 = await api.charge(3000);
    expect(c1.data.balance).toBe(7000);

    // Void it → balance 10000
    await api.void(c1.data.txnId);
    const bal1 = await api.balanceCheck();
    expect(bal1.data.balance).toBe(10000);

    // Charge 1500 → balance 8500
    const c2 = await api.charge(1500);
    expect(c2.data.balance).toBe(8500);

    const bal2 = await api.balanceCheck();
    expect(bal2.data.balance).toBe(8500);
  });

  test("multiple top-ups accumulate correctly", async ({ page }) => {
    const api = makeApiHelpers(provider, page);

    await api.topUp(3000);
    await api.topUp(5000);
    await api.topUp(2000);

    const bal = await api.balanceCheck();
    expect(bal.data.balance).toBe(10000);
  });

  test("refund after partial charges maintains correct totals", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    await api.topUp(10000);

    await api.charge(3000); // balance 7000
    await api.charge(2000); // balance 5000

    // Full refund of entire remaining balance
    const refund = await api.refund(5000);
    expect(refund.ok).toBeTruthy();
    expect(refund.data.balance).toBe(10000);
  });

  test("charge with exact balance succeeds (zero remaining)", async ({ page }) => {
    const api = makeApiHelpers(provider, page);
    await api.topUp(5000);

    const charge = await api.charge(5000);
    expect(charge.ok).toBeTruthy();
    expect(charge.data.balance).toBe(0);

    const bal = await api.balanceCheck();
    expect(bal.data.balance).toBe(0);
  });
});

test.describe(`Reconciliation Page (${provider.name} provider)`, () => {
  test("reconciliation API returns transaction data after financial operations", async ({ page }) => {
    test.setTimeout(120000);
    await operatorLogin(page);
    await provider.setup(page);
    const api = makeApiHelpers(provider, page);
    await api.discoverCard();

    await api.topUp(10000);
    await api.charge(3000);
    await api.refund(1000);

    const reconData = await page.evaluate(async (): Promise<{
      venueTotals: { topupTotal: number; chargeTotal: number; refundTotal: number; outstandingBalance: number };
      summaries: unknown[];
    }> => {
      const r = await fetch("/operator/reconciliation/data");
      return r.json();
    });

    expect(reconData.venueTotals).toBeDefined();
    expect(reconData.venueTotals.topupTotal).toBeGreaterThanOrEqual(10000);
    expect(reconData.venueTotals.chargeTotal).toBeGreaterThanOrEqual(3000);
    expect(reconData.venueTotals.refundTotal).toBeGreaterThanOrEqual(1000);
    expect(reconData.venueTotals.outstandingBalance).toBeGreaterThanOrEqual(6000);

    expect(reconData.summaries).toBeDefined();
    expect(reconData.summaries.length).toBeGreaterThanOrEqual(1);
  });

  test("reconciliation page renders content after JS loads", async ({ page }) => {
    await operatorLogin(page);

    await page.goto("/operator/reconciliation", { waitUntil: "domcontentloaded" });

    await expect(page).toHaveTitle(/Reconciliation/i);

    await expect(page.locator("text=RECONCILIATION")).toBeVisible({ timeout: 5000 });
    await expect(page.locator('a:has-text("POS")')).toBeVisible();
    await expect(page.locator('a:has-text("REFUND")')).toBeVisible();
    await expect(page.locator('a:has-text("TOP-UP")')).toBeVisible();

    await page.screenshot({ path: "test-results/reconciliation-page.png" });
  });

  test("reconciliation page says when rows are omitted, and warns only when the listing is truncated", async ({ page }) => {
    await operatorLogin(page);

    const venueTotals = {
      topupCount: 0, topupTotal: 0, chargeCount: 0, chargeTotal: 0,
      refundCount: 0, refundTotal: 0, voidCount: 0, voidTotal: 0,
      outstandingBalance: 0, netCashIn: 0,
    };
    // Totals cover five shifts; the table was given none of their rows.
    let payload: Record<string, unknown> = { summaries: [], venueTotals, truncated: false, totalShifts: 5, shiftsOmitted: 5 };
    await page.route("**/operator/reconciliation/data", async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(payload) });
    });

    await page.goto("/operator/reconciliation", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#as-of")).toContainText("As of");
    // A complete listing shows no warning; the omitted rows are stated where the table is.
    await expect(page.locator("#truncation-warning")).toBeHidden();
    await expect(page.locator("#listing-note")).toHaveText("Table: the 0 most recent of the 5 shifts found. Totals: every shift found.");

    // A listing that stopped at its bound says so: its totals are incomplete, not zero.
    payload = { summaries: [], venueTotals, truncated: true, totalShifts: 5, shiftsOmitted: 5 };
    await page.locator("#refresh-btn").click();
    const warning = page.locator("#truncation-warning");
    await expect(warning).toBeVisible();
    await expect(warning).toContainText("truncated");
    await expect(warning).toContainText("incomplete");
    await expect(warning).toHaveAttribute("role", "alert");
    await page.screenshot({ path: "test-results/reconciliation-truncated.png" });

    // Complete again: the warning goes away.
    payload = { summaries: [], venueTotals, truncated: false, totalShifts: 5, shiftsOmitted: 5 };
    await page.locator("#refresh-btn").click();
    await expect(warning).toBeHidden();

    // Nothing omitted: no note.
    payload = { summaries: [], venueTotals, truncated: false, totalShifts: 0, shiftsOmitted: 0 };
    await page.locator("#refresh-btn").click();
    await expect(page.locator("#listing-note")).toBeHidden();
    await expect(page.locator("#listing-note")).toHaveText("");
    await expect(warning).toBeHidden();
  });

  // A listed record that could not be read is not dropped as if it were absent:
  // the page says how many, for the totals are short by them (issue #204).
  test("reconciliation page says how many shift records could not be read, and warns only when there are some", async ({ page }) => {
    await operatorLogin(page);

    const venueTotals = {
      topupCount: 1, topupTotal: 500, chargeCount: 0, chargeTotal: 0,
      refundCount: 0, refundTotal: 0, voidCount: 0, voidTotal: 0,
      outstandingBalance: 500, netCashIn: 500,
    };
    let payload: Record<string, unknown> = { summaries: [], venueTotals, truncated: false, totalShifts: 1, shiftsOmitted: 1, unread: 0 };
    await page.route("**/operator/reconciliation/data", async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(payload) });
    });

    await page.goto("/operator/reconciliation", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#as-of")).toContainText("As of");
    const unread = page.locator("#unread-warning");
    // Every record read: no warning.
    await expect(unread).toBeHidden();

    // Two records listed but not read: the totals shown are short by them.
    payload = { summaries: [], venueTotals, truncated: false, totalShifts: 1, shiftsOmitted: 1, unread: 2 };
    await page.locator("#refresh-btn").click();
    await expect(unread).toBeVisible();
    await expect(unread).toHaveText("Warning: 2 shift records could not be read. Displayed totals are incomplete.");
    await expect(unread).toHaveAttribute("role", "alert");
    await page.screenshot({ path: "test-results/reconciliation-unread.png" });

    // One record.
    payload = { summaries: [], venueTotals, truncated: false, totalShifts: 1, shiftsOmitted: 1, unread: 1 };
    await page.locator("#refresh-btn").click();
    await expect(unread).toHaveText("Warning: 1 shift record could not be read. Displayed totals are incomplete.");

    // Read again: the warning goes away.
    payload = { summaries: [], venueTotals, truncated: false, totalShifts: 1, shiftsOmitted: 1, unread: 0 };
    await page.locator("#refresh-btn").click();
    await expect(unread).toBeHidden();
  });
});
