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
// The cards come from the NTAG 424 model (tools/ntag424), not from the
// Worker's own SUN helper.

import { describe, it, expect, vi } from "vitest";
import { deriveKeysFromHex } from "@ntag424/crypto";
import { handleRequest } from "../index.js";
import { buildMacWindowData, extractUIDAndCounter, validateCmac } from "../boltCardHelper.js";
import { getDeterministicKeys } from "../keygenerator.js";
import { safeGetBalance } from "../replayProtection.js";
import { getUniquePerCardK1s } from "../utils/keyLookup.js";
import { logger } from "../utils/logger.js";
import type { CardConfig, Env } from "../types/core.js";
import { buildCardTestEnv, virtualTap, type TestEnv } from "./testHelpers.js";
import {
  BOLT_CARD_URI_BODY_MAC_INPUT_OFFSET,
  Ntag424Card,
  hexToBytes,
  tapNdefUrl,
} from "../tools/ntag424/index.js";

const ORIGIN = "https://boltcard.test";
const ISSUER_KEY = "00000000000000000000000000000001";
// A key no card uses (as in tests/conformance/percardFallback.test.ts): stands
// for the configured K2 of a per-card card whose row K2 is its own key.
const UNRELATED_K2 = "5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a";
const BALANCE = 25000;
const WITHDRAW_AMOUNT = 100;
const FLAG = { REFUSE_WINDOWED_MAC: "1" };
const NOTHING_RECORDED = { counterMark: undefined, tapRows: 0, transactionRows: 0 };

// Synthetic UIDs of the reserved 04C1.. range (AGENTS.md: campaign D-006).
const WINDOWED_UID = "04c13200000001";
const STANDARD_UID = "04c13200000002";
const FRESH_UID = "04c13200000003";
const FORGED_UID = "04c13200000004";
const SPELLING_UID = "04c13200000005";
const EQUIV_WINDOWED_UID = "04c13200000006";
const EQUIV_STANDARD_UID = "04c13200000007";
const PERCARD_WINDOWED_UID = "04c13200000008";
const CLNREST_WINDOWED_UID = "04c13200000009";
const CLNREST_STANDARD_UID = "04c1320000000a";
const REPLAY_WINDOWED_UID = "04c1320000000b";
const REPLAY_STANDARD_UID = "04c1320000000c";
const STATES_UID = "04c1320000000d";
const NO_ROW_UID = "04c1320000000e";
const LNURLPAY_UID = "04c1320000000f";
const RELAY_UID = "04c13200000010";

// One controlled per-card row, for the windowed per-card card below: the keys
// of the model card made with ISSUER_KEY for PERCARD_WINDOWED_UID. The factory
// is hoisted above the constants, so the literals are repeated in it.
vi.mock("../utils/generatedKeyData.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/generatedKeyData.js")>();
  const { deriveKeysFromHex } = await import("@ntag424/crypto");
  const derived = deriveKeysFromHex("04c13200000008", "00000000000000000000000000000001", 1);
  const row = { uid: "04c13200000008", k1: derived.k1, k2: derived.k2, card_name: "refuseWindowedMac.test" };
  return { ...actual, PERCARD_KEYS: [...actual.PERCARD_KEYS, row] };
});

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

/**
 * A per-card card whose configured K2 is not its key: only the per-card row's
 * K2 accepts its CMAC. The card is keyed by ISSUER_KEY, so p decodes with the
 * first K1 candidate. That is deliberate: the decoder keeps the first
 * candidate whose plaintext starts with C7, and an unrelated K1 gets that by
 * chance on 1 in 256 taps (the padding bytes are random), which would turn a
 * wrong UID into a refused tap and make this spec flaky.
 */
function makePerCardEnv(extraEnv: Record<string, string> = {}): TestEnv {
  return buildCardTestEnv({
    uid: PERCARD_WINDOWED_UID,
    issuerKey: ISSUER_KEY,
    balance: BALANCE,
    cardConfig: { K2: UNRELATED_K2, payment_method: "fakewallet" } as CardConfig,
    extraEnv: { ENABLE_PERCARD_FALLBACK: "1", ...extraEnv } as Partial<TestEnv>,
  });
}

