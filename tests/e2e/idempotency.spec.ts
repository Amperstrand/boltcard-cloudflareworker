import { type Page } from "@playwright/test";
import {
  test,
  expect,
  setupNFCTestCard,
  setupNFCTestCardWithBalance,
} from "./support/nfc-test-fixtures.js";
import { makeApiHelpers } from "./helpers.js";

interface ExportedTransaction {
  id: number;
  amount: number;
  balance_after: number;
  idempotency_key: string | null;
}

interface CardExportPayload {
  card_state: { balance: number } | null;
  transactions: ExportedTransaction[];
}

interface ObservedResponse {
  status: number;
  body: Record<string, unknown>;
}

async function exportCardState(page: Page, uid: string): Promise<CardExportPayload> {
  return page.evaluate(async (cardUid: string) => {
    const resp = await fetch(`/operator/cards/${encodeURIComponent(cardUid)}/export`);
    if (!resp.ok) throw new Error(`export failed: ${resp.status}`);
    return (await resp.json()) as CardExportPayload;
  }, uid);
}

interface VenueTotals {
  topupCount: number;
  topupTotal: number;
  chargeCount: number;
  chargeTotal: number;
}

/** The venue totals of /operator/reconciliation/data, read in the operator's session. */
async function readVenueTotals(page: Page): Promise<VenueTotals> {
  return page.evaluate(async () => {
    const resp = await fetch("/operator/reconciliation/data");
    if (!resp.ok) throw new Error(`reconciliation data failed: ${resp.status}`);
    const body = (await resp.json()) as { venueTotals: VenueTotals };
    return body.venueTotals;
  });
}

async function enterKeypad(page: Page, digits: string): Promise<void> {
  for (const ch of digits) {
    await page.locator(`#keypad button[data-key="${ch}"]`).click();
  }
}

async function submitTopupWedge(page: Page, p: string, c: string): Promise<void> {
  const origin = new URL(page.url()).origin;
  const tapUrl = `${origin}/?p=${encodeURIComponent(p)}&c=${encodeURIComponent(c)}`;
  const input = page.locator("#wedge-input");
  await expect(input).toBeVisible();
  await input.fill(tapUrl);
  await input.press("Enter");
}

async function startPosChargeAndTap(
  page: Page,
  simulateNFCTap: () => Promise<{ p: string; c: string }>,
): Promise<void> {
  await page.locator("#charge-btn").click();
  await expect(page.locator("#tap-overlay")).toHaveClass(/visible/, { timeout: 10000 });
  await expect(page.locator("#overlay-status")).toHaveText("TAP CARD TO PAY");
  await page.waitForFunction(() => {
    const mock = (globalThis as unknown as { __mockNFC?: { _readers?: unknown[] } }).__mockNFC;
    return Array.isArray(mock?._readers) && mock._readers.length > 0;
  });
  await simulateNFCTap();
}

