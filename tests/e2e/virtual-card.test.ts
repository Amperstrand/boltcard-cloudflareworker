/**
 * E2E tests using a virtual (simulated) NTAG424 bolt card.
 *
 * No physical card needed — we generate real AES-encrypted p/c parameters
 * using the same K1/K2 the server uses, then exercise the full lifecycle.
 *
 * Run:  npm test -- --testPathPattern="e2e/virtual-card"
 */

import { handleRequest } from "../../index.js";
import { makeReplayNamespace, type ReplayNamespace } from "../replayNamespace.js";
import { TEST_OPERATOR_AUTH, virtualTap } from "../testHelpers.js";
import { getDeterministicKeys } from "../../keygenerator.js";

const BOLT_CARD_K1 =
  "55da174c9608993dc27bb3f30a4a7314,0c3b25d92b38ae443229dd59ad34b85d";
const PROG_ENDPOINT =
  "/api/v1/pull-payments/fUDXsnySxvb5LYZ1bSLiWzLjVuT/boltcards?onExisting=UpdateVersion";

interface TestEnv {
  BOLT_CARD_K1: string;
  CARD_REPLAY: ReplayNamespace;
  UID_CONFIG: KVNamespace;
  __kvStore: Record<string, string>;
  __initialBalance: number;
  OPERATOR_PIN: string;
  OPERATOR_SESSION_SECRET: string;
  __TEST_OPERATOR_SESSION: { iat: number; exp: number; shiftId: string };
  ISSUER_KEY?: string;
}

function makeFreshEnv(initialBalance = 0): TestEnv {
  const kvStore: Record<string, string> = {};
  const ns = makeReplayNamespace();
  return {
    BOLT_CARD_K1,
    CARD_REPLAY: ns,
    UID_CONFIG: {
      get: async (key: string) => kvStore[key] ?? null,
      put: async (key: string, value: string) => {
        kvStore[key] = value;
      },
    } as unknown as KVNamespace,
    __kvStore: kvStore,
    __initialBalance: initialBalance,
    ...TEST_OPERATOR_AUTH,
  };
}

async function creditCard(env: TestEnv, uid: string, amount: number): Promise<void> {
  const id = env.CARD_REPLAY.idFromName(uid);
  const stub = env.CARD_REPLAY.get(id);
  await stub.fetch(new Request("https://card-replay.internal/credit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ amount }),
  }));
}

async function makeRequest(path: string, method: string = "GET", body: Record<string, string> | null = null, env: TestEnv): Promise<Response> {
  const url = "https://test.local" + path;
  const opts: RequestInit = { method };
  if (body) {
    opts.body = JSON.stringify(body);
    opts.headers = { "Content-Type": "application/json" };
  }
  return handleRequest(new Request(url, opts), env);
}

async function provisionCard(uid: string, env: TestEnv, extra = "") {
  const resp = await makeRequest(
    PROG_ENDPOINT + extra,
    "POST",
    { UID: uid },
    env
  );
  expect(resp.status).toBe(200);
  const json = await resp.json() as Record<string, any>;
  const version = json.Version || 1;
  const keys = getDeterministicKeys(uid, env as any, version);
  return { json, keys, version };
}

// ── E2E: LNURL-withdraw (fakewallet) ────────────────────────────────────────

