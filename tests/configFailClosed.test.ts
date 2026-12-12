import { describe, it, expect } from "vitest";
import { fetchBoltCardKeys } from "../handlers/fetchBoltCardKeys.js";
import { handleLoginVerify } from "../handlers/loginHandler.js";
import { resolveCardIdentity } from "../utils/cardAuth.js";
import { getDeterministicKeys } from "../keygenerator.js";
import { virtualTap } from "./testHelpers.js";
import { makeReplayNamespace } from "./replayNamespace.js";
import type { Env } from "../types/core.js";

const ISSUER_KEY = "00000000000000000000000000000001";
const UID = "04b10000000001";

function buildFailingConfigEnv() {
  const keys = getDeterministicKeys(UID, { ISSUER_KEY } as Env, 1);
  const baseReplay = makeReplayNamespace({ [UID]: 1 }, {});
  baseReplay.__cardStates.set(UID, {
    state: "active",
    latest_issued_version: 1,
    active_version: 1,
    activated_at: null,
    terminated_at: null,
    keys_delivered_at: null,
    wipe_keys_fetched_at: null,
    balance: 0,
  });
  baseReplay.__cardConfigs.set(UID, {
    K2: keys.k2,
    payment_method: "cashu",
    cashu: { backend_url: "https://cashu.example.com/boltcard" },
  });

  const seenPaths: string[] = [];
  const failingReplay = {
    ...baseReplay,
    get(id: DurableObjectId) {
      const stub = baseReplay.get(id);
      return {
        async fetch(req: Request) {
          const pathname = new URL(req.url).pathname;
          seenPaths.push(pathname);
          if (pathname === "/get-config") {
            throw new Error("DO /get-config unavailable");
          }
          return stub.fetch(req);
        },
      };
    },
  } as unknown as DurableObjectNamespace;

  const env: Env = {
    ISSUER_KEY,
    BOLT_CARD_K1: keys.k1,
    CARD_REPLAY: failingReplay,
    UID_CONFIG: { get: async () => null, put: async () => {} } as unknown as KVNamespace,
  };

  return { env, keys, seenPaths, baseReplay };
}

describe("config-read fail-closed call sites (LOW-2 & LOW-4)", () => {
  it("resolveCardIdentity returns 503 Card configuration unavailable on /get-config failure", async () => {
    const { env, keys } = buildFailingConfigEnv();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);

    const res = await resolveCardIdentity(pHex, cHex, env, { context: "test_cb" });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBe(503);
      expect(res.error).toBe("Card configuration unavailable");
    }
  });

  it("fetchBoltCardKeys reset flow answers 5xx and never sends /request-wipe on /get-config failure", async () => {
    // Regression guard: prevents reintroducing a getUidConfig swallow or moving
    // requestWipe() ahead of the config read in handleResetFlow().
    const { env, keys, seenPaths } = buildFailingConfigEnv();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request("https://test.example.com/api/v1/pull-payments/pp1/boltcards", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ LNURLW: `lnurlw://test.example.com/?p=${pHex}&c=${cHex}` }),
    });

    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(seenPaths).toContain("/get-config");
    expect(seenPaths).not.toContain("/request-wipe");
  });

  it("handleLoginVerify NFC login answers 5xx on /get-config failure", async () => {
    // Regression guard: prevents reintroducing a getUidConfig swallow on NFC login
    // that would silently substitute deterministic fakewallet config.
    const { env, keys, seenPaths } = buildFailingConfigEnv();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request("https://test.example.com/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ p: pHex, c: cHex }),
    });

    const res = await handleLoginVerify(req, env);
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(seenPaths).toContain("/get-config");
  });

  it("handleLoginVerify UID-only login answers 5xx on /get-config failure", async () => {
    // Regression guard: prevents reintroducing a getUidConfig swallow on UID-only login
    // that would silently substitute deterministic fakewallet config.
    const { env, seenPaths } = buildFailingConfigEnv();
    const req = new Request("https://test.example.com/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uid: UID }),
    });

    const res = await handleLoginVerify(req, env);
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(seenPaths).toContain("/get-config");
  });
});