test.describe("Operator page idempotency (C3g M2)", () => {
  test("top-up: dropped response after Worker commit resubmits same key and applies once", async ({
    page,
    nfcProvider,
    nfcSetupPage,
  }) => {
    await setupNFCTestCard(nfcSetupPage, nfcProvider);
    const cardInfo = await nfcProvider.getCardInfo(nfcSetupPage);

    await page.goto("/operator/topup", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#wedge-input")).toBeVisible();
    const venueBefore = await readVenueTotals(page);

    const sentBodies: Record<string, unknown>[] = [];
    const observedResponses: ObservedResponse[] = [];
    let dropNext = true;

    await page.route("**/operator/topup/apply", async (route) => {
      sentBodies.push(route.request().postDataJSON() as Record<string, unknown>);
      const response = await route.fetch();
      if (dropNext) {
        dropNext = false;
        await route.abort("failed");
        return;
      }
      const status = response.status();
      const text = await response.text();
      observedResponses.push({ status, body: JSON.parse(text) as Record<string, unknown> });
      await route.fulfill({ response, body: text });
    });

    await enterKeypad(page, "500");
    await expect(page.locator("#amount-display")).toHaveText("500");

    const tap1 = await nfcProvider.tap(nfcSetupPage);
    await submitTopupWedge(page, tap1.p, tap1.c);

    await expect(page.locator("#result-box")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#result-title")).toHaveText("Network error");

    expect(sentBodies).toHaveLength(1);
    const firstKey = sentBodies[0]?.idempotencyKey;
    expect(typeof firstKey).toBe("string");
    expect((firstKey as string).length).toBeGreaterThan(0);
    expect(sentBodies[0]?.amount).toBe(500);
    await expect(page.locator("#idempotency-key")).toHaveValue(firstKey as string);

    const afterDrop = await exportCardState(page, cardInfo.uid);
    expect(afterDrop.card_state?.balance).toBe(500);
    expect(afterDrop.transactions).toHaveLength(1);

    const tap2 = await nfcProvider.tap(nfcSetupPage);
    await submitTopupWedge(page, tap2.p, tap2.c);

    await expect(page.locator("#result-title")).toHaveText("Top-up successful", { timeout: 10000 });
    await expect(page.locator("#result-message")).toContainText(
      "This request was already applied — showing its original result.",
    );
    await expect(page.locator("#result-message")).toContainText("New balance: 500");

    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1]?.idempotencyKey).toBe(firstKey);
    expect(sentBodies[1]?.amount).toBe(500);

    expect(observedResponses).toHaveLength(1);
    expect(observedResponses[0]?.status).toBe(200);
    expect(observedResponses[0]?.body.idempotentReplay).toBe(true);
    expect(observedResponses[0]?.body.balance).toBe(500);

    const rotatedKey = await page.locator("#idempotency-key").inputValue();
    expect(rotatedKey.length).toBeGreaterThan(0);
    expect(rotatedKey).not.toBe(firstKey);

    const afterRetry = await exportCardState(page, cardInfo.uid);
    expect(afterRetry.card_state?.balance).toBe(500);
    expect(afterRetry.transactions).toHaveLength(1);
    expect(afterRetry.transactions[0]).toMatchObject({
      amount: 500,
      balance_after: 500,
      idempotency_key: firstKey,
    });

    // The retry moved nothing a second time, so the reconciliation dashboard
    // counts the top-up once as well: it used to exceed the card ledgers by the
    // absorbed retries.
    const venueAfter = await readVenueTotals(page);
    expect(venueAfter.topupCount - venueBefore.topupCount).toBe(1);
    expect(venueAfter.topupTotal - venueBefore.topupTotal).toBe(500);

    const api = makeApiHelpers(nfcProvider, nfcSetupPage);
    const bal = await api.balanceCheck();
    expect(bal.data.balance).toBe(500);
  });

  test("top-up: same key with different amount answers 409, shows conflict, and next submission carries a new key", async ({
    page,
    nfcProvider,
    nfcSetupPage,
  }) => {
    await setupNFCTestCard(nfcSetupPage, nfcProvider);
    const cardInfo = await nfcProvider.getCardInfo(nfcSetupPage);

    await page.goto("/operator/topup", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#wedge-input")).toBeVisible();

    const sentBodies: Record<string, unknown>[] = [];
    const observedResponses: ObservedResponse[] = [];
    let dropNext = true;

    await page.route("**/operator/topup/apply", async (route) => {
      sentBodies.push(route.request().postDataJSON() as Record<string, unknown>);
      const response = await route.fetch();
      if (dropNext) {
        dropNext = false;
        await route.abort("failed");
        return;
      }
      const status = response.status();
      const text = await response.text();
      observedResponses.push({ status, body: JSON.parse(text) as Record<string, unknown> });
      await route.fulfill({ response, body: text });
    });

    await enterKeypad(page, "500");
    const tap1 = await nfcProvider.tap(nfcSetupPage);
    await submitTopupWedge(page, tap1.p, tap1.c);
    await expect(page.locator("#result-title")).toHaveText("Network error", { timeout: 10000 });

    const firstKey = sentBodies[0]?.idempotencyKey as string;
    expect(firstKey).toBeTruthy();

    await page.locator('#keypad button[data-key="clear"]').click();
    await enterKeypad(page, "700");
    await expect(page.locator("#amount-display")).toHaveText("700");

    const tap2 = await nfcProvider.tap(nfcSetupPage);
    await submitTopupWedge(page, tap2.p, tap2.c);

    await expect(page.locator("#result-title")).toHaveText("Top-up failed", { timeout: 10000 });
    await expect(page.locator("#result-message")).toContainText(
      "An earlier attempt of this top-up was already applied for a different amount.",
    );

    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1]?.idempotencyKey).toBe(firstKey);
    expect(sentBodies[1]?.amount).toBe(700);
    expect(observedResponses[0]?.status).toBe(409);

    const keyAfterConflict = await page.locator("#idempotency-key").inputValue();
    expect(keyAfterConflict.length).toBeGreaterThan(0);
    expect(keyAfterConflict).not.toBe(firstKey);

    const afterConflict = await exportCardState(page, cardInfo.uid);
    expect(afterConflict.card_state?.balance).toBe(500);
    expect(afterConflict.transactions).toHaveLength(1);

    const tap3 = await nfcProvider.tap(nfcSetupPage);
    await submitTopupWedge(page, tap3.p, tap3.c);

    await expect(page.locator("#result-title")).toHaveText("Top-up successful", { timeout: 10000 });
    await expect(page.locator("#result-message")).toContainText("New balance: 1200");

    expect(sentBodies).toHaveLength(3);
    expect(sentBodies[2]?.idempotencyKey).toBe(keyAfterConflict);
    expect(sentBodies[2]?.idempotencyKey).not.toBe(firstKey);
    expect(observedResponses[1]?.status).toBe(200);
    expect(observedResponses[1]?.body.idempotentReplay).toBeUndefined();

    const afterSecond = await exportCardState(page, cardInfo.uid);
    expect(afterSecond.card_state?.balance).toBe(1200);
    expect(afterSecond.transactions).toHaveLength(2);
  });

  test("POS charge: dropped response after Worker commit resubmits same key and debits once", async ({
    page,
    nfcProvider,
    nfcSetupPage,
    simulateNFCTap,
  }) => {
    await setupNFCTestCardWithBalance(nfcSetupPage, nfcProvider, 1000);
    const cardInfo = await nfcProvider.getCardInfo(nfcSetupPage);

    await page.goto("/operator/pos", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#pos-root")).toBeVisible();
    const venueBefore = await readVenueTotals(page);

    const sentBodies: Record<string, unknown>[] = [];
    const observedResponses: ObservedResponse[] = [];
    let dropNext = true;

    await page.route("**/operator/pos/charge", async (route) => {
      sentBodies.push(route.request().postDataJSON() as Record<string, unknown>);
      const response = await route.fetch();
      if (dropNext) {
        dropNext = false;
        await route.abort("failed");
        return;
      }
      const status = response.status();
      const text = await response.text();
      observedResponses.push({ status, body: JSON.parse(text) as Record<string, unknown> });
      await route.fulfill({ response, body: text });
    });

    await enterKeypad(page, "300");
    await startPosChargeAndTap(page, simulateNFCTap);

    await expect(page.locator("#result-box")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#result-title")).toHaveText("Payment failed");
    await expect(page.locator("#tap-overlay")).not.toHaveClass(/visible/);

    expect(sentBodies).toHaveLength(1);
    const firstKey = sentBodies[0]?.idempotencyKey;
    expect(typeof firstKey).toBe("string");
    expect((firstKey as string).length).toBeGreaterThan(0);
    expect(sentBodies[0]?.amount).toBe(300);
    await expect(page.locator("#idempotency-key")).toHaveValue(firstKey as string);

    const afterDrop = await exportCardState(page, cardInfo.uid);
    expect(afterDrop.card_state?.balance).toBe(700);
    expect(afterDrop.transactions.filter((t) => t.amount < 0)).toHaveLength(1);

    await startPosChargeAndTap(page, simulateNFCTap);

    await expect(page.locator("#result-title")).toHaveText("Payment approved", { timeout: 10000 });
    await expect(page.locator("#result-message")).toContainText(
      "This charge was already applied — showing its original result.",
    );
    await expect(page.locator("#result-message")).toContainText("Balance: 700");

    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1]?.idempotencyKey).toBe(firstKey);
    expect(sentBodies[1]?.amount).toBe(300);

    expect(observedResponses).toHaveLength(1);
    expect(observedResponses[0]?.status).toBe(200);
    expect(observedResponses[0]?.body.idempotentReplay).toBe(true);
    expect(observedResponses[0]?.body.balance).toBe(700);

    const rotatedKey = await page.locator("#idempotency-key").inputValue();
    expect(rotatedKey.length).toBeGreaterThan(0);
    expect(rotatedKey).not.toBe(firstKey);

    const afterRetry = await exportCardState(page, cardInfo.uid);
    expect(afterRetry.card_state?.balance).toBe(700);
    const debitRows = afterRetry.transactions.filter((t) => t.amount < 0);
    expect(debitRows).toHaveLength(1);
    expect(debitRows[0]).toMatchObject({
      amount: -300,
      balance_after: 700,
      idempotency_key: firstKey,
    });

    const api = makeApiHelpers(nfcProvider, nfcSetupPage);
    const bal = await api.balanceCheck();
    expect(bal.data.balance).toBe(700);

    // The absorbed retry is not counted again by the reconciliation dashboard.
    const venueAfter = await readVenueTotals(page);
    expect(venueAfter.chargeCount - venueBefore.chargeCount).toBe(1);
    expect(venueAfter.chargeTotal - venueBefore.chargeTotal).toBe(300);
  });

  test("POS charge: same key with different amount answers 409, shows conflict, and next submission carries a new key", async ({
    page,
    nfcProvider,
    nfcSetupPage,
    simulateNFCTap,
  }) => {
    await setupNFCTestCardWithBalance(nfcSetupPage, nfcProvider, 1000);
    const cardInfo = await nfcProvider.getCardInfo(nfcSetupPage);

    await page.goto("/operator/pos", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#pos-root")).toBeVisible();

    const sentBodies: Record<string, unknown>[] = [];
    const observedResponses: ObservedResponse[] = [];
    let dropNext = true;

    await page.route("**/operator/pos/charge", async (route) => {
      sentBodies.push(route.request().postDataJSON() as Record<string, unknown>);
      const response = await route.fetch();
      if (dropNext) {
        dropNext = false;
        await route.abort("failed");
        return;
      }
      const status = response.status();
      const text = await response.text();
      observedResponses.push({ status, body: JSON.parse(text) as Record<string, unknown> });
      await route.fulfill({ response, body: text });
    });

    await enterKeypad(page, "300");
    await startPosChargeAndTap(page, simulateNFCTap);
    await expect(page.locator("#result-title")).toHaveText("Payment failed", { timeout: 10000 });

    const firstKey = sentBodies[0]?.idempotencyKey as string;
    expect(firstKey).toBeTruthy();

    await page.locator("#new-sale-btn").click();
    await enterKeypad(page, "200");
    await startPosChargeAndTap(page, simulateNFCTap);

    await expect(page.locator("#result-title")).toHaveText("Payment failed", { timeout: 10000 });
    await expect(page.locator("#result-message")).toContainText(
      "An earlier attempt of this charge was already applied for a different amount.",
    );

    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[1]?.idempotencyKey).toBe(firstKey);
    expect(sentBodies[1]?.amount).toBe(200);
    expect(observedResponses[0]?.status).toBe(409);

    const keyAfterConflict = await page.locator("#idempotency-key").inputValue();
    expect(keyAfterConflict.length).toBeGreaterThan(0);
    expect(keyAfterConflict).not.toBe(firstKey);

    const afterConflict = await exportCardState(page, cardInfo.uid);
    expect(afterConflict.card_state?.balance).toBe(700);
    expect(afterConflict.transactions.filter((t) => t.amount < 0)).toHaveLength(1);

    await startPosChargeAndTap(page, simulateNFCTap);

    await expect(page.locator("#result-title")).toHaveText("Payment approved", { timeout: 10000 });
    await expect(page.locator("#result-message")).toContainText("Balance: 500");

    expect(sentBodies).toHaveLength(3);
    expect(sentBodies[2]?.idempotencyKey).toBe(keyAfterConflict);
    expect(sentBodies[2]?.idempotencyKey).not.toBe(firstKey);
    expect(observedResponses[1]?.status).toBe(200);
    expect(observedResponses[1]?.body.idempotentReplay).toBeUndefined();

    const afterSecond = await exportCardState(page, cardInfo.uid);
    expect(afterSecond.card_state?.balance).toBe(500);
    expect(afterSecond.transactions.filter((t) => t.amount < 0)).toHaveLength(2);
  });
});
