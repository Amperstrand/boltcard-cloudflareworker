import { handleRequest } from "../index.js";
import { handlePosCharge } from "../handlers/posChargeHandler.js";
import { makeReplayNamespace } from "./replayNamespace.js";
import { getDeterministicKeys } from "../keygenerator.js";
import { buildCardTestEnv, virtualTap, TEST_OPERATOR_AUTH } from "./testHelpers.js";
import type { Env } from "../types/core.js";
import { POS_JS } from "../static/js/exports.js";

const BOLT_CARD_K1 = "55da174c9608993dc27bb3f30a4a7314,0c3b25d92b38ae443229dd59ad34b85d";
const TEST_UID = "04996c6a926980";
const K1_HEX = BOLT_CARD_K1.split(",")[0]!;

function makeEnv(replayInitial: Record<string, number> = {}, balance: number = 0): Env & { __kvStore?: Record<string, string> } {
  return buildCardTestEnv({ uid: TEST_UID, replayInitial, balance, operatorAuth: true, extraEnv: { BOLT_CARD_K1 } });
}

async function makeRequest(path: string, method: string = "GET", body: Record<string, unknown> | null = null, requestEnv: Env): Promise<Response> {
  const url = "https://test.local" + path;
  const options: RequestInit = { method };
  if (body) {
    options.body = JSON.stringify(body);
    options.headers = { "Content-Type": "application/json" };
  }
  return handleRequest(new Request(url, options), requestEnv);
}

describe("POS Page", () => {
  function makeEnv(): Env {
    return buildCardTestEnv({ operatorAuth: true, extraEnv: { BOLT_CARD_K1 } });
  }

  test("GET /operator/pos returns HTML with 200 status", async () => {
    const env = makeEnv();
    const response = await handleRequest(new Request("https://test.local/operator/pos"), env);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html");
  });

  test("GET /operator/pos response contains POS title and NFC script", async () => {
    const env = makeEnv();
    const response = await handleRequest(new Request("https://test.local/operator/pos"), env);
    const html = await response.text();
    expect(html).toContain("POS");
    expect(html).toContain('/static/js/nfc.js');
    expect(html).toContain('/static/js/pos.js');
    expect(html).toContain("CHARGE");
    expect(html).toContain("NEW SALE");
    expect(html).toContain("keypad-btn");
    expect(html).toContain("MENU");
    expect(html).toContain("amount");
  });
});

