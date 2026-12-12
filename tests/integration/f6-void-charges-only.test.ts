import { describe, it, expect, beforeEach } from "vitest";
import {
  operatorLogin,
  provisionCard,
  topUp,
  posCharge,
  apiFetch,
  cardInfo,
  makeUid,
  virtualTap,
  resetAll,
} from "./helpers.js";

describe("F6 only POS charges are listed and voidable", () => {
  beforeEach(async () => {
    resetAll();
    await operatorLogin();
  });

  it("excludes LNURL withdrawals from void listing and refuses voiding them with 400", async () => {
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    expect((await topUp(uid, 1000, k1, k2, 1)).status).toBe(200);

    const chargeRes = await posCharge(uid, 200, k1, k2, 2);
    expect(chargeRes.status).toBe(200);
    const chargeBody = (await chargeRes.json()) as { txnId: number };

    const { pHex: pW, cHex: cW } = virtualTap(uid, 3, k1, k2);
    const withdrawRes = await apiFetch(`/boltcards/api/v1/lnurl/cb/${pW}?k1=${cW}&amount=250`);
    expect(withdrawRes.status).toBe(200);

    const exportResp = await apiFetch(`/operator/cards/${uid}/export`);
    expect(exportResp.status).toBe(200);
    const exportData = (await exportResp.json()) as {
      transactions: Array<{ id: number; amount: number; note: string | null }>;
    };
    const withdrawalTxn = exportData.transactions.find((t) => t.amount === -250);
    expect(withdrawalTxn).toBeDefined();

    const { pHex: pList, cHex: cList } = virtualTap(uid, 4, k1, k2);
    const listResp = await apiFetch(`/operator/void/transactions?p=${pList}&c=${cList}`);
    expect(listResp.status).toBe(200);
    const listBody = (await listResp.json()) as { transactions: Array<{ id: number; amount: number }> };
    expect(listBody.transactions.map((t) => ({ id: t.id, amount: t.amount }))).toEqual([
      { id: chargeBody.txnId, amount: -200 },
    ]);

    const { pHex: pVoidW, cHex: cVoidW } = virtualTap(uid, 5, k1, k2);
    const voidWithdrawResp = await apiFetch("/operator/void/apply", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ p: pVoidW, c: cVoidW, transactionId: withdrawalTxn!.id }),
    });
    expect(voidWithdrawResp.status).toBe(400);
    expect(((await voidWithdrawResp.json()) as { error?: string }).error).toBe("Only POS charges can be voided");

    const balAfterRefused = (await (await cardInfo(uid, k1, k2, 6)).json()) as { balance: number };
    expect(balAfterRefused.balance).toBe(550);

    const { pHex: pVoidC, cHex: cVoidC } = virtualTap(uid, 7, k1, k2);
    const voidChargeResp = await apiFetch("/operator/void/apply", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ p: pVoidC, c: cVoidC, transactionId: chargeBody.txnId }),
    });
    expect(voidChargeResp.status).toBe(200);

    const balAfterVoid = (await (await cardInfo(uid, k1, k2, 8)).json()) as { balance: number };
    expect(balAfterVoid.balance).toBe(750);

    const { pHex: pList2, cHex: cList2 } = virtualTap(uid, 9, k1, k2);
    const listResp2 = await apiFetch(`/operator/void/transactions?p=${pList2}&c=${cList2}`);
    expect(listResp2.status).toBe(200);
    const listBody2 = (await listResp2.json()) as { transactions: Array<{ id: number }> };
    expect(listBody2.transactions).toEqual([]);
  });

  it("conservatively refuses untyped/legacy debit rows on both listing and void apply", async () => {
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    expect((await topUp(uid, 1000, k1, k2, 1)).status).toBe(200);

    const exportResp = await apiFetch(`/operator/cards/${uid}/export`);
    const exportData = (await exportResp.json()) as {
      card_state: Record<string, unknown>;
      transactions: Array<Record<string, unknown>>;
    };
    const now = Math.floor(Date.now() / 1000);
    exportData.card_state.balance = 800;
    exportData.transactions.push(
      { id: 2, counter: 2, amount: -100, balance_after: 900, created_at: now, note: null, voided_at: null },
      { id: 3, counter: 3, amount: -100, balance_after: 800, created_at: now, note: "legacy-debit", voided_at: null },
    );

    const restoreResp = await apiFetch(`/operator/cards/${uid}/restore`, {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify(exportData),
    });
    expect(restoreResp.status).toBe(200);

    const { pHex: pList, cHex: cList } = virtualTap(uid, 4, k1, k2);
    const listResp = await apiFetch(`/operator/void/transactions?p=${pList}&c=${cList}`);
    expect(listResp.status).toBe(200);
    const listBody = (await listResp.json()) as { transactions: Array<{ id: number }> };
    expect(listBody.transactions).toEqual([]);

    for (const txnId of [2, 3]) {
      const { pHex, cHex } = virtualTap(uid, 4 + txnId, k1, k2);
      const voidResp = await apiFetch("/operator/void/apply", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ p: pHex, c: cHex, transactionId: txnId }),
      });
      expect(voidResp.status, `legacy debit id=${txnId}`).toBe(400);
      expect(((await voidResp.json()) as { error?: string }).error, `legacy debit id=${txnId}`).toBe(
        "Only POS charges can be voided",
      );
    }

    const bal = (await (await cardInfo(uid, k1, k2, 10)).json()) as { balance: number };
    expect(bal.balance).toBe(800);
  });
});
