import { describe, it, expect, beforeEach } from "vitest";
import { MAX_BALANCE } from "../../utils/constants.js";
import type { CardExportData } from "../../durableObjects/cardReplay/routes.js";
import {
  operatorLogin,
  provisionCard,
  topUp,
  posCharge,
  apiFetch,
  makeUid,
  resetAll,
} from "./helpers.js";

async function exportCard(uid: string): Promise<CardExportData> {
  const resp = await apiFetch(`/operator/cards/${uid}/export`);
  expect(resp.status).toBe(200);
  return (await resp.json()) as CardExportData;
}

async function restoreCard(uid: string, payload: unknown): Promise<Response> {
  return apiFetch(`/operator/cards/${uid}/restore`, {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify(payload),
  });
}

describe("FINDING-8: numeric contract on state restore (/import-state)", () => {
  beforeEach(() => {
    resetAll();
  });

  it("rejects non-integer, text, negative, or out-of-range financial fields with 400 and leaves existing state untouched", async () => {
    await operatorLogin();
    const uid = makeUid();
    const { k1, k2, status } = await provisionCard(uid);
    expect(status).toBe(200);
    expect((await topUp(uid, 1000, k1, k2, 1)).status).toBe(200);
    expect((await posCharge(uid, 250, k1, k2, 2)).status).toBe(200);

    const baseline = await exportCard(uid);
    expect(baseline.card_state?.balance).toBe(750);
    expect(baseline.transactions).toHaveLength(2);

    const badMutations: Array<{ label: string; mutate: (d: CardExportData) => void }> = [
      { label: "float card_state.balance", mutate: (d) => { d.card_state!.balance = 750.5; } },
      { label: "negative card_state.balance", mutate: (d) => { d.card_state!.balance = -1; } },
      { label: "above-cap card_state.balance (MAX_BALANCE + 1)", mutate: (d) => { d.card_state!.balance = MAX_BALANCE + 1; } },
      { label: "unsafe-int card_state.balance (1e19)", mutate: (d) => { d.card_state!.balance = 1e19; } },
      { label: "text card_state.balance", mutate: (d) => { d.card_state!.balance = "xyz"; } },
      { label: "numeric-string card_state.balance", mutate: (d) => { d.card_state!.balance = "750"; } },
      { label: "float transactions[0].amount", mutate: (d) => { d.transactions[0]!.amount = 1000.5; } },
      { label: "text transactions[0].amount", mutate: (d) => { d.transactions[0]!.amount = "abc"; } },
      { label: "unsafe-int transactions[0].amount", mutate: (d) => { d.transactions[0]!.amount = 9007199254740992; } },
      { label: "float transactions[0].balance_after", mutate: (d) => { d.transactions[0]!.balance_after = 1000.25; } },
      { label: "negative transactions[0].balance_after", mutate: (d) => { d.transactions[0]!.balance_after = -10; } },
      { label: "above-cap transactions[0].balance_after", mutate: (d) => { d.transactions[0]!.balance_after = MAX_BALANCE + 1; } },
      { label: "text transactions[0].balance_after", mutate: (d) => { d.transactions[0]!.balance_after = "1000"; } },
      {
        label: "float taps[0].amount_msat",
        mutate: (d) => {
          d.taps = [{ counter: 5, bolt11: null, status: "completed", payment_hash: null, amount_msat: 12.5, user_agent: null, request_url: null, created_at: 100, updated_at: 100 }];
        },
      },
      {
        label: "negative taps[0].amount_msat",
        mutate: (d) => {
          d.taps = [{ counter: 5, bolt11: null, status: "completed", payment_hash: null, amount_msat: -5, user_agent: null, request_url: null, created_at: 100, updated_at: 100 }];
        },
      },
    ];

    for (const { label, mutate } of badMutations) {
      const copy = JSON.parse(JSON.stringify(baseline)) as CardExportData;
      mutate(copy);
      const resp = await restoreCard(uid, copy);
      expect(resp.status, label).toBe(400);
      const body = (await resp.json()) as { error?: string };
      expect(body.error, label).toMatch(/^Invalid import body:/);

      const after = await exportCard(uid);
      expect(after.card_state?.balance, `${label}: balance untouched`).toBe(750);
      expect(after.transactions.map((t) => t.amount), `${label}: transactions untouched`).toEqual([1000, -250]);
    }
  });

  it("accepts boundary-valid integer financial fields (0, MAX_BALANCE, null balance, signed integer amounts)", async () => {
    await operatorLogin();
    const uid = makeUid();
    const { k1, k2, status } = await provisionCard(uid);
    expect(status).toBe(200);
    expect((await topUp(uid, 1000, k1, k2, 1)).status).toBe(200);

    const baseline = await exportCard(uid);

    // Boundary 1: MAX_BALANCE
    const atMax = JSON.parse(JSON.stringify(baseline)) as CardExportData;
    atMax.card_state!.balance = MAX_BALANCE;
    atMax.transactions[0]!.amount = MAX_BALANCE;
    atMax.transactions[0]!.balance_after = MAX_BALANCE;
    expect((await restoreCard(uid, atMax)).status).toBe(200);
    expect((await exportCard(uid)).card_state?.balance).toBe(MAX_BALANCE);

    // Boundary 2: 0 balance with credit + debit
    const atZero = JSON.parse(JSON.stringify(baseline)) as CardExportData;
    atZero.card_state!.balance = 0;
    atZero.transactions = [
      { id: 1, counter: null, amount: 500, balance_after: 500, created_at: 100, note: "topup:s", voided_at: null },
      { id: 2, counter: 1, amount: -500, balance_after: 0, created_at: 101, note: "pos:s:t", voided_at: null },
    ];
    expect((await restoreCard(uid, atZero)).status).toBe(200);
    expect((await exportCard(uid)).card_state?.balance).toBe(0);

    // Boundary 3: null card_state.balance defaults to 0 (pinned DO conformance contract)
    const nullBal = JSON.parse(JSON.stringify(baseline)) as CardExportData;
    nullBal.card_state!.balance = null;
    nullBal.transactions = [];
    expect((await restoreCard(uid, nullBal)).status).toBe(200);
    expect((await exportCard(uid)).card_state?.balance).toBe(0);
  });
});
