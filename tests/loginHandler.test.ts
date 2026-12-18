import { handleRequest } from "../index.js";
import { makeReplayNamespace } from "./replayNamespace.js";
import { getDeterministicKeys, deriveKeysFromHex } from "../keygenerator.js";
import { handleTerminateAction, handleRequestWipeAction, handleTopUpAction, normalizeSubmittedUid } from "../handlers/loginActions.js";
import { TestCard } from "@ntag424/crypto/test";
import { virtualTap, createMockKV } from "./testHelpers.js";
import type { Env } from "../types/core.js";

const env: Env = {
  BOLT_CARD_K1: "55da174c9608993dc27bb3f30a4a7314,0c3b25d92b38ae443229dd59ad34b85d",
  ISSUER_KEY: "00000000000000000000000000000001",
  CARD_REPLAY: makeReplayNamespace() as unknown as DurableObjectNamespace,
  UID_CONFIG: createMockKV(),
};

const ACTION_UID = "04a39493cc8680";
const ISSUER_KEY = "00000000000000000000000000000001";
const loginCard = new TestCard(ACTION_UID, ISSUER_KEY);
const loginTap = loginCard.tap(3);
const VALID_P = loginTap.p;
const VALID_C = loginTap.c;

function makeEnv(replay = makeReplayNamespace()): Env & { __TEST_OPERATOR_SESSION: { shiftId: string; iat: number; exp: number } } {
  return {
    ...env,
    CARD_REPLAY: replay as unknown as DurableObjectNamespace,
    __TEST_OPERATOR_SESSION: { shiftId: "test-shift", iat: Date.now(), exp: Date.now() + 43200000 },
  };
}

function makeEnvWithoutIssuerKey(replay = makeReplayNamespace()): Env & { __TEST_OPERATOR_SESSION: { shiftId: string; iat: number; exp: number } } {
  const { ISSUER_KEY, ...envWithoutKey } = env;
  return {
    ...envWithoutKey,
    CARD_REPLAY: replay as unknown as DurableObjectNamespace,
    __TEST_OPERATOR_SESSION: { shiftId: "test-shift", iat: Date.now(), exp: Date.now() + 43200000 },
  };
}

async function makeRequest(path: string, method: string = "GET", body: Record<string, unknown> | null = null, requestEnv: Env = env) {
  const url = "https://test.local" + path;
  const options: RequestInit = { method };
  if (body) {
    options.body = JSON.stringify(body);
    options.headers = { "Content-Type": "application/json" };
  }
  return handleRequest(new Request(url, options), requestEnv);
}

describe("GET /login", () => {
  test("returns HTML login page", async () => {
    const response = await makeRequest("/login");
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/html");
    const html = await response.text();
    expect(html).toContain("NFC LOGIN");
    expect(html).toContain("NTAG424");
    expect(html).toContain("/static/css/tailwind.css");
    expect(html).toContain("/static/js/login.js");
  });
});

