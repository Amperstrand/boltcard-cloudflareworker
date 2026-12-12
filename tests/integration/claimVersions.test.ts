// C3e — withdrawal claims and counter marks carry their key version.
//
// Rule: docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md, "C3e design".
//
// Each test is one sequence named in the brief. (a) and (b) were double
// settlements on the trunk this unit started from; they are reproduced in the
// order the interleaving happens, against the real Durable Object.
//
// Run: npx vitest run --config vitest.integration.config.js tests/integration/claimVersions.test.ts

import { describe, it, expect } from "vitest";
import { env } from "cloudflare:workers";
import type { Env } from "../../types/core.js";
import {
  apiFetch,
  makeUid,
  deriveKeys,
  virtualTap,
  operatorLogin,
  provisionCard,
  topUp,
  cardTap,
} from "./helpers.js";
import { resolveCardIdentity } from "../../utils/cardAuth.js";
import { debitCard, getBalance } from "../../replayProtection.js";

const testEnv = env as unknown as Env;

type BatchAction = "terminate" | "wipe" | "reprovision" | "activate";

async function batchAction(uid: string, action: BatchAction): Promise<void> {
  const res = await apiFetch("/operator/cards/batch", {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({ uids: [uid], action }),
  });
  expect(res.status).toBe(200);
}

/** LNURL-withdraw callback, as a wallet sends it (amount-only, fakewallet). */
function callback(pHex: string, cHex: string, amount: number): Promise<Response> {
  return apiFetch(`/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&amount=${amount}`);
}

/** The card is terminated and issued the keys of the next version. */
async function reprogram(uid: string): Promise<void> {
  await batchAction(uid, "terminate");
  await batchAction(uid, "reprovision");
}

async function balance(uid: string): Promise<number> {
  return (await getBalance(testEnv, uid)).balance;
}

