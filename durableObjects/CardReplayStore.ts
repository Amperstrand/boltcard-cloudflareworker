import { DurableObject } from "cloudflare:workers";
import { logger, getErrorMessage } from "../utils/logger.js";
import { initCardReplaySchema } from "./cardReplay/schema.js";
import { handleActivate, handleDeliverKeys, handleDiscover, handleGetCardState, handleMarkPending, handleRequestWipe, handleTerminate } from "./cardReplay/cardStateHandlers.js";
import { handleGetConfig, handleSetConfig, handleSetK2 } from "./cardReplay/configHandlers.js";
import { handleAnalytics, handleCheck, handleClaimTap, handleFindSettledInvoice, handleListTaps, handleMarkTransmitted, handleRecordRead, handleRecordTap, handleUpdateTapStatus } from "./cardReplay/tapHandlers.js";
import { handleK1Issue, handleK1Verify } from "./cardReplay/k1ChallengeHandlers.js";
import { handleCredit, handleDebit, handleGetBalance, handleListTransactions, handleVoid } from "./cardReplay/balanceHandlers.js";
import { handleExportState, handleImportState } from "./cardReplay/stateExportHandlers.js";

export class CardReplayStore extends DurableObject<Env> {
  declare state: DurableObjectState;
  declare env: Env;
  sql: SqlStorage;

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;

    state.blockConcurrencyWhile(async () => {
      initCardReplaySchema(this.sql);
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    try {
      if (request.method === "POST" && url.pathname === "/check") {
        return handleCheck(this.sql, request, false);
      }

      if (request.method === "POST" && url.pathname === "/check-readonly") {
        return handleCheck(this.sql, request, true);
      }

      if (request.method === "POST" && url.pathname === "/record-tap") {
        return handleRecordTap(this.sql, request);
      }

      if (request.method === "POST" && url.pathname === "/record-read") {
        return handleRecordRead(this.sql, request);
      }

      if (request.method === "POST" && url.pathname === "/update-tap-status") {
        return handleUpdateTapStatus(this.sql, request);
      }

      if (request.method === "POST" && url.pathname === "/mark-transmitted") {
        return handleMarkTransmitted(this.sql, request);
      }

      if (request.method === "POST" && url.pathname === "/find-settled-invoice") {
        return handleFindSettledInvoice(this.sql, request);
      }

      if (request.method === "POST" && url.pathname === "/claim-tap") {
        return handleClaimTap(this.sql, request);
      }

      if (request.method === "POST" && url.pathname === "/k1-issue") {
        return handleK1Issue(this.sql, request);
      }

      if (request.method === "POST" && url.pathname === "/k1-verify") {
        return handleK1Verify(this.sql, request);
      }

      if (request.method === "GET" && url.pathname === "/analytics") {
        return handleAnalytics(this.sql);
      }

      if (request.method === "GET" && url.pathname === "/list-taps") {
        return handleListTaps(this.sql, url);
      }

      if (request.method === "GET" && url.pathname === "/card-state") {
        return handleGetCardState(this.sql);
      }

      if (request.method === "POST" && url.pathname === "/deliver-keys") {
        return handleDeliverKeys(this.sql);
      }

      if (request.method === "POST" && url.pathname === "/activate") {
        return handleActivate(this.sql, request);
      }

      if (request.method === "POST" && url.pathname === "/terminate") {
        return handleTerminate(this.sql);
      }

      if (request.method === "POST" && url.pathname === "/request-wipe") {
        return handleRequestWipe(this.sql);
      }

      if (request.method === "GET" && url.pathname === "/get-config") {
        return handleGetConfig(this.sql);
      }

      if (request.method === "POST" && url.pathname === "/set-config") {
        return handleSetConfig(this.sql, request);
      }

      if (request.method === "POST" && url.pathname === "/debit") {
        return handleDebit(this.sql, request);
      }

      if (request.method === "POST" && url.pathname === "/credit") {
        return handleCredit(this.sql, request);
      }

      if (request.method === "POST" && url.pathname === "/void") {
        return handleVoid(this.sql, request);
      }

      if (request.method === "GET" && url.pathname === "/balance") {
        return handleGetBalance(this.sql);
      }

      if (request.method === "GET" && url.pathname === "/transactions") {
        return handleListTransactions(this.sql, url);
      }

      if (request.method === "POST" && url.pathname === "/mark-pending") {
        return handleMarkPending(this.sql, request);
      }

      if (request.method === "POST" && url.pathname === "/discover") {
        return handleDiscover(this.sql, request);
      }

      if (request.method === "POST" && url.pathname === "/set-k2") {
        return handleSetK2(this.sql, request);
      }

      if (request.method === "GET" && url.pathname === "/export-state") {
        return handleExportState(this.sql);
      }

      if (request.method === "POST" && url.pathname === "/import-state") {
        return handleImportState(this.sql, request);
      }
    } catch (err: unknown) {
      logger.error("Unhandled DO error", { path: url.pathname, error: getErrorMessage(err) });
      return Response.json({ error: "Internal error" }, { status: 500 });
    }

    return new Response("Not found", { status: 404 });
  }

  // ── Native RPC surface (P4 spike; DECISIONS.md M-007) ────────────────────
  //
  // Typed Durable Object RPC removes the HTTP serialization for these calls.
  // Scope stays READ-ONLY until the ledger model runs against the RPC
  // surface; the HTTP routes above remain the deployed path and the mock's
  // conformance target (tests/replayNamespace.ts).
  //
  // Semantics (card/cardStore.ts is the contract): `null` means the card has
  // no row — an infrastructure failure throws and must surface as 5xx, never
  // as a zero balance.

  /**
   * The card's balance, or null when this Durable Object holds no card_state
   * row (the card was never provisioned). Read-only; no serialization, no
   * URL dispatch.
   */
  async getBalanceRpc(): Promise<{ balance: number } | null> {
    const rows = this.sql.exec(
      `SELECT balance FROM card_state WHERE singleton = 1`
    ).toArray();
    const row = rows[0] as { balance: number } | undefined;
    return row === undefined ? null : { balance: row.balance };
  }
}
