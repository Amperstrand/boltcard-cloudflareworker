import { describe, it, expect, vi, beforeEach } from "vitest";
import { handleVoidApply, handleVoidTransactions, isPosChargeTransaction, isVoidablePosCharge } from "../handlers/voidHandler.js";
import type { Env, SessionPayload, VoidResult, ListTransactionsResult } from "../types/core.js";
import { createMockKV } from "./testHelpers.js";

const BASE_URL = "https://boltcardpoc.psbt.me";
const VOID_APPLY_URL = `${BASE_URL}/operator/void/apply`;
const VOID_TXN_URL = `${BASE_URL}/operator/void/transactions`;

const session: SessionPayload = {
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 43200,
  shiftId: "test-shift-void",
};

function makeEnv(): Env {
  return {
    UID_CONFIG: createMockKV(),
    CARD_REPLAY: {} as DurableObjectNamespace,
    __TEST_OPERATOR_SESSION: session,
    WORKER_ENV: "test",
  } satisfies Env;
}

// Mock modules
vi.mock("../replayProtection.js", () => ({
  voidTransaction: vi.fn(),
  listTransactions: vi.fn(),
  exportCardState: vi.fn(),
}));

vi.mock("../utils/validateCardTap.js", () => ({
  validateCardTap: vi.fn(),
}));

vi.mock("../utils/auditLog.js", () => ({
  recordAuditEvent: vi.fn(),
}));

import { voidTransaction, listTransactions, exportCardState } from "../replayProtection.js";
import { validateCardTap } from "../utils/validateCardTap.js";
import { recordAuditEvent } from "../utils/auditLog.js";

const mockVoidTransaction = vi.mocked(voidTransaction);
const mockListTransactions = vi.mocked(listTransactions);
const mockExportCardState = vi.mocked(exportCardState);
const mockValidateCardTap = vi.mocked(validateCardTap);
const mockRecordAuditEvent = vi.mocked(recordAuditEvent);

const UID = "04a39493cc8680";

const TAP_OK = {
  ok: true as const,
  uidHex: UID,
  counterValue: 5,
  activeVersion: 1,
  config: { K2: "abc", payment_method: "fakewallet" as const },
  cardState: { state: "active", balance: 5000 } as never,
};

/** A POS charge as handlers/posChargeHandler.ts writes it: note `pos:<shift>:<terminal>`. */
const POS_CHARGE = { id: 42, counter: 5, amount: -1000, balance_after: 4000, created_at: 1000, note: "pos:shift-1:term-1", voided_at: null };
/** An LNURL withdrawal as handlers/lnurlHandler.ts writes it. */
const WITHDRAWAL = { id: 43, counter: 6, amount: -250, balance_after: 3750, created_at: 1001, note: "Payment: 250 units", voided_at: null };
/** A debit row older than the type marker (or planted by a restore). */
const UNTYPED_DEBIT = { id: 44, counter: 7, amount: -100, balance_after: 3650, created_at: 1002, note: "legacy-debit", voided_at: null };

const EMPTY_EXPORT = { version: 1, exported_at: 0, replay_state: null, card_state: null, card_config: null, taps: [], transactions: [] };

