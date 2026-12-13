// Issue #132: REFUSE_WINDOWED_MAC (default OFF).
//
// A card whose SDM MAC input is not empty (a "URL MAC window",
// SDMMACInputOffset = 7, the layout scripts/pcscd-bridge.py writes) passes
// step 1 of a withdrawal through the MAC-window fallback in validateCmac().
// Under the default k1 = c rule the callback then re-verifies the same CMAC
// without a window (its address carries the CMAC as k1, so buildMacWindowData
// finds none) and refuses the payment with 403.
//
// Unset keeps that: step 1 answers 200 withdrawRequest, the callback refuses.
// Truthy makes step 1 refuse such a tap with the same 403 before anything is
// recorded, which is what the Go reference and bolty-rs do (no MAC window).
// The refusal asks the callback's own check with the callback's inputs, so the
// two steps cannot disagree. K1_FRESH takes precedence: under it the callback
// authorizes by challenge and does not verify the CMAC.
//
// Both card kinds come from the NTAG 424 model (tools/ntag424), not from the
// Worker's own SUN helper.

import { describe, it, expect } from "vitest";
import { handleRequest } from "../index.js";
import { buildMacWindowData, extractUIDAndCounter, validateCmac } from "../boltCardHelper.js";
import { getDeterministicKeys } from "../keygenerator.js";
import { safeGetBalance } from "../replayProtection.js";
import { getUniquePerCardK1s } from "../utils/keyLookup.js";
import type { Env } from "../types/core.js";
import { buildCardTestEnv, virtualTap, type TestEnv } from "./testHelpers.js";
import {
  BOLT_CARD_URI_BODY_MAC_INPUT_OFFSET,
  Ntag424Card,
  hexToBytes,
  tapNdefUrl,
} from "../tools/ntag424/index.js";

const ORIGIN = "https://boltcard.test";
const ISSUER_KEY = "00000000000000000000000000000001";
const BALANCE = 25000;
const WITHDRAW_AMOUNT = 100;

// Synthetic UIDs of the reserved 04C1.. range (AGENTS.md: campaign D-006).
const WINDOWED_UID = "04c13200000001";
const STANDARD_UID = "04c13200000002";
const FRESH_UID = "04c13200000003";
const FORGED_UID = "04c13200000004";
const SPELLING_UID = "04c13200000005";
const EQUIV_WINDOWED_UID = "04c13200000006";
const EQUIV_STANDARD_UID = "04c13200000007";

interface Answer {
  status: number;
  body: Record<string, unknown>;
}

function makeCard(uid: string, windowed: boolean): Ntag424Card {
  return Ntag424Card.boltcard({
    uid,
    issuerKey: ISSUER_KEY,
    urlBase: ORIGIN,
    ...(windowed ? { macInputOffset: BOLT_CARD_URI_BODY_MAC_INPUT_OFFSET } : {}),
  });
}

// One card read: a fresh field gives a fresh SDM read counter.
function readCard(card: Ntag424Card): string {
  card.resetField();
  return tapNdefUrl(card);
}

function makeEnv(uid: string, extraEnv: Record<string, string> = {}): TestEnv {
  return buildCardTestEnv({
    uid,
    issuerKey: ISSUER_KEY,
    balance: BALANCE,
    extraEnv: extraEnv as Partial<TestEnv>,
  });
}