describe("POST /login (handleLoginVerify)", () => {
  test("missing p returns 400", async () => {
    const response = await makeRequest("/login", "POST", { c: VALID_C });
    expect(response.status).toBe(400);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toMatchObject({
      status: "ERROR",
      success: false,
      error: expect.any(String),
      reason: expect.any(String),
    });
    expect(json.error).toMatch(/missing p or c/i);
  });

  test("missing c returns 400", async () => {
    const response = await makeRequest("/login", "POST", { p: VALID_P });
    expect(response.status).toBe(400);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toMatchObject({
      status: "ERROR",
      success: false,
      error: expect.any(String),
      reason: expect.any(String),
    });
  });

  test("missing both p and c returns 400", async () => {
    const response = await makeRequest("/login", "POST", {});
    expect(response.status).toBe(400);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toMatchObject({
      status: "ERROR",
      success: false,
      error: expect.any(String),
      reason: expect.any(String),
    });
  });

  test("invalid p that cannot be decrypted returns 400", async () => {
    const response = await makeRequest("/login", "POST", {
      p: "FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF",
      c: "FFFFFFFFFFFFFFFF",
    });
    expect(response.status).toBe(400);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toMatchObject({
      status: "ERROR",
      success: false,
      error: expect.any(String),
      reason: expect.any(String),
    });
    expect(json.error).toMatch(/could not decrypt/i);
  });

  test("valid p/c returns success with uidHex and keys", async () => {
    const response = await makeRequest("/login", "POST", {
      p: VALID_P,
      c: VALID_C,
    });
    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, any>;
    expect(json.success).toBe(true);
    expect(json.uidHex).toBeTruthy();
    expect(json.uidHex).toMatch(/^[0-9a-f]{14}$/);
    expect(typeof json.k0).toBe("string");
    expect(typeof json.k1).toBe("string");
    expect(typeof json.k2).toBe("string");
    expect(typeof json.k3).toBe("string");
    expect(typeof json.k4).toBe("string");
    expect(json.k0).toMatch(/^[0-9a-f]{32}$/);
    expect(json.k1).toMatch(/^[0-9a-f]{32}$/);
    expect(json.k2).toMatch(/^[0-9a-f]{32}$/);
    expect(json.k3).toMatch(/^[0-9a-f]{32}$/);
    expect(json.k4).toMatch(/^[0-9a-f]{32}$/);
    expect(typeof json.cmacValid).toBe("boolean");
  });

  test("valid p/c tap for an unprogrammed card with no DO config returns 200 deployed:false and keys", async () => {
    const uid = "04b10000000001";
    const derived = deriveKeysFromHex(uid, ISSUER_KEY, 1);
    const { pHex, cHex } = virtualTap(uid, 1, derived.k1, derived.k2);
    const freshEnv: Env = {
      ...env,
      CARD_REPLAY: makeReplayNamespace() as unknown as DurableObjectNamespace,
      UID_CONFIG: createMockKV(),
    };

    const response = await makeRequest("/login", "POST", { p: pHex, c: cHex }, freshEnv);
    expect(response.status).not.toBe(403);
    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, any>;
    expect(json.success).toBe(true);
    expect(json.uidHex).toBe(uid);
    expect(json.cmacValid).toBe(true);
    expect(json.deployed).toBe(false);
    expect(json.cardState).toBe("new");
    expect(json.programmingEndpoint).toBeUndefined();
    for (const key of ["k0", "k1", "k2", "k3", "k4"]) {
      expect(json[key]).toMatch(/^[0-9a-f]{32}$/);
    }
  });

  test("valid p with wrong c is refused (403) with no UID, state, or keys", async () => {
    const response = await makeRequest("/login", "POST", {
      p: VALID_P,
      c: "0000000000000000",
    });
    expect(response.status).toBe(403);
    const json = (await response.json()) as Record<string, any>;
    expect(json.status).toBe("ERROR");
    expect(json.reason).toMatch(/authentication failed/i);
    expect(json.success).toBe(false);
    expect(json.uidHex).toBeUndefined();
    expect(json.cardState).toBeUndefined();
    for (const key of ["k0", "k1", "k2", "k3", "k4"]) {
      expect(json[key]).toBeUndefined();
    }
  });

  test("response includes counterValue", async () => {
    const response = await makeRequest("/login", "POST", {
      p: VALID_P,
      c: VALID_C,
    });
    const json = (await response.json()) as Record<string, any>;
    expect(typeof json.counterValue).toBe("number");
    expect(json.counterValue).toBeGreaterThan(0);
  });

  test("response includes ndef URL", async () => {
    const response = await makeRequest("/login", "POST", {
      p: VALID_P,
      c: VALID_C,
    });
    const json = (await response.json()) as Record<string, any>;
    expect(json.ndef).toMatch(/^https:\/\//);
    expect(json.ndef).toContain("p=");
    expect(json.ndef).toContain("c=");
  });

  test("response includes cardType", async () => {
    const response = await makeRequest("/login", "POST", {
      p: VALID_P,
      c: VALID_C,
    });
    const json = (await response.json()) as Record<string, any>;
    expect(typeof json.cardType).toBe("string");
  });

  test("response includes issuerKey label", async () => {
    const response = await makeRequest("/login", "POST", {
      p: VALID_P,
      c: VALID_C,
    });
    const json = (await response.json()) as Record<string, any>;
    expect(typeof json.issuerKey).toBe("string");
    expect(json.issuerKey.length).toBeGreaterThan(0);
  });

  test("response includes timestamp", async () => {
    const response = await makeRequest("/login", "POST", {
      p: VALID_P,
      c: VALID_C,
    });
    const json = (await response.json()) as Record<string, any>;
    expect(typeof json.timestamp).toBe("number");
    expect(json.timestamp).toBeGreaterThan(0);
  });

  test("UID-only login returns success with undeployed card details", async () => {
    const response = await makeRequest("/login", "POST", { uid: ACTION_UID }, makeEnv());

    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toMatchObject({
      success: true,
      uidHex: ACTION_UID,
      counterValue: null,
      cmacValid: false,
      deployed: false,
      cardState: "new",
      tapHistory: [],
    });
    expect(json.k0).toMatch(/^[0-9a-f]{32}$/);
    expect(json.k4).toMatch(/^[0-9a-f]{32}$/);
  });

  describe("UID-only login under the KEY_ENDPOINTS_AUTH gate", () => {
    // Audit #20's gate covers /api/vc/keys and the pull-payment issuer. The
    // UID-only login derives the same key set from the UID alone, so the gate
    // must cover it too; the default (unset or "open") keeps the bench posture.
    test("gate on, no operator session: 401 and no key material", async () => {
      const gatedEnv = {
        ...env,
        CARD_REPLAY: makeReplayNamespace() as unknown as DurableObjectNamespace,
        KEY_ENDPOINTS_AUTH: "operator",
      } as Env;
      const response = await makeRequest("/login", "POST", { uid: ACTION_UID }, gatedEnv);
      expect(response.status).toBe(401);
      const json = (await response.json()) as Record<string, any>;
      expect(json.error).toMatch(/operator authentication required/i);
      for (const key of ["k0", "k1", "k2", "k3", "k4"]) {
        expect(json[key]).toBeUndefined();
      }
    });

    test("gate on, operator session present: the UID-only login still answers", async () => {
      const gatedEnv = { ...makeEnv(), KEY_ENDPOINTS_AUTH: "operator" } as Env;
      const response = await makeRequest("/login", "POST", { uid: ACTION_UID }, gatedEnv);
      expect(response.status).toBe(200);
      const json = (await response.json()) as Record<string, any>;
      expect(json.k0).toMatch(/^[0-9a-f]{32}$/);
      expect(json.cmacValid).toBe(false);
    });

    test("gate off (default): unchanged, the keys are returned", async () => {
      const response = await makeRequest("/login", "POST", { uid: ACTION_UID }, makeEnv());
      expect(response.status).toBe(200);
      const json = (await response.json()) as Record<string, any>;
      expect(json.k0).toMatch(/^[0-9a-f]{32}$/);
    });

    test("gate unset and no operator session (the real default): the UID-only login still answers", async () => {
      // The test above runs with an operator session present. This one pins the default itself:
      // neither the binding nor a session, as on a deployment that sets neither (E2b review, L1).
      const defaultEnv = { ...env, CARD_REPLAY: makeReplayNamespace() } as Env;
      const response = await makeRequest("/login", "POST", { uid: ACTION_UID }, defaultEnv);
      expect(response.status).toBe(200);
      const json = (await response.json()) as Record<string, any>;
      expect(json.k0).toMatch(/^[0-9a-f]{32}$/);
      expect(json.cmacValid).toBe(false);
    });

    test("gate on, a decryptable p with a non-validating c and no session: refused (403) with no keys", async () => {
      const gatedEnv = {
        ...env,
        CARD_REPLAY: makeReplayNamespace() as unknown as DurableObjectNamespace,
        KEY_ENDPOINTS_AUTH: "operator",
      } as Env;
      const response = await makeRequest("/login", "POST", { p: VALID_P, c: "0".repeat(16) }, gatedEnv);
      expect(response.status).toBe(403);
      const json = (await response.json()) as Record<string, any>;
      expect(json.status).toBe("ERROR");
      expect(json.uidHex).toBeUndefined();
      expect(json.cardState).toBeUndefined();
      for (const key of ["k0", "k1", "k2", "k3", "k4"]) {
        expect(json[key]).toBeUndefined();
      }
    });
  });

  test("privileged actions reject without operator auth", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 2);
    const unauthorizedEnv = {
      ...env,
      CARD_REPLAY: replay,
    };
    for (const action of ["request-wipe", "terminate", "top-up"]) {
      const body = action === "top-up"
        ? { uid: ACTION_UID, action, amount: 100 }
        : { uid: ACTION_UID, action };
      const response = await makeRequest("/login", "POST", body, unauthorizedEnv);
      expect(response.status).toBe(401);
      const json = (await response.json()) as Record<string, any>;
      expect(json.error).toMatch(/operator authentication required/i);
    }
  });

  test("request-wipe rejects non-active cards with standardized error", async () => {
    const response = await makeRequest(
      "/login",
      "POST",
      { uid: ACTION_UID, action: "request-wipe" },
      makeEnv()
    );

    expect(response.status).toBe(400);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toMatchObject({
      status: "ERROR",
      success: false,
      error: expect.stringMatching(/Only active or discovered cards can request wipe keys/i),
      reason: expect.stringMatching(/Only active or discovered cards can request wipe keys/i),
    });
  });

  /** A card nobody provisioned, which a tap identified with a known issuer key. */
  function discoverActionCard(replay: ReturnType<typeof makeReplayNamespace>): void {
    replay.__cardStates.set(ACTION_UID, {
      state: "discovered",
      latest_issued_version: 1,
      active_version: null,
      activated_at: null,
      terminated_at: null,
      keys_delivered_at: null,
      wipe_keys_fetched_at: null,
      balance: 0,
    });
  }

  /** The audit events `env` writes from now on. */
  function auditPuts(testEnv: Env): Array<Record<string, unknown>> {
    const entries: Array<Record<string, unknown>> = [];
    const put = testEnv.UID_CONFIG.put.bind(testEnv.UID_CONFIG);
    testEnv.UID_CONFIG.put = (async (key: string, value: string) => {
      if (key.startsWith("audit_log:")) entries.push(JSON.parse(value) as Record<string, unknown>);
      await put(key, value);
    }) as KVNamespace["put"];
    return entries;
  }

  /** The audit events the store holds. */
  async function storedAudit(testEnv: Env): Promise<Array<Record<string, unknown>>> {
    const names = (await testEnv.UID_CONFIG.list({ prefix: "audit_log:" })).keys.map((key) => key.name);
    const values = await Promise.all(names.map((name) => testEnv.UID_CONFIG.get(name)));
    return values.map((raw) => JSON.parse(raw as string) as Record<string, unknown>);
  }

  /** The bodies the page's action hands to the Durable Object's /credit. */
  function creditBodies(replay: ReturnType<typeof makeReplayNamespace>): Array<Record<string, unknown>> {
    const bodies: Array<Record<string, unknown>> = [];
    const origGet = replay.get.bind(replay);
    replay.get = (id) => {
      const obj = origGet(id);
      return {
        fetch: async (request: Request) => {
          if (request.method === "POST" && new URL(request.url).pathname === "/credit") {
            bodies.push(JSON.parse(await request.clone().text()) as Record<string, unknown>);
          }
          return obj.fetch(request);
        },
      } as unknown as DurableObjectStub<undefined>;
    };
    return bodies;
  }

  test("request-wipe hands out the wipe keys of a card that a tap discovered, as of an active one, and writes the audit log", async () => {
    const replay = makeReplayNamespace();
    discoverActionCard(replay);
    const testEnv = makeEnv(replay);
    const audit = auditPuts(testEnv);

    const response = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "request-wipe" }, testEnv);

    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toMatchObject({ success: true, uidHex: ACTION_UID, cardState: "wipe_requested", keyVersion: 1 });
    expect(replay.__cardStates.get(ACTION_UID)!.state).toBe("wipe_requested");
    expect(audit).toEqual([
      {
        id: expect.any(String),
        timestamp: expect.any(Number),
        action: "request_wipe",
        uid: ACTION_UID,
        operator: "test-shift",
        details: { via: "login_page", previous_state: "discovered", version: 1 },
      },
    ]);
  });

  test("terminate stops a card that a tap discovered, as an active one, and writes the audit log", async () => {
    const replay = makeReplayNamespace();
    discoverActionCard(replay);
    const testEnv = makeEnv(replay);
    const audit = auditPuts(testEnv);

    const response = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "terminate" }, testEnv);

    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toMatchObject({ success: true, uidHex: ACTION_UID, cardState: "terminated" });
    expect(replay.__cardStates.get(ACTION_UID)!.state).toBe("terminated");
    expect(audit).toEqual([
      {
        id: expect.any(String),
        timestamp: expect.any(Number),
        action: "terminate",
        uid: ACTION_UID,
        operator: "test-shift",
        details: { via: "login_page", previous_state: "discovered" },
      },
    ]);
  });

  test("a terminate is not undone by an audit log that cannot be written", async () => {
    const replay = makeReplayNamespace();
    discoverActionCard(replay);
    const testEnv = makeEnv(replay);
    testEnv.UID_CONFIG = createMockKV();
    testEnv.UID_CONFIG.put = (async () => {
      throw new Error("store down");
    }) as KVNamespace["put"];

    const response = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "terminate" }, testEnv);

    expect(response.status).toBe(200);
    expect(replay.__cardStates.get(ACTION_UID)!.state).toBe("terminated");
  });

  test("a top-up from the login page is in the audit log, under the operator's shift, with the balance it produced and the page it came from", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 1);
    const testEnv = { ...makeEnv(replay), UID_CONFIG: createMockKV() };

    const response = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 250 }, testEnv);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, balance: 250 });
    expect(await storedAudit(testEnv)).toEqual([
      {
        id: expect.any(String),
        timestamp: expect.any(Number),
        action: "topup",
        uid: ACTION_UID,
        operator: "test-shift",
        details: { amount: 250, balance: 250, via: "login_page" },
      },
    ]);
    expect((await testEnv.UID_CONFIG.list({ prefix: "shift_op:test-shift:" })).keys).toHaveLength(1);
  });

  test("a top-up from the login page on a card that a tap discovered is recorded the same way", async () => {
    const replay = makeReplayNamespace();
    discoverActionCard(replay);
    const testEnv = makeEnv(replay);
    const audit = auditPuts(testEnv);

    const response = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 40 }, testEnv);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, balance: 40 });
    expect(audit.map((event) => [event.action, event.operator, event.details])).toEqual([
      ["topup", "test-shift", { amount: 40, balance: 40, via: "login_page" }],
    ]);
  });

  test("a top-up that the ledger refuses writes no audit record", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 1);
    replay.__cardStates.get(ACTION_UID)!.state = "terminated";
    const testEnv = makeEnv(replay);
    const audit = auditPuts(testEnv);

    const response = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 100 }, testEnv);

    expect(response.status).toBe(403);
    expect(audit).toEqual([]);
  });

  test("a top-up is not undone by an audit log that cannot be written", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 1);
    const testEnv = makeEnv(replay);
    testEnv.UID_CONFIG = createMockKV();
    testEnv.UID_CONFIG.put = (async () => {
      throw new Error("store down");
    }) as KVNamespace["put"];

    const response = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 120 }, testEnv);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, balance: 120 });
  });

  test("a session that names no shift files the record under 'unknown', as the operator page does", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 1);
    const testEnv = { ...makeEnv(replay), UID_CONFIG: createMockKV() };

    const res = await handleTopUpAction(ACTION_UID, "50", testEnv, { shiftId: "", iat: 1, exp: 2 });

    expect(res.status).toBe(200);
    expect((await storedAudit(testEnv)).map((event) => [event.action, event.operator, event.details])).toEqual([
      ["topup", "unknown", { amount: 50, balance: 50, via: "login_page" }],
    ]);
    expect((await testEnv.UID_CONFIG.list({ prefix: "shift_op:unknown:" })).keys).toHaveLength(1);
  });

  test("the login page's top-up refuses a Cashu card with the operator page's message, and credits nothing", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 1);
    replay.__cardConfigs.set(ACTION_UID, { K2: deriveKeysFromHex(ACTION_UID, ISSUER_KEY, 1).k2, payment_method: "cashu" });
    const testEnv = { ...makeEnv(replay), UID_CONFIG: createMockKV() };

    const response = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 100 }, testEnv);

    expect(response.status).toBe(400);
    expect(((await response.json()) as Record<string, any>).error).toBe("This card uses Cashu settlement. Use the card tap withdraw flow instead of operator-initiated charges.");
    expect(replay.__cardStates.get(ACTION_UID)!.balance).toBe(0);
    expect(await storedAudit(testEnv)).toEqual([]);
  });

  test("the login page's top-up applies the top-up limit, as the operator page does", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 1);
    const testEnv = { ...makeEnv(replay), MAX_TOPUP_AMOUNT: "1000", UID_CONFIG: createMockKV() };

    const refused = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 1001 }, testEnv);
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as Record<string, any>).error).toBe("Amount exceeds maximum of 1000");
    expect(replay.__cardStates.get(ACTION_UID)!.balance).toBe(0);
    expect(await storedAudit(testEnv)).toEqual([]);

    const accepted = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 1000 }, testEnv);
    expect(accepted.status).toBe(200);
    expect(replay.__cardStates.get(ACTION_UID)!.balance).toBe(1000);
  });

  test("a top-up limit that is set but unreadable refuses the login page's top-up", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 1);
    const testEnv = { ...makeEnv(replay), MAX_TOPUP_AMOUNT: "lots", UID_CONFIG: createMockKV() };

    const response = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 100 }, testEnv);

    expect(response.status).toBe(500);
    expect(((await response.json()) as Record<string, any>).error).toBe("Server is misconfigured: the top-up limit is unreadable");
    expect(replay.__cardStates.get(ACTION_UID)!.balance).toBe(0);
    expect(await storedAudit(testEnv)).toEqual([]);
  });

  test("when the card's configuration cannot be read, the login page's top-up fails closed", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 1);
    const origGet = replay.get.bind(replay);
    replay.get = (id) => {
      const obj = origGet(id);
      return {
        fetch: async (request: Request) => {
          if (request.method === "GET" && new URL(request.url).pathname === "/get-config") throw new Error("config read failed");
          return obj.fetch(request);
        },
      } as unknown as DurableObjectStub<undefined>;
    };
    const testEnv = { ...makeEnv(replay), UID_CONFIG: createMockKV() };

    const response = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 100 }, testEnv);

    expect(response.status).toBe(503);
    expect(((await response.json()) as Record<string, any>).error).toBe("Card configuration unavailable");
    expect(replay.__cardStates.get(ACTION_UID)!.balance).toBe(0);
    expect(await storedAudit(testEnv)).toEqual([]);
  });

  test("a top-up from the login page carries its idempotency key to the ledger", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 1);
    const credits = creditBodies(replay);
    const testEnv = { ...makeEnv(replay), UID_CONFIG: createMockKV() };

    const response = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 100, idempotencyKey: "key-1" }, testEnv);

    expect(response.status).toBe(200);
    expect(credits.map((body) => [body.amount, body.idempotencyKey])).toEqual([[100, "key-1"]]);
  });

  test("a top-up from the login page sent again with the same key credits once, says so, and is counted once", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 1);
    const testEnv = { ...makeEnv(replay), UID_CONFIG: createMockKV() };

    const first = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 100, idempotencyKey: "key-1" }, testEnv);
    const again = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 100, idempotencyKey: "key-1" }, testEnv);

    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ success: true, balance: 100, message: "Credited 100 units" });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({
      success: true,
      balance: 100,
      message: "This top-up was already applied; showing its result",
      idempotentReplay: true,
    });
    expect(replay.__cardStates.get(ACTION_UID)!.balance).toBe(100);
    expect((await storedAudit(testEnv)).map((event) => event.details)).toEqual([
      { amount: 100, balance: 100, via: "login_page" },
      { amount: 100, balance: 100, via: "login_page", idempotentReplay: true },
    ]);
    expect((await testEnv.UID_CONFIG.list({ prefix: "shift_op:test-shift:" })).keys).toHaveLength(1);
  });

  test("the same key for another amount is refused with 409 and changes nothing", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 1);
    const testEnv = { ...makeEnv(replay), UID_CONFIG: createMockKV() };

    expect((await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 100, idempotencyKey: "key-1" }, testEnv)).status).toBe(200);
    const conflict = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 200, idempotencyKey: "key-1" }, testEnv);

    expect(conflict.status).toBe(409);
    expect(replay.__cardStates.get(ACTION_UID)!.balance).toBe(100);
    expect(await storedAudit(testEnv)).toHaveLength(1);
  });

  test("two top-ups from the login page with the same amount and two keys are two operations, counted twice", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 1);
    const testEnv = { ...makeEnv(replay), UID_CONFIG: createMockKV() };

    expect((await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 100, idempotencyKey: "key-a" }, testEnv)).status).toBe(200);
    expect((await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 100, idempotencyKey: "key-b" }, testEnv)).status).toBe(200);

    expect(replay.__cardStates.get(ACTION_UID)!.balance).toBe(200);
    expect(await storedAudit(testEnv)).toHaveLength(2);
    expect((await testEnv.UID_CONFIG.list({ prefix: "shift_op:test-shift:" })).keys).toHaveLength(2);
  });

  test("a retry that reaches the login page in another shift is recorded under that shift and counted once", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 1);
    const store = createMockKV();
    const firstEnv = { ...makeEnv(replay), UID_CONFIG: store };
    const laterEnv = { ...makeEnv(replay), UID_CONFIG: store, __TEST_OPERATOR_SESSION: { shiftId: "later-shift", iat: 1, exp: 2 } };

    expect((await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 100, idempotencyKey: "key-1" }, firstEnv)).status).toBe(200);
    const later = await makeRequest("/login", "POST", { uid: ACTION_UID, action: "top-up", amount: 100, idempotencyKey: "key-1" }, laterEnv);

    expect(await later.json()).toMatchObject({ success: true, balance: 100, idempotentReplay: true });
    const replayed = (event: Record<string, unknown>): boolean => (event.details as Record<string, unknown> | undefined)?.idempotentReplay === true;
    expect((await storedAudit(firstEnv)).map((event) => [event.operator, replayed(event)])).toEqual([
      ["test-shift", false],
      ["later-shift", true],
    ]);
    expect((await store.list({ prefix: "shift_op:test-shift:" })).keys).toHaveLength(1);
    expect((await store.list({ prefix: "shift_op:later-shift:" })).keys).toHaveLength(0);
  });

  test("request-wipe returns wipe payload for active cards", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 2);

    const response = await makeRequest(
      "/login",
      "POST",
      { uid: ACTION_UID, action: "request-wipe" },
      makeEnv(replay)
    );

    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toMatchObject({
      success: true,
      uidHex: ACTION_UID,
      cardState: "wipe_requested",
      keyVersion: 2,
      programmingEndpoint: expect.stringContaining("/api/v1/pull-payments/"),
      wipeDeeplink: expect.stringContaining("boltcard://reset?url="),
    });
    expect(json.wipeJson).toContain('"action": "wipe"');
  });

  test("terminate rejects cards that are not active, discovered or wipe_requested", async () => {
    const response = await makeRequest(
      "/login",
      "POST",
      { uid: ACTION_UID, action: "terminate" },
      makeEnv()
    );

    expect(response.status).toBe(400);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toMatchObject({
      status: "ERROR",
      success: false,
      error: expect.stringMatching(/cannot terminate/i),
      reason: expect.stringMatching(/cannot terminate/i),
    });
  });

  test("terminate returns success payload for active cards", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 3);

    const response = await makeRequest(
      "/login",
      "POST",
      { uid: ACTION_UID, action: "terminate" },
      makeEnv(replay)
    );

    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toMatchObject({
      success: true,
      uidHex: ACTION_UID,
      cardState: "terminated",
      keyVersion: 3,
      programmingEndpoint: expect.stringContaining("/api/v1/pull-payments/"),
    });
  });

  test("top-up rejects non-positive amounts with standardized error", async () => {
    const response = await makeRequest(
      "/login",
      "POST",
      { uid: ACTION_UID, action: "top-up", amount: 0 },
      makeEnv()
    );

    expect(response.status).toBe(400);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toMatchObject({
      status: "ERROR",
      success: false,
      error: "Amount must be a positive integer",
      reason: "Amount must be a positive integer",
    });
  });

  test("top-up returns updated balance on success", async () => {
    const response = await makeRequest(
      "/login",
      "POST",
      { uid: ACTION_UID, action: "top-up", amount: 2500 },
      makeEnv()
    );

    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toEqual({
      success: true,
      balance: 2500,
      message: "Credited 2500 units",
    });
  });

  test("malformed JSON body returns 400 with standardized error payload", async () => {
    const url = "https://test.local/login";
    const response = await handleRequest(
      new Request(url, {
        method: "POST",
        body: "not json",
        headers: { "Content-Type": "application/json" },
      }),
      env
    );
    expect(response.status).toBe(400);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toMatchObject({
      status: "ERROR",
      success: false,
      error: "Invalid JSON body",
      reason: "Invalid JSON body",
    });
  });

  test("unexpected login verification failures return standardized 500 errors", async () => {
    const explodingEnv = new Proxy(makeEnv(), {
      get(target, prop, receiver) {
        if (prop === "BOLT_CARD_K1") {
          throw new Error("exploded issuer key lookup");
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const response = await makeRequest(
      "/login",
      "POST",
      { p: VALID_P, c: VALID_C },
      explodingEnv
    );

    expect(response.status).toBe(500);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toMatchObject({
      status: "ERROR",
      success: false,
      error: "Internal error",
      reason: "Internal error",
    });
  });

  test("UID-only login without ISSUER_KEY returns error", async () => {
    const response = await makeRequest(
      "/login",
      "POST",
      { uid: ACTION_UID },
      makeEnvWithoutIssuerKey()
    );

    expect(response.status).toBe(500);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toMatchObject({
      status: "ERROR",
      success: false,
      error: expect.any(String),
      reason: expect.any(String),
    });
    expect(json.error).toMatch(/not configured.*missing issuer key/i);
    expect(json.reason).toMatch(/not configured.*missing issuer key/i);
  });

  test("request-wipe without ISSUER_KEY returns error", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 2);

    const response = await makeRequest(
      "/login",
      "POST",
      { uid: ACTION_UID, action: "request-wipe" },
      makeEnvWithoutIssuerKey(replay)
    );

    expect(response.status).toBe(500);
    const json = (await response.json()) as Record<string, any>;
    expect(json).toMatchObject({
      status: "ERROR",
      success: false,
      error: expect.any(String),
      reason: expect.any(String),
    });
    expect(json.error).toMatch(/not configured.*missing issuer key/i);
    expect(json.reason).toMatch(/not configured.*missing issuer key/i);
  });

  test("UID-only login with DO config returns deployed=true", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 3);
    replay.__cardConfigs.set(ACTION_UID, { K2: "aa".repeat(16), payment_method: "fakewallet" });

    const response = await makeRequest(
      "/login",
      "POST",
      { uid: ACTION_UID },
      makeEnv(replay)
    );

    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, any>;
    expect(json.deployed).toBe(true);
    expect(json.keyVersion).toBe(3);
  });

  test("UID-only login with keys_delivered state shows awaitingProgramming", async () => {
    const replay = makeReplayNamespace();
    replay.__cardStates.set(ACTION_UID, {
      state: "keys_delivered",
      latest_issued_version: 2,
      active_version: null,
      activated_at: null,
      terminated_at: null,
      keys_delivered_at: Math.floor(Date.now() / 1000),
      wipe_keys_fetched_at: null,
      balance: 0,
    });

    const response = await makeRequest(
      "/login",
      "POST",
      { uid: ACTION_UID },
      makeEnv(replay)
    );

    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, any>;
    expect(json.cardState).toBe("keys_delivered");
    expect(json.awaitingProgramming).toBe(true);
  });

  test("terminate wipe_requested card succeeds", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 2);
    replay.__cardStates.get(ACTION_UID)!.state = "wipe_requested";

    const response = await makeRequest(
      "/login",
      "POST",
      { uid: ACTION_UID, action: "terminate" },
      makeEnv(replay)
    );

    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, any>;
    expect(json.success).toBe(true);
    expect(json.cardState).toBe("terminated");
  });

  test("top-up with invalid UID returns 400", async () => {
    const response = await makeRequest(
      "/login",
      "POST",
      { uid: "ZZZZ", action: "top-up", amount: 100 },
      makeEnv()
    );

    expect(response.status).toBe(400);
  });

  test("request-wipe with invalid UID returns 400", async () => {
    const response = await makeRequest(
      "/login",
      "POST",
      { uid: "ZZZZ", action: "request-wipe" },
      makeEnv()
    );

    expect(response.status).toBe(400);
  });

  test("terminate with invalid UID returns 400", async () => {
    const response = await makeRequest(
      "/login",
      "POST",
      { uid: "ZZZZ", action: "terminate" },
      makeEnv()
    );

    expect(response.status).toBe(400);
  });

  test("response includes tapHistory for valid login", async () => {
    const response = await makeRequest("/login", "POST", { p: VALID_P, c: VALID_C });
    const json = (await response.json()) as Record<string, any>;
    expect(json.tapHistory).toBeDefined();
    expect(Array.isArray(json.tapHistory)).toBe(true);
  });

  test("response includes balance field", async () => {
    const response = await makeRequest("/login", "POST", { p: VALID_P, c: VALID_C });
    const json = (await response.json()) as Record<string, any>;
    expect(typeof json.balance).toBe("number");
  });

  test("response includes debug info", async () => {
    const response = await makeRequest("/login", "POST", { p: VALID_P, c: VALID_C });
    const json = (await response.json()) as Record<string, any>;
    expect(json.debug).toBeDefined();
    expect(typeof json.debug.issuerKey).toBe("string");
  });

  test("response includes card state", async () => {
    const response = await makeRequest("/login", "POST", { p: VALID_P, c: VALID_C });
    const json = (await response.json()) as Record<string, any>;
    expect(typeof json.cardState).toBe("string");
  });

  test("per-card UID validates CMAC via per-card keys", async () => {
    const perCardUid = "040a69fa967380";
    const perCardK1 = "3db8852a71d11fa0adb6babaf274af89";
    const perCardK2 = "ce08c57983d65fceaa571e248390790f";

    const { pHex, cHex } = virtualTap(perCardUid, 5, perCardK1, perCardK2);

    const replay = makeReplayNamespace();
    replay.__activate(perCardUid, 1);

    const perCardEnv = {
      ...env,
      BOLT_CARD_K1: env.BOLT_CARD_K1 + "," + perCardK1,
      CARD_REPLAY: replay,
    };

    const response = await makeRequest(
      "/login",
      "POST",
      { p: pHex, c: cHex },
      perCardEnv,
    );

    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, any>;
    expect(json.success).toBe(true);
    expect(json.uidHex).toBe(perCardUid);
    expect(json.cmacValid).toBe(true);
    expect(json.compromised).toBe(true);
  });

  test("per-card K1 fallback loop validates without ISSUER_KEY", async () => {
    const perCardUid = "040c66fa967380";
    const perCardK1 = "3db8852a71d11fa0adb6babaf274af89";
    const perCardK2 = "420e18a161fec00e083aaaa787fb3a3f";

    const { pHex, cHex } = virtualTap(perCardUid, 3, perCardK1, perCardK2);

    const replay = makeReplayNamespace();
    replay.__activate(perCardUid, 1);

    const perCardEnv = {
      ...env,
      BOLT_CARD_K1: env.BOLT_CARD_K1 + "," + perCardK1,
      CARD_REPLAY: replay,
    };
    delete perCardEnv.ISSUER_KEY;

    const response = await makeRequest(
      "/login",
      "POST",
      { p: pHex, c: cHex },
      perCardEnv,
    );

    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, any>;
    expect(json.success).toBe(true);
    expect(json.cmacValid).toBe(true);
    expect(json.compromised).toBe(true);
  });

  test("response includes keysDeliveredAt for keys_delivered card", async () => {
    const tapUid = ACTION_UID;
    const replay = makeReplayNamespace();
    replay.__cardStates.set(tapUid, {
      state: "keys_delivered",
      latest_issued_version: 2,
      active_version: null,
      activated_at: null,
      terminated_at: null,
      keys_delivered_at: Math.floor(Date.now() / 1000),
      wipe_keys_fetched_at: null,
      balance: 0,
    });

    const response = await makeRequest(
      "/login",
      "POST",
      { p: VALID_P, c: VALID_C },
      makeEnv(replay),
    );

    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, any>;
    expect(json.keysDeliveredAt).toBeGreaterThan(0);
  });

  test("response includes programmingEndpoint for keys_delivered card", async () => {
    const tapUid = ACTION_UID;
    const replay = makeReplayNamespace();
    replay.__cardStates.set(tapUid, {
      state: "keys_delivered",
      latest_issued_version: 2,
      active_version: null,
      activated_at: null,
      terminated_at: null,
      keys_delivered_at: Math.floor(Date.now() / 1000),
      wipe_keys_fetched_at: null,
      balance: 0,
    });

    const response = await makeRequest(
      "/login",
      "POST",
      { p: VALID_P, c: VALID_C },
      makeEnv(replay),
    );

    expect(response.status).toBe(200);
    const json = (await response.json()) as Record<string, any>;
    expect(json.programmingEndpoint).toContain("/api/v1/pull-payments/");
  });

  test("top-up with non-integer string amount returns 400", async () => {
    const response = await makeRequest(
      "/login",
      "POST",
      { uid: ACTION_UID, action: "top-up", amount: "abc" },
      makeEnv()
    );
    expect(response.status).toBe(400);
  });

  describe("issuer key CMAC scan match (lines 94-96)", () => {
    const SCAN_UID = "04a39493cc8680";

    function buildScanTapEnv(replay = makeReplayNamespace()) {
      const scanCard = new TestCard(SCAN_UID, ISSUER_KEY);
      const tap = scanCard.tap(7);
      return { pHex: tap.p, cHex: tap.c, replay };
    }

    test("valid issuer-derived CMAC returns cmacValid true via scan match", async () => {
      const { pHex, cHex, replay } = buildScanTapEnv();
      const response = await makeRequest("/login", "POST", { p: pHex, c: cHex }, makeEnv(replay));
      expect(response.status).toBe(200);
      const json = (await response.json()) as Record<string, any>;
      expect(json.success).toBe(true);
      expect(json.cmacValid).toBe(true);
      expect(json.uidHex).toBe(SCAN_UID);
    });

    test("valid issuer-derived CMAC includes matchedVersion in debug", async () => {
      const { pHex, cHex, replay } = buildScanTapEnv();
      const response = await makeRequest("/login", "POST", { p: pHex, c: cHex }, makeEnv(replay));
      const json = (await response.json()) as Record<string, any>;
      expect(json.debug.matchedVersion).toBe(1);
    });
  });

  describe("error paths in main login flow", () => {
    test("getBalance throwing logs warning and returns balance 0 (line 196)", async () => {
      const replay = makeReplayNamespace();
      const origGet = replay.get.bind(replay);
      let balanceCallCount = 0;
      replay.get = (id) => {
        const obj = origGet(id);
        return {
          fetch: async (request: Request) => {
            const url = new URL(request.url);
            if (url.pathname === "/balance") {
              balanceCallCount++;
              throw new Error("balance fetch failed");
            }
            return obj.fetch(request);
          },
        } as unknown as DurableObjectStub<undefined>;
      };

      const warns: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args) => warns.push(args.join(" "));

      try {
        const response = await makeRequest("/login", "POST", { p: VALID_P, c: VALID_C }, makeEnv(replay));
        expect(response.status).toBe(200);
        const json = (await response.json()) as Record<string, any>;
        expect(json.balance).toBe(0);
        const warnLog = warns.find(l => l.includes("Could not fetch balance"));
        expect(warnLog).toBeDefined();
      } finally {
        console.warn = origWarn;
      }
    });

    test("recordTapRead rejecting logs warning (line 202)", async () => {
      const replay = makeReplayNamespace();
      let idFromNameCallCount = 0;
      const origIdFromName = replay.idFromName.bind(replay);
      replay.idFromName = (name) => {
        idFromNameCallCount++;
        if (idFromNameCallCount > 7) throw new Error("idFromName failed");
        return origIdFromName(name);
      };

      const warns: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args) => warns.push(args.join(" "));

      try {
        const response = await makeRequest("/login", "POST", { p: VALID_P, c: VALID_C }, makeEnv(replay));
        expect(response.status).toBe(200);
        await new Promise(r => setTimeout(r, 100));
        const warnLog = warns.find(l => l.includes("Failed to record login tap"));
        expect(warnLog).toBeDefined();
      } finally {
        console.warn = origWarn;
      }
    });

    test("listTaps throwing logs warning and returns partial history (line 438)", async () => {
      const replay = makeReplayNamespace();
      const origGet = replay.get.bind(replay);
      replay.get = (id) => {
              const obj = origGet(id);
              return {
                fetch: async (request: Request) => {
                  const url = new URL(request.url);
                  if (url.pathname === "/list-taps") {
                    throw new Error("tap list failed");
                  }
                  return obj.fetch(request);
                },
              } as unknown as DurableObjectStub<undefined>;
            };

      const warns: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args) => warns.push(args.join(" "));

      try {
        const response = await makeRequest("/login", "POST", { p: VALID_P, c: VALID_C }, makeEnv(replay));
        expect(response.status).toBe(200);
        const json = (await response.json()) as Record<string, any>;
        expect(json.tapHistory).toEqual([]);
        const warnLog = warns.find(l => l.includes("Could not load tap history"));
        expect(warnLog).toBeDefined();
      } finally {
        console.warn = origWarn;
      }
    });

    test("listTransactions throwing logs warning (line 444)", async () => {
      const replay = makeReplayNamespace();
      const origGet = replay.get.bind(replay);
      replay.get = (id) => {
              const obj = origGet(id);
              return {
                fetch: async (request: Request) => {
                  const url = new URL(request.url);
                  if (url.pathname === "/transactions") {
                    throw new Error("tx list failed");
                  }
                  return obj.fetch(request);
                },
              } as unknown as DurableObjectStub<undefined>;
            };

      const warns: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args) => warns.push(args.join(" "));

      try {
        const response = await makeRequest("/login", "POST", { p: VALID_P, c: VALID_C }, makeEnv(replay));
        expect(response.status).toBe(200);
        const warnLog = warns.find(l => l.includes("Could not load transactions"));
        expect(warnLog).toBeDefined();
      } finally {
        console.warn = origWarn;
      }
    });
  });

  describe("UID-only login edge cases", () => {
    test("UID-only login with invalid UID (no action) returns 400 (line 243)", async () => {
      const response = await makeRequest("/login", "POST", { uid: "ZZZZ" }, makeEnv());
      expect(response.status).toBe(400);
      const json = (await response.json()) as Record<string, any>;
      expect(json.error).toMatch(/invalid uid/i);
    });

    test("getBalance throwing in UID-only path logs warning (line 273)", async () => {
      const replay = makeReplayNamespace();
      replay.__activate(ACTION_UID, 1);
      const origGet = replay.get.bind(replay);
      replay.get = (id) => {
              const obj = origGet(id);
              return {
                fetch: async (request: Request) => {
                  const url = new URL(request.url);
                  if (url.pathname === "/balance") {
                    throw new Error("balance fetch failed");
                  }
                  return obj.fetch(request);
                },
              } as unknown as DurableObjectStub<undefined>;
            };

      const warns: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args) => warns.push(args.join(" "));

      try {
        const response = await makeRequest("/login", "POST", { uid: ACTION_UID }, makeEnv(replay));
        expect(response.status).toBe(200);
        const json = (await response.json()) as Record<string, any>;
        expect(json.balance).toBe(0);
        const warnLog = warns.find(l => l.includes("Could not fetch balance"));
        expect(warnLog).toBeDefined();
      } finally {
        console.warn = origWarn;
      }
    });

    test("recordTapRead rejecting in UID-only path logs warning (line 279)", async () => {
      const replay = makeReplayNamespace();
      replay.__activate(ACTION_UID, 1);
      let idFromNameCallCount = 0;
      const origIdFromName = replay.idFromName.bind(replay);
      replay.idFromName = (name) => {
        idFromNameCallCount++;
        if (idFromNameCallCount > 6) throw new Error("idFromName failed");
        return origIdFromName(name);
      };

      const warns: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args) => warns.push(args.join(" "));

      try {
        const response = await makeRequest("/login", "POST", { uid: ACTION_UID }, makeEnv(replay));
        expect(response.status).toBe(200);
        await new Promise(r => setTimeout(r, 100));
        const warnLog = warns.find(l => l.includes("Failed to record UID-only login tap"));
        expect(warnLog).toBeDefined();
      } finally {
        console.warn = origWarn;
      }
    });

    test("listTaps throwing in UID-only path logs warning (line 438)", async () => {
      const replay = makeReplayNamespace();
      replay.__activate(ACTION_UID, 1);
      const origGet = replay.get.bind(replay);
      replay.get = (id) => {
              const obj = origGet(id);
              return {
                fetch: async (request: Request) => {
                  const url = new URL(request.url);
                  if (url.pathname === "/list-taps") {
                    throw new Error("tap list failed");
                  }
                  return obj.fetch(request);
                },
              } as unknown as DurableObjectStub<undefined>;
            };

      const warns: string[] = [];
      const origWarn = console.warn;
      console.warn = (...args) => warns.push(args.join(" "));

      try {
        const response = await makeRequest("/login", "POST", { uid: ACTION_UID }, makeEnv(replay));
        expect(response.status).toBe(200);
        const warnLog = warns.find(l => l.includes("Could not load tap history"));
        expect(warnLog).toBeDefined();
      } finally {
        console.warn = origWarn;
      }
    });
  });

  describe("top-up error paths", () => {
    test("creditCard returns ok:false returns 500 (line 400)", async () => {
      const replay = makeReplayNamespace();
      replay.__activate(ACTION_UID, 1);
      const origGet = replay.get.bind(replay);
      replay.get = (id) => {
              const obj = origGet(id);
              return {
                fetch: async (request: Request) => {
                  const url = new URL(request.url);
                  if (request.method === "POST" && url.pathname === "/credit") {
                    return Response.json({ ok: false, reason: "Credit limit exceeded" });
                  }
                  return obj.fetch(request);
                },
              } as unknown as DurableObjectStub<undefined>;
            };

      const response = await makeRequest(
        "/login",
        "POST",
        { uid: ACTION_UID, action: "top-up", amount: 100 },
        makeEnv(replay)
      );
      expect(response.status).toBe(500);
      const json = (await response.json()) as Record<string, any>;
      expect(json.error).toContain("Credit limit exceeded");
    });

    test("creditCard throwing returns 500 (lines 402-403)", async () => {
      const replay = makeReplayNamespace();
      replay.__activate(ACTION_UID, 1);
      const origGet = replay.get.bind(replay);
      replay.get = (id) => {
              const obj = origGet(id);
              return {
                fetch: async (request: Request) => {
                  const url = new URL(request.url);
                  if (request.method === "POST" && url.pathname === "/credit") {
                    throw new Error("credit DO failed");
                  }
                  return obj.fetch(request);
                },
              } as unknown as DurableObjectStub<undefined>;
            };

      const errors: string[] = [];
      const origError = console.error;
      console.error = (...args) => errors.push(args.join(" "));

      const testEnv = makeEnv(replay);
      const audit = auditPuts(testEnv);
      try {
        const response = await makeRequest(
          "/login",
          "POST",
          { uid: ACTION_UID, action: "top-up", amount: 100 },
          testEnv
        );
        expect(response.status).toBe(500);
        const json = (await response.json()) as Record<string, any>;
        expect(json.error).toContain("Top-up failed");
        const errLog = errors.find(l => l.includes("Top-up failed"));
        expect(errLog).toBeDefined();
        expect(audit).toEqual([]);
      } finally {
        console.error = origError;
      }
    });

    test("top-up on terminated card returns 403 with lifecycle refusal reason (C3c L4)", async () => {
      const replay = makeReplayNamespace();
      replay.__activate(ACTION_UID, 1);
      replay.__cardStates.get(ACTION_UID)!.state = "terminated";

      const response = await makeRequest(
        "/login",
        "POST",
        { uid: ACTION_UID, action: "top-up", amount: 100 },
        makeEnv(replay)
      );
      expect(response.status).toBe(403);
      const json = (await response.json()) as Record<string, any>;
      expect(json.reason).toContain("Card has been terminated");
    });

    test("top-up on wipe_requested card returns 403 with lifecycle refusal reason (C3c L4)", async () => {
      const replay = makeReplayNamespace();
      replay.__activate(ACTION_UID, 1);
      replay.__cardStates.get(ACTION_UID)!.state = "wipe_requested";

      const response = await makeRequest(
        "/login",
        "POST",
        { uid: ACTION_UID, action: "top-up", amount: 100 },
        makeEnv(replay)
      );
      expect(response.status).toBe(403);
      const json = (await response.json()) as Record<string, any>;
      expect(json.reason).toContain("Card is pending wipe");
    });

    test("top-up catch log preserves exact amountMsat without rounding to satoshis (C3c L4)", async () => {
      const replay = makeReplayNamespace();
      replay.__activate(ACTION_UID, 1);
      const origGet = replay.get.bind(replay);
      replay.get = (id) => {
        const obj = origGet(id);
        return {
          fetch: async (request: Request) => {
            const url = new URL(request.url);
            if (request.method === "POST" && url.pathname === "/credit") {
              throw new Error("credit DO failed");
            }
            return obj.fetch(request);
          },
        } as unknown as DurableObjectStub<undefined>;
      };

      const errors: string[] = [];
      const origError = console.error;
      console.error = (...args) => errors.push(args.join(" "));

      try {
        const response = await makeRequest(
          "/login",
          "POST",
          { uid: ACTION_UID, action: "top-up", amount: 10 },
          makeEnv(replay)
        );
        expect(response.status).toBe(500);
        const errLog = errors.find((l) => l.includes("Top-up failed"));
        expect(errLog).toBeDefined();
        const parsed = JSON.parse(errLog!) as { amountMsat?: number };
        expect(parsed.amountMsat).toBe(10);
      } finally {
        console.error = origError;
      }
    });
  });
});

