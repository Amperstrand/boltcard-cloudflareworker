/**
 * Issue #149 with the per-card key fallback on (`ENABLE_PERCARD_FALLBACK`,
 * default off): the configured keys are tried first, then the per-card K1s,
 * so a per-card card has unrelated candidates ahead of its own key.
 *
 * Every key here is synthetic and made up for the test. The repository's key
 * tables are replaced by two rows: one for another card, keyed under a key of
 * its own, and one for this card, keyed under issuer A. The deployment's
 * configured key is issuer B's. So two unrelated keys are tried before the
 * card's own; the test reads that order from the key lists rather than
 * assuming it.
 */
import { describe, expect, it, vi } from "vitest";
import { decryptP, hexToBytes, bytesToHex } from "@ntag424/crypto";
import { handleRequest } from "../index.js";
import { handleLoginVerify } from "../handlers/loginHandler.js";
import { handleIdentifyIssuerKey } from "../handlers/identifyIssuerKeyHandler.js";
import { handleIdentifyCard } from "../handlers/identifyCardHandler.js";
import { fetchBoltCardKeys } from "../handlers/fetchBoltCardKeys.js";
import { validateCardTap } from "../utils/validateCardTap.js";
import { resolveCardIdentity } from "../utils/cardAuth.js";
import { extractUIDAndCounter } from "../boltCardHelper.js";
import { getBoltCardK1 } from "../getUidConfig.js";
import { getPerCardKeys, getUniquePerCardK1s } from "../utils/keyLookup.js";
import { buildCardTestEnv, virtualTap } from "./testHelpers.js";
import type { TestEnv } from "./testHelpers.js";

vi.mock("../utils/generatedKeyData.js", async () => {
  const { deriveKeysFromHex } = await import("../keygenerator.js");
  const model = deriveKeysFromHex("04c13200000031", "1490000000000000000000000000000a", 1);
  return {
    ISSUER_KEYS_BY_DOMAIN: { _default: [] },
    PERCARD_KEYS: [
      { uid: "04c13200000008", k1: "1490000000000000000000000000000c", k2: "1490000000000000000000000000000e", card_name: "synthetic-other" },
      { uid: "04c13200000031", k1: model.k1, k2: model.k2, card_name: "synthetic-model" },
    ],
  };
});

const ISSUER_A = "1490000000000000000000000000000a";
const ISSUER_B = "1490000000000000000000000000000b";
const UID = "04c13200000031";
const ORIGIN = "https://boltcard.test";

/** An active card whose row is in the table; issuer B's key is configured and the fallback is on. */
const percardCard = (flag = "1"): TestEnv =>
  buildCardTestEnv({
    uid: UID,
    issuerKey: ISSUER_A,
    extraEnv: { ISSUER_KEY: ISSUER_B, BOLT_CARD_K1: undefined, ENABLE_PERCARD_FALLBACK: flag },
  });

/** The distinct candidate K1s tried before the card's own, read from the key lists in their order. */
function candidatesAheadOfTheCard(env: TestEnv): string[] {
  const ordered = [
    ...getBoltCardK1(env).map(bytesToHex),
    ...getUniquePerCardK1s().map((row) => row.k1.toLowerCase()),
  ];
  const distinct = [...new Set(ordered)];
  // A read of the card is one made under its row's K1; the own candidate is the only one that reads it to the card.
  const row = getPerCardKeys(UID);
  if (!row) throw new Error("fixture drift: the synthetic row of the card is missing");
  const read = virtualTap(UID, 1, row.k1, row.k2);
  const own = distinct.filter((k1) => {
    const reading = decryptP(read.pHex, [hexToBytes(k1)]);
    return reading.success && bytesToHex(new Uint8Array(reading.uidBytes)) === UID;
  });
  expect(own).toHaveLength(1);
  return distinct.slice(0, distinct.indexOf(own[0]!));
}

interface Tap {
  pHex: string;
  cHex: string;
  counter: number;
  /** What the last key ahead made of the block. */
  unrelatedUid: string;
}

/**
 * The first read of the card (counter 1 up) that the key just ahead of its
 * own also "decodes": the other card's row. A reading from the configured key
 * alone would not do here. Before the fix the issuer match re-decoded the
 * block with each row's own K1 first, so it already recovered that case; a
 * row ahead of the card's is what defeated it.
 */