/** A request straight to the card's Durable Object, with a JSON body. */
async function doJson(uid: string, path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const stub = testEnv.CARD_REPLAY.get(testEnv.CARD_REPLAY.idFromName(uid.toLowerCase()));
  const res = await stub.fetch(
    new Request(`https://card-replay.internal${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function fundedVersion1Card(uid: string): Promise<{ k1: string; k2: string }> {
  const { k1, k2, status } = await provisionCard(uid);
  expect(status).toBe(200);
  expect((await cardTap(uid, k1, k2, 1)).status).toBe(200);
  expect((await topUp(uid, 1000, k1, k2, 2)).status).toBe(200);
  return { k1, k2 };
}

describe("claims and counter marks carry their key version (C3e)", () => {
  it("(a) M1: a callback that authenticated with the previous keys cannot settle again after the proving activation", async () => {
    await operatorLogin();
    const uid = makeUid();
    const v1 = deriveKeys(uid, 1);
    const v2 = deriveKeys(uid, 2);
    await fundedVersion1Card(uid);

    // A withdrawal of 100 settles under the version-1 keys at counter 3.
    const recorded = virtualTap(uid, 3, v1.k1, v1.k2);
    expect((await callback(recorded.pHex, recorded.cHex, 100)).status).toBe(200);
    expect(await balance(uid)).toBe(900);

    // 1. The callback authenticates — with the keys the card holds now.
    //    (resolveCardIdentity is the callback's own authentication step.)
    const auth = await resolveCardIdentity(recorded.pHex, recorded.cHex, testEnv, {
      context: "lnurl-callback",
      requireState: true,
    });
    expect(auth.ok).toBe(true);

    // 2. Before that callback reaches its counter check, the card is
    //    re-programmed and an operator tap is the first request to see the new
    //    keys: the activation that proves them. (The re-written card starts
    //    again at counter 1, so its tap does not pass the stalled counter.)
    await reprogram(uid);
    expect((await topUp(uid, 10, v2.k1, v2.k2, 1)).status).toBe(200);

    // 3. The callback presents its counter, under the key version that
    //    authenticated it. What follows is the callback's own order: the
    //    counter is accepted, or else the claim is taken; then the debit.
    const record = await doJson(uid, "/record-tap", {
      counterValue: 3,
      keyVersion: 1,
      bolt11: "lnbc1claimversionsm1",
      amountMsat: 100,
    });
    if (record.json.accepted === true) {
      await debitCard(testEnv, uid, 3, 100, "Payment: 100 units");
    }
    const claim = await doJson(uid, "/claim-tap", { counter: 3, keyVersion: 1, bolt11: "lnbc1claimversionsm1", amountMsat: 100 });
    if (claim.json.claimed === true) {
      await debitCard(testEnv, uid, 3, 100, "Payment: 100 units");
    }

    // The withdrawal of 100 was settled once already: the second debit is the defect.
    expect(await balance(uid)).toBe(910);
    expect({ record: record.status, claim: claim.status }).toEqual({ record: 409, claim: 409 });
  });

  it("(b) residual 8: a claim made with the newest keys before the first activation survives that activation", async () => {
    await operatorLogin();
    const uid = makeUid();
    const v2 = deriveKeys(uid, 2);
    await fundedVersion1Card(uid);
    await reprogram(uid);

    // A withdrawal of 100 settles with the NEWEST keys, before any activation.
    const early = virtualTap(uid, 5, v2.k1, v2.k2);
    expect((await callback(early.pHex, early.cHex, 100)).status).toBe(200);
    expect(await balance(uid)).toBe(900);

    // The card's first activation: step 1 proves the newest keys.
    expect((await cardTap(uid, v2.k1, v2.k2, 6)).status).toBe(200);

    // The recorded callback is presented again.
    const replay = await callback(early.pHex, early.cHex, 100);
    expect(replay.status).toBe(409);
    expect(await balance(uid)).toBe(900);
  });

  it("(c) a re-programmed card whose counter restarts at 1 can spend; the previous version's claims stay claimed", async () => {
    await operatorLogin();
    const uid = makeUid();
    const v1 = deriveKeys(uid, 1);
    const v2 = deriveKeys(uid, 2);
    await fundedVersion1Card(uid);

    // Version 1 settles counter 3 and taps counter 4.
    const old = virtualTap(uid, 3, v1.k1, v1.k2);
    expect((await callback(old.pHex, old.cHex, 100)).status).toBe(200);
    expect((await cardTap(uid, v1.k1, v1.k2, 4)).status).toBe(200);

    await reprogram(uid);

    // The re-written card starts again at counter 1: step 1, then a withdrawal at counter 2.
    expect((await cardTap(uid, v2.k1, v2.k2, 1)).status).toBe(200);
    const fresh = virtualTap(uid, 2, v2.k1, v2.k2);
    expect((await callback(fresh.pHex, fresh.cHex, 100)).status).toBe(200);
    expect(await balance(uid)).toBe(800);

    // The new withdrawal cannot be repeated ...
    expect((await callback(fresh.pHex, fresh.cHex, 100)).status).toBe(409);
    // ... and the old one no longer authenticates at all.
    expect((await callback(old.pHex, old.cHex, 100)).status).toBe(403);
    expect(await balance(uid)).toBe(800);
  });

  it("(d) a replay with the same keys stays refused across terminate, re-provisioning and activation with the original keys", async () => {
    await operatorLogin();
    const uid = makeUid();
    const v1 = deriveKeys(uid, 1);
    await fundedVersion1Card(uid);

    const recorded = virtualTap(uid, 7, v1.k1, v1.k2);
    expect((await callback(recorded.pHex, recorded.cHex, 100)).status).toBe(200);

    // Keys of version 2 are issued, but the card is never re-written: step 1
    // with its ORIGINAL keys activates version 1 again.
    await reprogram(uid);
    expect((await cardTap(uid, v1.k1, v1.k2, 8)).status).toBe(200);

    expect((await callback(recorded.pHex, recorded.cHex, 100)).status).toBe(409);
    expect(await balance(uid)).toBe(900);
  });

  it("(e) every key version has its own counter mark, and the global mark never decreases", async () => {
    await operatorLogin();
    const uid = makeUid();
    const v1 = deriveKeys(uid, 1);
    const v2 = deriveKeys(uid, 2);
    await fundedVersion1Card(uid);
    expect((await cardTap(uid, v1.k1, v1.k2, 7)).status).toBe(200);
    await reprogram(uid);

    // The proving activation; version 2 has seen counter 1 only.
    expect((await topUp(uid, 10, v2.k1, v2.k2, 1)).status).toBe(200);

    const globalMark = await doJson(uid, "/check-readonly", { counterValue: 7 });
    const version1Replay = await doJson(uid, "/check-readonly", { counterValue: 7, keyVersion: 1 });
    const version2Fresh = await doJson(uid, "/check-readonly", { counterValue: 2, keyVersion: 2 });
    // The proving top-up raised version 2's own mark to 1: the same counter is
    // refused again under version 2 (C3e review, finding M2: a mark stored
    // without its version would leave this accepted).
    const version2Replay = await doJson(uid, "/check-readonly", { counterValue: 1, keyVersion: 2 });

    expect(globalMark.json.accepted).toBe(false);
    expect(version1Replay.json.accepted).toBe(false);
    expect(version2Fresh.json.accepted).toBe(true);
    expect(version2Replay.json.accepted).toBe(false);
    // Nothing was advanced by a read-only check.
    expect(await balance(uid)).toBe(1010);
  });

  it("(g) a restored card has its claims and none of its per-version marks: the claim alone refuses the replay", async () => {
    await operatorLogin();
    const uid = makeUid();
    const v1 = deriveKeys(uid, 1);
    await fundedVersion1Card(uid);

    const recorded = virtualTap(uid, 3, v1.k1, v1.k2);
    expect((await callback(recorded.pHex, recorded.cHex, 100)).status).toBe(200);

    // The card's state is restored into a card that has never tapped. The
    // export carries the claims (the `taps` rows); the per-version marks are
    // not part of it.
    const stubOf = (id: string) => testEnv.CARD_REPLAY.get(testEnv.CARD_REPLAY.idFromName(id.toLowerCase()));
    const exported = (await (await stubOf(uid).fetch(new Request("https://card-replay.internal/export-state"))).json()) as Record<string, unknown>;
    const restored = makeUid();
    const imported = await stubOf(restored).fetch(
      new Request("https://card-replay.internal/import-state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(exported),
      }),
    );
    expect(imported.status).toBe(200);
    expect(await balance(restored)).toBe(900);

    // Under its version the counter has no mark, so it looks fresh ...
    const mark = await doJson(restored, "/check-readonly", { counterValue: 3, keyVersion: 1 });
    expect(mark.json.accepted).toBe(true);

    // ... but the withdrawal was settled once already. The callback's own
    // order: the counter is accepted, or else the claim is taken; then the debit.
    const replay = { bolt11: "lnbc1claimversions-restore", amountMsat: 100 };
    const record = await doJson(restored, "/record-tap", { counterValue: 3, keyVersion: 1, ...replay });
    if (record.json.accepted === true) {
      await debitCard(testEnv, restored, 3, 100, "Payment: 100 units");
    }
    const claim = await doJson(restored, "/claim-tap", { counter: 3, keyVersion: 1, ...replay });
    if (claim.json.claimed === true) {
      await debitCard(testEnv, restored, 3, 100, "Payment: 100 units");
    }

    expect({ record: record.status, claim: claim.status }).toEqual({ record: 409, claim: 409 });
    expect(await balance(restored)).toBe(900);
  });
});
