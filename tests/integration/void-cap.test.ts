// C3h — the Durable Object enforces the void rule itself (C2b review findings 1 and 4).
//
// 1. The void reversal is capped at MAX_BALANCE. Before: charge 500 on a funded
//    card, top up to the cap, void the charge answered 200 and left the balance
//    at MAX_BALANCE + 500 (the review's sequence, operator routes only).
// 2. The Durable Object refuses anything that is not a POS charge with the same
//    reason the route answers, so a direct call cannot void a settled withdrawal.
//
// Run: npx vitest run --config vitest.integration.config.js tests/integration/void-cap.test.ts

import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:workers";
import type { Env } from "../../types/core.js";
import { MAX_BALANCE } from "../../utils/constants.js";
import { operatorLogin, provisionCard, topUp, posCharge, apiFetch, makeUid, virtualTap, resetAll } from "./helpers.js";
import { getBalance, listTransactions } from "../../replayProtection.js";

const testEnv = env as unknown as Env;

const ABOVE_CAP = "Balance would exceed maximum";
const ONLY_POS = "Only POS charges can be voided";

/** POST /operator/void/apply, as the void page sends it. */
async function applyVoid(uid: string, counter: number, k1: string, k2: string, transactionId: number): Promise<{ status: number; error: string }> {
  const { pHex, cHex } = virtualTap(uid, counter, k1, k2);
  const res = await apiFetch("/operator/void/apply", {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({ p: pHex, c: cHex, transactionId }),
  });
  return { status: res.status, error: ((await res.json()) as { error?: string }).error ?? "" };
}

async function cardBalance(uid: string): Promise<number> {
  return (await getBalance(testEnv, uid)).balance;
}

/** The card's journal as [amount, voided] rows, oldest first. */
async function journal(uid: string): Promise<(number | boolean)[][]> {
  const data = await listTransactions(testEnv, uid, 200);
  return (data.transactions ?? []).map((t) => [t.amount, t.voided_at != null]).reverse();
}

describe("the void reversal is capped and typed where the balance is written (C3h)", () => {
  beforeEach(async () => {
    resetAll();
    await operatorLogin();
  });

  it("charge, top up to the cap, void the charge: refused 400 and the balance stays at the cap", async () => {
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    expect((await topUp(uid, 500, k1, k2, 1)).status).toBe(200);

    const chargeRes = await posCharge(uid, 500, k1, k2, 2);
    expect(chargeRes.status).toBe(200);
    const charge = (await chargeRes.json()) as { txnId: number };

    expect((await topUp(uid, MAX_BALANCE, k1, k2, 3)).status).toBe(200);
    expect(await cardBalance(uid)).toBe(MAX_BALANCE);

    const refused = await applyVoid(uid, 4, k1, k2, charge.txnId);
    expect(refused).toEqual({ status: 400, error: ABOVE_CAP });
    expect(await cardBalance(uid)).toBe(MAX_BALANCE);
    expect(await journal(uid)).toEqual([[500, false], [-500, false], [MAX_BALANCE, false]]);

    // The refusal is about the cap only: once the card has spent, the same
    // charge is voided.
    expect((await posCharge(uid, 500, k1, k2, 5)).status).toBe(200);
    expect(await applyVoid(uid, 6, k1, k2, charge.txnId)).toEqual({ status: 200, error: "" });
    expect(await cardBalance(uid)).toBe(MAX_BALANCE);
  });

  it("a settled withdrawal is refused by the route and by a direct Durable Object call, with the same reason", async () => {
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    expect((await topUp(uid, 1000, k1, k2, 1)).status).toBe(200);

    const withdrawal = virtualTap(uid, 2, k1, k2);
    const settled = await apiFetch(`/boltcards/api/v1/lnurl/cb/${withdrawal.pHex}?k1=${withdrawal.cHex}&amount=250`);
    expect(settled.status).toBe(200);
    const withdrawalRow = (await listTransactions(testEnv, uid, 20)).transactions?.find((t) => t.amount === -250);
    expect(withdrawalRow).toBeDefined();
    expect(await cardBalance(uid)).toBe(750);

    const stub = testEnv.CARD_REPLAY.get(testEnv.CARD_REPLAY.idFromName(uid.toLowerCase()));
    const direct = await stub.fetch(
      new Request("https://card-replay.internal/void", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ transactionId: withdrawalRow!.id }),
      }),
    );
    expect(direct.status).toBe(400);
    expect(((await direct.json()) as { reason: string }).reason).toBe(ONLY_POS);

    expect(await applyVoid(uid, 3, k1, k2, withdrawalRow!.id)).toEqual({ status: 400, error: ONLY_POS });
    expect(await cardBalance(uid)).toBe(750);
    expect(await journal(uid)).toEqual([[1000, false], [-250, false]]);
  });
});