describe("POS Amount Parameter Support", () => {
  let keys: ReturnType<typeof getDeterministicKeys>;

  beforeAll(() => {
    keys = getDeterministicKeys(TEST_UID, { BOLT_CARD_K1 } as any);
  });

  test("callback handler accepts amount query parameter alongside pr", async () => {
    const env = makeEnv({}, 100000);
    env.UID_CONFIG = {
      get: async (uid: string) => {
        if (uid === TEST_UID) {
          return JSON.stringify({
            payment_method: "fakewallet",
            K2: keys.k2,
          });
        }
        return null;
      },
      put: async () => {},
    } as any;

    const { pHex, cHex } = virtualTap(TEST_UID, 1, K1_HEX, keys.k2);

    const response = await makeRequest(
      `/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&pr=lnbc10n1testinvoice&amount=5000`,
      "GET",
      null,
      env
    );

    expect(response.status).toBe(200);
    const json = await response.json() as any;
    expect(json.status).toBe("OK");

    const id = env.CARD_REPLAY.idFromName(TEST_UID);
    const stub = env.CARD_REPLAY.get(id);
    const listResp = await stub.fetch(new Request("https://internal/list-taps"));
    const listJson = await listResp.json() as any;

    expect(listJson.taps).toHaveLength(2);
    expect(listJson.taps[0].amount_msat).toBe(5000);
    expect(listJson.taps[1]).toEqual(expect.objectContaining({ status: "activated", counter: null }));
  });

  test("callback handler works when only amount is provided (no pr) - for fakewallet POS", async () => {
    const env = makeEnv({}, 100000);
    env.UID_CONFIG = {
      get: async (uid: string) => {
        if (uid === TEST_UID) {
          return JSON.stringify({
            payment_method: "fakewallet",
            K2: keys.k2,
          });
        }
        return null;
      },
      put: async () => {},
    } as any;

    const { pHex, cHex } = virtualTap(TEST_UID, 2, K1_HEX, keys.k2);

    const response = await makeRequest(
      `/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&amount=10000`,
      "GET",
      null,
      env
    );

    expect(response.status).toBe(200);
    const json = await response.json() as any;
    expect(json.status).toBe("OK");

    const id = env.CARD_REPLAY.idFromName(TEST_UID);
    const stub = env.CARD_REPLAY.get(id);
    const listResp = await stub.fetch(new Request("https://internal/list-taps"));
    const listJson = await listResp.json() as any;

    expect(listJson.taps).toHaveLength(2);
    expect(listJson.taps[0].amount_msat).toBe(10000);
    expect(listJson.taps[0].bolt11).toBeNull();
    expect(listJson.taps[1]).toEqual(expect.objectContaining({ status: "activated", counter: null }));
  });

  test("callback handler rejects request when both pr and amount are missing", async () => {
    const env = makeEnv();
    env.UID_CONFIG = {
      get: async (uid: string) => {
        if (uid === TEST_UID) {
          return JSON.stringify({
            payment_method: "fakewallet",
            K2: keys.k2,
          });
        }
        return null;
      },
      put: async () => {},
    } as any;

    const { pHex, cHex } = virtualTap(TEST_UID, 3, K1_HEX, keys.k2);

    const response = await makeRequest(
      `/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}`,
      "GET",
      null,
      env
    );

    expect(response.status).toBe(400);
    const json = await response.json() as any;
    expect(json.status).toBe("ERROR");
    expect(json.reason).toBe("Missing pr or amount parameter");
  });

  test("existing callback tests still pass - amount from bolt11 invoice", async () => {
    const env = makeEnv({}, 100000);
    env.UID_CONFIG = {
      get: async (uid: string) => {
        if (uid === TEST_UID) {
          return JSON.stringify({
            payment_method: "fakewallet",
            K2: keys.k2,
          });
        }
        return null;
      },
      put: async () => {},
    } as any;

    const { pHex, cHex } = virtualTap(TEST_UID, 4, K1_HEX, keys.k2);

    const bolt11Invoice = "lnbc1000n1pjrw..." + "u".repeat(50);
    const response = await makeRequest(
      `/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&pr=${bolt11Invoice}`,
      "GET",
      null,
      env
    );

    expect(response.status).toBe(200);
    const json = await response.json() as any;
    expect(json.status).toBe("OK");
  });

  test("explicit amount takes precedence over bolt11 amount when both provided", async () => {
    const env = makeEnv({}, 100000);
    env.UID_CONFIG = {
      get: async (uid: string) => {
        if (uid === TEST_UID) {
          return JSON.stringify({
            payment_method: "fakewallet",
            K2: keys.k2,
          });
        }
        return null;
      },
      put: async () => {},
    } as any;

    const { pHex, cHex } = virtualTap(TEST_UID, 5, K1_HEX, keys.k2);

    const response = await makeRequest(
      `/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&pr=lnbc1000n1testinvoice&amount=25000`,
      "GET",
      null,
      env
    );

    expect(response.status).toBe(200);
    const json = await response.json() as any;
    expect(json.status).toBe("OK");

    const id = env.CARD_REPLAY.idFromName(TEST_UID);
    const stub = env.CARD_REPLAY.get(id);
    const listResp = await stub.fetch(new Request("https://internal/list-taps"));
    const listJson = await listResp.json() as any;

    expect(listJson.taps).toHaveLength(2);
    expect(listJson.taps[0].amount_msat).toBe(25000);
    expect(listJson.taps[1]).toEqual(expect.objectContaining({ status: "activated", counter: null }));
  });

  test("fakewallet debits correct amount when explicit amount provided", async () => {
    const env = makeEnv();
    env.UID_CONFIG = {
      get: async (uid: string) => {
        if (uid === TEST_UID) {
          return JSON.stringify({
            payment_method: "fakewallet",
            K2: keys.k2,
          });
        }
        return null;
      },
      put: async () => {},
    } as any;

    const id = env.CARD_REPLAY.idFromName(TEST_UID);
    const stub = env.CARD_REPLAY.get(id);
    await stub.fetch(new Request("https://internal/credit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount: 50000, note: "Initial funding" }),
    }));

    const { pHex, cHex } = virtualTap(TEST_UID, 6, K1_HEX, keys.k2);

    const debitAmount = 15000;
    const response = await makeRequest(
      `/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&amount=${debitAmount}`,
      "GET",
      null,
      env
    );

    expect(response.status).toBe(200);
    const json = await response.json() as any;
    expect(json.status).toBe("OK");
    expect(json.balance).toBe(35000);
  });
});