async function call(env: TestEnv, url: string): Promise<Answer> {
  const res = await handleRequest(new Request(url), env);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** Runs the wallet's side: fetch an invoice, then call back with k1 and the invoice. */
async function settle(env: TestEnv, step1: Answer): Promise<Answer> {
  const invoice = await call(env, `${ORIGIN}/api/fake-invoice?amount=${WITHDRAW_AMOUNT}`);
  expect(invoice.status).toBe(200);
  const callback = new URL(step1.body.callback as string);
  callback.searchParams.set("k1", step1.body.k1 as string);
  callback.searchParams.set("pr", invoice.body.pr as string);
  return call(env, callback.toString());
}

/** What the Durable Object holds for the card after a request. */
function recorded(env: TestEnv, uid: string): { counterMark: number | undefined; tapRows: number; transactionRows: number } {
  const state = env.CARD_REPLAY;
  let tapRows = 0;
  for (const key of state.__taps.keys()) {
    if (key.startsWith(`${uid}:`)) tapRows++;
  }
  return {
    counterMark: state.__counters.get(uid),
    tapRows,
    transactionRows: state.__transactions.get(uid)?.length ?? 0,
  };
}

describe("REFUSE_WINDOWED_MAC — the cards under test", () => {
  it("the windowed card's CMAC needs the URL window; the standard card's does not", () => {
    for (const [uid, windowed] of [
      [WINDOWED_UID, true],
      [STANDARD_UID, false],
    ] as const) {
      const env = makeEnv(uid);
      const tapUrl = readCard(makeCard(uid, windowed));
      const params = new URL(tapUrl).searchParams;
      const p = params.get("p");
      const c = params.get("c");
      if (!p || !c) throw new Error("the model card's URL has no p or c");
      const decryption = extractUIDAndCounter(p, env);
      if (!decryption.success) throw new Error(decryption.error);
      const k2 = hexToBytes(getDeterministicKeys(uid, env, 1).k2);
      const window = buildMacWindowData(tapUrl, c);
      const strict = validateCmac(hexToBytes(decryption.uidHex), hexToBytes(decryption.ctr), c, k2).cmac_validated;
      const withWindow = validateCmac(hexToBytes(decryption.uidHex), hexToBytes(decryption.ctr), c, k2, window).cmac_validated;

      expect(window).not.toBeNull();
      // AN12196 4.4.4.2.1: the window is the text from the first byte of the
      // host to just before the CMAC value, which is what offset 7 selects.
      expect(new TextDecoder().decode(window!)).toBe(new URL(tapUrl).host + new URL(tapUrl).pathname + `?p=${p}&c=`);
      expect(strict).toBe(!windowed);
      expect(withWindow).toBe(true);
    }
  });
});

describe("without REFUSE_WINDOWED_MAC (today's default, characterization)", () => {
  it("step 1 answers a windowed-MAC tap with withdrawRequest (k1 = c) and records it; the callback then refuses it", async () => {
    const env = makeEnv(WINDOWED_UID);
    const tapUrl = readCard(makeCard(WINDOWED_UID, true));

    const step1 = await call(env, tapUrl);
    expect(step1.status).toBe(200);
    expect(step1.body.tag).toBe("withdrawRequest");
    expect(step1.body.k1).toBe(new URL(tapUrl).searchParams.get("c"));

    const state = recorded(env, WINDOWED_UID);
    expect(state.counterMark).toBeGreaterThan(0);
    expect(state.tapRows).toBeGreaterThan(0);

    // The callback address carries the CMAC as k1: no window can be built.
    expect(buildMacWindowData(step1.body.callback as string, step1.body.k1 as string)).toBeNull();

    const step2 = await settle(env, step1);
    expect(step2.status).toBe(403);
    expect(step2.body.reason).toBe("CMAC validation failed");
    expect((await safeGetBalance(env, WINDOWED_UID)).balance).toBe(BALANCE);
  });

  it("a standard card settles", async () => {
    const env = makeEnv(STANDARD_UID);
    const step1 = await call(env, readCard(makeCard(STANDARD_UID, false)));
    expect(step1.status).toBe(200);
    const step2 = await settle(env, step1);
    expect(step2.status).toBe(200);
    expect(step2.body.status).toBe("OK");
    expect((await safeGetBalance(env, STANDARD_UID)).balance).toBe(BALANCE - WITHDRAW_AMOUNT);
  });
});

describe("with REFUSE_WINDOWED_MAC on (prepared configuration, not the default)", () => {
  it("step 1 refuses a windowed-MAC tap with 403 and names the MAC window", async () => {
    const env = makeEnv(WINDOWED_UID, { REFUSE_WINDOWED_MAC: "1" });
    const step1 = await call(env, readCard(makeCard(WINDOWED_UID, true)));

    expect(step1.status).toBe(403);
    expect(step1.body.status).toBe("ERROR");
    expect(String(step1.body.reason)).toMatch(/MAC window/);
    expect(step1.body.tag).toBeUndefined();
    expect(step1.body.callback).toBeUndefined();
    expect(step1.body.k1).toBeUndefined();
  });

  it("a refused tap records nothing and moves no value", async () => {
    const env = makeEnv(WINDOWED_UID, { REFUSE_WINDOWED_MAC: "1" });
    const step1 = await call(env, readCard(makeCard(WINDOWED_UID, true)));
    expect(step1.status).toBe(403);

    expect(recorded(env, WINDOWED_UID)).toEqual({ counterMark: undefined, tapRows: 0, transactionRows: 0 });
    expect((await safeGetBalance(env, WINDOWED_UID)).balance).toBe(BALANCE);
  });

  it("a standard card is not affected: k1 = c, the callback settles, the balance is debited", async () => {
    const env = makeEnv(STANDARD_UID, { REFUSE_WINDOWED_MAC: "1" });
    const tapUrl = readCard(makeCard(STANDARD_UID, false));

    const step1 = await call(env, tapUrl);
    expect(step1.status).toBe(200);
    expect(step1.body.tag).toBe("withdrawRequest");
    expect(step1.body.k1).toBe(new URL(tapUrl).searchParams.get("c"));

    const step2 = await settle(env, step1);
    expect(step2.status).toBe(200);
    expect(step2.body.status).toBe("OK");
    expect((await safeGetBalance(env, STANDARD_UID)).balance).toBe(BALANCE - WITHDRAW_AMOUNT);
  });

  it("takes no effect under K1_FRESH: a windowed-MAC card gets a fresh k1 and settles", async () => {
    const env = makeEnv(FRESH_UID, { REFUSE_WINDOWED_MAC: "1", K1_FRESH: "1" });
    const tapUrl = readCard(makeCard(FRESH_UID, true));

    const step1 = await call(env, tapUrl);
    expect(step1.status).toBe(200);
    expect(step1.body.tag).toBe("withdrawRequest");
    expect(step1.body.k1).toMatch(/^[0-9a-f]{32}$/);
    expect(step1.body.k1).not.toBe(new URL(tapUrl).searchParams.get("c"));

    const step2 = await settle(env, step1);
    expect(step2.status).toBe(200);
    expect(step2.body.status).toBe("OK");
    expect((await safeGetBalance(env, FRESH_UID)).balance).toBe(BALANCE - WITHDRAW_AMOUNT);
  });

  it("a per-card card is not refused: its CMAC passes the callback's per-card retry too, and it settles", async () => {
    // The configured K2 is not this card's key. Only the per-card retry accepts
    // the CMAC, at step 1 and at the callback alike: a check that consulted the
    // configured K2 alone would wrongly refuse the card.
    const percard = getUniquePerCardK1s()[0];
    if (!percard) throw new Error("generatedKeyData has no per-card entries");
    const env = buildCardTestEnv({
      uid: percard.uid,
      issuerKey: ISSUER_KEY,
      balance: BALANCE,
      extraEnv: { ENABLE_PERCARD_FALLBACK: "1", REFUSE_WINDOWED_MAC: "1" } as Partial<TestEnv>,
    });
    expect(getDeterministicKeys(percard.uid, env, 1).k2).not.toBe(percard.k2);

    const tap = virtualTap(percard.uid, 3, percard.k1, percard.k2);
    const step1 = await call(env, `${ORIGIN}/?p=${tap.pHex}&c=${tap.cHex}`);
    expect(step1.status).toBe(200);
    expect(step1.body.k1).toBe(tap.cHex);

    const step2 = await settle(env, step1);
    expect(step2.status).toBe(200);
    expect(step2.body.status).toBe("OK");
    expect((await safeGetBalance(env, percard.uid)).balance).toBe(BALANCE - WITHDRAW_AMOUNT);
  });

  it("a forged CMAC is refused as a CMAC failure, not as a windowed card", async () => {
    const env = makeEnv(FORGED_UID, { REFUSE_WINDOWED_MAC: "1" });
    const genuine = new URL(readCard(makeCard(FORGED_UID, true)));
    const c = genuine.searchParams.get("c")!;
    genuine.searchParams.set("c", c.slice(0, 15) + (c[15] === "0" ? "1" : "0"));

    const step1 = await call(env, genuine.toString());
    expect(step1.status).toBe(403);
    expect(step1.body.reason).toBe("CMAC validation failed");
    expect(recorded(env, FORGED_UID)).toEqual({ counterMark: undefined, tapRows: 0, transactionRows: 0 });
  });

  it.each([
    ["1", true],
    ["true", true],
    ["ON", true],
    ["enforce", true],
    ["0", false],
    ["false", false],
    ["off", false],
    ["", false],
  ])("spelling %j %s the refusal", async (spelling, refuses) => {
    const env = makeEnv(SPELLING_UID, { REFUSE_WINDOWED_MAC: spelling });
    const step1 = await call(env, readCard(makeCard(SPELLING_UID, true)));
    if (refuses) {
      expect(step1.status).toBe(403);
      expect(String(step1.body.reason)).toMatch(/MAC window/);
    } else {
      expect(step1.status).toBe(200);
      expect(step1.body.tag).toBe("withdrawRequest");
    }
  });
});

describe("REFUSE_WINDOWED_MAC — the refusal is exactly the callback's refusal", () => {
  for (const [kind, uid, windowed] of [
    ["windowed-MAC", EQUIV_WINDOWED_UID, true],
    ["standard", EQUIV_STANDARD_UID, false],
  ] as const) {
    it(`for a ${kind} card, step 1 refuses under the flag if and only if the callback refuses without it`, async () => {
      const card = makeCard(uid, windowed);
      const plain = makeEnv(uid);
      const strictStep1 = makeEnv(uid, { REFUSE_WINDOWED_MAC: "1" });
      const seen: string[] = [];

      for (let read = 0; read < 3; read++) {
        const tapUrl = readCard(card);
        seen.push(tapUrl);

        const withoutFlag = await call(plain, tapUrl);
        expect(withoutFlag.status).toBe(200);
        const callback = await settle(plain, withoutFlag);

        const withFlag = await call(strictStep1, tapUrl);

        if (windowed) {
          expect(callback.status, "callback without the flag").toBe(403);
          expect(withFlag.status, "step 1 with the flag").toBe(403);
          expect(String(withFlag.body.reason)).toMatch(/MAC window/);
        } else {
          expect(callback.status, "callback without the flag").toBe(200);
          expect(withFlag.status, "step 1 with the flag").toBe(200);
          expect(withFlag.body.tag).toBe("withdrawRequest");
        }
      }
      // Three different taps, not one tap counted three times.
      expect(new Set(seen).size).toBe(3);
    });
  }
});