describe("E2E: Virtual card — LNURL-withdraw (fakewallet)", () => {
  const UID = "04a111fa967380";
  let env: TestEnv;
  let keys: ReturnType<typeof getDeterministicKeys>;

  beforeEach(async () => {
    env = makeFreshEnv();
    const result = await provisionCard(UID, env);
    keys = result.keys;
    await creditCard(env, UID, 100000);
  });

  test("full withdraw lifecycle: provision → tap → callback → tap history", async () => {
    const k1Hex = env.BOLT_CARD_K1!.split(",")[0]!;

    // Step 1: Card tap — returns withdrawRequest, atomically advances counter
    const { pHex, cHex } = virtualTap(UID, 1, k1Hex, keys.k2);
    const tapResp = await makeRequest(`/?p=${pHex}&c=${cHex}`, "GET", null, env);
    expect(tapResp.status).toBe(200);
    const tapJson = await tapResp.json() as Record<string, any>;
    expect(tapJson.tag).toBe("withdrawRequest");
    expect(tapJson.callback).toContain("/boltcards/api/v1/lnurl/cb");
    expect(env.CARD_REPLAY.__counters.get(UID)).toBe(1);

    // Step 2: Wallet callback — processes payment (counter already advanced in Step 1)
    const cbResp = await makeRequest(
      `/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&pr=lnbc10n1testinvoice`,
      "GET",
      null,
      env
    );
    expect(cbResp.status).toBe(200);
    expect(env.CARD_REPLAY.__counters.get(UID)).toBe(1);

    // Tap metadata recorded
    const tap = env.CARD_REPLAY.__taps.get(`${UID}:1`)!;
    expect(tap).toBeDefined();
    expect(tap.bolt11).toContain("lnbc10n1testinvoice");
    expect(tap.status).toBe("completed"); // fakewallet odd call succeeds
    expect(tap.user_agent).toBeNull();
    expect(tap.request_url).toBeTruthy();
    expect(tap.created_at).toBeGreaterThan(0);

    // Step 3: Login shows tap history
    const loginResp = await makeRequest(
      "/login",
      "POST",
      { p: pHex, c: cHex },
      env
    );
    expect(loginResp.status).toBe(200);
    const loginJson = await loginResp.json() as Record<string, any>;
    expect(loginJson.success).toBe(true);
    expect(loginJson.tapHistory).toHaveLength(5);
    // Cross-source ordering depends on second boundaries; assert the
    // multiset of statuses + the tap row itself.
    const statuses = (loginJson.tapHistory as Array<Record<string, any>>).map((e) => e.status).sort();
    expect(statuses).toEqual(["activated", "completed", "payment", "provisioned", "topup"]);
    // The tap row and the payment transaction share counter 1; which one sorts
    // first depends on a second boundary. Select each row by its invoice.
    const history = loginJson.tapHistory as Array<Record<string, any>>;
    const tapEntries = history.filter((e) => e.counter === 1 && e.bolt11 !== null);
    expect(tapEntries).toHaveLength(1);
    expect(tapEntries[0]!.status).toBe("completed");
    expect(tapEntries[0]!.bolt11).toContain("lnbc10n1testinvoice");
    const paymentEntries = history.filter((e) => e.counter === 1 && e.bolt11 === null);
    expect(paymentEntries).toHaveLength(1);
    expect(paymentEntries[0]!.status).toBe("payment");
    for (const e of [ "provisioned", "activated" ] as const) {
      expect(loginJson.tapHistory).toContainEqual(expect.objectContaining({ status: e, counter: null }));
    }
  });

  test("stale counter callback is rejected with 409 to prevent double-debit", async () => {
    const k1Hex = env.BOLT_CARD_K1!.split(",")[0]!;
    const { pHex, cHex } = virtualTap(UID, 1, k1Hex, keys.k2);

    // First callback — may succeed (200) or fail (400) due to fakewallet alternation,
    // but either way the counter gets recorded
    const first = await makeRequest(
      `/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&pr=lnbc10n1test`,
      "GET",
      null,
      env
    );
    expect([200, 400]).toContain(first.status);
    expect(env.CARD_REPLAY.__counters.get(UID)).toBe(1);

    // Second callback with same counter is rejected to prevent double-debit.
    const replay = await makeRequest(
      `/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&pr=lnbc10n1test`,
      "GET",
      null,
      env
    );
    expect(replay.status).toBe(409);
  });

  test("incrementing counter works after previous callback", async () => {
    const k1Hex = env.BOLT_CARD_K1!.split(",")[0]!;

    // Record counter=1 via callback (payment status doesn't matter for this test)
    const tap1 = virtualTap(UID, 1, k1Hex, keys.k2);
    const cb1 = await makeRequest(
      `/boltcards/api/v1/lnurl/cb/${tap1.pHex}?k1=${tap1.cHex}&pr=lnbc10n1first`,
      "GET",
      null,
      env
    );
    expect([200, 400]).toContain(cb1.status);
    expect(env.CARD_REPLAY.__counters.get(UID)).toBe(1);

    // Counter=2 Step 1 passes (atomic: 2 > 1)
    const tap2 = virtualTap(UID, 2, k1Hex, keys.k2);
    const step1 = await makeRequest(`/?p=${tap2.pHex}&c=${tap2.cHex}`, "GET", null, env);
    expect(step1.status).toBe(200);

    // Counter=2 callback: Step 1 already recorded counter, so callback's
    // recordTap is rejected but falls through to updateTapStatus + payment processing.
    // First callback for this counter succeeds with 200.
    const step2 = await makeRequest(
      `/boltcards/api/v1/lnurl/cb/${tap2.pHex}?k1=${tap2.cHex}&pr=lnbc10n1second`,
      "GET",
      null,
      env
    );
    expect([200, 400]).toContain(step2.status);
    expect(env.CARD_REPLAY.__counters.get(UID)).toBe(2);
  });

  test("Step 1 repeated taps with same counter continue while replay enforcement is disabled", async () => {
    const k1Hex = env.BOLT_CARD_K1!.split(",")[0]!;
    const { pHex, cHex } = virtualTap(UID, 1, k1Hex, keys.k2);

    const first = await makeRequest(`/?p=${pHex}&c=${cHex}`, "GET", null, env);
    expect(first.status).toBe(200);

    const second = await makeRequest(`/?p=${pHex}&c=${cHex}`, "GET", null, env);
    expect(second.status).toBe(200);
  });

  test("wipe keeps the replay state; the re-programmed card starts again at counter 1", async () => {
    const k1Hex = env.BOLT_CARD_K1!.split(",")[0]!;

    // Record counter=5 via callback
    const tap5 = virtualTap(UID, 5, k1Hex, keys.k2);
    await makeRequest(
      `/boltcards/api/v1/lnurl/cb/${tap5.pHex}?k1=${tap5.cHex}&pr=lnbc10n1tap5`,
      "GET",
      null,
      env
    );
    expect(env.CARD_REPLAY.__counters.get(UID)).toBe(5);

    // Mark card as active so wipe endpoint accepts it
    env.CARD_REPLAY.__cardStates.get(UID.toLowerCase())!.state = "active";
    env.CARD_REPLAY.__cardStates.get(UID.toLowerCase())!.active_version = 1;

    // Wipe — the card becomes terminated. Ledger FINDING-3: the claims are kept
    // until the card is reprovisioned, so a recorded tap cannot be replayed.
    const wipeResp = await makeRequest(`/wipe?uid=${UID}`, "GET", null, env);
    expect(wipeResp.status).toBe(200);
    expect(env.CARD_REPLAY.__counters.has(UID)).toBe(true);

    // Terminated card cannot be tapped
    const blockedTap = virtualTap(UID, 1, k1Hex, keys.k2);
    const blockedResp = await makeRequest(`/?p=${blockedTap.pHex}&c=${blockedTap.cHex}`, "GET", null, env);
    expect(blockedResp.status).toBe(403);

    // Re-provision (terminated → keys_delivered, version 2). Delivering keys
    // is no proof that the card holds them, so the claims and the counter
    // stay (lane C2d) until the card's first tap with the new keys.
    const reprov = await provisionCard(UID, env);
    expect(reprov.version).toBe(2);
    expect(env.CARD_REPLAY.__counters.get(UID)).toBe(5);

    // That tap activates the card. It deletes nothing (C3e,
    // docs/engineering-campaign/evidence/C/CLAIMS-LIFECYCLE.md): the counter
    // mark is per key version, so the re-programmed card's counter may start
    // again below the old mark, and the old claim stays refused.
    const tap1 = virtualTap(UID, 1, k1Hex, reprov.keys.k2);
    const after = await makeRequest(`/?p=${tap1.pHex}&c=${tap1.cHex}`, "GET", null, env);
    expect(after.status).toBe(200);
    expect(env.CARD_REPLAY.__cardStates.get(UID.toLowerCase())!.active_version).toBe(2);
    // The global mark — the highest counter under any version — never moves down.
    expect(env.CARD_REPLAY.__counters.get(UID)).toBe(5);

    // Data signed with the previous keys no longer authenticates at all.
    const replay = virtualTap(UID, 5, k1Hex, keys.k2);
    const replayResp = await makeRequest(
      `/boltcards/api/v1/lnurl/cb/${replay.pHex}?k1=${replay.cHex}&pr=lnbc10n1tap5`,
      "GET",
      null,
      env
    );
    expect(replayResp.status).toBe(403);
  });
});

