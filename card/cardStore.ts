// The application-facing card store, as an explicit interface (decision M-007).
//
// Every card operation today goes through the HTTP facade (card/doFacade.ts:
// stub, fetch, URL dispatch, JSON parse). Cloudflare's typed Durable Object
// RPC answers a read without that serialization. This file is the seam
// between the two:
//
//   - `CardStore` is what the application is allowed to call;
//   - `httpCardStore` is the facade read as deployed, with its deployed
//     semantics — which is why it is not a `CardStore`;
//   - `rpcCardStore` is the typed RPC read, and is.
//
// Nothing in the Worker calls either store yet: the production callers stay on
// the facade until the ledger model has run against the RPC surface
// (DECISIONS.md M-007). Scope is one read-only operation, `getBalance`; writes
// stay on the HTTP routes.
//
// Read semantics (deliberate, from the optional and strict split in
// doFacade.ts): a read may answer `null` for "card absent" (no `card_state`
// row), and an infrastructure failure must NEVER be reported as a card state:
// it throws, and the caller answers 5xx. A zero balance for a broken storage
// layer would be a financial-correctness bug.
//
// The two reads do not answer alike for a card that was never provisioned.
// The HTTP route cannot say "absent": `GET /balance` answers `200 {balance: 0}`
// whether the card has no row or a row with a zero balance. And the facade's
// optional read cannot say "failed": with no binding it answers its fallback,
// and an error answer carries no balance. So `httpCardStore` answers
// `{ balance: 0 }` for all three, and the RPC read answers `null` for the first
// and throws for a failure. There is no fallback from one to the other, because
// a fallback would answer zero where the contract promises `null` or a throw.

import type { Env } from "../types/core.js";
import type { CardReplayStore } from "../durableObjects/CardReplayStore.js";
import type { CardBalanceRow } from "../durableObjects/cardReplay/routes.js";
import { getBalance } from "./balance.js";

/** What a card store answers for a balance read: `null` = card absent, never for a failure. */
export type CardBalance = CardBalanceRow;

/** The application-facing card store. Implementations MUST distinguish absent from failed. */
export interface CardStore {
  /**
   * The card's balance. `null` when the card does not exist; throws when the
   * store cannot answer (the caller must surface that as 5xx, not as zero).
   */
  getBalance(uidHex: string): Promise<CardBalance>;
}

/** The facade's balance read as deployed. */
export interface FacadeBalanceReader {
  /**
   * `{ balance: 0 }` for a card that was never provisioned, when the binding is
   * absent, and when the Durable Object answers an error (no balance in the
   * answer). A call that throws — the Durable Object could not be reached at
   * all — rejects.
   */
  getBalance(uidHex: string): Promise<{ balance: number }>;
}

/**
 * The stub surface the RPC store needs, typed from the Durable Object class:
 * a method renamed on the class fails here at compile time.
 */
export type RpcCardStub = Pick<DurableObjectStub<CardReplayStore>, "fetch" | "getBalanceRpc">;

/** A CARD_REPLAY namespace as `Env` types it (untyped), narrowed only as far as this file needs. */
type CardNamespace = {
  idFromName(name: string): unknown;
  get(id: unknown): unknown;
};

/**
 * Today's read: the HTTP facade. It is `getBalance` of `card/balance.ts` with
 * the `?? 0` its callers apply (`safeGetBalance`), so its type is true to what
 * it answers, and it is not a `CardStore`: a card that was never provisioned,
 * an absent binding and an error answer all read `{ balance: 0 }`. A call that
 * throws rejects, as it does for the facade's callers that do not catch.
 */
export function httpCardStore(env: Env): FacadeBalanceReader {
  return {
    async getBalance(uidHex: string): Promise<{ balance: number }> {
      const result = await getBalance(env, uidHex);
      return { balance: result.balance ?? 0 };
    },
  };
}

/**
 * The typed RPC read. `null` when the card has no `card_state` row. Throws
 * when the binding is absent, when the stub exposes no `getBalanceRpc`, and
 * whenever the call rejects: a storage failure inside the Durable Object, or a
 * Durable Object from a Worker version that lacks the method while a deploy is
 * replacing instances (version skew is recorded in M-007). No path answers
 * zero, and no path falls back to the HTTP route.
 */
export function rpcCardStore(env: Env): CardStore {
  return {
    async getBalance(uidHex: string): Promise<CardBalance> {
      const stub = rpcStubFor(env, uidHex);
      return await stub.getBalanceRpc();
    },
  };
}

function rpcStubFor(env: Env, uidHex: string): RpcCardStub {
  const namespace = env?.CARD_REPLAY as unknown as CardNamespace | undefined;
  if (!namespace) {
    throw new Error("card store unavailable: no CARD_REPLAY binding");
  }
  const stub = namespace.get(namespace.idFromName(uidHex.toLowerCase())) as Partial<RpcCardStub> | undefined;
  if (!stub || typeof stub.getBalanceRpc !== "function") {
    throw new Error("card store unavailable: the card Durable Object exposes no getBalanceRpc");
  }
  return stub as RpcCardStub;
}
