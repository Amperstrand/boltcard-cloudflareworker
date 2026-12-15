/**
 * Issue #149: a genuine tap must not be refused because a wrong candidate key
 * began with the marker byte.
 *
 * Every key in this file is synthetic and made up for the test: two issuer
 * keys, written here, from which the card's keys are derived. Nothing comes
 * from the repository's key tables and no key is written out.
 *
 * The card is keyed under issuer A. Its deployment also holds the K1 of the
 * unrelated issuer B, tried first. About one read in 256 of the card also
 * begins with the marker byte under B's K1; the first such read (counter 1 up)
 * is found once, and is the tap every path gets. Each path must answer for
 * the card; before the fix it answered for B's reading of the block.
 */
import { describe, expect, it, vi } from "vitest";
import { decryptP, hexToBytes, bytesToHex } from "@ntag424/crypto";
import { handleRequest } from "../index.js";
import { handleLnurlw } from "../handlers/lnurlwHandler.js";
import { handleLoginVerify } from "../handlers/loginHandler.js";
import { handleIdentifyIssuerKey } from "../handlers/identifyIssuerKeyHandler.js";
import { handleIdentifyCard } from "../handlers/identifyCardHandler.js";
import { handleCardInfo } from "../handlers/cardDashboardHandler.js";
import { fetchBoltCardKeys } from "../handlers/fetchBoltCardKeys.js";
import { validateCardTap } from "../utils/validateCardTap.js";
import type { ValidateCardTapResult } from "../utils/validateCardTap.js";
import { resolveCardIdentity } from "../utils/cardAuth.js";
import type { ResolveResult } from "../utils/cardAuth.js";
import { decodeAndValidate, extractUIDAndCounter } from "../boltCardHelper.js";
import * as boltCardHelper from "../boltCardHelper.js";
import * as cmacScan from "../utils/cmacScan.js";
import { deriveKeysFromHex, getDeterministicKeys } from "../keygenerator.js";
import { logger } from "../utils/logger.js";
import { buildCardTestEnv, virtualTap } from "./testHelpers.js";
import type { TestEnv } from "./testHelpers.js";
import type { Env } from "../types/core.js";

const ISSUER_A = "1490000000000000000000000000000a";
const ISSUER_B = "1490000000000000000000000000000b";
const UID = "04c13200000031";
const ORIGIN = "https://boltcard.test";

const cardKeys = getDeterministicKeys(UID, { ISSUER_KEY: ISSUER_A } as Env, 1);
/** B's K1: derived from B's issuer key alone, as the deployment derives it. */
const k1B = deriveKeysFromHex(UID, ISSUER_B, 1).k1;

/** An active card keyed under A, its own K1 the second candidate and B's K1 the first. */
const cardBehindAnUnrelatedKey = (): TestEnv =>
  buildCardTestEnv({ uid: UID, issuerKey: ISSUER_A, extraEnv: { BOLT_CARD_K1: `${k1B},${cardKeys.k1}` } });
/** The same card with its own K1 as the only candidate: what every path answered before. */
const cardAlone = (): TestEnv => buildCardTestEnv({ uid: UID, issuerKey: ISSUER_A });
/** The same card with its own K1 listed twice: one candidate, not two. */
const cardListedTwice = (): TestEnv =>
  buildCardTestEnv({ uid: UID, issuerKey: ISSUER_A, extraEnv: { BOLT_CARD_K1: `${cardKeys.k1},${cardKeys.k1}` } });

interface Tap {
  pHex: string;
  cHex: string;
  counter: number;
  /** What B's K1 made of the block. */
  unrelatedReading: { uidHex: string; ctr: string };
}

function defeatingTap(): Tap {
  for (let counter = 1; counter <= 4000; counter++) {
    const { pHex, cHex } = virtualTap(UID, counter, cardKeys.k1, cardKeys.k2);
    const wrong = decryptP(pHex, [hexToBytes(k1B)]);
    if (wrong.success) {
      const unrelatedReading = { uidHex: bytesToHex(new Uint8Array(wrong.uidBytes)), ctr: bytesToHex(new Uint8Array(wrong.ctr)) };
      if (unrelatedReading.uidHex !== UID) return { pHex, cHex, counter, unrelatedReading };
    }
  }
  throw new Error("fixture drift: no read of this card under these synthetic keys also decodes under B's K1");
}