describe("loginActions branch coverage", () => {
  test("normalizeSubmittedUid handles non-string input", () => {
    expect(normalizeSubmittedUid(null as any)).toBeNull();
    expect(normalizeSubmittedUid(undefined as any)).toBeNull();
    expect(normalizeSubmittedUid(123 as any)).toBeNull();
  });

  test("normalizeSubmittedUid strips colons from valid UID", () => {
    expect(normalizeSubmittedUid("04:a3:94:93:cc:86:80")).toBe("04a39493cc8680");
  });

  test("terminate returns keyVersion fallback when latest_issued_version is null", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 1);
     const state = replay.__cardStates.get(ACTION_UID)!;
    state.active_version = 2;
    state.latest_issued_version = null as any;
    const testEnv = makeEnv(replay);
    const req = new Request("https://test.local/login");
    const res = await handleTerminateAction(ACTION_UID, testEnv, req);
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, any>;
    expect(json.keyVersion).toBe(2);
  });

  test("request-wipe uses version 1 when active_version is null", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 1);
     const state = replay.__cardStates.get(ACTION_UID)!;
    state.active_version = null;
    const testEnv = makeEnv(replay);
    const req = new Request("https://test.local/login");
    const res = await handleRequestWipeAction(ACTION_UID, testEnv, req);
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, any>;
    expect(json.keyVersion).toBe(1);
  });

  test("top-up returns fallback message when creditCard fails without reason", async () => {
    const replay = makeReplayNamespace();
    replay.__activate(ACTION_UID, 1);
    const testEnv = makeEnv(replay);
    const origGet = testEnv.CARD_REPLAY.get.bind(testEnv.CARD_REPLAY);
      (testEnv.CARD_REPLAY as unknown as Record<string, unknown>).get = (id: string) => {
       const obj = origGet(id as unknown as DurableObjectId);
      const origFetch = obj.fetch.bind(obj);
      return {
        fetch: async (request: Request) => {
          const url = new URL(request.url);
          if (request.method === "POST" && url.pathname === "/credit") {
            return Response.json({ ok: false });
          }
          return origFetch(request);
        },
      };
    };
    const res = await handleTopUpAction(ACTION_UID, "500", testEnv);
    expect(res.status).toBe(500);
    const json = (await res.json()) as Record<string, any>;
    expect(json.reason).toContain("Top-up failed");
  });
});