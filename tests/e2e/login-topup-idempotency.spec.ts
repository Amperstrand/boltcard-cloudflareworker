import { type Page } from "@playwright/test";
import { test, expect, setupNFCTestCard } from "./support/nfc-test-fixtures.js";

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

interface VenueTotals {
  topupCount: number;
  topupTotal: number;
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

async function readVenueTotals(page: Page): Promise<VenueTotals> {
  return page.evaluate(async () => {
    const resp = await fetch("/operator/reconciliation/data");
    if (!resp.ok) throw new Error(`reconciliation data failed: ${resp.status}`);
    const body = (await resp.json()) as { venueTotals: VenueTotals };
    return body.venueTotals;
  });
}

interface TopUpRoute {
  sentBodies: Record<string, unknown>[];
  observed: ObservedResponse[];
}

/** A stand-in answer for the page: the server's own answer, a dropped connection, or a written answer. */
type Verdict = "pass" | "drop" | { status: number; body: unknown };

/** Watches the page's top-up requests. `answer` decides what the page gets back for each. */
async function watchTopUps(page: Page, answer: (index: number) => Promise<Verdict>): Promise<TopUpRoute> {
  const route: TopUpRoute = { sentBodies: [], observed: [] };
  await page.route("**/login", async (r) => {
    if (r.request().method() !== "POST") {
      await r.continue();
      return;
    }
    const body = r.request().postDataJSON() as Record<string, unknown> | null;
    if (body?.action !== "top-up") {
      await r.continue();
      return;
    }
    route.sentBodies.push(body);
    const verdict = await answer(route.sentBodies.length - 1);
    if (verdict === "drop") {
      await r.fetch();
      await r.abort("failed");
      return;
    }
    if (typeof verdict === "object") {
      await r.fulfill({ status: verdict.status, contentType: "application/json", body: JSON.stringify(verdict.body) });
      return;
    }
    const server = await r.fetch();
    const text = await server.text();
    route.observed.push({ status: server.status(), body: JSON.parse(text) as Record<string, unknown> });
    await r.fulfill({ response: server, body: text });
  });
  return route;
}

test.describe("Login page: a top-up sent again after a lost answer credits once (issue #238)", () => {
  test("the page sends the same key again, the server answers with the original result, and the ledger holds one top-up", async ({
    page,
    simulateNFCTap,
    nfcProvider,
    nfcSetupPage,
  }) => {
    await setupNFCTestCard(nfcSetupPage, nfcProvider);
    const cardInfo = await nfcProvider.getCardInfo(nfcSetupPage);

    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#scan-status")).toContainText("tap your card", {
      timeout: 5000,
    });
    await simulateNFCTap();
    await expect(page.locator("#private-view")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("#priv-balance")).toHaveText("0");
    const venueBefore = await readVenueTotals(page);

    const watched = await watchTopUps(page, (index) => Promise.resolve(index === 0 ? "drop" : "pass"));

    const topupBtn = page.locator('button[data-action="topup"]');
    await page.locator("#topup-amount").fill("250");
    await topupBtn.click();

    await expect(page.locator("#topup-status")).toContainText(/Error:/i, {
      timeout: 10000,
    });
    await expect(topupBtn).toBeEnabled();
    expect(watched.sentBodies).toHaveLength(1);
    const firstKey = watched.sentBodies[0]?.idempotencyKey;
    expect(typeof firstKey).toBe("string");
    expect((firstKey as string).length).toBeGreaterThan(0);
    expect(watched.sentBodies[0]?.amount).toBe(250);

    const afterDrop = await exportCardState(page, cardInfo.uid);
    expect(afterDrop.card_state?.balance).toBe(250);

    await expect(page.locator("#topup-amount")).toHaveValue("250");
    await topupBtn.click();

    await expect(page.locator("#topup-status")).toContainText("already applied", {
      timeout: 10000,
    });
    await expect(page.locator("#priv-balance")).toHaveText("250");
    await expect(page.locator("#topup-amount")).toHaveValue("");

    expect(watched.sentBodies).toHaveLength(2);
    expect(watched.sentBodies[1]?.idempotencyKey).toBe(firstKey);
    expect(watched.sentBodies[1]?.amount).toBe(250);
    expect(watched.observed).toHaveLength(1);
    expect(watched.observed[0]?.status).toBe(200);
    expect(watched.observed[0]?.body.idempotentReplay).toBe(true);
    expect(watched.observed[0]?.body.balance).toBe(250);

    const afterRetry = await exportCardState(page, cardInfo.uid);
    expect(afterRetry.card_state?.balance).toBe(250);
    expect(afterRetry.transactions).toHaveLength(1);
    expect(afterRetry.transactions[0]).toMatchObject({
      amount: 250,
      balance_after: 250,
      idempotency_key: firstKey,
    });

    const venueAfter = await readVenueTotals(page);
    expect(venueAfter.topupCount - venueBefore.topupCount).toBe(1);
    expect(venueAfter.topupTotal - venueBefore.topupTotal).toBe(250);

    // Each later top-up is its own operation, also when the amount is the same.
    await page.locator("#topup-amount").fill("40");
    await topupBtn.click();
    await expect(page.locator("#topup-status")).toContainText("Credited 40 units", {
      timeout: 10000,
    });
    await expect(page.locator("#priv-balance")).toHaveText("290");
    await page.locator("#topup-amount").fill("40");
    await topupBtn.click();
    await expect(page.locator("#priv-balance")).toHaveText("330");
    expect(watched.sentBodies).toHaveLength(4);
    const laterKeys = watched.sentBodies.slice(2).map((body) => body.idempotencyKey);
    expect(laterKeys[0]).not.toBe(firstKey);
    expect(laterKeys[1]).not.toBe(laterKeys[0]);
  });