function makeApplyRequest(body: Record<string, unknown>): Request {
  return new Request(VOID_APPLY_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// ─── type predicates ─────────────────────────────────────────────

describe("void type predicates", () => {
  it("recognises only negative rows whose note carries the POS marker", () => {
    expect(isPosChargeTransaction(POS_CHARGE)).toBe(true);
    expect(isPosChargeTransaction(WITHDRAWAL)).toBe(false);
    expect(isPosChargeTransaction(UNTYPED_DEBIT)).toBe(false);
    expect(isPosChargeTransaction({ ...POS_CHARGE, amount: 1000 })).toBe(false);
    expect(isPosChargeTransaction({ ...POS_CHARGE, note: null })).toBe(false);
  });

  it("lists a POS charge until it is voided", () => {
    expect(isVoidablePosCharge(POS_CHARGE)).toBe(true);
    expect(isVoidablePosCharge({ ...POS_CHARGE, voided_at: 1003 })).toBe(false);
    expect(isVoidablePosCharge(WITHDRAWAL)).toBe(false);
  });
});

// ─── handleVoidApply ─────────────────────────────────────────────

describe("handleVoidApply", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListTransactions.mockResolvedValue({ transactions: [POS_CHARGE] });
    mockExportCardState.mockResolvedValue(EMPTY_EXPORT);
    mockValidateCardTap.mockResolvedValue(TAP_OK);
  });

  it("successful void returns success with voided txn ID and balance", async () => {
    const env = makeEnv();
    const voidResult: VoidResult = {
      ok: true,
      balance: 6000,
      newTransaction: { id: 99, amount: 1000, balance_after: 6000, created_at: Date.now() },
    };
    mockVoidTransaction.mockResolvedValue(voidResult);

    const req = makeApplyRequest({ p: "a".repeat(32), c: "b".repeat(16), transactionId: "42" });
    const resp = await handleVoidApply(req, env, session);
    expect(resp.status).toBe(200);
    const json = (await resp.json()) as Record<string, unknown>;
    expect(json.success).toBe(true);
    expect(json.voidedTxnId).toBe(42);
    expect(json.balance).toBe(6000);
    expect(json.amount).toBe(1000);
    expect(mockVoidTransaction).toHaveBeenCalledWith(env, UID, 42);
  });

  it("returns 400 for missing transaction ID", async () => {
    const env = makeEnv();
    const req = makeApplyRequest({ p: "a".repeat(32), c: "b".repeat(16) });
    const resp = await handleVoidApply(req, env, session);
    expect(resp.status).toBe(400);
    expect(mockVoidTransaction).not.toHaveBeenCalled();
  });

  it("returns 400 for non-numeric transaction ID", async () => {
    const env = makeEnv();
    const req = makeApplyRequest({ p: "a".repeat(32), c: "b".repeat(16), transactionId: "abc" });
    const resp = await handleVoidApply(req, env, session);
    expect(resp.status).toBe(400);
    expect(mockVoidTransaction).not.toHaveBeenCalled();
  });

  it("returns error when card tap validation fails", async () => {
    const env = makeEnv();
    mockValidateCardTap.mockResolvedValue({
      ok: false,
      status: 403,
      error: "Card authentication failed",
    });

    const req = makeApplyRequest({ p: "a".repeat(32), c: "b".repeat(16), transactionId: "42" });
    const resp = await handleVoidApply(req, env, session);
    expect(resp.status).toBe(403);
    expect(mockVoidTransaction).not.toHaveBeenCalled();
  });

  it("returns 400 without calling the Durable Object void for an unknown transaction ID", async () => {
    const env = makeEnv();
    mockListTransactions.mockResolvedValue({ transactions: [] });

    const req = makeApplyRequest({ p: "a".repeat(32), c: "b".repeat(16), transactionId: "99" });
    const resp = await handleVoidApply(req, env, session);
    expect(resp.status).toBe(400);
    const json = (await resp.json()) as Record<string, unknown>;
    expect(json.error).toBe("Transaction not found");
    expect(mockVoidTransaction).not.toHaveBeenCalled();
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  it("returns 400 and never voids when the target is an LNURL withdrawal", async () => {
    const env = makeEnv();
    mockListTransactions.mockResolvedValue({ transactions: [WITHDRAWAL] });

    const req = makeApplyRequest({ p: "a".repeat(32), c: "b".repeat(16), transactionId: "43" });
    const resp = await handleVoidApply(req, env, session);
    expect(resp.status).toBe(400);
    const json = (await resp.json()) as Record<string, unknown>;
    expect(json.error).toBe("Only POS charges can be voided");
    expect(mockVoidTransaction).not.toHaveBeenCalled();
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  it("returns 400 and never voids an untyped (legacy) debit row", async () => {
    const env = makeEnv();
    mockListTransactions.mockResolvedValue({ transactions: [UNTYPED_DEBIT] });

    const req = makeApplyRequest({ p: "a".repeat(32), c: "b".repeat(16), transactionId: "44" });
    const resp = await handleVoidApply(req, env, session);
    expect(resp.status).toBe(400);
    expect(mockVoidTransaction).not.toHaveBeenCalled();
  });

  it("returns 400 for a credit row (top-up, refund or void reversal)", async () => {
    const env = makeEnv();
    mockListTransactions.mockResolvedValue({ transactions: [{ ...POS_CHARGE, id: 45, amount: 1000 }] });

    const req = makeApplyRequest({ p: "a".repeat(32), c: "b".repeat(16), transactionId: "45" });
    const resp = await handleVoidApply(req, env, session);
    expect(resp.status).toBe(400);
    expect(mockVoidTransaction).not.toHaveBeenCalled();
  });

  it("reports an already-voided charge with 400 before calling the Durable Object", async () => {
    const env = makeEnv();
    mockListTransactions.mockResolvedValue({ transactions: [{ ...POS_CHARGE, voided_at: 1003 }] });

    const req = makeApplyRequest({ p: "a".repeat(32), c: "b".repeat(16), transactionId: "42" });
    const resp = await handleVoidApply(req, env, session);
    expect(resp.status).toBe(400);
    const json = (await resp.json()) as Record<string, unknown>;
    expect(json.error).toBe("Transaction already voided");
    expect(mockVoidTransaction).not.toHaveBeenCalled();
  });

  it("looks beyond the 200 most recent rows through the full export", async () => {
    const env = makeEnv();
    mockListTransactions.mockResolvedValue({ transactions: Array.from({ length: 200 }, (_, i) => ({ ...POS_CHARGE, id: 1000 - i })) });
    mockExportCardState.mockResolvedValue({
      ...EMPTY_EXPORT,
      transactions: [{ id: "42", amount: "-1000", balance_after: 4000, created_at: 1000, note: "pos:shift-1:term-1", voided_at: null }],
    });
    mockVoidTransaction.mockResolvedValue({ ok: true, balance: 6000 });

    const req = makeApplyRequest({ p: "a".repeat(32), c: "b".repeat(16), transactionId: "42" });
    const resp = await handleVoidApply(req, env, session);
    expect(resp.status).toBe(200);
    expect(mockExportCardState).toHaveBeenCalledWith(env, UID);
    expect(mockVoidTransaction).toHaveBeenCalledWith(env, UID, 42);
  });

  it("does not read the full export when fewer than 200 rows exist", async () => {
    const env = makeEnv();
    mockListTransactions.mockResolvedValue({ transactions: [POS_CHARGE] });

    const req = makeApplyRequest({ p: "a".repeat(32), c: "b".repeat(16), transactionId: "99" });
    const resp = await handleVoidApply(req, env, session);
    expect(resp.status).toBe(400);
    expect(mockExportCardState).not.toHaveBeenCalled();
  });

  it("maps a refusal that raced ahead of the pre-check to 400", async () => {
    const env = makeEnv();
    mockVoidTransaction.mockResolvedValue({
      ok: false,
      reason: "Transaction already voided",
    });

    const req = makeApplyRequest({ p: "a".repeat(32), c: "b".repeat(16), transactionId: "42" });
    const resp = await handleVoidApply(req, env, session);
    expect(resp.status).toBe(400);
    const json = (await resp.json()) as Record<string, unknown>;
    expect(json.success).toBe(false);
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  it("records audit event on success", async () => {
    const env = makeEnv();
    mockVoidTransaction.mockResolvedValue({
      ok: true,
      balance: 6000,
      newTransaction: { id: 100, amount: 1000, balance_after: 6000, created_at: Date.now() },
    });

    const req = makeApplyRequest({ p: "a".repeat(32), c: "b".repeat(16), transactionId: "42" });
    await handleVoidApply(req, env, session);
    expect(mockRecordAuditEvent).toHaveBeenCalledOnce();
    const callArgs = mockRecordAuditEvent.mock.calls[0]!;
    expect(callArgs[1].action).toBe("void");
    expect(callArgs[1].uidHex).toBe(UID);
  });

  it("returns 405 for non-POST method", async () => {
    const env = makeEnv();
    const req = new Request(VOID_APPLY_URL, { method: "GET" });
    const resp = await handleVoidApply(req, env, session);
    expect(resp.status).toBe(405);
  });

  it("returns 500 on unexpected error from voidTransaction", async () => {
    const env = makeEnv();
    mockVoidTransaction.mockRejectedValue(new Error("DO unavailable"));

    const req = makeApplyRequest({ p: "a".repeat(32), c: "b".repeat(16), transactionId: "42" });
    const resp = await handleVoidApply(req, env, session);
    expect(resp.status).toBe(500);
  });
});

// ─── handleVoidTransactions ─────────────────────────────────────

describe("handleVoidTransactions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockValidateCardTap.mockResolvedValue(TAP_OK);
  });

  it("lists only the unvoided POS charges, newest first", async () => {
    const env = makeEnv();
    const txData: ListTransactionsResult = {
      transactions: [
        { id: 5, counter: 9, amount: 300, balance_after: 4300, created_at: 5000, note: "refund:shift-1" },
        { id: 4, counter: 8, amount: -250, balance_after: 4000, created_at: 4000, note: "Payment: 250 units" },
        { id: 3, counter: 7, amount: -300, balance_after: 4250, created_at: 3000, note: "pos:shift-1:term-1", voided_at: 3001 },
        { id: 2, counter: 6, amount: -200, balance_after: 4550, created_at: 2000, note: "legacy-debit" },
        { id: 1, counter: 5, amount: -500, balance_after: 4750, created_at: 1000, note: "pos:shift-1:term-1" },
      ],
    };
    mockListTransactions.mockResolvedValue(txData);

    const req = new Request(`${VOID_TXN_URL}?p=${"a".repeat(32)}&c=${"b".repeat(16)}`);
    const resp = await handleVoidTransactions(req, env);
    expect(resp.status).toBe(200);
    const json = (await resp.json()) as { uid: string; transactions: Array<{ id: number; amount: number }> };
    expect(json.uid).toBe(UID);
    expect(json.transactions.map((t) => ({ id: t.id, amount: t.amount }))).toEqual([{ id: 1, amount: -500 }]);
  });

  it("returns an empty list when the card holds no voidable POS charge", async () => {
    const env = makeEnv();
    mockListTransactions.mockResolvedValue({
      transactions: [
        { id: 2, counter: 2, amount: -250, balance_after: 750, created_at: 2000, note: "Payment: 250 units" },
        { id: 1, counter: null, amount: 1000, balance_after: 1000, created_at: 1000, note: "topup:shift-1" },
      ],
    });

    const req = new Request(`${VOID_TXN_URL}?p=${"a".repeat(32)}&c=${"b".repeat(16)}`);
    const resp = await handleVoidTransactions(req, env);
    const json = (await resp.json()) as { transactions: unknown[] };
    expect(json.transactions).toEqual([]);
  });

  it("returns error when card tap validation fails", async () => {
    const env = makeEnv();
    mockValidateCardTap.mockResolvedValue({
      ok: false,
      status: 403,
      error: "Card authentication failed",
    });

    const req = new Request(`${VOID_TXN_URL}?p=${"a".repeat(32)}&c=${"b".repeat(16)}`);
    const resp = await handleVoidTransactions(req, env);
    expect(resp.status).toBe(403);
  });

  it("returns 500 on unexpected error", async () => {
    const env = makeEnv();
    mockListTransactions.mockRejectedValue(new Error("DO error"));

    const req = new Request(`${VOID_TXN_URL}?p=${"a".repeat(32)}&c=${"b".repeat(16)}`);
    const resp = await handleVoidTransactions(req, env);
    expect(resp.status).toBe(500);
  });
});