interface PosFakeElement {
  value: string;
  textContent: string;
  className: string;
  disabled: boolean;
  classList: {
    contains: (cls: string) => boolean;
    add: (cls: string) => void;
    remove: (cls: string) => void;
    toggle: (cls: string, force?: boolean) => void;
  };
  getAttribute: (name: string) => string | null;
  replaceChildren: () => void;
  addEventListener: (type: string, handler: (event: Record<string, unknown>) => void) => void;
}

const POS_UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function loadPosScript(options: {
  cryptoObj: unknown;
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
  initialTerminalId?: string;
}) {
  const listeners = new Map<string, Map<string, (event: Record<string, unknown>) => void>>();
  const makeEl = (id: string, initialClasses: string[] = [], attrs: Record<string, string> = {}): PosFakeElement => {
    const classes = new Set<string>(initialClasses);
    return {
      value: "",
      textContent: "",
      className: initialClasses.join(" "),
      disabled: false,
      classList: {
        contains: (cls: string) => classes.has(cls),
        add: (cls: string) => { classes.add(cls); },
        remove: (cls: string) => { classes.delete(cls); },
        toggle: (cls: string, force?: boolean) => {
          if (force === undefined) {
            if (classes.has(cls)) classes.delete(cls);
            else classes.add(cls);
          } else if (force) {
            classes.add(cls);
          } else {
            classes.delete(cls);
          }
        },
      },
      getAttribute: (name: string) => attrs[name] ?? null,
      replaceChildren: () => {},
      addEventListener: (type, handler) => {
        if (!listeners.has(id)) listeners.set(id, new Map());
        listeners.get(id)!.set(type, handler);
      },
    };
  };

  const elements = new Map<string, PosFakeElement>([
    ["pos-root", makeEl("pos-root", [], { "data-currency-label": "credits" })],
    ["result-box", makeEl("result-box", ["hidden"])],
    ["result-icon", makeEl("result-icon")],
    ["result-title", makeEl("result-title")],
    ["result-message", makeEl("result-message")],
    ["idempotency-key", makeEl("idempotency-key")],
    ["terminal-id", makeEl("terminal-id")],
    ["amount-display", makeEl("amount-display")],
    ["charge-btn", makeEl("charge-btn")],
    ["new-sale-btn", makeEl("new-sale-btn", ["hidden"])],
    ["mode-toggle", makeEl("mode-toggle")],
    ["mode-free", makeEl("mode-free", ["flex"])],
    ["mode-menu", makeEl("mode-menu", ["hidden"])],
    ["menu-grid", makeEl("menu-grid")],
    ["menu-items", makeEl("menu-items")],
    ["menu-empty", makeEl("menu-empty")],
    ["menu-edit-btn", makeEl("menu-edit-btn")],
    ["cart-total", makeEl("cart-total")],
    ["cart-count", makeEl("cart-count")],
    ["cart-bar", makeEl("cart-bar", ["hidden"])],
    ["cart-items", makeEl("cart-items")],
    ["cart-clear-btn", makeEl("cart-clear-btn")],
    ["tap-overlay", makeEl("tap-overlay")],
    ["overlay-amount", makeEl("overlay-amount")],
    ["overlay-status", makeEl("overlay-status")],
    ["overlay-cancel", makeEl("overlay-cancel")],
    ["keypad", makeEl("keypad")],
  ]);

  const storage = new Map<string, string>();
  if (options.initialTerminalId) storage.set("terminal_id", options.initialTerminalId);
  const localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => { storage.set(k, v); },
  };

  let capturedOnTap: ((data: { url: string }) => Promise<void>) | null = null;
  const createNfcScanner = (opts: { onTap?: (data: { url: string }) => Promise<void> }) => {
    capturedOnTap = opts.onTap ?? null;
    return { scan: () => Promise.resolve(), stop: () => {} };
  };

  const doc = {
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelectorAll: () => [],
  };
  const win = {
    location: { href: "" },
    addEventListener: () => {},
    reportClientError: () => {},
  };
  const browserSupportsNfc = () => false;
  const canAutoStartNfc = () => Promise.resolve(false);

  const fetchWrapper = (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/pos/menu")) {
      return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
    }
    return options.fetchImpl(url, init);
  };

  const run = new Function(
    "document",
    "window",
    "localStorage",
    "createNfcScanner",
    "browserSupportsNfc",
    "canAutoStartNfc",
    "crypto",
    "fetch",
    POS_JS,
  );
  run(doc, win, localStorage, createNfcScanner, browserSupportsNfc, canAutoStartNfc, options.cryptoObj, fetchWrapper);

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

  const clickCharge = async () => {
    const handler = listeners.get("charge-btn")?.get("click");
    await handler?.({});
    await new Promise((resolve) => setTimeout(resolve, 10));
  };

  const clickNewSale = () => {
    const handler = listeners.get("new-sale-btn")?.get("click");
    handler?.({});
  };

  const tapCard = async (url = "http://example.com/?p=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa&c=bbbbbbbbbbbbbbbb") => {
    await capturedOnTap?.({ url });
    await new Promise((resolve) => setTimeout(resolve, 25));
  };

  return {
    elements,
    storage,
    enterAmount,
    clickCharge,
    clickNewSale,
    tapCard,
  };
}