function makeClnrestEnv(uid: string, extraEnv: Record<string, string> = {}): TestEnv {
  return buildCardTestEnv({
    uid,
    issuerKey: ISSUER_KEY,
    paymentMethod: "clnrest",
    balance: BALANCE,
    extraEnv: extraEnv as Partial<TestEnv>,
  });
}

/** A card on a path that answers before the fakewallet/clnrest branch: proxy, cashu or lnurlpay. */
function makeOtherMethodEnv(uid: string, method: "proxy" | "cashu" | "lnurlpay", extraEnv: Record<string, string> = {}): TestEnv {
  const route: Partial<CardConfig> =
    method === "proxy"
      ? { proxy: { baseurl: "https://backend.example.com/tap" } }
      : method === "cashu"
        ? { cashu: { backend_url: "https://cashu.example.com/boltcard" } }
        : { lnurlpay: { lightning_address: "test@getalby.com", min_sendable: 1000, max_sendable: 1000 } };
  return buildCardTestEnv({
    uid,
    issuerKey: ISSUER_KEY,
    balance: BALANCE,
    cardConfig: { ...route, K2: getDeterministicKeys(uid, { ISSUER_KEY } as Env, 1).k2, payment_method: method },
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

/** Runs `run` with what it logs at `level` captured instead of printed. */
async function capturing<T>(level: "warn" | "info", run: () => Promise<T>): Promise<{ messages: string[]; result: T }> {
  const spy = vi.spyOn(logger, level).mockImplementation(() => {});
  let messages: string[] = [];
  let result!: T;
  try {
    result = await run();
    messages = spy.mock.calls.map(([message]) => message);
  } finally {
    spy.mockRestore();
  }
  return { messages, result };
}

const times = (messages: string[], message: string): number => messages.filter((logged) => logged === message).length;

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

  it("for the windowed per-card card, only its own K2 with the URL window accepts the CMAC", () => {
    const env = makePerCardEnv();
    const tapUrl = readCard(makeCard(PERCARD_WINDOWED_UID, true));
    const params = new URL(tapUrl).searchParams;
    const p = params.get("p");
    const c = params.get("c");
    if (!p || !c) throw new Error("the model card's URL has no p or c");

    const decryption = extractUIDAndCounter(p, env);
    if (!decryption.success) throw new Error(decryption.error);
    expect(decryption.uidHex).toBe(PERCARD_WINDOWED_UID);
    expect(env.CARD_REPLAY.__cardConfigs.get(PERCARD_WINDOWED_UID)?.K2).toBe(UNRELATED_K2);

    const uidBytes = hexToBytes(decryption.uidHex);
    const ctrBytes = hexToBytes(decryption.ctr);
    const window = buildMacWindowData(tapUrl, c)!;
    const configuredK2 = hexToBytes(UNRELATED_K2);
    const ownK2 = hexToBytes(deriveKeysFromHex(PERCARD_WINDOWED_UID, ISSUER_KEY, 1).k2);
    expect(ownK2).not.toEqual(configuredK2);

    // The configured K2: neither the empty window nor the URL window.
    expect(validateCmac(uidBytes, ctrBytes, c, configuredK2).cmac_validated).toBe(false);
    expect(validateCmac(uidBytes, ctrBytes, c, configuredK2, window).cmac_validated).toBe(false);
    // The card's own K2: the URL window only.
    expect(validateCmac(uidBytes, ctrBytes, c, ownK2).cmac_validated).toBe(false);
    expect(validateCmac(uidBytes, ctrBytes, c, ownK2, window).cmac_validated).toBe(true);
  });
});

describe("without REFUSE_WINDOWED_MAC (today's default, characterization)", () => {
  it("step 1 answers a windowed-MAC tap with withdrawRequest (k1 = c) and records it; the callback then refuses it", async () => {
    const env = makeEnv(WINDOWED_UID);
    const tapUrl = readCard(makeCard(WINDOWED_UID, true));

    const { messages: infos, result: step1 } = await capturing("info", () => call(env, tapUrl));
    expect(step1.status).toBe(200);
    expect(step1.body.tag).toBe("withdrawRequest");
    expect(step1.body.k1).toBe(new URL(tapUrl).searchParams.get("c"));
    // How the tap authenticated is logged once.
    expect(times(infos, "CMAC validated via MAC window fallback")).toBe(1);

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
    const env = makeEnv(WINDOWED_UID, FLAG);
    const step1 = await call(env, readCard(makeCard(WINDOWED_UID, true)));

    expect(step1.status).toBe(403);
    expect(step1.body.status).toBe("ERROR");
    expect(String(step1.body.reason)).toMatch(/MAC window/);
    expect(step1.body.tag).toBeUndefined();
    expect(step1.body.callback).toBeUndefined();
    expect(step1.body.k1).toBeUndefined();
  });

  it("a refused tap records nothing and moves no value", async () => {
    const env = makeEnv(WINDOWED_UID, FLAG);
    const step1 = await call(env, readCard(makeCard(WINDOWED_UID, true)));
    expect(step1.status).toBe(403);

    expect(recorded(env, WINDOWED_UID)).toEqual(NOTHING_RECORDED);
    expect((await safeGetBalance(env, WINDOWED_UID)).balance).toBe(BALANCE);
  });

  it("a refusal is logged once: the second, quiet check adds no 'CMAC validation failed' line", async () => {
    const env = makeEnv(WINDOWED_UID, FLAG);
    const { messages: warnings } = await capturing("warn", () => call(env, readCard(makeCard(WINDOWED_UID, true))));
    expect(times(warnings, "Windowed-MAC card refused at step 1")).toBe(1);
    expect(times(warnings, "CMAC validation failed")).toBe(0);
  });

  it("a standard card is not affected: k1 = c, the callback settles, the balance is debited", async () => {
    const env = makeEnv(STANDARD_UID, FLAG);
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
    const env = makeEnv(FRESH_UID, { ...FLAG, K1_FRESH: "1" });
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
      extraEnv: { ENABLE_PERCARD_FALLBACK: "1", ...FLAG } as Partial<TestEnv>,
    });
    expect(getDeterministicKeys(percard.uid, env, 1).k2).not.toBe(percard.k2);

    const tap = virtualTap(percard.uid, 3, percard.k1, percard.k2);
    const { messages: infos, result: step1 } = await capturing("info", () =>
      call(env, `${ORIGIN}/?p=${tap.pHex}&c=${tap.cHex}`),
    );
    expect(step1.status).toBe(200);
    expect(step1.body.k1).toBe(tap.cHex);
    // The second, quiet check does not report the per-card fallback a second time.
    expect(times(infos, "CMAC validated via percard K2 fallback")).toBe(1);

    const step2 = await settle(env, step1);
    expect(step2.status).toBe(200);
    expect(step2.body.status).toBe("OK");
    expect((await safeGetBalance(env, percard.uid)).balance).toBe(BALANCE - WITHDRAW_AMOUNT);
  });

  it("a forged CMAC is refused as a CMAC failure, not as a windowed card", async () => {
    const env = makeEnv(FORGED_UID, FLAG);
    const genuine = new URL(readCard(makeCard(FORGED_UID, true)));
    const c = genuine.searchParams.get("c")!;
    genuine.searchParams.set("c", c.slice(0, 15) + (c[15] === "0" ? "1" : "0"));

    const { messages: warnings, result: step1 } = await capturing("warn", () => call(env, genuine.toString()));
    expect(step1.status).toBe(403);
    expect(step1.body.reason).toBe("CMAC validation failed");
    // A bad CMAC is logged as such by the check, once (the handler adds a line of its own).
    expect(times(warnings, "CMAC validation failed")).toBe(1);
    expect(recorded(env, FORGED_UID)).toEqual(NOTHING_RECORDED);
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

  it("applies to a card that has no Durable Object row yet", async () => {
    const plain = makeEnv(NO_ROW_UID);
    plain.CARD_REPLAY.__cardStates.delete(NO_ROW_UID);
    plain.CARD_REPLAY.__cardConfigs.delete(NO_ROW_UID);
    expect((await call(plain, readCard(makeCard(NO_ROW_UID, true)))).status).toBe(200);

    const strict = makeEnv(NO_ROW_UID, FLAG);
    strict.CARD_REPLAY.__cardStates.delete(NO_ROW_UID);
    strict.CARD_REPLAY.__cardConfigs.delete(NO_ROW_UID);
    const step1 = await call(strict, readCard(makeCard(NO_ROW_UID, true)));

    expect(step1.status).toBe(403);
    expect(String(step1.body.reason)).toMatch(/MAC window/);
    expect(recorded(strict, NO_ROW_UID)).toEqual(NOTHING_RECORDED);
  });

  it.each([
    ["keys_delivered", /Version mismatch/],
    ["pending", /identify card key/],
    ["terminated", /terminated/],
    ["wipe_requested", /pending wipe/],
  ])("a windowed-MAC card in state %s is refused at step 1 before this flag applies: the same answer with and without it", async (state, expected) => {
    const reasons: string[] = [];
    for (const extraEnv of [{}, FLAG]) {
      const env = makeEnv(STATES_UID, extraEnv);
      Object.assign(env.CARD_REPLAY.__cardStates.get(STATES_UID)!, { state });
      const step1 = await call(env, readCard(makeCard(STATES_UID, true)));
      expect(step1.status).toBe(403);
      reasons.push(String(step1.body.reason));
    }
    expect(reasons[0]).toMatch(expected);
    expect(reasons[1]).toBe(reasons[0]);
  });

  // Under K1_FRESH the callback authorises by challenge, so this flag has no
  // effect. What decides is whether step 1 can verify the tap at all: the
  // states that read an empty window cannot.
  it.each([
    ["active", 200],
    ["discovered", 200],
    ["legacy", 200],
    ["keys_delivered", 403],
    ["pending", 403],
  ] as const)("with K1_FRESH on and the flag on, a windowed-MAC card in state %s answers step 1 with %i", async (state, expected) => {
    const env = makeEnv(STATES_UID, { ...FLAG, K1_FRESH: "1" });
    Object.assign(env.CARD_REPLAY.__cardStates.get(STATES_UID)!, { state });
    const step1 = await call(env, readCard(makeCard(STATES_UID, true)));

    expect(step1.status).toBe(expected);
    if (expected !== 200) {
      expect(step1.body.tag).toBeUndefined();
      return;
    }
    // A fresh challenge stands in for the CMAC, and the tap settles.
    expect(step1.body.k1).toMatch(/^[0-9a-f]{32}$/);
    const step2 = await settle(env, step1);
    expect(step2.status).toBe(200);
    expect(step2.body.status).toBe("OK");
    expect((await safeGetBalance(env, STATES_UID)).balance).toBe(BALANCE - WITHDRAW_AMOUNT);
  });

  it("with REPLAY_ENFORCE on too, a refused tap leaves no replay mark: the same windowed tap is refused the same way twice", async () => {
    const env = makeEnv(REPLAY_WINDOWED_UID, { ...FLAG, REPLAY_ENFORCE: "1" });
    const tapUrl = readCard(makeCard(REPLAY_WINDOWED_UID, true));

    const first = await call(env, tapUrl);
    const second = await call(env, tapUrl);

    expect([first.status, second.status]).toEqual([403, 403]);
    expect(String(second.body.reason)).toMatch(/MAC window/);
    expect(recorded(env, REPLAY_WINDOWED_UID)).toEqual(NOTHING_RECORDED);
  });

  it("with REPLAY_ENFORCE on too, a standard card's replayed tap is still rejected as a replay", async () => {
    const env = makeEnv(REPLAY_STANDARD_UID, { ...FLAG, REPLAY_ENFORCE: "1" });
    const tapUrl = readCard(makeCard(REPLAY_STANDARD_UID, false));

    const first = await call(env, tapUrl);
    const second = await call(env, tapUrl);

    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect(String(second.body.reason)).toMatch(/replay/i);
  });
});

describe("REFUSE_WINDOWED_MAC — clnrest cards get the same refusal", () => {
  // Step 1 only: the clnrest callback talks to a Lightning node.
  it("a windowed-MAC tap is answered without the flag and refused with it", async () => {
    const plain = await call(makeClnrestEnv(CLNREST_WINDOWED_UID), readCard(makeCard(CLNREST_WINDOWED_UID, true)));
    expect(plain.status).toBe(200);
    expect(plain.body.tag).toBe("withdrawRequest");

    const strict = await call(makeClnrestEnv(CLNREST_WINDOWED_UID, FLAG), readCard(makeCard(CLNREST_WINDOWED_UID, true)));
    expect(strict.status).toBe(403);
    expect(String(strict.body.reason)).toMatch(/MAC window/);
  });

  it("a standard card still gets its withdraw request", async () => {
    const step1 = await call(makeClnrestEnv(CLNREST_STANDARD_UID, FLAG), readCard(makeCard(CLNREST_STANDARD_UID, false)));
    expect(step1.status).toBe(200);
    expect(step1.body.tag).toBe("withdrawRequest");
  });
});

describe("REFUSE_WINDOWED_MAC — the paths it does not touch", () => {
  // These answer before the fakewallet/clnrest branch that holds the refusal.
  // A windowed-MAC card on them behaves as it does without the flag.
  it("an lnurlpay card still gets its payRequest", async () => {
    const env = makeOtherMethodEnv(LNURLPAY_UID, "lnurlpay", FLAG);
    const step1 = await call(env, readCard(makeCard(LNURLPAY_UID, true)));

    expect(step1.status).toBe(200);
    expect(step1.body.tag).toBe("payRequest");
  });

  it.each(["proxy", "cashu"] as const)("a %s card is still relayed to its backend", async (method) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: "OK" }), { status: 200 }));
    try {
      const env = makeOtherMethodEnv(RELAY_UID, method, FLAG);
      const step1 = await call(env, readCard(makeCard(RELAY_UID, true)));

      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(step1.status).toBe(200);
      expect(step1.body.status).toBe("OK");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("REFUSE_WINDOWED_MAC — the refusal is exactly the callback's refusal", () => {
  const cards = [
    {
      kind: "windowed-MAC",
      uid: EQUIV_WINDOWED_UID,
      windowed: true,
      envFor: (extraEnv: Record<string, string> = {}) => makeEnv(EQUIV_WINDOWED_UID, extraEnv),
    },
    {
      kind: "standard",
      uid: EQUIV_STANDARD_UID,
      windowed: false,
      envFor: (extraEnv: Record<string, string> = {}) => makeEnv(EQUIV_STANDARD_UID, extraEnv),
    },
    {
      // Both fallbacks at once: at step 1 the per-card K2 accepts the CMAC
      // with the URL window, while neither the configured K2 nor the per-card
      // K2 accepts it with an empty window.
      kind: "windowed-MAC per-card",
      uid: PERCARD_WINDOWED_UID,
      windowed: true,
      envFor: makePerCardEnv,
    },
  ];

  for (const { kind, uid, windowed, envFor } of cards) {
    it(`for a ${kind} card, step 1 refuses under the flag if and only if the callback refuses without it`, async () => {
      const card = makeCard(uid, windowed);
      const plain = envFor();
      const strictStep1 = envFor(FLAG);
      const seen: string[] = [];

      for (let read = 0; read < 3; read++) {
        const tapUrl = readCard(card);
        seen.push(tapUrl);

        const plainStep1 = await capturing("warn", () => call(plain, tapUrl));
        const withoutFlag = plainStep1.result;
        expect(withoutFlag.status).toBe(200);
        const callback = await settle(plain, withoutFlag);

        const { messages: warnings, result: withFlag } = await capturing("warn", () => call(strictStep1, tapUrl));

        if (windowed) {
          expect(callback.status, "callback without the flag").toBe(403);
          expect(callback.body.reason, "callback without the flag").toBe("CMAC validation failed");
          expect(withFlag.status, "step 1 with the flag").toBe(403);
          expect(String(withFlag.body.reason)).toMatch(/MAC window/);
          // The refusal adds exactly one line to what the same tap logs
          // without the flag: the quiet check adds none. A per-card card logs
          // "CMAC validation failed" for its configured K2 on every tap, before
          // the per-card retry succeeds; that line is not the check's.
          expect(warnings).toEqual([...plainStep1.messages, "Windowed-MAC card refused at step 1"]);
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
