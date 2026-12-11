import { describe, it, expect, beforeAll } from "vitest";
import {
  apiFetch,
  makeUid,
  deriveKeys,
  virtualTap,
  operatorLogin,
  provisionCard,
  topUp,
  cardTap,
  cardInfo,
} from "./helpers.js";

describe("LNURL withdrawal lifecycle gates & terminate claim preservation (FINDING-2, FINDING-3, FINDING-9)", () => {
  beforeAll(async () => {
    await operatorLogin();
  });

  async function batchAction(uid: string, action: "terminate" | "wipe" | "reprovision") {
    const res = await apiFetch("/operator/cards/batch", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ uids: [uid], action }),
    });
    expect(res.status).toBe(200);
    return res;
  }

  async function callback(pHex: string, cHex: string, amount: number) {
    return apiFetch(`/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&amount=${amount}`);
  }

  async function fundedCard(initialBalance = 1000) {
    const uid = makeUid();
    const keys = deriveKeys(uid, 1);
    await provisionCard(uid);
    const topupRes = await topUp(uid, initialBalance, keys.k1, keys.k2, 1);
    expect(topupRes.status).toBe(200);
    return { uid, keys };
  }

  it("refuses step 1 and callback with 403 on a terminated card without debiting balance", async () => {
    const { uid, keys } = await fundedCard(1000);
    await batchAction(uid, "terminate");

    const step1 = await cardTap(uid, keys.k1, keys.k2, 2);
    expect(step1.status).toBe(403);

    const tap3 = virtualTap(uid, 3, keys.k1, keys.k2);
    const cb = await callback(tap3.pHex, tap3.cHex, 250);
    expect(cb.status).toBe(403);

    const info = await cardInfo(uid, keys.k1, keys.k2, 4);
    const data = (await info.json()) as { balance: number; state: string };
    expect(data.balance).toBe(1000);
    expect(data.state).toBe("terminated");
  });

  it("refuses step 1 and callback with 403 on a wipe_requested card without debiting balance", async () => {
    const { uid, keys } = await fundedCard(1000);
    await batchAction(uid, "wipe");

    const step1 = await cardTap(uid, keys.k1, keys.k2, 2);
    expect(step1.status).toBe(403);

    const tap3 = virtualTap(uid, 3, keys.k1, keys.k2);
    const cb = await callback(tap3.pHex, tap3.cHex, 250);
    expect(cb.status).toBe(403);

    const info = await cardInfo(uid, keys.k1, keys.k2, 4);
    const data = (await info.json()) as { balance: number; state: string };
    expect(data.balance).toBe(1000);
    expect(data.state).toBe("wipe_requested");
  });

  it("refuses an in-flight tap whose card is terminated between step 1 and callback", async () => {
    const { uid, keys } = await fundedCard(1000);
    const inflight = virtualTap(uid, 5, keys.k1, keys.k2);

    const step1 = await cardTap(uid, keys.k1, keys.k2, 5);
    expect(step1.status).toBe(200);

    await batchAction(uid, "terminate");

    const cb = await callback(inflight.pHex, inflight.cHex, 400);
    expect(cb.status).toBe(403);

    const info = await cardInfo(uid, keys.k1, keys.k2, 6);
    const data = (await info.json()) as { balance: number };
    expect(data.balance).toBe(1000);
  });

  it("preserves settled tap claims and replay_state across terminate and refuses replay", async () => {
    const { uid, keys } = await fundedCard(1000);
    const settled = virtualTap(uid, 7, keys.k1, keys.k2);

    const first = await callback(settled.pHex, settled.cHex, 100);
    expect(first.status).toBe(200);

    const replayActive = await callback(settled.pHex, settled.cHex, 100);
    expect(replayActive.status).toBe(409);

    await batchAction(uid, "terminate");

    const replayTerminated = await callback(settled.pHex, settled.cHex, 100);
    expect(replayTerminated.status).toBe(403);

    const expRes = await apiFetch(`/operator/cards/${uid}/export`);
    expect(expRes.status).toBe(200);
    const exp = (await expRes.json()) as {
      card_state: { balance: number; state: string };
      taps: { counter: number; status: string }[];
      replay_state: { last_counter: number } | null;
    };
    expect(exp.card_state.balance).toBe(900);
    expect(exp.card_state.state).toBe("terminated");
    expect(exp.taps.some((t) => t.counter === 7)).toBe(true);
    expect(exp.replay_state?.last_counter).toBeGreaterThanOrEqual(7);
  });

  describe("operator activation form (FINDING-9)", () => {
    it("keeps a settled tap claimed: the recorded callback stays refused and the balance unchanged", async () => {
      const { uid, keys } = await fundedCard(1000);
      const settled = virtualTap(uid, 7, keys.k1, keys.k2);

      const first = await callback(settled.pHex, settled.cHex, 100);
      expect(first.status).toBe(200);
      expect((await callback(settled.pHex, settled.cHex, 100)).status).toBe(409);

      // The real form, with the operator session and the CSRF token.
      const form = await apiFetch("/experimental/activate/form", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ uid }),
      });
      expect(form.status).toBe(201);

      const replay = await callback(settled.pHex, settled.cHex, 100);
      expect(replay.status).toBe(409);

      const info = await cardInfo(uid, keys.k1, keys.k2, 8);
      const data = (await info.json()) as { balance: number; state: string };
      expect(data.balance).toBe(900);
      expect(data.state).toBe("active");
    });
  });
});
