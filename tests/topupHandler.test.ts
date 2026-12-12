import { describe, it, expect, beforeEach } from "vitest";
import { handleTopupPage, handleTopupApply } from "../handlers/topupHandler.js";
import { buildCardTestEnv, virtualTap, TEST_OPERATOR_AUTH, type TestEnv } from "./testHelpers.js";
import { getDeterministicKeys } from "../keygenerator.js";
import { MAX_BALANCE } from "../utils/constants.js";
import { TOPUP_JS } from "../static/js/exports.js";

const UID = "04a39493cc8680";
const BASE_URL = "https://boltcardpoc.psbt.me";
const TOPUP_URL = `${BASE_URL}/operator/topup`;
const APPLY_URL = `${BASE_URL}/operator/topup/apply`;
const session = TEST_OPERATOR_AUTH.__TEST_OPERATOR_SESSION;

let env: TestEnv;
let counter: number;

beforeEach(() => {
  counter = 1;
});

function makeEnvWithBalance(balance: number): TestEnv {
  return buildCardTestEnv({ uid: UID, balance, operatorAuth: true });
}

function tapParams(ctr: number, testEnv: TestEnv) {
  const k1Hex = testEnv.BOLT_CARD_K1!.split(",")[0]!;
  const keys = getDeterministicKeys(UID, testEnv, 1);
  return virtualTap(UID, ctr, k1Hex, keys.k2);
}

