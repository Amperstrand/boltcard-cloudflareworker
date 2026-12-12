import { describe, it, expect } from "vitest";
import { authenticatingKeyVersion } from "../card/taps.js";
import { getDeterministicKeys } from "../keygenerator.js";
import type { CardStateRow, Env } from "../types/core.js";

// C3e review, finding L4: the link between "the K2 that validated the tap" and
// "the key version the claim is filed under" had no test of its own.

const UID = "04c3e000000001";
const ISSUER_KEY = "00000000000000000000000000000001";
const env = { ISSUER_KEY } as unknown as Env;

describe("authenticatingKeyVersion", () => {
  const keysOf = (version: number) => getDeterministicKeys(UID, env, version);

  it("after a re-key, a tap signed with the previous K2 is attributed to the previous version", () => {
    const rekeyed = { state: "keys_delivered", latest_issued_version: 2, active_version: null } as unknown as CardStateRow;

    expect(authenticatingKeyVersion(UID, keysOf(1).k2, env, rekeyed)).toBe(1);
    expect(authenticatingKeyVersion(UID, keysOf(2).k2, env, rekeyed)).toBe(2);
  });

  it("no K2 and no card state: version 1", () => {
    expect(authenticatingKeyVersion(UID, null, env, null)).toBe(1);
    expect(authenticatingKeyVersion(UID, undefined, env, undefined)).toBe(1);
  });
});
