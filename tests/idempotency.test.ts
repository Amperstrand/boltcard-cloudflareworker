import { describe, it, expect, vi } from "vitest";
import { handleTopupApply } from "../handlers/topupHandler.js";
import { handlePosCharge } from "../handlers/posChargeHandler.js";
import { getDeterministicKeys } from "../keygenerator.js";
import { virtualTap, buildCardTestEnv } from "./testHelpers.js";
import type { ReplayNamespace } from "./replayNamespace.js";
import { logger } from "../utils/logger.js";
import type { Env, SessionPayload } from "../types/core.js";

// Payment intents (FAULT-FINDING-2, docs/engineering-campaign/evidence/C/
// PAYMENT-INTENTS.md §1): the operator handlers pass the page's per-submission
// idempotency key through to the Durable Object and report an absorbed retry
// as the success it is. A request without a key reaches the Durable Object
// exactly as before.

const UID = "04a39493cc8680";
const ISSUER_KEY = "00000000000000000000000000000001";
const SESSION = { shiftId: "test" } as unknown as SessionPayload;
const KEY = "6b2f4c1e-0000-4000-8000-0000000000c3";

function buildEnv(balance = 0): Env {
  return buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, balance });
}

function makeRequest(body: Record<string, unknown>, path: string): Request {
  return new Request(`https://test.local${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "test" },
    body: JSON.stringify(body),
  });
}

function tap(env: Env, counter: number): { pHex: string; cHex: string } {
  const keys = getDeterministicKeys(UID, env, 1);
  return virtualTap(UID, counter, keys.k1, keys.k2);
}

const mockDo = (env: Env): ReplayNamespace => env.CARD_REPLAY as unknown as ReplayNamespace;
const journal = (env: Env) => mockDo(env).__transactions.get(UID.toLowerCase()) ?? [];
const balance = (env: Env) => mockDo(env).__cardStates.get(UID.toLowerCase())?.balance;

function topUp(env: Env, amount: number, idempotencyKey?: string): Promise<Response> {
  const { pHex, cHex } = tap(env, 2);
  const body: Record<string, unknown> = { p: pHex, c: cHex, amount };
  if (idempotencyKey !== undefined) body.idempotencyKey = idempotencyKey;
  return handleTopupApply(makeRequest(body, "/operator/topup/apply"), env, SESSION);
}

function charge(env: Env, amount: number, idempotencyKey?: string): Promise<Response> {
  const { pHex, cHex } = tap(env, 3);
  const body: Record<string, unknown> = { p: pHex, c: cHex, amount };
  if (idempotencyKey !== undefined) body.idempotencyKey = idempotencyKey;
  return handlePosCharge(makeRequest(body, "/operator/pos/charge"), env, SESSION);
}

/** Wraps the stub so the bodies the handler sends to the Durable Object can be read. */
function captureDoBodies(env: Env): Record<string, unknown>[] {
  const captured: Record<string, unknown>[] = [];
  const origGet = env.CARD_REPLAY.get.bind(env.CARD_REPLAY);
  (env as unknown as { CARD_REPLAY: { get: unknown } }).CARD_REPLAY.get = (id: DurableObjectId) => {
    const stub = origGet(id);
    const origFetch = stub.fetch.bind(stub);
    return {
      fetch: async (request: Request) => {
        const text = request.method === "POST" ? await request.clone().text() : "";
        if (text) captured.push(JSON.parse(text) as Record<string, unknown>);
        return origFetch(request);
      },
    } as unknown as DurableObjectStub;
  };
  return captured;
}

describe("idempotency key — operator top-up", () => {
  it("the same submission sent twice credits the card exactly once", async () => {
    const env = buildEnv(0);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

    const first = await topUp(env, 1000, KEY);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ success: true, amount: 1000, balance: 1000, note: "topup:test" });

    const retry = await topUp(env, 1000, KEY);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ success: true, amount: 1000, balance: 1000, note: "topup:test", idempotentReplay: true });

    expect(balance(env)).toBe(1000);
    expect(journal(env)).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith("Top-up retry absorbed: the operation was already applied", expect.objectContaining({ action: "topup", amount: 1000 }));
    warn.mockRestore();
  });

  it("a key reused for another amount is a 409 conflict and credits nothing", async () => {
    const env = buildEnv(0);
    expect((await topUp(env, 1000, KEY)).status).toBe(200);
    const conflict = await topUp(env, 500, KEY);
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { error: string }).error).toBe("Idempotency key already used for a different operation");
    expect(balance(env)).toBe(1000);
    expect(journal(env)).toHaveLength(1);
  });

  it("an intentional second top-up carries a new key and is applied", async () => {
    const env = buildEnv(0);
    await topUp(env, 1000, KEY);
    const second = await topUp(env, 1000, "another-submission-key");
    expect(second.status).toBe(200);
    expect(await second.json()).not.toHaveProperty("idempotentReplay");
    expect(balance(env)).toBe(2000);
    expect(journal(env)).toHaveLength(2);
  });

  it("a refused top-up records no key: the retried request is re-evaluated", async () => {
    const env = buildEnv(0);
    const malformed = await topUp(env, 0, KEY);
    expect(malformed.status).toBe(400);
    const applied = await topUp(env, 1000, KEY);
    expect(applied.status).toBe(200);
    expect(await applied.json()).not.toHaveProperty("idempotentReplay");
    expect(balance(env)).toBe(1000);
  });

  it("rejects a malformed key at the handler (400) without reaching the Durable Object", async () => {
    const env = buildEnv(0);
    const bodies = captureDoBodies(env);
    expect((await topUp(env, 1000, "")).status).toBe(400);
    expect((await topUp(env, 1000, "x".repeat(129))).status).toBe(400);
    expect(bodies.filter((b) => b.amount !== undefined)).toHaveLength(0);
  });
});

describe("idempotency key — POS charge", () => {
  it("the same charge sent twice debits the cardholder exactly once", async () => {
    const env = buildEnv(2000);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

    const first = await charge(env, 400, KEY);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as Record<string, unknown>;
    expect(firstBody).toMatchObject({ success: true, amount: 400, balance: 1600 });
    expect(firstBody).not.toHaveProperty("idempotentReplay");

    const retry = await charge(env, 400, KEY);
    expect(retry.status).toBe(200);
    const retryBody = (await retry.json()) as Record<string, unknown>;
    expect(retryBody).toMatchObject({ success: true, amount: 400, balance: 1600, idempotentReplay: true });
    // The retry reports the ORIGINAL transaction.
    expect(retryBody.txnId).toBe(firstBody.txnId);

    expect(balance(env)).toBe(1600);
    expect(journal(env).map((t) => t.amount)).toEqual([-400]);
    expect(warn).toHaveBeenCalledWith("POS charge retry absorbed: the operation was already applied", expect.objectContaining({ action: "pos_charge", amount: 400 }));
    warn.mockRestore();
  });

  it("different keys are different charges", async () => {
    const env = buildEnv(2000);
    expect((await charge(env, 400, "charge-one")).status).toBe(200);
    expect((await charge(env, 400, "charge-two")).status).toBe(200);
    expect(balance(env)).toBe(1200);
    expect(journal(env).map((t) => t.amount)).toEqual([-400, -400]);
  });

  it("a key reused for another amount is a 409 conflict and debits nothing", async () => {
    const env = buildEnv(2000);
    await charge(env, 400, KEY);
    const conflict = await charge(env, 800, KEY);
    expect(conflict.status).toBe(409);
    expect(balance(env)).toBe(1600);
  });
});

describe("idempotency key — Durable Object request bodies", () => {
  it("without a key the body sent to the Durable Object is exactly today's", async () => {
    const env = buildEnv(0);
    const bodies = captureDoBodies(env);
    await topUp(env, 500);
    await charge(env, 200);
    expect(bodies.find((b) => b.note === "topup:test")).toEqual({ amount: 500, note: "topup:test" });
    const debit = bodies.find((b) => typeof b.note === "string" && (b.note as string).startsWith("pos:test"));
    expect(debit).toEqual({ counter: 3, amount: 200, note: "pos:test:unknown" });
  });

  it("with a key the body carries it and nothing else changes", async () => {
    const env = buildEnv(0);
    const bodies = captureDoBodies(env);
    await topUp(env, 500, KEY);
    expect(bodies.find((b) => b.note === "topup:test")).toEqual({ amount: 500, note: "topup:test", idempotencyKey: KEY });
  });
});
