// The card store seam (card/cardStore.ts, DECISIONS.md M-007) on the in-memory
// Durable Object. What this pins, each by behaviour:
//
//   - the typed RPC read answers `null` for a card that was never provisioned
//     and the credited number otherwise;
//   - the facade read answers `{ balance: 0 }` for the same absent card, with
//     no binding, and when the Durable Object answers an error: it cannot tell
//     absent from zero from an error, which is why it is not a `CardStore`;
//   - the RPC read throws, and never answers a balance, when the binding is
//     absent, when the stub exposes no `getBalanceRpc` (a Worker version that
//     lacks the method), and when the call rejects.
//
// The real Durable Object answers the same three numbers under
// tests/do/balanceRpc.real.test.ts and the whole Worker under
// tests/integration/cardStoreRpcConformance.test.ts.

import { describe, expect, it } from "vitest";
import { httpCardStore, rpcCardStore, type CardStore } from "../card/cardStore.js";
import { makeReplayNamespace } from "./replayNamespace.js";
import type { Env } from "../types/core.js";

/** Synthetic card identities (D-007 style), used nowhere else. */
const CARD = "04a7b30000000001";
const ABSENT = "04a7b30000000002";
const INTERNAL = "https://card-replay.internal";

function envWith(namespace: unknown): Env {
  return { CARD_REPLAY: namespace } as unknown as Env;
}

async function credit(env: Env, uid: string, amount: number): Promise<void> {
  const response = await env.CARD_REPLAY.get(env.CARD_REPLAY.idFromName(uid)).fetch(
    new Request(`${INTERNAL}/credit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount, note: "card-store-test" }),
    }),
  );
  expect(response.status).toBe(200);
}

describe("rpcCardStore — the typed RPC read", () => {
  it("answers null for a card that was never provisioned, and the credited number after a credit", async () => {
    const env = envWith(makeReplayNamespace());
    const store: CardStore = rpcCardStore(env);

    expect(await store.getBalance(ABSENT)).toBeNull();

    await credit(env, CARD, 500);
    expect(await store.getBalance(CARD)).toEqual({ balance: 500 });
  });

  it("resolves a UID to one Durable Object whatever its case", async () => {
    const env = envWith(makeReplayNamespace());
    await credit(env, CARD, 500);
    expect(await rpcCardStore(env).getBalance(CARD.toUpperCase())).toEqual({ balance: 500 });
  });

  it("throws when the binding is absent", async () => {
    const store = rpcCardStore({} as unknown as Env);
    await expect(store.getBalance(CARD)).rejects.toThrow(/no CARD_REPLAY binding/);
  });

  it("throws when the stub exposes no getBalanceRpc instead of falling back to the HTTP route", async () => {
    // A Worker version that lacks the method: its stubs speak HTTP only. The
    // route would answer 200 {balance: 0} for this absent card, and a fallback
    // would turn that into a balance.
    const httpOnly = makeReplayNamespace();
    const env = envWith({
      idFromName: (name: string) => httpOnly.idFromName(name),
      get: (id: unknown) => ({ fetch: () => httpOnly.get(id as never).fetch(INTERNAL) }),
    });
    await expect(rpcCardStore(env).getBalance(ABSENT)).rejects.toThrow(/exposes no getBalanceRpc/);
  });

  it("propagates a rejected call and answers no balance", async () => {
    const env = envWith({
      idFromName: () => "id",
      get: () => ({
        getBalanceRpc: async () => {
          throw new Error("storage is gone");
        },
      }),
    });
    await expect(rpcCardStore(env).getBalance(CARD)).rejects.toThrow("storage is gone");
  });
});

describe("httpCardStore — the facade read as deployed", () => {
  it("answers zero for a card that was never provisioned, and the credited number after a credit", async () => {
    const env = envWith(makeReplayNamespace());
    const store = httpCardStore(env);

    expect(await store.getBalance(ABSENT)).toEqual({ balance: 0 });

    await credit(env, CARD, 500);
    expect(await store.getBalance(CARD)).toEqual({ balance: 500 });
  });

  it("answers zero when the binding is absent", async () => {
    expect(await httpCardStore({} as unknown as Env).getBalance(CARD)).toEqual({ balance: 0 });
  });

  it("answers zero when the Durable Object answers an error, which is why it is not a CardStore", async () => {
    const env = envWith({
      idFromName: () => "id",
      get: () => ({
        fetch: async () => Response.json({ error: "Internal error" }, { status: 500 }),
      }),
    });
    expect(await httpCardStore(env).getBalance(CARD)).toEqual({ balance: 0 });
  });

  it("rejects when the call throws", async () => {
    const env = envWith({
      idFromName: () => "id",
      get: () => ({
        fetch: async () => {
          throw new Error("Durable Object unreachable");
        },
      }),
    });
    await expect(httpCardStore(env).getBalance(CARD)).rejects.toThrow("Durable Object unreachable");
  });
});