describe("static/js/pos.js — idempotency key and insecure-origin behaviour (L3)", () => {
  it("derives terminalId and idempotencyKey with crypto.getRandomValues when crypto.randomUUID is undefined", async () => {
    const bodies: Record<string, unknown>[] = [];
    const insecureCrypto = {
      getRandomValues: (arr: Uint8Array) => crypto.getRandomValues(arr),
      randomUUID: undefined,
    };
    const page = loadPosScript({
      cryptoObj: insecureCrypto,
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ success: true, amount: 250, balance: 750 }), { status: 200 });
      },
    });

    expect(page.storage.get("terminal_id")).toMatch(POS_UUID_V4_RE);

    page.enterAmount("250");
    await page.clickCharge();
    await page.tapCard();

    expect(bodies).toHaveLength(1);
    expect(typeof bodies[0]!.idempotencyKey).toBe("string");
    expect(bodies[0]!.idempotencyKey).toMatch(POS_UUID_V4_RE);
    expect(page.elements.get("result-title")!.textContent).toBe("Payment approved");
    expect(page.elements.get("tap-overlay")!.classList.contains("visible")).toBe(false);
  });

  it("omits idempotencyKey rather than throwing when neither getRandomValues nor randomUUID exists", async () => {
    const bodies: Record<string, unknown>[] = [];
    const page = loadPosScript({
      cryptoObj: {},
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ success: true, amount: 100, balance: 900 }), { status: 200 });
      },
    });

    page.enterAmount("100");
    await page.clickCharge();
    await page.tapCard();

    expect(bodies).toHaveLength(1);
    expect("idempotencyKey" in bodies[0]!).toBe(false);
    expect(page.elements.get("result-title")!.textContent).toBe("Payment approved");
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
    const page = loadPosScript({
      cryptoObj: flakyCrypto,
      initialTerminalId: "11111111-1111-4111-8111-111111111111",
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ success: true, amount: 200, balance: 800 }), { status: 200 });
      },
    });

    page.enterAmount("200");
    await page.clickCharge();
    await page.tapCard();

    expect(bodies).toHaveLength(0);
    expect(page.elements.get("result-title")!.textContent).toBe("Payment failed");
    expect(page.elements.get("tap-overlay")!.classList.contains("visible")).toBe(false);
    expect(page.elements.get("charge-btn")!.disabled).toBe(false);

    failKey = false;
    await page.clickCharge();
    await page.tapCard();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.idempotencyKey).toMatch(POS_UUID_V4_RE);
    expect(page.elements.get("result-title")!.textContent).toBe("Payment approved");
  });

  it("keeps the same key across a failed attempt and rotates it after success or 409", async () => {
    const bodies: Record<string, unknown>[] = [];
    const responses: Array<() => Promise<Response>> = [
      () => Promise.reject(new TypeError("Failed to fetch")),
      () => Promise.resolve(new Response(JSON.stringify({ success: true, amount: 300, balance: 700, idempotentReplay: true }), { status: 200 })),
      () => Promise.resolve(new Response(JSON.stringify({ success: false, error: "Idempotency key already used for a different operation" }), { status: 409 })),
      () => Promise.resolve(new Response(JSON.stringify({ success: true, amount: 400, balance: 300 }), { status: 200 })),
    ];
    const page = loadPosScript({
      cryptoObj: { getRandomValues: (arr: Uint8Array) => crypto.getRandomValues(arr), randomUUID: undefined },
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return responses.shift()!();
      },
    });

    page.enterAmount("300");
    await page.clickCharge();
    await page.tapCard();
    expect(page.elements.get("result-title")!.textContent).toBe("Payment failed");

    await page.clickCharge();
    await page.tapCard();
    expect(bodies[1]!.idempotencyKey).toBe(bodies[0]!.idempotencyKey);
    expect(page.elements.get("result-message")!.textContent).toContain("already applied");

    page.clickNewSale();
    page.enterAmount("400");
    await page.clickCharge();
    await page.tapCard();
    expect(bodies[2]!.idempotencyKey).not.toBe(bodies[1]!.idempotencyKey);
    expect(page.elements.get("result-title")!.textContent).toBe("Payment failed");

    await page.clickCharge();
    await page.tapCard();
    expect(bodies[3]!.idempotencyKey).not.toBe(bodies[2]!.idempotencyKey);
    expect(page.elements.get("result-title")!.textContent).toBe("Payment approved");
  });

  it("free-mode charge payload omits null items and is accepted by handlePosCharge", async () => {
    const env = makeEnv({}, 1000);
    const keys = getDeterministicKeys(TEST_UID, { BOLT_CARD_K1 } as any);
    const { pHex, cHex } = virtualTap(TEST_UID, 1, K1_HEX, keys.k2);
    const bodies: Record<string, unknown>[] = [];
    const page = loadPosScript({
      cryptoObj: { getRandomValues: (arr: Uint8Array) => crypto.getRandomValues(arr), randomUUID: undefined },
      fetchImpl: async (url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return handlePosCharge(
          new Request(`https://test.local${url}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: String(init?.body),
          }),
          env,
          TEST_OPERATOR_AUTH.__TEST_OPERATOR_SESSION,
        );
      },
    });

    page.enterAmount("300");
    await page.clickCharge();
    await page.tapCard(`http://example.com/?p=${pHex}&c=${cHex}`);

    expect(bodies).toHaveLength(1);
    expect("items" in bodies[0]!).toBe(false);
    expect(page.elements.get("result-title")!.textContent).toBe("Payment approved");
    expect(page.elements.get("result-message")!.textContent).toContain("Balance: 700");
  });
});