/** The same read with its MAC spoiled: nothing verifies it. */
const spoiledMac = (tap: Tap): string => {
  const bytes = hexToBytes(tap.cHex);
  bytes[0]! ^= 0x01;
  return bytesToHex(bytes);
};

/** The refusal of a tap two candidates verified, by its words (the constant is not imported: on main it does not exist). */
const TWO_VERIFIED = /two candidate keys both verified/i;
const tapUrl = (pHex: string, cHex: string): string => `${ORIGIN}/?p=${pHex}&c=${cHex}`;
const post = (path: string, body: unknown): Request =>
  new Request(`${ORIGIN}${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const json = async (response: Response): Promise<Record<string, unknown>> => (await response.json()) as Record<string, unknown>;

async function withdrawStep(env: TestEnv, pHex: string, cHex: string): Promise<{ status: number; reason: string; tag: string }> {
  const response = await handleLnurlw(new Request(tapUrl(pHex, cHex)), env);
  const body = await json(response);
  return { status: response.status, reason: String(body.reason), tag: String(body.tag) };
}
async function operatorTap(env: TestEnv, pHex: string, cHex: string): Promise<ValidateCardTapResult> {
  return validateCardTap(new Request(ORIGIN, {}), env, { pHex, cHex, context: "test" });
}
async function cardIdentity(env: TestEnv, pHex: string, cHex: string): Promise<ResolveResult> {
  return resolveCardIdentity(pHex, cHex, env, { requireState: true, context: "test" });
}
async function cardInfo(env: TestEnv, pHex: string, cHex: string): Promise<{ status: number; reason: string; uid: string }> {
  const response = await handleCardInfo(new Request(`${ORIGIN}/card/info?p=${pHex}&c=${cHex}`), env);
  const body = await json(response);
  return { status: response.status, reason: String(body.reason), uid: String(body.uid) };
}
async function resetFlow(env: TestEnv, pHex: string, cHex: string): Promise<{ status: number; reason: string; cardName: string }> {
  const request = new Request(`${ORIGIN}/api/v1/pull-payments/x/boltcards?onExisting=KeepVersion&LNURLW=${encodeURIComponent(tapUrl(pHex, cHex))}`);
  const response = await fetchBoltCardKeys(request, env);
  const body = await json(response);
  return { status: response.status, reason: String(body.reason), cardName: String(body.CARD_NAME) };
}
async function login(env: TestEnv, pHex: string, cHex: string): Promise<{ status: number; reason: string; uidHex: string | null }> {
  const response = await handleLoginVerify(post("/login", { p: pHex, c: cHex }), env);
  const body = await json(response);
  return { status: response.status, reason: String(body.reason), uidHex: (body.uidHex as string | undefined) ?? null };
}
async function identifyIssuer(env: TestEnv, pHex: string, cHex: string): Promise<Record<string, unknown>> {
  return json(await handleIdentifyIssuerKey(post("/api/identify-issuer-key", { p: pHex, c: cHex }), env));
}
async function identifyCard(env: TestEnv, pHex: string, cHex: string): Promise<{ status: number; uid: string; matched: unknown }> {
  const response = await handleIdentifyCard(new Request(`${ORIGIN}/api/identify-card?p=${pHex}&c=${cHex}`), env);
  const body = await json(response);
  return { status: response.status, uid: String(body.uid), matched: body.matched };
}

describe("issue #149: the card's own key is the second candidate", () => {
  const tap = defeatingTap();

  it("fixture: B's K1 also reads the block, and the single-answer decode used to take that reading", () => {
    expect(tap.unrelatedReading.uidHex).not.toBe(UID);
    expect(tap.unrelatedReading.uidHex).toMatch(/^[0-9a-f]{14}$/);
  });

  it("LNURL-withdraw step 1 answers the card", async () => {
    const env = cardBehindAnUnrelatedKey();
    const response = await handleRequest(new Request(tapUrl(tap.pHex, tap.cHex)), env);
    expect(response.status).toBe(200);
    const body = await json(response);
    expect(body.tag).toBe("withdrawRequest");
    expect(body.k1).toBe(tap.cHex);
    // Nothing was made of the unrelated reading: no card row, no tap.
    expect(env.CARD_REPLAY.__cardStates.has(tap.unrelatedReading.uidHex)).toBe(false);
    expect(env.CARD_REPLAY.__taps.has(`${tap.unrelatedReading.uidHex}:${tap.unrelatedReading.ctr}`)).toBe(false);
  });

  it("an operator tap (POS, top-up, refund) authenticates the card", async () => {
    const result = await operatorTap(cardBehindAnUnrelatedKey(), tap.pHex, tap.cHex);
    expect(result).toMatchObject({ ok: true, uidHex: UID, counterValue: tap.counter });
  });

  it("resolveCardIdentity returns the card, verified", async () => {
    const result = await cardIdentity(cardBehindAnUnrelatedKey(), tap.pHex, tap.cHex);
    expect(result).toMatchObject({ ok: true, uidHex: UID, cmac_validated: true });
  });

  it("/card/info answers the card", async () => {
    const result = await cardInfo(cardBehindAnUnrelatedKey(), tap.pHex, tap.cHex);
    expect(result).toEqual({ status: 200, reason: "undefined", uid: UID });
  });

  it("the reset flow releases the wipe keys of the card", async () => {
    const env = cardBehindAnUnrelatedKey();
    const result = await resetFlow(env, tap.pHex, tap.cHex);
    expect(result).toEqual({ status: 200, reason: "undefined", cardName: `UID ${UID.toUpperCase()}` });
    expect(env.CARD_REPLAY.__cardStates.get(UID)!.state).toBe("wipe_requested");
  });

  it("tap-to-login logs the card in", async () => {
    const result = await login(cardBehindAnUnrelatedKey(), tap.pHex, tap.cHex);
    expect(result).toEqual({ status: 200, reason: "undefined", uidHex: UID });
  });

  it("/api/identify-issuer-key names the card", async () => {
    const result = await identifyIssuer(cardBehindAnUnrelatedKey(), tap.pHex, tap.cHex);
    expect(result).toMatchObject({ matched: true, uid: UID });
  });

  it("/api/identify-card names the card", async () => {
    const result = await identifyCard(cardBehindAnUnrelatedKey(), tap.pHex, tap.cHex);
    expect(result.status).toBe(200);
    expect(result.uid).toBe(UID);
    expect(result.matched).toMatchObject({ cmac_validated: true });
  });

  it("the single-answer decode returns a typed failure, never the first of two readings", () => {
    const result = extractUIDAndCounter(tap.pHex, cardBehindAnUnrelatedKey());
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.reason).toBe("ambiguous");
      expect(result).not.toHaveProperty("uidHex");
    }
  });

  it("decodeAndValidate does not return a reading it cannot stand behind", () => {
    const result = decodeAndValidate(tap.pHex, tap.cHex, cardBehindAnUnrelatedKey(), hexToBytes(cardKeys.k2));
    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty("uidHex");
  });
});

describe("issue #149: a tap nothing verifies is refused as it was", () => {
  const tap = defeatingTap();
  const cHex = spoiledMac(tap);

  it("LNURL-withdraw step 1", async () => {
    expect(await withdrawStep(cardBehindAnUnrelatedKey(), tap.pHex, cHex)).toEqual(await withdrawStep(cardAlone(), tap.pHex, cHex));
    expect((await withdrawStep(cardBehindAnUnrelatedKey(), tap.pHex, cHex)).status).toBe(403);
  });

  it("operator tap", async () => {
    expect(await operatorTap(cardBehindAnUnrelatedKey(), tap.pHex, cHex)).toEqual(await operatorTap(cardAlone(), tap.pHex, cHex));
  });

  it("resolveCardIdentity", async () => {
    const refused = await cardIdentity(cardBehindAnUnrelatedKey(), tap.pHex, cHex);
    expect(refused).toEqual(await cardIdentity(cardAlone(), tap.pHex, cHex));
    expect(refused).toMatchObject({ ok: false, status: 403 });
  });

  it("/card/info", async () => {
    expect(await cardInfo(cardBehindAnUnrelatedKey(), tap.pHex, cHex)).toEqual(await cardInfo(cardAlone(), tap.pHex, cHex));
  });

  it("reset flow, and the card is not marked for wipe", async () => {
    const env = cardBehindAnUnrelatedKey();
    expect(await resetFlow(env, tap.pHex, cHex)).toEqual(await resetFlow(cardAlone(), tap.pHex, cHex));
    expect(env.CARD_REPLAY.__cardStates.get(UID)!.state).toBe("active");
  });

  it("tap-to-login", async () => {
    expect(await login(cardBehindAnUnrelatedKey(), tap.pHex, cHex)).toEqual(await login(cardAlone(), tap.pHex, cHex));
  });

  it("/api/identify-issuer-key", async () => {
    expect(await identifyIssuer(cardBehindAnUnrelatedKey(), tap.pHex, cHex)).toEqual(await identifyIssuer(cardAlone(), tap.pHex, cHex));
  });

  it("/api/identify-card matches nothing", async () => {
    expect((await identifyCard(cardBehindAnUnrelatedKey(), tap.pHex, cHex)).matched).toBeNull();
    expect((await identifyCard(cardAlone(), tap.pHex, cHex)).matched).toBeNull();
  });
});

describe("issue #149: a card whose key is the only candidate answers as before", () => {
  const tap = defeatingTap();

  it("LNURL-withdraw step 1, also when its key is listed twice", async () => {
    const alone = await withdrawStep(cardAlone(), tap.pHex, tap.cHex);
    expect(alone).toEqual({ status: 200, reason: "undefined", tag: "withdrawRequest" });
    expect(await withdrawStep(cardListedTwice(), tap.pHex, tap.cHex)).toEqual(alone);
  });

  it("operator tap, also when its key is listed twice", async () => {
    const alone = await operatorTap(cardAlone(), tap.pHex, tap.cHex);
    expect(alone).toMatchObject({ ok: true, uidHex: UID });
    expect(await operatorTap(cardListedTwice(), tap.pHex, tap.cHex)).toEqual(alone);
  });

  it("resolveCardIdentity", async () => {
    expect(await cardIdentity(cardAlone(), tap.pHex, tap.cHex)).toMatchObject({ ok: true, uidHex: UID, cmac_validated: true });
  });

  it("/card/info", async () => {
    expect(await cardInfo(cardAlone(), tap.pHex, tap.cHex)).toEqual({ status: 200, reason: "undefined", uid: UID });
  });

  it("reset flow", async () => {
    const env = cardAlone();
    expect(await resetFlow(env, tap.pHex, tap.cHex)).toEqual({ status: 200, reason: "undefined", cardName: `UID ${UID.toUpperCase()}` });
    expect(env.CARD_REPLAY.__cardStates.get(UID)!.state).toBe("wipe_requested");
  });

  it("tap-to-login", async () => {
    expect(await login(cardAlone(), tap.pHex, tap.cHex)).toEqual({ status: 200, reason: "undefined", uidHex: UID });
  });

  it("/api/identify-issuer-key", async () => {
    expect(await identifyIssuer(cardAlone(), tap.pHex, tap.cHex)).toMatchObject({ matched: true, uid: UID });
  });

  it("/api/identify-card", async () => {
    const result = await identifyCard(cardAlone(), tap.pHex, tap.cHex);
    expect(result.uid).toBe(UID);
    expect(result.matched).toMatchObject({ cmac_validated: true });
  });

  it("the single-answer decode returns the one reading", () => {
    expect(extractUIDAndCounter(tap.pHex, cardAlone())).toStrictEqual({ success: true, uidHex: UID, ctr: tap.counter.toString(16).padStart(6, "0") });
  });
});

describe("issue #149: two readings verify: the tap is refused, never the first of two", () => {
  const tap = defeatingTap();
  const expectLogged = (warn: { mock: { calls: unknown[][] } }) => {
    expect(warn.mock.calls.some((call) => String(call[0]).toLowerCase().includes("two candidate"))).toBe(true);
  };

  it("LNURL-withdraw step 1: 403, the answer and the log say two verified", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const verifyAll = vi.spyOn(boltCardHelper, "validateCmacWithPercardFallback").mockReturnValue({ cmac_validated: true, cmac_error: null });
    try {
      const response = await handleLnurlw(new Request(tapUrl(tap.pHex, tap.cHex)), cardBehindAnUnrelatedKey());
      expect(response.status).toBe(403);
      const body = await json(response);
      expect(body.reason).toMatch(TWO_VERIFIED);
      expect(body.ambiguous).toBe(true);
      expect(body).not.toHaveProperty("tag");
      expectLogged(warn);
    } finally {
      verifyAll.mockRestore();
      warn.mockRestore();
    }
  });

  it("operator tap: refused, no counter mark for either reading", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const env = cardBehindAnUnrelatedKey();
    const verifyAll = vi.spyOn(boltCardHelper, "validateCmacWithPercardFallback").mockReturnValue({ cmac_validated: true, cmac_error: null });
    try {
      const result = await operatorTap(env, tap.pHex, tap.cHex);
      expect(result).toMatchObject({ ok: false, status: 403 });
      if (!result.ok) expect(result.error).toMatch(TWO_VERIFIED);
      expect(env.CARD_REPLAY.__counters.has(UID)).toBe(false);
      expect(env.CARD_REPLAY.__counters.has(tap.unrelatedReading.uidHex)).toBe(false);
      expectLogged(warn);
    } finally {
      verifyAll.mockRestore();
      warn.mockRestore();
    }
  });

  it("resolveCardIdentity: refused", async () => {
    const verifyAll = vi.spyOn(boltCardHelper, "validateCmacWithPercardFallback").mockReturnValue({ cmac_validated: true, cmac_error: null });
    try {
      const result = await cardIdentity(cardBehindAnUnrelatedKey(), tap.pHex, tap.cHex);
      expect(result).toMatchObject({ ok: false, status: 403 });
      if (!result.ok) expect(result.error).toMatch(TWO_VERIFIED);
    } finally {
      verifyAll.mockRestore();
    }
  });

  it("/card/info: refused", async () => {
    const verifyAll = vi.spyOn(boltCardHelper, "validateCmacWithPercardFallback").mockReturnValue({ cmac_validated: true, cmac_error: null });
    try {
      const result = await cardInfo(cardBehindAnUnrelatedKey(), tap.pHex, tap.cHex);
      expect(result.status).toBe(403);
      expect(result.reason).toMatch(TWO_VERIFIED);
    } finally {
      verifyAll.mockRestore();
    }
  });

  it("reset flow: no wipe key is released and the card is not marked for wipe", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const env = cardBehindAnUnrelatedKey();
    // The reset flow verifies with `validateCmac`; the check is made to pass for any reading.
    const verifyAll = vi.spyOn(boltCardHelper, "validateCmac").mockReturnValue({ cmac_validated: true, cmac_error: null });
    try {
      const result = await resetFlow(env, tap.pHex, tap.cHex);
      expect(result.status).toBe(403);
      expect(result.reason).toMatch(TWO_VERIFIED);
      expect(env.CARD_REPLAY.__cardStates.get(UID)!.state).toBe("active");
      expectLogged(warn);
    } finally {
      verifyAll.mockRestore();
      warn.mockRestore();
    }
  });

  it("tap-to-login: 403, not the first verifying reading", async () => {
    const verifyAll = vi.spyOn(cmacScan, "cmacScanVersions").mockResolvedValue({ matchedVersion: 1, attempts: [{ version: 1, cmac_validated: true }] });
    try {
      const result = await login(cardBehindAnUnrelatedKey(), tap.pHex, tap.cHex);
      expect(result.status).toBe(403);
      expect(result.reason).toMatch(TWO_VERIFIED);
      expect(result.uidHex).toBeNull();
    } finally {
      verifyAll.mockRestore();
    }
  });

  it("/api/identify-issuer-key: no match, and the answer says two verified", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const verifyAll = vi.spyOn(cmacScan, "cmacScanVersions").mockResolvedValue({ matchedVersion: 1, attempts: [{ version: 1, cmac_validated: true }] });
    try {
      const result = await identifyIssuer(cardBehindAnUnrelatedKey(), tap.pHex, tap.cHex);
      expect(result).toMatchObject({ matched: false, uid: null, ambiguous: true });
      expect(String(result.reason)).toMatch(TWO_VERIFIED);
      expectLogged(warn);
    } finally {
      verifyAll.mockRestore();
      warn.mockRestore();
    }
  });

  it("/api/identify-card: 403, no card named", async () => {
    // The diagnostic verifies the configured K2 with `validateCmac`; made to pass for any reading.
    const verifyAll = vi.spyOn(boltCardHelper, "validateCmac").mockReturnValue({ cmac_validated: true, cmac_error: null });
    try {
      const result = await identifyCard(cardBehindAnUnrelatedKey(), tap.pHex, tap.cHex);
      expect(result.status).toBe(403);
      expect(result.matched).toBeUndefined();
    } finally {
      verifyAll.mockRestore();
    }
  });
});
