// The application-facing card store, as an explicit interface (P4 spike).
//
// Today every card operation goes through the HTTP facade (card/doFacade.ts:
// stub → fetch → URL dispatch → JSON parse). Cloudflare's native Durable
// Object RPC can remove that serialization for a method call — but callers
// must not know which transport answered. This file is the seam:
//
//   - `CardStore` is what the application is allowed to call;
//   - `httpCardStore` is today's behavior, byte for byte (the facade);
//   - `rpcCardStore` uses the Durable Object's typed RPC methods when the
//     runtime and the mock both provide them, and falls back to the facade
//     otherwise (the in-memory mock in tests/replayNamespace.ts speaks HTTP
//     routes only — the fallback keeps every existing test green).
//
// Read-semantics contract (deliberate, from the optional/strict split in
// doFacade.ts): a read may answer `null` for "card absent" (no DO row), but
// an infrastructure failure must NEVER be reported as a valid card state —
// it throws, and the caller answers 5xx. A falsy balance for a broken
// storage layer would be a financial-correctness bug.
//
// Scope: this spike implements ONE read-only operation (getBalance). Writes
// stay on the HTTP facade until the ledger model runs against the RPC
// surface (see docs/engineering-campaign/DECISIONS.md M-007).

import { doOptionalGet } from "./doFacade.js";
import type { BalanceResult } from "../types/core.js";
import type { Env } from "../types/core.js";

/** What a card store answers for a balance read: `null` = card absent, never for infrastructure failure. */
export type CardBalance = { balance: number } | null;

/** The application-facing card store. Implementations MUST distinguish absent from failed. */
export interface CardStore {
  /**
   * The card's balance. `null` when the card does not exist; throws when the
   * store cannot answer (the caller must surface that as 5xx, not as zero).
   */
  getBalance(uidHex: string): Promise<CardBalance>;
}

/** A Durable Object stub that provides the typed RPC surface this store can use. */
interface RpcCardStub {
  fetch(input: RequestInfo, init?: RequestInit): Promise<Response>;
  getBalanceRpc(): Promise<CardBalance>;
}

/** A CARD_REPLAY namespace whose stubs may or may not carry the RPC surface. */
type CardNamespace = {
  idFromName(name: string): unknown;
  get(id: unknown): Partial<RpcCardStub> & Pick<RpcCardStub, "fetch">;
};

function cardStubFor(env: Env, uidHex: string): (Partial<RpcCardStub> & Pick<RpcCardStub, "fetch">) | null {
  const ns = env?.CARD_REPLAY as unknown as CardNamespace | undefined;
  if (!ns) return null;
  return ns.get(ns.idFromName(uidHex.toLowerCase()));
}

/**
 * Today's store: the HTTP facade, unchanged. `getBalance` here keeps its
 * deployed semantics — an absent binding or a missing card row answers the
 * fallback `{ balance: 0 }` — because existing callers depend on that shape.
 * The strict variant below is the one new callers should use.
 */
export function httpCardStore(env: Env): CardStore {
  return {
    async getBalance(uidHex: string): Promise<CardBalance> {
      // Deliberately the facade's optional read (deployed behavior).
      const result = await doOptionalGet(env, uidHex, "/balance", { balance: 0 });
      return { balance: result.balance ?? 0 };
    },
  };
}

/**
 * The RPC store: typed Durable Object RPC when the stub provides it, facade
 * fallback otherwise. Semantics are STRICTER than the deployed HTTP read:
 * absent card answers `null`; a non-ok answer or a missing binding throws —
 * a caller cannot mistake a broken store for a zero-balance card.
 */
export function rpcCardStore(env: Env): CardStore {
  return {
    async getBalance(uidHex: string): Promise<CardBalance> {
      const stub = cardStubFor(env, uidHex);
      if (!stub) {
        throw new Error("card store unavailable: no CARD_REPLAY binding");
      }
      if (typeof stub.getBalanceRpc === "function") {
        // The Durable Object answers null for a card with no row.
        return await stub.getBalanceRpc();
      }
      // Fallback: the HTTP facade, with strict semantics.
      const response = await stub.fetch("https://card-replay.internal/balance");
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new Error(`card store read failed: ${response.status}`);
      }
      const payload = (await response.json()) as { balance?: number };
      return { balance: payload.balance ?? 0 };
    },
  };
}
