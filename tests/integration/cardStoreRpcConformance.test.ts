// The card store seam through the whole Worker (DECISIONS.md M-007): the typed
// RPC read (CardReplayStore.getBalanceRpc) and the HTTP facade route
// (GET /balance) against the same real Durable Object.
//
//   - a card provisioned and credited through the real pipeline: both reads
//     answer the credited number, 500;
//   - after a debit of 200: both answer 300;
//   - a card that was never provisioned: the RPC read answers null, where the
//     facade read answers { balance: 0 } (the route cannot say "absent");
//   - the RPC read throws — never answers zero — when the binding is missing.
//
// This runs in the integration tier (real workerd + real SQLite DO), so the
// RPC surface here is the real one, not a mock. The numbers are literals on
// purpose: the same three are pinned on the real object alone
// (tests/do/balanceRpc.real.test.ts) and on the in-memory one
// (tests/cardStore.test.ts), so the three cannot drift apart unnoticed.
// The failure paths that need a stub the runtime cannot produce (a stub
// without the method, a rejected call) are covered on the mock in
// tests/cardStore.test.ts.

import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { httpCardStore, rpcCardStore, type CardStore } from "../../card/cardStore.js";
import type { Env } from "../../types/core.js";

const workerEnv = env as Env;
const UID = "04feed0000000f".toLowerCase(); // campaign-prefixed synthetic card (D-007 style), unused elsewhere

/** Provision + credit the card through the real pipeline (operator routes). */
async function provisionAndCredit(): Promise<void> {
  // Login (operator session + CSRF), then provision through the keys endpoint
  // and credit through the DO's own credit route — the same path the
  // withdrawal callback uses.
  const login = await exports.default.fetch(new Request("https://test.local/operator/login", {
    method: "POST",
    body: new URLSearchParams({ pin: "1234" }),
    redirect: "manual",
  }));
  expect(login.status).toBe(302);
  const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";

  const keys = await exports.default.fetch(new Request(`https://test.local/api/v1/pull-payments/fUDXsnySxvb5LYZ1bSLiWzLjVuT/boltcards?onExisting=UpdateVersion`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ UID }),
  }));
  expect(keys.status).toBe(200);

  const stub = workerEnv.CARD_REPLAY.get(workerEnv.CARD_REPLAY.idFromName(UID));
  const credit = await stub.fetch(new Request("https://card-replay.internal/credit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ amount: 500, note: "rpc-conformance" }),
  }));
  expect(credit.status).toBe(200);
}

describe("the card store reads agree through the real Worker", () => {
  it("answers the same balance through the HTTP facade and the typed RPC read", async () => {
    await provisionAndCredit();

    // The facade read is not a CardStore: it cannot say "absent" or "failed".
    const httpStore = httpCardStore(workerEnv);
    const rpcStore: CardStore = rpcCardStore(workerEnv);

    const [httpBalance, rpcBalance] = await Promise.all([
      httpStore.getBalance(UID),
      rpcStore.getBalance(UID),
    ]);

    // Both read the same SQLite row.
    expect(rpcBalance).toEqual({ balance: 500 });
    expect(httpBalance).toEqual({ balance: 500 });

    // A debit moves both the same way.
    const stub = workerEnv.CARD_REPLAY.get(workerEnv.CARD_REPLAY.idFromName(UID));
    const debit = await stub.fetch(new Request("https://card-replay.internal/debit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ counter: 1, amount: 200, note: "rpc-conformance" }),
    }));
    expect(debit.status).toBe(200);

    const [httpAfter, rpcAfter] = await Promise.all([
      httpStore.getBalance(UID),
      rpcStore.getBalance(UID),
    ]);
    expect(rpcAfter).toEqual({ balance: 300 });
    expect(httpAfter).toEqual({ balance: 300 });
  });

  it("answers null for a card that was never provisioned, where the facade read answers zero", async () => {
    const absent = "04ab5e57e57a1e".toLowerCase(); // never provisioned
    const rpcStore = rpcCardStore(workerEnv);
    const httpStore = httpCardStore(workerEnv);

    const rpcBalance = await rpcStore.getBalance(absent);
    const httpBalance = await httpStore.getBalance(absent);

    // The strict store can say "absent"; the deployed facade shape cannot.
    expect(rpcBalance).toBeNull();
    expect(httpBalance).toEqual({ balance: 0 });
  });

  it("throws — never answers zero — when the store cannot be reached at all", async () => {
    const brokenEnv = { ...workerEnv, CARD_REPLAY: undefined } as unknown as Env;
    const store = rpcCardStore(brokenEnv);
    await expect(store.getBalance("04ab5e57e57a1f")).rejects.toThrow(/no CARD_REPLAY binding/);
  });
});
