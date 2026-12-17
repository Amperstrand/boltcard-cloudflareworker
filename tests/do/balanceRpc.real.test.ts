import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { CardReplayStore } from "../../durableObjects/CardReplayStore.js";

/**
 * The Durable Object's typed balance read and its HTTP balance route answer
 * from one row (DECISIONS.md M-007). Pinned here on the real object, with the
 * same numbers the in-memory object answers under tests/cardStore.test.ts:
 *
 *   - a card that was never provisioned: the read `null`, the route `0`;
 *   - after a credit of 500: both 500;
 *   - after a debit of 200: both 300.
 */

const INTERNAL = "https://card-replay.internal";
let testCounter = 0;

function makeStub(): DurableObjectStub<CardReplayStore> {
  testCounter++;
  const namespace = (env as unknown as { CARD_REPLAY: DurableObjectNamespace<CardReplayStore> }).CARD_REPLAY;
  return namespace.get(namespace.idFromName(`test-balance-rpc-${testCounter}`));
}

async function routeBalance(stub: DurableObjectStub<CardReplayStore>): Promise<unknown> {
  const response = await stub.fetch(`${INTERNAL}/balance`);
  expect(response.status).toBe(200);
  return ((await response.json()) as { balance: number }).balance;
}

async function post(stub: DurableObjectStub<CardReplayStore>, path: string, body: unknown): Promise<void> {
  const response = await stub.fetch(
    new Request(`${INTERNAL}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  expect(response.status).toBe(200);
}

describe("the typed balance read and the balance route answer from one row", () => {
  it("answers null where the route answers 0, for a card that was never provisioned", async () => {
    const stub = makeStub();
    expect(await stub.getBalanceRpc()).toBeNull();
    expect(await routeBalance(stub)).toBe(0);
  });

  it("answers the credited balance, and the balance after a debit, like the route", async () => {
    const stub = makeStub();
    await post(stub, "/credit", { amount: 500, note: "balance-rpc" });
    expect(await stub.getBalanceRpc()).toEqual({ balance: 500 });
    expect(await routeBalance(stub)).toBe(500);

    await post(stub, "/debit", { counter: 1, amount: 200, note: "balance-rpc" });
    expect(await stub.getBalanceRpc()).toEqual({ balance: 300 });
    expect(await routeBalance(stub)).toBe(300);
  });
});