  test("a different amount after a failure is another top-up: it carries another key and is applied", async ({
    page,
    simulateNFCTap,
    nfcProvider,
    nfcSetupPage,
  }) => {
    await setupNFCTestCard(nfcSetupPage, nfcProvider);
    const cardInfo = await nfcProvider.getCardInfo(nfcSetupPage);

    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await simulateNFCTap();
    await expect(page.locator("#private-view")).toBeVisible({ timeout: 10000 });

    const watched = await watchTopUps(page, (index) => Promise.resolve(index === 0 ? "drop" : "pass"));

    const topupBtn = page.locator('button[data-action="topup"]');
    await page.locator("#topup-amount").fill("250");
    await topupBtn.click();
    await expect(page.locator("#topup-status")).toContainText(/Error:/i, {
      timeout: 10000,
    });
    await expect(topupBtn).toBeEnabled();

    await page.locator("#topup-amount").fill("60");
    await topupBtn.click();
    await expect(page.locator("#topup-status")).toContainText("Credited 60 units", {
      timeout: 10000,
    });
    await expect(page.locator("#priv-balance")).toHaveText("310");

    expect(watched.sentBodies).toHaveLength(2);
    expect(watched.sentBodies[0]?.amount).toBe(250);
    expect(watched.sentBodies[1]?.amount).toBe(60);
    expect(watched.sentBodies[0]?.idempotencyKey).toBeTruthy();
    expect(watched.sentBodies[1]?.idempotencyKey).not.toBe(watched.sentBodies[0]?.idempotencyKey);
    expect(watched.observed).toHaveLength(1);
    expect(watched.observed[0]?.status).toBe(200);
    expect(watched.observed[0]?.body.idempotentReplay).toBeUndefined();

    const exported = await exportCardState(page, cardInfo.uid);
    expect(exported.card_state?.balance).toBe(310);
    expect(exported.transactions.map((txn) => txn.amount).sort((a, b) => a - b)).toEqual([60, 250]);
  });

  test("after a conflict the page sends another key, and that top-up is applied", async ({
    page,
    simulateNFCTap,
    nfcProvider,
    nfcSetupPage,
  }) => {
    await setupNFCTestCard(nfcSetupPage, nfcProvider);

    await page.goto("/login", { waitUntil: "domcontentloaded" });
    await simulateNFCTap();
    await expect(page.locator("#private-view")).toBeVisible({ timeout: 10000 });

    const watched = await watchTopUps(page, (index) =>
      Promise.resolve(
        index === 0
          ? { status: 409, body: { error: "An earlier attempt of this top-up was already applied for a different amount" } }
          : "pass",
      ),
    );

    const topupBtn = page.locator('button[data-action="topup"]');
    await page.locator("#topup-amount").fill("70");
    await topupBtn.click();
    await expect(page.locator("#topup-status")).toContainText("already applied for a different amount", {
      timeout: 10000,
    });
    await expect(topupBtn).toBeEnabled();

    await topupBtn.click();
    await expect(page.locator("#topup-status")).toContainText("Credited 70 units", {
      timeout: 10000,
    });
    await expect(page.locator("#priv-balance")).toHaveText("70");

    expect(watched.sentBodies).toHaveLength(2);
    expect(watched.sentBodies[0]?.idempotencyKey).toBeTruthy();
    expect(watched.sentBodies[1]?.idempotencyKey).not.toBe(watched.sentBodies[0]?.idempotencyKey);
    expect(watched.observed).toHaveLength(1);
    expect(watched.observed[0]?.status).toBe(200);
  });
});
