/**
 * Issue #149 through the real router, Durable Object and keys: a tap whose
 * block also decodes under an unrelated candidate key is still the card's tap.
 *
 * The unrelated key is listed FIRST, the order that defeated a first-match
 * decoder: it read the garbage, the MAC failed, and about one tap in 256 was
 * refused. The decode now keeps every reading and the MAC selects.
 * `tests/issue149.selection.test.ts` pins the selection stage on its own; this
 * file shows the whole route agreeing.
 *
 * The unrelated key is synthetic: this card's identifier under an issuer key
 * made up for the test. No key comes from the repository's key tables.
 */
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import worker from "../../index.js";
import { decryptP, hexToBytes } from "@ntag424/crypto";
import { deriveKeysFromHex } from "../../keygenerator.js";
import type { Env } from "../../types/core.js";
import { makeUid, nextCounter, operatorLogin, provisionCard, topUp, virtualTap } from "./helpers.js";

const UNRELATED_ISSUER = "1490000000000000000000000000000b";

type CandidateKeys = Pick<Env, "BOLT_CARD_K1">;

/** One request through the real router, with the tier's bindings plus the candidate keys given. */
async function balanceCheck(tap: { pHex: string; cHex: string }, bindings: CandidateKeys): Promise<Response> {
  const request = new Request("http://localhost/api/balance-check", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ p: tap.pHex, c: tap.cHex }),
    redirect: "manual",
  });
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  return worker.fetch(request, { ...env, ...bindings }, ctx);
}

describe("issue #149: a tap that also decodes under an unrelated candidate key", () => {
  it("answers with the card's balance when the unrelated key is tried first", async () => {
    await operatorLogin();
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    expect(k1).toBeTruthy();
    await topUp(uid, 5000, k1, k2, nextCounter());

    const unrelatedK1 = deriveKeysFromHex(uid, UNRELATED_ISSUER, 1).k1;
    expect(unrelatedK1).not.toBe(k1);

    // One counter whose block also decodes under the unrelated key: a wrong key
    // produces the marker byte on about one read in 256.
    let counter = nextCounter();
    let tap: { pHex: string; cHex: string } | null = null;
    for (let tries = 0; tries < 4000 && !tap; tries++, counter++) {
      const made = virtualTap(uid, counter, k1, k2);
      if (decryptP(made.pHex, [hexToBytes(unrelatedK1)]).success) tap = made;
    }
    if (!tap) throw new Error("fixture drift: no read that defeats a first-match decoder under these keys");

    // The other reading on its own is nobody's tap: the MAC does not verify it.
    const alone = await balanceCheck(tap, { BOLT_CARD_K1: unrelatedK1 });
    expect(alone.status).toBe(403);

    // Both readings, the unrelated one first: the card's.
    const both = await balanceCheck(tap, { BOLT_CARD_K1: `${unrelatedK1},${k1}` });
    expect(both.status).toBe(200);
    const body = (await both.json()) as { success?: boolean; uidHex?: string; balance?: number };
    expect(body).toMatchObject({ success: true, uidHex: uid.toLowerCase(), balance: 5000 });
  });
});
