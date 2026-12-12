/**
 * Counter boundary known answers for the replay window (SDMReadCtr).
 *
 * Characterises the Worker's rule: a tap is fresh when the DO holds no counter
 * for the card yet, or when the tap counter is strictly greater. The counter
 * does not wrap.
 *
 * Execution target: this file runs against the in-memory DO mock
 * (`tests/replayNamespace.ts`). The real Durable Object oracle for the
 * strictly-increasing counter rule is the DO-tier test
 * `tests/do/cardReplayDO.real.test.ts` ("counter check > rejects replayed counter").
 */
import { describe, expect, it } from "vitest";
import { handleRequest } from "../../index.js";
import { checkAndAdvanceCounter } from "../../card/taps.js";
import { ecb } from "@noble/ciphers/aes.js";
import { extractUIDAndCounter } from "../../boltCardHelper.js";
import { bytesToHex, hexToBytes } from "../../cryptoutils.js";
import type { Env } from "../../types/core.js";
import { buildCardTestEnv, virtualTap } from "../testHelpers.js";
import { resolveTap } from "./helpers/workerProducer.js";

const LANE_B = { uid: "04b20000000001", issuerKey: "00000000000000000000000000000001" };
const MAX = 0xffffff;

describe("replay counter rule (card Durable Object /check)", () => {
  it("first tap: any counter is fresh, including 0", async () => {
    const env = buildCardTestEnv(LANE_B);
    expect((await checkAndAdvanceCounter(env, LANE_B.uid, 0)).accepted).toBe(true);
  });

  it("an equal or lower counter is a replay", async () => {
    const env = buildCardTestEnv(LANE_B);
    expect((await checkAndAdvanceCounter(env, LANE_B.uid, 7)).accepted).toBe(true);
    expect((await checkAndAdvanceCounter(env, LANE_B.uid, 7)).accepted).toBe(false);
    expect((await checkAndAdvanceCounter(env, LANE_B.uid, 6)).accepted).toBe(false);
    expect((await checkAndAdvanceCounter(env, LANE_B.uid, 0)).accepted).toBe(false);
    expect((await checkAndAdvanceCounter(env, LANE_B.uid, 8)).accepted).toBe(true);
  });

  it("gaps and the top of the range are fresh", async () => {
    const env = buildCardTestEnv(LANE_B);
    expect((await checkAndAdvanceCounter(env, LANE_B.uid, 1)).accepted).toBe(true);
    expect((await checkAndAdvanceCounter(env, LANE_B.uid, 0x010000)).accepted).toBe(true);
    expect((await checkAndAdvanceCounter(env, LANE_B.uid, MAX)).accepted).toBe(true);
  });

  it("the counter does not wrap: 0 after 0xFFFFFF is a replay", async () => {
    const env = buildCardTestEnv(LANE_B);
    expect((await checkAndAdvanceCounter(env, LANE_B.uid, MAX)).accepted).toBe(true);
    expect((await checkAndAdvanceCounter(env, LANE_B.uid, 0)).accepted).toBe(false);
  });

  it("each card keeps its own counter", async () => {
    const env = buildCardTestEnv(LANE_B);
    expect((await checkAndAdvanceCounter(env, LANE_B.uid, 5)).accepted).toBe(true);
    expect((await checkAndAdvanceCounter(env, "04b20000000002", 5)).accepted).toBe(true);
  });
});

describe("counter boundaries at the HTTP boundary", () => {
  const input = resolveTap({ id: "tap-laneB-ctr1", uid: LANE_B.uid, counter: 1 });
  const tap = (env: ReturnType<typeof buildCardTestEnv>, counter: number) => {
    const made = virtualTap(LANE_B.uid, counter, input.k1, input.k2);
    return handleRequest(new Request(`https://test.local/?p=${made.pHex}&c=${made.cHex}`), env);
  };

  it("counter 0 and counter 0xFFFFFF are accepted on a fresh card", async () => {
    expect((await tap(buildCardTestEnv(LANE_B), 0)).status).toBe(200);
    expect((await tap(buildCardTestEnv(LANE_B), MAX)).status).toBe(200);
  });

  it("the counter travels little-endian: 0x010000 is 00 00 01 in the PICC block and decodes to ctr 010000", async () => {
    const made = virtualTap(LANE_B.uid, 0x010000, input.k1, input.k2);
    const block = ecb(hexToBytes(input.k1), { disablePadding: true }).decrypt(hexToBytes(made.pHex));
    expect(bytesToHex(block.slice(8, 11))).toBe("000001");
    const dec = extractUIDAndCounter(made.pHex, { BOLT_CARD_K1: input.k1 } as unknown as Env);
    if (!dec.success) throw new Error(dec.error);
    expect(dec.ctr).toBe("010000");
    expect((await tap(buildCardTestEnv(LANE_B), 0x010000)).status).toBe(200);
  });

  it("default posture (REPLAY_ENFORCE unset): a repeated tap is still answered 200", async () => {
    const env = buildCardTestEnv(LANE_B);
    expect((await tap(env, 3)).status).toBe(200);
    expect((await tap(env, 3)).status).toBe(200);
  });

  it("REPLAY_ENFORCE: a repeated or lower counter is 409, the next counter is 200, no wrap", async () => {
    const env = buildCardTestEnv({ ...LANE_B, extraEnv: { REPLAY_ENFORCE: "1" } });
    expect((await tap(env, 3)).status).toBe(200);
    expect((await tap(env, 3)).status).toBe(409);
    expect((await tap(env, 2)).status).toBe(409);
    expect((await tap(env, 4)).status).toBe(200);
    const atMax = buildCardTestEnv({ ...LANE_B, extraEnv: { REPLAY_ENFORCE: "1" } });
    expect((await tap(atMax, MAX)).status).toBe(200);
    expect((await tap(atMax, 0)).status).toBe(409);
  });
});