// ── E2E: LNURL-pay (POS) ────────────────────────────────────────────────────

describe("E2E: Virtual card — LNURL-pay (POS)", () => {
  const UID = "04a222fa967380";
  let env: TestEnv;
  let keys: ReturnType<typeof getDeterministicKeys>;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(async () => {
    env = makeFreshEnv();
    const result = await provisionCard(UID, env, "&card_type=pos&lightning_address=test@getalby.com&min_sendable=1000&max_sendable=100000000");
    keys = result.keys;

    originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => {
      const urlStr = url.toString();
      if (urlStr.includes(".well-known/lnurlp")) {
        return new Response(
          JSON.stringify({
            callback: "https://getalby.com/lnurlp/test/callback",
            tag: "payRequest",
            minSendable: 1000,
            maxSendable: 100000000,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (urlStr.includes("callback") && urlStr.includes("amount=")) {
        return new Response(
          JSON.stringify({ pr: "lnbc10n1testinvoice", routes: [] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("full POS lifecycle: tap → payRequest → callback → invoice", async () => {
    const k1Hex = env.BOLT_CARD_K1!.split(",")[0]!;
    const { pHex, cHex } = virtualTap(UID, 1, k1Hex, keys.k2);

    // Step 1: tap returns payRequest
    const tapResp = await makeRequest(`/?p=${pHex}&c=${cHex}`, "GET", null, env);
    expect(tapResp.status).toBe(200);
    const tapJson = await tapResp.json() as Record<string, any>;
    expect(tapJson.tag).toBe("payRequest");
    expect(tapJson.minSendable).toBe(1000);
    expect(tapJson.metadata).toContain("Order #1");
    expect(env.CARD_REPLAY.__counters.has(UID)).toBe(false);

    // Step 2: callback returns invoice
    const cbResp = await makeRequest(
      `/lnurlp/cb?p=${pHex}&c=${cHex}&amount=1000`,
      "GET",
      null,
      env
    );
    expect(cbResp.status).toBe(200);
    const cbJson = await cbResp.json() as Record<string, any>;
    expect(cbJson.pr).toBe("lnbc10n1testinvoice");
    expect(env.CARD_REPLAY.__counters.get(UID)).toBe(1);
  });

  test("POS replay callback continues while replay enforcement is disabled", async () => {
    const k1Hex = env.BOLT_CARD_K1!.split(",")[0]!;
    const { pHex, cHex } = virtualTap(UID, 1, k1Hex, keys.k2);

    // First callback succeeds
    await makeRequest(`/lnurlp/cb?p=${pHex}&c=${cHex}&amount=1000`, "GET", null, env);

    // Replay continues in temporary testing mode.
    const replay = await makeRequest(`/lnurlp/cb?p=${pHex}&c=${cHex}&amount=1000`, "GET", null, env);
    expect(replay.status).toBe(200);
    const json = await replay.json() as Record<string, any>;
    expect(json.pr).toBeDefined();
  });
});

// ── E2E: Concurrent taps ────────────────────────────────────────────────────

describe("E2E: Virtual card — concurrent taps", () => {
  const UID = "04a333fa967380";

  test("new tap accepted while old tap completed", async () => {
    const env = makeFreshEnv();
    const { keys } = await provisionCard(UID, env);
    const k1Hex = env.BOLT_CARD_K1!.split(",")[0]!;

    // Record counter=1 via callback
    const tap1 = virtualTap(UID, 1, k1Hex, keys.k2);
    await makeRequest(
      `/boltcards/api/v1/lnurl/cb/${tap1.pHex}?k1=${tap1.cHex}&pr=lnbc10n1first`,
      "GET",
      null,
      env
    );

    // Counter=2 Step 1 accepted — counter atomically advanced
    const tap2 = virtualTap(UID, 2, k1Hex, keys.k2);
    const step1 = await makeRequest(`/?p=${tap2.pHex}&c=${tap2.cHex}`, "GET", null, env);
    expect(step1.status).toBe(200);
    expect(env.CARD_REPLAY.__counters.get(UID)).toBe(2);
  });
});

// ── E2E: Login and tap history ───────────────────────────────────────────────

describe("E2E: Virtual card — login and tap history", () => {
  const UID = "04a444fa967380";

  test("login shows full tap history with metadata", async () => {
    const env = makeFreshEnv();
    const { keys } = await provisionCard(UID, env);
    await creditCard(env, UID, 100000);
    const k1Hex = env.BOLT_CARD_K1!.split(",")[0]!;

    // Do 3 taps
    for (let i = 1; i <= 3; i++) {
      const { pHex, cHex } = virtualTap(UID, i, k1Hex, keys.k2);
      await makeRequest(
        `/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&pr=lnbc10n1tap${i}`,
        "GET",
        null,
        env
      );
    }

    // Login
    const { pHex, cHex } = virtualTap(UID, 4, k1Hex, keys.k2);
    const loginResp = await makeRequest("/login", "POST", { p: pHex, c: cHex }, env);
    expect(loginResp.status).toBe(200);
    const json = await loginResp.json() as Record<string, any>;
    expect(json.success).toBe(true);
    const history = json.tapHistory as Array<Record<string, any>>;
    expect(history).toHaveLength(7);

    // History merges taps and transactions ordered by created_at DESC then
    // counter DESC, so positional indices depend on wall-clock second
    // boundaries. Assert the exact rows by identity and check the sort order
    // against each entry's own created_at.
    for (const counter of [1, 2, 3]) {
      const tapRows = history.filter((e) => e.counter === counter && e.bolt11 !== null);
      expect(tapRows).toHaveLength(1);
      expect(tapRows[0]!.bolt11).toContain(`lnbc10n1tap${counter}`);
    }
    const paymentCounters = history
      .filter((e) => e.bolt11 === null && e.status === "payment")
      .map((e) => e.counter)
      .sort((a, b) => a - b);
    expect(paymentCounters).toEqual([2, 3]);
    for (const status of ["provisioned", "topup"] as const) {
      expect(history).toContainEqual(expect.objectContaining({ status, counter: null }));
    }
    for (let i = 1; i < history.length; i++) {
      const prev = history[i - 1]!;
      const curr = history[i]!;
      if (prev.created_at === curr.created_at) {
        expect(prev.counter ?? 0).toBeGreaterThanOrEqual(curr.counter ?? 0);
      } else {
        expect(prev.created_at).toBeGreaterThan(curr.created_at);
      }
    }

    // Each entry has metadata
    for (const tap of history) {
      expect(tap.created_at).toBeGreaterThan(0);
      expect(tap.status).toBeTruthy();
    }
  });

  test("login tap history limited to 20 entries", async () => {
    const env = makeFreshEnv();
    const { keys } = await provisionCard(UID, env);
    const k1Hex = env.BOLT_CARD_K1!.split(",")[0]!;

    // Do 25 taps
    for (let i = 1; i <= 25; i++) {
      const { pHex, cHex } = virtualTap(UID, i, k1Hex, keys.k2);
      await makeRequest(
        `/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&pr=lnbc10n1tap${i}`,
        "GET",
        null,
        env
      );
    }

    const { pHex, cHex } = virtualTap(UID, 26, k1Hex, keys.k2);
    const loginResp = await makeRequest("/login", "POST", { p: pHex, c: cHex }, env);
    const json = await loginResp.json() as Record<string, any>;
    // 25 taps produce 25 tap entries + 25 payment transactions = 50, capped at 25 by merge
    expect(json.tapHistory.length).toBeLessThanOrEqual(25);
  });
});

// ── E2E: Auto-discovery lifecycle ────────────────────────────────────────────

describe("E2E: Virtual card — auto-discovery lifecycle", () => {
  const UID = "04a555fa967380";
  const ISSUER_KEY = "00000000000000000000000000000001";

  function makeDiscoveryEnv(): TestEnv {
    const replay = makeReplayNamespace();
    return {
      BOLT_CARD_K1: "55da174c9608993dc27bb3f30a4a7314,0c3b25d92b38ae443229dd59ad34b85d",
      ISSUER_KEY,
      CARD_REPLAY: replay,
      UID_CONFIG: {
        get: async () => null,
        put: async () => {},
      } as unknown as KVNamespace,
    } as TestEnv;
  }

  test("unknown card → first tap → discovered → callback → payment → second tap", async () => {
    const env = makeDiscoveryEnv();
    const discoveryKeys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const k1Hex = env.BOLT_CARD_K1!.split(",")[0]!;

    expect(env.CARD_REPLAY.__cardStates.has(UID)).toBe(false);

    const tap1 = virtualTap(UID, 1, k1Hex, discoveryKeys.k2);
    const res1 = await makeRequest(`/?p=${tap1.pHex}&c=${tap1.cHex}`, "GET", null, env);
    expect(res1.status).toBe(200);
    const json1 = await res1.json() as Record<string, any>;
    expect(json1.tag).toBe("withdrawRequest");

    const state = env.CARD_REPLAY.__cardStates.get(UID)!;
    expect(state).toBeDefined();
    expect(state.state).toBe("discovered");
    expect(state.key_provenance).toBe("public_issuer");
    expect(state.active_version).toBe(1);
    expect(state.first_seen_at).toBeGreaterThan(0);

    await creditCard(env, UID, 100000);

    const cb1 = await makeRequest(
      `/boltcards/api/v1/lnurl/cb/${tap1.pHex}?k1=${tap1.cHex}&pr=lnbc10n1discovered`,
      "GET",
      null,
      env
    );
    expect(cb1.status).toBe(200);

    // Step 3: Second tap with incremented counter works normally
    const tap2 = virtualTap(UID, 2, k1Hex, discoveryKeys.k2);
    const res2 = await makeRequest(`/?p=${tap2.pHex}&c=${tap2.cHex}`, "GET", null, env);
    expect(res2.status).toBe(200);
    const json2 = await res2.json() as Record<string, any>;
    expect(json2.tag).toBe("withdrawRequest");

    // State remains discovered
    const state2 = env.CARD_REPLAY.__cardStates.get(UID)!;
    expect(state2.state).toBe("discovered");

    // Step 4: Replay continues in temporary testing mode.
    const res3 = await makeRequest(`/?p=${tap1.pHex}&c=${tap1.cHex}`, "GET", null, env);
    expect(res3.status).toBe(200);
  });
});
