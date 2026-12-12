import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:workers";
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

  async function batchAction(uid: string, action: "terminate" | "wipe" | "reprovision" | "activate") {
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

  async function cardData(uid: string, keys: { k1: string; k2: string }, counter: number) {
    const res = await cardInfo(uid, keys.k1, keys.k2, counter);
    expect(res.status).toBe(200);
    return (await res.json()) as { balance: number; state: string; activeVersion: number };
  }

  async function reactivate(uid: string, keys: { k1: string; k2: string }, counter: number) {
    const tap = virtualTap(uid, counter, keys.k1, keys.k2);
    const res = await apiFetch("/api/card/reactivate", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ p: tap.pHex, c: tap.cHex }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { success: boolean; state: string; version: number };
  }

  async function batchResult(res: Response) {
    const body = (await res.json()) as { results: { status: string; version?: number }[] };
    return body.results[0];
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

  describe("re-provisioning without re-programming the card: the same keys come back (MEDIUM-1)", () => {
    it("batch reprovision: step 1 with the original keys re-activates version 1 and the settled tap stays claimed", async () => {
      const { uid, keys } = await fundedCard(1000);
      const settled = virtualTap(uid, 7, keys.k1, keys.k2);
      expect((await callback(settled.pHex, settled.cHex, 100)).status).toBe(200);
      expect((await callback(settled.pHex, settled.cHex, 100)).status).toBe(409);

      await batchAction(uid, "terminate");
      expect(await batchResult(await batchAction(uid, "reprovision"))).toMatchObject({ status: "reprovisioned", version: 2 });

      // The card was not physically re-programmed: it still holds the version-1 keys,
      // and step 1 matches them again and activates the card with them.
      const step1 = await cardTap(uid, keys.k1, keys.k2, 8);
      expect(step1.status).toBe(200);
      expect(await cardData(uid, keys, 100)).toMatchObject({ state: "active", activeVersion: 1 });

      expect((await callback(settled.pHex, settled.cHex, 100)).status).toBe(409);
      expect((await cardData(uid, keys, 100)).balance).toBe(900);
    });

    it("POST /api/card/reactivate: same keys, the settled tap stays claimed", async () => {
      const { uid, keys } = await fundedCard(1000);
      const settled = virtualTap(uid, 7, keys.k1, keys.k2);
      expect((await callback(settled.pHex, settled.cHex, 100)).status).toBe(200);

      await batchAction(uid, "terminate");
      expect(await reactivate(uid, keys, 8)).toMatchObject({ success: true, state: "keys_delivered", version: 2 });

      const step1 = await cardTap(uid, keys.k1, keys.k2, 9);
      expect(step1.status).toBe(200);
      expect(await cardData(uid, keys, 100)).toMatchObject({ state: "active", activeVersion: 1 });

      expect((await callback(settled.pHex, settled.cHex, 100)).status).toBe(409);
      expect((await cardData(uid, keys, 100)).balance).toBe(900);
    });
  });

  describe("re-provisioning a re-programmed card: new keys, counter starting again (MEDIUM-2)", () => {
    /** A funded card with a settled claim at counter 2 and a step-1 read row at counter 3. */
    async function cardWithOldClaims() {
      const { uid, keys } = await fundedCard(1000);
      const claimed = virtualTap(uid, 2, keys.k1, keys.k2);
      expect((await callback(claimed.pHex, claimed.cHex, 50)).status).toBe(200);
      expect((await cardTap(uid, keys.k1, keys.k2, 3)).status).toBe(200);
      return { uid, keys };
    }

    /** The card was written with the version-2 keys and its counter starts again at 1. */
    async function withdrawWithNewKeys(uid: string) {
      const v2 = deriveKeys(uid, 2);
      const step1 = await cardTap(uid, v2.k1, v2.k2, 1);
      const activated = await cardData(uid, v2, 100);
      const below = virtualTap(uid, 2, v2.k1, v2.k2);
      const belowHighWaterMark = (await callback(below.pHex, below.cHex, 25)).status;
      const above = virtualTap(uid, 4, v2.k1, v2.k2);
      const aboveHighWaterMark = (await callback(above.pHex, above.cHex, 25)).status;
      const { balance } = await cardData(uid, v2, 100);
      return { step1: step1.status, state: activated.state, activeVersion: activated.activeVersion, belowHighWaterMark, aboveHighWaterMark, balance };
    }

    it("batch reprovision: a tap below the old high-water mark settles with the new keys", async () => {
      const { uid, keys } = await cardWithOldClaims();
      await batchAction(uid, "terminate");
      await batchAction(uid, "reprovision");

      expect(await withdrawWithNewKeys(uid)).toEqual({
        step1: 200,
        state: "active",
        activeVersion: 2,
        belowHighWaterMark: 200,
        aboveHighWaterMark: 200,
        balance: 900,
      });
    });

    it("POST /api/card/reactivate: a tap below the old high-water mark settles with the new keys", async () => {
      const { uid, keys } = await cardWithOldClaims();
      await batchAction(uid, "terminate");
      await reactivate(uid, keys, 8);

      expect(await withdrawWithNewKeys(uid)).toEqual({
        step1: 200,
        state: "active",
        activeVersion: 2,
        belowHighWaterMark: 200,
        aboveHighWaterMark: 200,
        balance: 900,
      });
    });
  });

  describe("the programming flow delivers keys without proof of what the card holds (C2c review MEDIUM)", () => {
    /** An active version-1 card whose counter-2 withdrawal settled (balance 900), then wipe-requested. */
    async function wipedCardWithSettledClaim() {
      const { uid, keys } = await fundedCard(1000);
      const settled = virtualTap(uid, 2, keys.k1, keys.k2);
      expect((await callback(settled.pHex, settled.cHex, 100)).status).toBe(200);
      expect((await callback(settled.pHex, settled.cHex, 100)).status).toBe(409);
      await batchAction(uid, "wipe");
      return { uid, keys, settled };
    }

    it("a card that keeps its version-1 keys: the recorded callback stays refused after the flow", async () => {
      const { uid, keys, settled } = await wipedCardWithSettledClaim();

      const program = await provisionCard(uid);
      // The physical card was NOT re-written: it still holds the version-1 keys.
      const step1 = await cardTap(uid, keys.k1, keys.k2, 8);
      const activated = await cardData(uid, keys, 100);
      const recorded = await callback(settled.pHex, settled.cHex, 100);
      const { balance } = await cardData(uid, keys, 100);

      expect(
        { program: program.status, step1WithOriginalKeys: step1.status, state: activated.state, activeVersion: activated.activeVersion, recordedCallback: recorded.status, balance },
        "the claims are cleared when a tap proves the newest keys, not when keys are issued",
      ).toEqual({ program: 200, step1WithOriginalKeys: 200, state: "active", activeVersion: 1, recordedCallback: 409, balance: 900 });
    });

    it("a card that was really re-programmed: the tap that proves the version-2 keys clears the old claims", async () => {
      const { uid, settled } = await wipedCardWithSettledClaim();

      const program = await provisionCard(uid);
      const v2 = deriveKeys(uid, 2);
      expect(program.k2.toLowerCase()).toBe(v2.k2);
      const step1 = await cardTap(uid, v2.k1, v2.k2, 1);
      // Below the old high-water mark, and on the very counter of the old claim.
      const below = virtualTap(uid, 2, v2.k1, v2.k2);
      const belowHighWaterMark = (await callback(below.pHex, below.cHex, 25)).status;

      expect({ step1: step1.status, belowHighWaterMark, balance: (await cardData(uid, v2, 100)).balance }).toEqual({
        step1: 200,
        belowHighWaterMark: 200,
        balance: 875,
      });
    });
  });

  describe("activation through an operator tap: the previous keys' claims (C2 review MEDIUM-2 residual)", () => {
    /** Funded with a counter-2 withdrawal settled and a step-1 read at counter 3, then terminated and re-provisioned (version 2). */
    async function reprovisionedCardWithOldClaims() {
      const { uid, keys } = await fundedCard(1000);
      const claimed = virtualTap(uid, 2, keys.k1, keys.k2);
      expect((await callback(claimed.pHex, claimed.cHex, 50)).status).toBe(200);
      expect((await cardTap(uid, keys.k1, keys.k2, 3)).status).toBe(200);
      await batchAction(uid, "terminate");
      await batchAction(uid, "reprovision");
      return { uid, v1: keys, claimed };
    }

    it("the first tap proves the newest keys: a callback below the old high-water mark settles", async () => {
      const { uid } = await reprovisionedCardWithOldClaims();
      const v2 = deriveKeys(uid, 2);

      // The card was re-programmed and its counter starts again at 1.
      const firstTap = await topUp(uid, 200, v2.k1, v2.k2, 1);
      const activated = await cardData(uid, v2, 100);
      const onTheOldClaim = virtualTap(uid, 2, v2.k1, v2.k2);
      const belowHighWaterMark = (await callback(onTheOldClaim.pHex, onTheOldClaim.cHex, 25)).status;

      expect({ firstTap: firstTap.status, state: activated.state, activeVersion: activated.activeVersion, belowHighWaterMark }).toEqual({
        firstTap: 200,
        state: "active",
        activeVersion: 2,
        belowHighWaterMark: 200,
      });
      expect((await cardData(uid, v2, 100)).balance).toBe(1125);
    });

    it("the first tap proves the ORIGINAL keys: the recorded withdrawal stays claimed", async () => {
      const { uid, v1, claimed } = await reprovisionedCardWithOldClaims();

      // The card was not re-programmed: the operator tap matches version 1.
      const firstTap = await topUp(uid, 200, v1.k1, v1.k2, 1);
      const activated = await cardData(uid, v1, 100);
      const recorded = (await callback(claimed.pHex, claimed.cHex, 50)).status;

      expect({ firstTap: firstTap.status, state: activated.state, activeVersion: activated.activeVersion, recorded, balance: (await cardData(uid, v1, 100)).balance }).toEqual({
        firstTap: 200,
        state: "active",
        activeVersion: 1,
        recorded: 409,
        balance: 1150,
      });
    });
  });

  describe("the clear of the previous keys' claims is one Durable Object write (C2c review LOW, real Durable Object)", () => {
    /** The card's Durable Object, driven directly: what a stalled request would write when it resumes. */
    function replayObject(uid: string) {
      return env.CARD_REPLAY.get(env.CARD_REPLAY.idFromName(uid.toLowerCase()));
    }

    it("a late activation write does not erase a claim made after the activation", async () => {
      const { uid } = await fundedCard(1000);
      await batchAction(uid, "terminate");
      await batchAction(uid, "reprovision");
      const v2 = deriveKeys(uid, 2);

      // The card's wallet asks again, and settles a withdrawal.
      expect((await cardTap(uid, v2.k1, v2.k2, 1)).status).toBe(200);
      const settled = virtualTap(uid, 2, v2.k1, v2.k2);
      expect((await callback(settled.pHex, settled.cHex, 100)).status).toBe(200);

      // A request that read the card before that activation resumes now and
      // writes its activation.
      const late = await replayObject(uid).fetch(new Request("https://card-replay.internal/activate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ active_version: 2, proves_new_keys: true }),
      }));
      expect(late.status).toBe(200);

      expect((await callback(settled.pHex, settled.cHex, 100)).status).toBe(409);
      expect((await cardData(uid, v2, 100)).balance).toBe(900);
    });

    it("batch activate has no proof of the card's keys: it never clears the claims", async () => {
      const { uid, keys } = await fundedCard(1000);
      const settled = virtualTap(uid, 2, keys.k1, keys.k2);
      expect((await callback(settled.pHex, settled.cHex, 100)).status).toBe(200);

      await batchAction(uid, "terminate");
      await batchAction(uid, "reprovision");
      expect(await batchResult(await batchAction(uid, "activate"))).toMatchObject({ status: "activated" });
      // The card was not re-programmed: its version-1 keys no longer authenticate.
      expect((await callback(settled.pHex, settled.cHex, 100)).status).toBe(403);

      // Terminated and re-provisioned once more, the card is tapped with the keys it really holds.
      await batchAction(uid, "terminate");
      await batchAction(uid, "reprovision");
      expect((await cardTap(uid, keys.k1, keys.k2, 8)).status).toBe(200);
      expect(await cardData(uid, keys, 100)).toMatchObject({ state: "active", activeVersion: 1 });

      expect(
        { recorded: (await callback(settled.pHex, settled.cHex, 100)).status, balance: (await cardData(uid, keys, 100)).balance },
        "the recorded withdrawal must stay claimed: nothing in this sequence proved new keys",
      ).toEqual({ recorded: 409, balance: 900 });
    });
  });

  describe("a card on its first key version has no previous keys (issue #53, C2d)", () => {
    /** Provisioned (keys_delivered, version 1), no balance: its first callback is refused but consumes the tap. */
    async function provisionedCardWithConsumedTap() {
      const uid = makeUid();
      const { k1, k2 } = await provisionCard(uid);
      const tap = virtualTap(uid, 1, k1, k2);
      const first = await callback(tap.pHex, tap.cHex, 500);
      expect(first.status).toBe(402);
      return { uid, k1, k2, tap };
    }

    it("an operator tap that activates the card does not revive the consumed callback", async () => {
      const { uid, k1, k2, tap } = await provisionedCardWithConsumedTap();
      await operatorLogin();

      expect((await topUp(uid, 10_000, k1, k2, 1)).status).toBe(200);
      expect(await cardData(uid, { k1, k2 }, 100)).toMatchObject({ state: "active", balance: 10_000 });

      const replay = await callback(tap.pHex, tap.cHex, 1);
      expect({ replay: replay.status, balance: (await cardData(uid, { k1, k2 }, 100)).balance }).toEqual({ replay: 409, balance: 10_000 });
    });

    it("a step-1 tap that activates the card does not revive the consumed callback", async () => {
      const { uid, k1, k2, tap } = await provisionedCardWithConsumedTap();

      // The card's wallet reads it: the first tap activates the card.
      const first = await cardTap(uid, k1, k2, 1);
      expect(first.status).toBe(200);
      expect(await cardData(uid, { k1, k2 }, 100)).toMatchObject({ state: "active", activeVersion: 1 });

      const replay = await callback(tap.pHex, tap.cHex, 1);
      expect({ replay: replay.status, balance: (await cardData(uid, { k1, k2 }, 100)).balance }).toEqual({ replay: 409, balance: 0 });
    });
  });

  describe("a lifecycle state the Worker does not know (LOW-1)", () => {
    it("planted through a state restore: step 1 and callback are refused with 403, the balance is untouched", async () => {
      const { uid, keys } = await fundedCard(1000);
      const expRes = await apiFetch(`/operator/cards/${uid}/export`);
      expect(expRes.status).toBe(200);
      const exported = (await expRes.json()) as { card_state: { state: string } };
      exported.card_state.state = "archived";

      const restored = await apiFetch(`/operator/cards/${uid}/restore`, {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify(exported),
      });
      expect(restored.status).toBe(200);
      expect((await cardData(uid, keys, 100)).state).toBe("archived");

      const step1 = await cardTap(uid, keys.k1, keys.k2, 2);
      expect(step1.status).toBe(403);

      const tap3 = virtualTap(uid, 3, keys.k1, keys.k2);
      expect((await callback(tap3.pHex, tap3.cHex, 250)).status).toBe(403);

      expect((await cardData(uid, keys, 100)).balance).toBe(1000);
    });
  });

  describe("a version-2 card resolves its callbacks with version 2 (LOW-2)", () => {
    /** Funded, terminated, re-provisioned and activated with its version-2 keys. */
    async function version2Card() {
      const { uid, keys } = await fundedCard(1000);
      await batchAction(uid, "terminate");
      await batchAction(uid, "reprovision");
      const v2 = deriveKeys(uid, 2);
      expect((await cardTap(uid, v2.k1, v2.k2, 1)).status).toBe(200);
      return { uid, v1: keys, v2 };
    }

    it("with the stored config: version-2 keys settle, the version-1 keys are refused", async () => {
      const { uid, v1, v2 } = await version2Card();

      const withV2 = virtualTap(uid, 2, v2.k1, v2.k2);
      expect((await callback(withV2.pHex, withV2.cHex, 100)).status).toBe(200);
      const withV1 = virtualTap(uid, 3, v1.k1, v1.k2);
      expect((await callback(withV1.pHex, withV1.cHex, 100)).status).toBe(403);
      expect((await cardData(uid, v2, 100)).balance).toBe(900);
    });

    it("without a stored config: the deterministic fallback uses the card's active version, not version 1", async () => {
      const { uid, v1, v2 } = await version2Card();
      const expRes = await apiFetch(`/operator/cards/${uid}/export`);
      expect(expRes.status).toBe(200);
      const exported = (await expRes.json()) as { card_config: unknown[] };
      exported.card_config = [];
      const restored = await apiFetch(`/operator/cards/${uid}/restore`, {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify(exported),
      });
      expect(restored.status).toBe(200);

      const withV2 = virtualTap(uid, 2, v2.k1, v2.k2);
      expect((await callback(withV2.pHex, withV2.cHex, 100)).status).toBe(200);
      const withV1 = virtualTap(uid, 3, v1.k1, v1.k2);
      expect((await callback(withV1.pHex, withV1.cHex, 100)).status).toBe(403);
      expect((await cardData(uid, v2, 100)).balance).toBe(900);
    });
  });
});