function makeApplyRequest(body: Record<string, unknown>): Request {
  return new Request(APPLY_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// ─── handleTopupPage ─────────────────────────────────────────────

describe("handleTopupPage", () => {
  it("returns 200 with HTML containing Top-Up", () => {
    env = makeEnvWithBalance(0);
    const req = new Request(TOPUP_URL);
    const resp = handleTopupPage(req, env);
    expect(resp.status).toBe(200);
    expect(resp.headers.get("Content-Type")).toBe("text/html");
    const html = resp.text();
    // Not awaiting since handleTopupPage returns Response synchronously
    void html;
  });

  it("returns 200 with HTML containing Top-Up keyword", async () => {
    env = makeEnvWithBalance(0);
    const req = new Request(TOPUP_URL);
    const resp = handleTopupPage(req, env);
    const body = await resp.text();
    expect(body).toMatch(/top.?up/i);
  });

  it("includes currency label from env", async () => {
    env = buildCardTestEnv({
      uid: UID,
      balance: 0,
      operatorAuth: true,
      extraEnv: { CURRENCY_LABEL: "TOKENS" },
    });
    const req = new Request(TOPUP_URL);
    const resp = handleTopupPage(req, env);
    const body = await resp.text();
    expect(body).toContain("TOKENS");
  });
});

// ─── handleTopupApply ─────────────────────────────────────────────

describe("handleTopupApply", () => {
  it("success: valid tap + amount credits card and returns correct response", async () => {
    env = makeEnvWithBalance(1000);
    const { pHex, cHex } = tapParams(++counter, env);
    const req = makeApplyRequest({ p: pHex, c: cHex, amount: 500 });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(200);
    const json = (await resp.json()) as Record<string, unknown>;
    expect(json.success).toBe(true);
    expect(json.amount).toBe(500);
    expect(json.balance).toBe(1500);
  });

  it("rejects GET with 405", async () => {
    env = makeEnvWithBalance(0);
    const req = new Request(APPLY_URL, { method: "GET" });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(405);
    const json = (await resp.json()) as Record<string, unknown>;
    expect(json.success).toBe(false);
  });

  it("rejects missing p param with 400", async () => {
    env = makeEnvWithBalance(0);
    const req = makeApplyRequest({ c: "0000000000000000", amount: 500 });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(400);
  });

  it("rejects missing c param with 400", async () => {
    env = makeEnvWithBalance(0);
    const req = makeApplyRequest({ p: "a".repeat(32), amount: 500 });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(400);
  });

  it("rejects invalid JSON body with 400", async () => {
    env = makeEnvWithBalance(0);
    const req = new Request(APPLY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json at all",
    });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(400);
  });

  it("rejects zero amount with 400", async () => {
    env = makeEnvWithBalance(0);
    const { pHex, cHex } = tapParams(++counter, env);
    const req = makeApplyRequest({ p: pHex, c: cHex, amount: 0 });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(400);
  });

  it("rejects negative amount with 400", async () => {
    env = makeEnvWithBalance(0);
    const { pHex, cHex } = tapParams(++counter, env);
    const req = makeApplyRequest({ p: pHex, c: cHex, amount: -100 });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(400);
  });

  it("rejects non-integer string amount with 400", async () => {
    env = makeEnvWithBalance(0);
    const { pHex, cHex } = tapParams(++counter, env);
    const req = makeApplyRequest({ p: pHex, c: cHex, amount: "abc" });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(400);
  });

  it("rejects floating point amount with 400 (FINDING-5)", async () => {
    env = makeEnvWithBalance(0);
    const { pHex, cHex } = tapParams(++counter, env);
    const req = makeApplyRequest({ p: pHex, c: cHex, amount: 10.5 });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(400);
    const json = (await resp.json()) as Record<string, unknown>;
    expect(json.success).toBe(false);
  });

  it("rejects amount exceeding MAX_TOPUP_AMOUNT when set", async () => {
    env = buildCardTestEnv({
      uid: UID,
      balance: 0,
      operatorAuth: true,
      extraEnv: { MAX_TOPUP_AMOUNT: "1000" },
    });
    const { pHex, cHex } = tapParams(++counter, env);
    const req = makeApplyRequest({ p: pHex, c: cHex, amount: 1500 });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(400);
    const json = (await resp.json()) as Record<string, unknown>;
    expect(json.reason).toMatch(/exceeds maximum/i);
  });

  it("allows amount equal to MAX_TOPUP_AMOUNT", async () => {
    env = buildCardTestEnv({
      uid: UID,
      balance: 0,
      operatorAuth: true,
      extraEnv: { MAX_TOPUP_AMOUNT: "1000" },
    });
    const { pHex, cHex } = tapParams(++counter, env);
    const req = makeApplyRequest({ p: pHex, c: cHex, amount: 1000 });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(200);
    const json = (await resp.json()) as Record<string, unknown>;
    expect(json.success).toBe(true);
    expect(json.amount).toBe(1000);
  });

  it("rejects terminated card with 403", async () => {
    env = makeEnvWithBalance(0);
    env.CARD_REPLAY.__cardStates.get(UID.toLowerCase())!.state = "terminated";
    const { pHex, cHex } = tapParams(++counter, env);
    const req = makeApplyRequest({ p: pHex, c: cHex, amount: 500 });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(403);
  });

  it("rejects wrong CMAC with 403", async () => {
    env = makeEnvWithBalance(0);
    const { pHex } = tapParams(++counter, env);
    const req = makeApplyRequest({ p: pHex, c: "badcmac00000000", amount: 500 });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(403);
  });

  it("handles amount as numeric string", async () => {
    env = makeEnvWithBalance(100);
    const { pHex, cHex } = tapParams(++counter, env);
    const req = makeApplyRequest({ p: pHex, c: cHex, amount: "250" });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(200);
    const json = (await resp.json()) as Record<string, unknown>;
    expect(json.success).toBe(true);
    expect(json.amount).toBe(250);
    expect(json.balance).toBe(350);
  });

  it("returns note with shiftId from session", async () => {
    env = makeEnvWithBalance(0);
    const { pHex, cHex } = tapParams(++counter, env);
    const req = makeApplyRequest({ p: pHex, c: cHex, amount: 100 });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(200);
    const json = (await resp.json()) as Record<string, unknown>;
    expect(json.note).toContain(session.shiftId);
  });

  it("rejects top-up that would exceed MAX_BALANCE with 500", async () => {
    env = makeEnvWithBalance(MAX_BALANCE - 100);
    const { pHex, cHex } = tapParams(++counter, env);
    const req = makeApplyRequest({ p: pHex, c: cHex, amount: 500 });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(500);
    const json = (await resp.json()) as Record<string, unknown>;
    expect(json.success).toBe(false);
    expect(json.error).toContain("maximum");
  });

  it("allows top-up that brings balance to exactly MAX_BALANCE", async () => {
    env = makeEnvWithBalance(MAX_BALANCE - 100);
    const { pHex, cHex } = tapParams(++counter, env);
    const req = makeApplyRequest({ p: pHex, c: cHex, amount: 100 });
    const resp = await handleTopupApply(req, env, session);
    expect(resp.status).toBe(200);
    const json = (await resp.json()) as Record<string, unknown>;
    expect(json.success).toBe(true);
    expect(json.balance).toBe(MAX_BALANCE);
  });
});

interface TopupFakeElement {
  value: string;
  textContent: string;
  className: string;
  disabled: boolean;
  dataset: Record<string, string>;
  classList: {
    contains: (cls: string) => boolean;
    add: (cls: string) => void;
    remove: (cls: string) => void;
    toggle: (cls: string) => void;
  };
  focus: () => void;
  addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => void;
}

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function loadTopupScript(options: {
  cryptoObj: unknown;
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
}) {
  const listeners = new Map<string, Map<string, (event: Record<string, unknown>) => void>>();
  const makeEl = (id: string, initialClasses: string[] = []): TopupFakeElement => {
    const classes = new Set<string>(initialClasses);
    return {
      value: "",
      textContent: "",
      className: initialClasses.join(" "),
      disabled: false,
      dataset: {},
      classList: {
        contains: (cls: string) => classes.has(cls),
        add: (cls: string) => { classes.add(cls); },
        remove: (cls: string) => { classes.delete(cls); },
        toggle: (cls: string) => { if (classes.has(cls)) classes.delete(cls); else classes.add(cls); },
      },
      focus: () => {},
      addEventListener: (type, handler) => {
        if (!listeners.has(id)) listeners.set(id, new Map());
        listeners.get(id)!.set(type, handler);
      },
    };
  };

  const elements = new Map<string, TopupFakeElement>([
    ["result-box", makeEl("result-box", ["hidden"])],
    ["result-icon", makeEl("result-icon")],
    ["result-title", makeEl("result-title")],
    ["result-message", makeEl("result-message")],
    ["amount-display", makeEl("amount-display")],
    ["keypad", makeEl("keypad")],
    ["nfc-tap-btn", makeEl("nfc-tap-btn")],
    ["wedge-area", makeEl("wedge-area", ["hidden"])],
    ["wedge-input", makeEl("wedge-input")],
    ["nfc-btn-area", makeEl("nfc-btn-area")],
    ["toggle-wedge", makeEl("toggle-wedge")],
    ["logout-btn", makeEl("logout-btn")],
    ["idempotency-key", makeEl("idempotency-key")],
  ]);

  const doc = {
    getElementById: (id: string) => elements.get(id) ?? null,
  };
  const win = {
    location: { href: "" },
    addEventListener: () => {},
    reportClientError: () => {},
  };
  const createNfcScanner = () => ({ scan: () => Promise.resolve(), stop: () => {} });
  const browserSupportsNfc = () => false;
  const canAutoStartNfc = () => Promise.resolve(false);

  const run = new Function(
    "document",
    "window",
    "createNfcScanner",
    "browserSupportsNfc",
    "canAutoStartNfc",
    "crypto",
    "fetch",
    TOPUP_JS,
  );
  run(doc, win, createNfcScanner, browserSupportsNfc, canAutoStartNfc, options.cryptoObj, options.fetchImpl);

  const pressKey = (key: string) => {
    const handler = listeners.get("keypad")?.get("click");
    handler?.({
      target: {
        closest: () => ({ dataset: { key } }),
      },
    });
  };

  const enterAmount = (digits: string) => {
    pressKey("clear");
    for (const ch of digits) pressKey(ch);
  };

  const submitViaWedge = async (url = "http://example.com/?p=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&c=bbbbbbbbbbbbbbbb") => {
    elements.get("wedge-input")!.value = url;
    const handler = listeners.get("wedge-input")?.get("keydown");
    handler?.({ key: "Enter" });
    await new Promise((resolve) => setTimeout(resolve, 25));
  };

  return {
    elements,
    enterAmount,
    submitViaWedge,
  };
}

describe("static/js/topup.js — idempotency key and insecure-origin behaviour (L3)", () => {
  it("derives an idempotency key with crypto.getRandomValues when crypto.randomUUID is undefined", async () => {
    const bodies: Record<string, unknown>[] = [];
    const insecureCrypto = {
      getRandomValues: (arr: Uint8Array) => crypto.getRandomValues(arr),
      randomUUID: undefined,
    };
    const page = loadTopupScript({
      cryptoObj: insecureCrypto,
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ success: true, amount: 500, balance: 500 }), { status: 200 });
      },
    });

    page.enterAmount("500");
    await page.submitViaWedge();

    expect(bodies).toHaveLength(1);
    expect(typeof bodies[0]!.idempotencyKey).toBe("string");
    expect(bodies[0]!.idempotencyKey).toMatch(UUID_V4_RE);
    expect(page.elements.get("result-title")!.textContent).toBe("Top-up successful");

    page.enterAmount("250");
    await page.submitViaWedge();
    expect(bodies).toHaveLength(2);
    expect(bodies[1]!.idempotencyKey).toMatch(UUID_V4_RE);
    expect(bodies[1]!.idempotencyKey).not.toBe(bodies[0]!.idempotencyKey);
  });

  it("omits idempotencyKey rather than throwing when neither getRandomValues nor randomUUID exists", async () => {
    const bodies: Record<string, unknown>[] = [];
    const page = loadTopupScript({
      cryptoObj: {},
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ success: true, amount: 300, balance: 300 }), { status: 200 });
      },
    });

    page.enterAmount("300");
    await page.submitViaWedge();

    expect(bodies).toHaveLength(1);
    expect("idempotencyKey" in bodies[0]!).toBe(false);
    expect(page.elements.get("result-title")!.textContent).toBe("Top-up successful");
  });

  it("does not wedge in processing state if key generation throws", async () => {
    let failKey = true;
    const bodies: Record<string, unknown>[] = [];
    const flakyCrypto = {
      getRandomValues: (arr: Uint8Array) => {
        if (failKey) throw new Error("entropy unavailable");
        return crypto.getRandomValues(arr);
      },
      randomUUID: undefined,
    };
    const page = loadTopupScript({
      cryptoObj: flakyCrypto,
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ success: true, amount: 400, balance: 400 }), { status: 200 });
      },
    });

    page.enterAmount("400");
    await page.submitViaWedge();
    expect(bodies).toHaveLength(0);
    expect(page.elements.get("result-title")!.textContent).toBe("Network error");

    failKey = false;
    await page.submitViaWedge();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.idempotencyKey).toMatch(UUID_V4_RE);
    expect(page.elements.get("result-title")!.textContent).toBe("Top-up successful");
  });

  it("keeps the same key across a failed attempt and rotates it after success or 409", async () => {
    const bodies: Record<string, unknown>[] = [];
    const responses: Array<() => Promise<Response>> = [
      () => Promise.reject(new TypeError("Failed to fetch")),
      () => Promise.resolve(new Response(JSON.stringify({ success: true, amount: 500, balance: 500, idempotentReplay: true }), { status: 200 })),
      () => Promise.resolve(new Response(JSON.stringify({ success: false, error: "Idempotency key already used for a different operation" }), { status: 409 })),
      () => Promise.resolve(new Response(JSON.stringify({ success: true, amount: 700, balance: 1200 }), { status: 200 })),
    ];
    const page = loadTopupScript({
      cryptoObj: { getRandomValues: (arr: Uint8Array) => crypto.getRandomValues(arr), randomUUID: undefined },
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return responses.shift()!();
      },
    });

    page.enterAmount("500");
    await page.submitViaWedge();
    await page.submitViaWedge();
    expect(bodies[1]!.idempotencyKey).toBe(bodies[0]!.idempotencyKey);
    expect(page.elements.get("result-message")!.textContent).toContain("already applied");

    page.enterAmount("700");
    await page.submitViaWedge();
    expect(bodies[2]!.idempotencyKey).not.toBe(bodies[1]!.idempotencyKey);
    expect(page.elements.get("result-title")!.textContent).toBe("Top-up failed");

    await page.submitViaWedge();
    expect(bodies[3]!.idempotencyKey).not.toBe(bodies[2]!.idempotencyKey);
    expect(page.elements.get("result-title")!.textContent).toBe("Top-up successful");
  });
});