function defeatingTap(env: TestEnv): Tap {
  const row = getPerCardKeys(UID);
  if (!row) throw new Error("fixture drift: the synthetic row of the card is missing");
  const lastAhead = candidatesAheadOfTheCard(env).at(-1);
  if (!lastAhead) throw new Error("fixture drift: no key ahead of the card's own");
  for (let counter = 1; counter <= 4000; counter++) {
    const { pHex, cHex } = virtualTap(UID, counter, row.k1, row.k2);
    const reading = decryptP(pHex, [hexToBytes(lastAhead)]);
    if (reading.success) {
      const unrelatedUid = bytesToHex(new Uint8Array(reading.uidBytes));
      if (unrelatedUid !== UID) return { pHex, cHex, counter, unrelatedUid };
    }
  }
  throw new Error("fixture drift: no read of this card also decodes under the key just ahead of its own");
}

const tapUrl = (pHex: string, cHex: string): string => `${ORIGIN}/?p=${pHex}&c=${cHex}`;
const post = (path: string, body: unknown): Request =>
  new Request(`${ORIGIN}${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const json = async (response: Response): Promise<Record<string, unknown>> => (await response.json()) as Record<string, unknown>;

describe("issue #149: a per-card card with the fallback on", () => {
  const env = percardCard();
  const tap = defeatingTap(env);

  it("fixture: two unrelated keys are tried before the card's own, and the row just ahead reads this block", () => {
    expect(candidatesAheadOfTheCard(env)).toHaveLength(2);
    expect(tap.unrelatedUid).not.toBe(UID);
    expect(tap.unrelatedUid).not.toBe("04c13200000008");
  });

  it("LNURL-withdraw step 1 answers the card", async () => {
    const response = await handleRequest(new Request(tapUrl(tap.pHex, tap.cHex)), percardCard());
    expect(response.status).toBe(200);
    const body = await json(response);
    expect(body.tag).toBe("withdrawRequest");
  });

  it("an operator tap authenticates the card", async () => {
    const result = await validateCardTap(new Request(ORIGIN, {}), percardCard(), { pHex: tap.pHex, cHex: tap.cHex, context: "test" });
    expect(result).toMatchObject({ ok: true, uidHex: UID, counterValue: tap.counter });
  });

  it("resolveCardIdentity returns the card, verified", async () => {
    const result = await resolveCardIdentity(tap.pHex, tap.cHex, percardCard(), { requireState: true, context: "test" });
    expect(result).toMatchObject({ ok: true, uidHex: UID, cmac_validated: true });
  });

  it("the reset flow releases the wipe keys of the card", async () => {
    const env = percardCard();
    const request = new Request(`${ORIGIN}/api/v1/pull-payments/x/boltcards?onExisting=KeepVersion&LNURLW=${encodeURIComponent(tapUrl(tap.pHex, tap.cHex))}`);
    const response = await fetchBoltCardKeys(request, env);
    expect(response.status).toBe(200);
    expect((await json(response)).CARD_NAME).toBe(`UID ${UID.toUpperCase()}`);
    expect(env.CARD_REPLAY.__cardStates.get(UID)!.state).toBe("wipe_requested");
  });

  it("tap-to-login logs the card in", async () => {
    const response = await handleLoginVerify(post("/login", { p: tap.pHex, c: tap.cHex }), percardCard());
    expect(response.status).toBe(200);
    expect(await json(response)).toMatchObject({ success: true, uidHex: UID });
  });

  it("/api/identify-issuer-key names the card", async () => {
    const response = await handleIdentifyIssuerKey(post("/api/identify-issuer-key", { p: tap.pHex, c: tap.cHex }), percardCard());
    expect(await json(response)).toMatchObject({ matched: true, uid: UID });
  });

  it("/api/identify-card names the card", async () => {
    const response = await handleIdentifyCard(new Request(`${ORIGIN}/api/identify-card?p=${tap.pHex}&c=${tap.cHex}`), percardCard());
    expect(response.status).toBe(200);
    expect(await json(response)).toMatchObject({ uid: UID, matched: { cmac_validated: true } });
  });

  it("the single-answer decode returns a typed failure, never the first of several readings", () => {
    const result = extractUIDAndCounter(tap.pHex, percardCard());
    expect(result.success).toBe(false);
    if (!result.success) expect(result.reason).toBe("ambiguous");
  });

  it("with the fallback off the card is not read at all, as before", () => {
    const result = extractUIDAndCounter(tap.pHex, percardCard("0"));
    expect(result.success).toBe(false);
    if (!result.success) expect(result.reason).toBe("undecodable");
  });
});
