import { handleWipePage } from "../handlers/wipePageHandler.js";
import { handleReset } from "../handlers/resetHandler.js";
import { buildCardTestEnv } from "./testHelpers.js";

const UID = "04a39493cc8680";
const ISSUER_KEY = "00000000000000000000000000000001";
const minimalEnv = { UID_CONFIG: {} as KVNamespace, CARD_REPLAY: {} as DurableObjectNamespace };

describe("handleWipePage", () => {
  it("returns HTML response", () => {
    const req = new Request("https://test.local/experimental/wipe");
    const res = handleWipePage(req, minimalEnv);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
  });

  it("works with minimal env", () => {
    const req = new Request("https://test.local/experimental/wipe");
    const res = handleWipePage(req, minimalEnv);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
  });

  it("includes reset API URL in response", async () => {
    const req = new Request("https://test.local/experimental/wipe");
    const res = handleWipePage(req, minimalEnv);
    const html = await res.text();
    expect(html).toContain("KeepVersion");
  });

  it("uses custom DEFAULT_PULL_PAYMENT_ID from env", async () => {
    const req = new Request("https://test.local/experimental/wipe");
    const res = handleWipePage(req, { DEFAULT_PULL_PAYMENT_ID: "custom-pp-123" } as any);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("custom-pp-123");
  });
});

describe("handleReset", () => {
  function makeEnv() {
    return buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, initialCards: { [UID]: 1 } });
  }

  it("returns 400 for missing UID", async () => {
    const res = await handleReset(null as unknown as string, makeEnv(), "https://test.local");
    expect(res.status).toBe(400);
    const body = await res.json() as Record<string, unknown>;
    expect(body.reason).toContain("UID");
  });

  it("returns 400 for invalid UID", async () => {
    const res = await handleReset("ZZZZ", makeEnv(), "https://test.local");
    expect(res.status).toBe(400);
  });

  it("terminates active card and returns keys", async () => {
    const env = makeEnv();
    const res = await handleReset(UID, env, "https://test.local");
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.PROTOCOL_NAME).toBe("NEW_BOLT_CARD_RESPONSE");
    expect(body.K0).toBeDefined();
    expect((env.CARD_REPLAY as any).__cardStates.get(UID).state).toBe("terminated");
  });

  it("returns keys for already terminated card", async () => {
    const env = makeEnv();
    (env.CARD_REPLAY as any).__cardStates.get(UID).state = "terminated";
    const res = await handleReset(UID, env, "https://test.local");
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body.PROTOCOL_NAME).toBe("NEW_BOLT_CARD_RESPONSE");
  });

  it("returns keys for new card", async () => {
    const env = makeEnv();
    (env.CARD_REPLAY as any).__cardStates.get(UID).state = "new";
    const res = await handleReset(UID, env, "https://test.local");
    expect(res.status).toBe(200);
  });

  it("terminates a card that a tap discovered, as it terminates an active one, and returns keys", async () => {
    const env = makeEnv();
    (env.CARD_REPLAY as any).__cardStates.get(UID).state = "discovered";
    const res = await handleReset(UID, env, "https://test.local");
    expect(res.status).toBe(200);
    expect((await res.json() as Record<string, unknown>).PROTOCOL_NAME).toBe("NEW_BOLT_CARD_RESPONSE");
    expect((env.CARD_REPLAY as any).__cardStates.get(UID).state).toBe("terminated");
  });

  /** The audit events `env` writes from now on. */
  function auditPuts(env: ReturnType<typeof makeEnv>): Array<Record<string, unknown>> {
    const entries: Array<Record<string, unknown>> = [];
    const put = env.UID_CONFIG.put.bind(env.UID_CONFIG);
    env.UID_CONFIG.put = (async (key: string, value: string) => {
      if (key.startsWith("audit_log:")) entries.push(JSON.parse(value) as Record<string, unknown>);
      await put(key, value);
    }) as KVNamespace["put"];
    return entries;
  }
  const shift = { shiftId: "shift-7", iat: 1, exp: 2 };

  it("writes in the audit log that it terminated the card, with the operator's shift", async () => {
    const env = makeEnv();
    const audit = auditPuts(env);

    const res = await handleReset(UID, env, "https://test.local", shift);

    expect(res.status).toBe(200);
    expect(audit).toEqual([
      {
        id: expect.any(String),
        timestamp: expect.any(Number),
        action: "terminate",
        uid: UID,
        operator: "shift-7",
        details: { via: "wipe_page", previous_state: "active" },
      },
    ]);
  });

  it("names the card's state in the audit record when it stops a card that a tap discovered", async () => {
    const env = makeEnv();
    (env.CARD_REPLAY as any).__cardStates.get(UID).state = "discovered";
    const audit = auditPuts(env);

    const res = await handleReset(UID, env, "https://test.local", shift);

    expect(res.status).toBe(200);
    expect(audit.map((entry) => entry.details)).toEqual([{ via: "wipe_page", previous_state: "discovered" }]);
  });

  it("writes no audit record for a card it leaves as it found it", async () => {
    const env = makeEnv();
    (env.CARD_REPLAY as any).__cardStates.get(UID).state = "terminated";
    const audit = auditPuts(env);

    const res = await handleReset(UID, env, "https://test.local", shift);

    expect(res.status).toBe(200);
    expect(audit).toEqual([]);
  });

  it("is not stopped from terminating by an audit log that cannot be written", async () => {
    const env = makeEnv();
    env.UID_CONFIG.put = (async () => {
      throw new Error("store down");
    }) as KVNamespace["put"];

    const res = await handleReset(UID, env, "https://test.local", shift);

    expect(res.status).toBe(200);
    expect((env.CARD_REPLAY as any).__cardStates.get(UID).state).toBe("terminated");
  });

  it("returns 409 for keys_delivered card", async () => {
    const env = makeEnv();
    (env.CARD_REPLAY as any).__cardStates.get(UID).state = "keys_delivered";
    const res = await handleReset(UID, env, "https://test.local");
    expect(res.status).toBe(409);
  });

  it("returns 500 when CARD_REPLAY missing", async () => {
    const res = await handleReset(UID, {} as any, "https://test.local");
    expect(res.status).toBe(500);
  });

  it("normalizes UID to lowercase", async () => {
    const env = makeEnv();
    const res = await handleReset("04A39493CC8680", env, "https://test.local");
    expect(res.status).toBe(200);
  });
});