import { test, expect, type Page } from "@playwright/test";
import { createProvider, type CardProvider } from "./providers/index.js";
import { operatorLogin, makeApiHelpers } from "./helpers.js";

interface CspViolation {
  violatedDirective: string;
  effectiveDirective: string;
  blockedURI: string;
}

interface VenueTotals {
  topupCount: number;
  topupTotal: number;
  chargeCount: number;
  chargeTotal: number;
  refundCount: number;
  refundTotal: number;
  voidCount: number;
  voidTotal: number;
  outstandingBalance: number;
  netCashIn: number;
}

interface ReconciliationData {
  summaries: Array<{ shiftId: string }>;
  venueTotals: VenueTotals;
}

const provider = createProvider();

async function readReconciliation(page: Page): Promise<ReconciliationData> {
  const resp = await page.request.get("/operator/reconciliation/data");
  expect(resp.status()).toBe(200);
  return (await resp.json()) as ReconciliationData;
}

test.describe("/operator/shift/report", () => {
  test.describe("Auth Protection", () => {
    test.use({ storageState: { cookies: [], origins: [] } });

    test("unauthenticated access redirects to login", async ({ page }) => {
      await page.goto("/operator/shift/report", { waitUntil: "domcontentloaded" });
      await page.waitForURL("**/operator/login**", { timeout: 15000 });
      await expect(page.locator('input[name="pin"]')).toBeVisible();
    });
  });

  test("clicking Print / Save PDF calls window.print with no CSP violation", async ({ page }) => {
    const consoleCspErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error" && /content security policy/i.test(msg.text())) {
        consoleCspErrors.push(msg.text());
      }
    });

    await page.addInitScript(() => {
      const w = window as unknown as {
        __printCalls: number;
        __cspViolations: CspViolation[];
      };
      w.__printCalls = 0;
      w.__cspViolations = [];
      window.print = () => {
        w.__printCalls += 1;
      };
      document.addEventListener("securitypolicyviolation", (event: Event) => {
        const violation = event as Event & CspViolation;
        w.__cspViolations.push({
          violatedDirective: violation.violatedDirective,
          effectiveDirective: violation.effectiveDirective,
          blockedURI: violation.blockedURI,
        });
      });
    });

    await page.goto("/operator/shift/report", { waitUntil: "load" });
    const printButton = page.getByRole("button", { name: "Print / Save PDF" });
    await expect(printButton).toBeVisible();
    await printButton.click();

    const result = await page.evaluate(() => {
      const w = window as unknown as {
        __printCalls: number;
        __cspViolations: CspViolation[];
      };
      return {
        printCalls: w.__printCalls,
        cspViolations: w.__cspViolations,
      };
    });

    expect(result.cspViolations).toEqual([]);
    expect(consoleCspErrors).toEqual([]);
    expect(result.printCalls).toBe(1);
  });

  test("totals cards show the venue totals of /operator/reconciliation/data after recorded operations", async ({ page }) => {
    await operatorLogin(page);
    await provider.setup(page);
    const api = makeApiHelpers(provider, page);
    const discovered = await api.discoverCard();
    expect(discovered.ok).toBeTruthy();

    const before = await readReconciliation(page);
    expect((await api.topUp(10000)).ok).toBeTruthy();
    expect((await api.charge(3000)).ok).toBeTruthy();
    expect((await api.refund(1000)).ok).toBeTruthy();
    const after = await readReconciliation(page);

    expect(after.venueTotals.topupTotal - before.venueTotals.topupTotal).toBe(10000);
    expect(after.venueTotals.topupCount - before.venueTotals.topupCount).toBe(1);
    expect(after.venueTotals.chargeTotal - before.venueTotals.chargeTotal).toBe(3000);
    expect(after.venueTotals.chargeCount - before.venueTotals.chargeCount).toBe(1);
    expect(after.venueTotals.refundTotal - before.venueTotals.refundTotal).toBe(1000);
    expect(after.venueTotals.refundCount - before.venueTotals.refundCount).toBe(1);
    expect(after.venueTotals.outstandingBalance).toBe(
      after.venueTotals.topupTotal - after.venueTotals.chargeTotal - after.venueTotals.refundTotal + after.venueTotals.voidTotal,
    );
    expect(after.venueTotals.netCashIn).toBe(after.venueTotals.topupTotal - after.venueTotals.refundTotal);

    await page.goto("/operator/shift/report", { waitUntil: "load" });
    await expect(page.locator("h1")).toHaveText("Shift Report");
    await expect(page.locator(".meta")).toContainText("Scope: All shifts");

    const cards = page.locator(".totals .total-card");
    await expect(cards).toHaveCount(6);
    const expectCard = async (index: number, label: string, value: number, count: number | null): Promise<void> => {
      const card = cards.nth(index);
      await expect(card.locator(".total-label")).toHaveText(label);
      await expect(card.locator(".total-value")).toHaveText(value.toLocaleString());
      if (count === null) {
        await expect(card).not.toContainText("transactions");
      } else {
        await expect(card).toContainText(`${count} transactions`);
      }
    };
    await expectCard(0, "Top-ups", after.venueTotals.topupTotal, after.venueTotals.topupCount);
    await expectCard(1, "Charges", after.venueTotals.chargeTotal, after.venueTotals.chargeCount);
    await expectCard(2, "Refunds", after.venueTotals.refundTotal, after.venueTotals.refundCount);
    await expectCard(3, "Voids", after.venueTotals.voidTotal, after.venueTotals.voidCount);
    await expectCard(4, "Outstanding Balance", after.venueTotals.outstandingBalance, null);
    await expectCard(5, "Net Cash In", after.venueTotals.netCashIn, null);

    await expect(page.locator("tbody tr")).toHaveCount(after.summaries.length);
    for (const summary of after.summaries) {
      await expect(page.locator("tbody")).toContainText(summary.shiftId.slice(0, 8));
    }
  });

  test("?shift= renders one shift's row and totals, and an unknown shift answers 404", async ({ page }) => {
    await operatorLogin(page);
    await provider.setup(page);
    const api = makeApiHelpers(provider, page);
    expect((await api.discoverCard()).ok).toBeTruthy();

    const before = await readReconciliation(page);
    const knownShiftIds = new Set(before.summaries.map((s) => s.shiftId));
    expect((await api.topUp(7000)).ok).toBeTruthy();
    expect((await api.charge(2000)).ok).toBeTruthy();
    const after = await readReconciliation(page);
    const ownShift = after.summaries.find((s) => !knownShiftIds.has(s.shiftId));
    expect(ownShift).toBeDefined();
    const shiftId = ownShift!.shiftId;

    const unknown = await page.goto("/operator/shift/report?shift=c11-no-such-shift");
    expect(unknown?.status()).toBe(404);
    expect(((await unknown?.json()) as { status?: string; reason?: string }).status).toBe("ERROR");

    await page.goto(`/operator/shift/report?shift=${encodeURIComponent(shiftId)}`, { waitUntil: "load" });
    await expect(page.locator(".meta")).toContainText(`Scope: Shift ${shiftId}`);
    await expect(page.locator("tbody tr")).toHaveCount(1);
    await expect(page.locator("tbody")).toContainText(shiftId.slice(0, 8));
    const cards = page.locator(".totals .total-card");
    await expect(cards.nth(0).locator(".total-value")).toHaveText("7,000");
    await expect(cards.nth(0)).toContainText("1 transactions");
    await expect(cards.nth(1).locator(".total-value")).toHaveText("2,000");
    await expect(cards.nth(1)).toContainText("1 transactions");
    await expect(cards.nth(2).locator(".total-value")).toHaveText("0");
    await expect(cards.nth(3).locator(".total-value")).toHaveText("0");
    await expect(cards.nth(4).locator(".total-value")).toHaveText("5,000");
    await expect(cards.nth(5).locator(".total-value")).toHaveText("7,000");
  });
});
