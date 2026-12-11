import { describe, it, expect } from "vitest";
import { handleCardInfo } from "../../handlers/cardDashboardHandler.js";
import { getDeterministicKeys } from "../../keygenerator.js";
import { buildCardTestEnv, virtualTap, type TestEnv } from "../testHelpers.js";

const UID = "04b10000000002";
const ISSUER_KEY = "00000000000000000000000000000001";
const BALANCE = 5000;
// Well-formed (even-length hex) and wrong for every key.
const FORGED_CMAC = "00".repeat(16);

type CardInfoBody = Record<string, unknown>;

interface EnvOptions {
  state?: "active" | "terminated";
  rekeyedToV2?: boolean;
  flag?: string;
}

function makeEnv({ state = "active", rekeyedToV2 = false, flag }: EnvOptions = {}): TestEnv {
  const env = buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, balance: BALANCE });
  const cardState = env.CARD_REPLAY.__cardStates.get(UID)!;
  if (state === "terminated") {
    Object.assign(cardState, { state: "terminated" });
  }
  if (rekeyedToV2) {
    // The card was re-keyed to version 2 but still signs with its version 1 keys.
    const version2 = getDeterministicKeys(UID, env, 2);
    Object.assign(cardState, { latest_issued_version: 2, active_version: 2 });
    env.CARD_REPLAY.__cardConfigs.set(UID, { K2: version2.k2, payment_method: "fakewallet" });
  }
  if (flag !== undefined) {
    Object.assign(env, { CARD_INFO_REQUIRE_CMAC: flag });
  }
  return env;
}

function tap(env: TestEnv, counter: number, version = 1) {
  const keys = getDeterministicKeys(UID, env, version);
  return virtualTap(UID, counter, keys.k1, keys.k2);
}

async function getCardInfo(env: TestEnv, pHex: string, cHex: string) {
  const res = await handleCardInfo(new Request(`https://example.com/card/info?p=${pHex}&c=${cHex}`), env);
  return { status: res.status, body: (await res.json()) as CardInfoBody };
}

describe("GET /card/info without CARD_INFO_REQUIRE_CMAC (today's default, characterization)", () => {
  it("answers a valid tap with balance, history and analytics", async () => {
    const { pHex, cHex } = tap(makeEnv(), 1);
    const { status, body } = await getCardInfo(makeEnv(), pHex, cHex);

    expect(status).toBe(200);
    expect(body.balance).toBe(BALANCE);
    expect(Array.isArray(body.history)).toBe(true);
    expect(body.analytics).toEqual(expect.objectContaining({ totalTaps: expect.any(Number) }));
  });

  it("refuses a forged CMAC with 403 while the card is not terminated", async () => {
    const { pHex } = tap(makeEnv(), 1);
    const { status, body } = await getCardInfo(makeEnv(), pHex, FORGED_CMAC);

    expect(status).toBe(403);
    expect(body.reason).toBe("CMAC validation failed");
    expect(body.balance).toBeUndefined();
  });

  it("answers a terminated card on possession of a past p alone, balance included", async () => {
    const { pHex } = tap(makeEnv(), 1);
    const { status, body } = await getCardInfo(makeEnv({ state: "terminated" }), pHex, FORGED_CMAC);

    expect(status).toBe(200);
    expect(body.state).toBe("terminated");
    expect(body.balance).toBe(BALANCE);
    expect(body.reactivationAvailable).toBe(false);
    expect(body.history).toEqual([]);
    expect(body.analytics).toBeNull();
  });

  it("answers a tap signed with an older key version although the CMAC fails for the configured key", async () => {
    const env = makeEnv({ rekeyedToV2: true });
    const { pHex, cHex } = tap(env, 1, 1);
    const { status, body } = await getCardInfo(env, pHex, cHex);

    expect(status).toBe(200);
    expect(body.balance).toBe(BALANCE);
    expect(Array.isArray(body.history)).toBe(true);
  });

  it.each(["", "0", "off", "false", "no", "disabled"])("treats the binding value %j as OFF", async (flag) => {
    const { pHex } = tap(makeEnv(), 1);
    const terminated = makeEnv({ state: "terminated", flag });

    const forged = await getCardInfo(terminated, pHex, FORGED_CMAC);
    expect(forged.status).toBe(200);
    expect(forged.body.balance).toBe(BALANCE);

    const current = tap(terminated, 1);
    const valid = await getCardInfo(terminated, current.pHex, current.cHex);
    expect(valid.status).toBe(200);
    expect(valid.body.balance).toBe(BALANCE);
    expect(valid.body.reactivationAvailable).toBe(true);
  });
});

describe("GET /card/info with CARD_INFO_REQUIRE_CMAC on (prepared configuration, not the default)", () => {
  it("refuses a terminated card unless the CMAC validates, so the balance is withheld", async () => {
    const { pHex } = tap(makeEnv(), 1);
    const { status, body } = await getCardInfo(makeEnv({ state: "terminated", flag: "1" }), pHex, FORGED_CMAC);

    expect(status).toBe(403);
    expect(body.reason).toBe("CMAC validation failed");
    expect(body.balance).toBeUndefined();
    expect(body.history).toBeUndefined();
    expect(body.analytics).toBeUndefined();
  });

  it("still answers a terminated card that presents a valid CMAC", async () => {
    const env = makeEnv({ state: "terminated", flag: "1" });
    const current = tap(env, 1);
    const { status, body } = await getCardInfo(env, current.pHex, current.cHex);

    expect(status).toBe(200);
    expect(body.state).toBe("terminated");
    expect(body.balance).toBe(BALANCE);
    expect(body.reactivationAvailable).toBe(true);
  });

  it("still answers a valid tap on an active card with balance, history and analytics", async () => {
    const env = makeEnv({ flag: "1" });
    const current = tap(env, 1);
    const { status, body } = await getCardInfo(env, current.pHex, current.cHex);

    expect(status).toBe(200);
    expect(body.balance).toBe(BALANCE);
    expect(Array.isArray(body.history)).toBe(true);
    expect(body.analytics).toEqual(expect.objectContaining({ totalTaps: expect.any(Number) }));
  });

  it("refuses a tap signed with an older key version than the configured one", async () => {
    const env = makeEnv({ rekeyedToV2: true, flag: "1" });
    const { pHex, cHex } = tap(env, 1, 1);
    const { status, body } = await getCardInfo(env, pHex, cHex);

    expect(status).toBe(403);
    expect(body.balance).toBeUndefined();
  });

  it("keeps the 403 for a forged CMAC on a card that is not terminated", async () => {
    const { pHex } = tap(makeEnv(), 1);
    const { status } = await getCardInfo(makeEnv({ flag: "1" }), pHex, FORGED_CMAC);

    expect(status).toBe(403);
  });

  it.each(["1", "true", "on", "enforce", "TRUE", " On "])("treats the binding value %j as ON", async (flag) => {
    const { pHex } = tap(makeEnv(), 1);
    const { status, body } = await getCardInfo(makeEnv({ state: "terminated", flag }), pHex, FORGED_CMAC);

    expect(status).toBe(403);
    expect(body.balance).toBeUndefined();
  });
});
