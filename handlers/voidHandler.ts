import { renderVoidPage } from "../templates/voidPage.js";
import type { SessionPayload, VoidResult, ListTransactionsResult, Transaction } from "../types/core.js";
import { getErrorMessage } from "../utils/logger.js";
import type { Env } from "../types/core.js";
import { getCurrencyLabel } from "../utils/currency.js";
import { htmlResponse, jsonResponse, errorResponse } from "../utils/responses.js";
import { voidTransaction, listTransactions, exportCardState } from "../replayProtection.js";
import { validateCardTap, type ValidateCardTapResult } from "../utils/validateCardTap.js";
import { logger } from "../utils/logger.js";
import { getRequestOrigin, parsePositiveInt } from "../utils/validation.js";
import { recordAuditEvent } from "../utils/auditLog.js";
import { parseValidatedBody, voidBodySchema, type VoidBody } from "../utils/schemas.js";

export function isPosChargeTransaction(t: Pick<Transaction, "amount" | "note">): boolean {
  return t.amount < 0 && typeof t.note === "string" && t.note.startsWith("pos:");
}

export function isVoidablePosCharge(t: Pick<Transaction, "amount" | "note" | "voided_at">): boolean {
  return isPosChargeTransaction(t) && !t.voided_at;
}

export function handleVoidPage(request: Request, env: Env): Response {
  const host = getRequestOrigin(request);
  const currencyLabel = getCurrencyLabel(env);
  return htmlResponse(renderVoidPage({ host, currencyLabel }));
}

async function findCardTransaction(env: Env, uidHex: string, txnId: number): Promise<Pick<Transaction, "id" | "amount" | "note" | "voided_at"> | null> {
  const txData: ListTransactionsResult = await listTransactions(env, uidHex, 200);
  const recent = txData.transactions || [];
  const found = recent.find((t: Transaction) => t.id === txnId);
  if (found) return found;
  if (recent.length < 200) return null;

  const exported = await exportCardState(env, uidHex);
  const match = (exported.transactions || []).find((row) => Number(row.id) === txnId);
  if (!match) return null;
  return {
    id: Number(match.id),
    amount: Number(match.amount),
    note: typeof match.note === "string" ? match.note : null,
    voided_at: typeof match.voided_at === "number" ? match.voided_at : null,
  };
}

export async function handleVoidApply(request: Request, env: Env, session: SessionPayload): Promise<Response> {
  if (request.method !== "POST") return errorResponse("Method not allowed", 405);
  const result = await parseValidatedBody<VoidBody>(request, voidBodySchema);
  if (!result.ok) return errorResponse(result.error, 400);
  const { p: pHex, c: cHex, transactionId } = result.data;

  const txnId = parsePositiveInt(transactionId);
  if (!txnId) return errorResponse("Transaction ID must be a positive integer", 400);

  const tap: ValidateCardTapResult = await validateCardTap(request, env, { pHex: pHex || "", cHex: cHex || "", context: "Void" });
  if (!tap.ok) return errorResponse(tap.error, tap.status);

  const shiftId: string = session?.shiftId || "unknown";

  try {
    const target = await findCardTransaction(env, tap.uidHex, txnId);
    if (!target) {
      return errorResponse("Transaction not found", 400);
    }
    if (target.voided_at) {
      return errorResponse("Transaction already voided", 400);
    }
    if (!isPosChargeTransaction(target)) {
      return errorResponse("Only POS charges can be voided", 400);
    }

    const voidResult: VoidResult = await voidTransaction(env, tap.uidHex, txnId);
    if (!voidResult.ok) {
      return errorResponse(voidResult.reason || "Void failed", 400);
    }

    logger.info("Void successful", { action: "void", uidHex: tap.uidHex, transactionId: txnId, voidAmountMsat: voidResult.newTransaction?.amount != null ? Math.round(voidResult.newTransaction.amount / 1000) * 1000 : null, shiftId });
    await recordAuditEvent(env, { action: "void", uidHex: tap.uidHex, operatorShiftId: shiftId, details: { voidedTxnId: txnId, amount: voidResult.newTransaction?.amount, balance: voidResult.balance } });

    return jsonResponse({
      success: true,
      voidedTxnId: txnId,
      amount: voidResult.newTransaction?.amount,
      balance: voidResult.balance,
    });
  } catch (error: unknown) {
    logger.error("Void: unexpected error", { action: "void", uidHex: tap.uidHex, transactionId: txnId, error: getErrorMessage(error) });
    return errorResponse("Void failed", 500);
  }
}

export async function handleVoidTransactions(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const pHex = url.searchParams.get("p") || "";
  const cHex = url.searchParams.get("c") || "";

  const tap: ValidateCardTapResult = await validateCardTap(request, env, { pHex, cHex, context: "Void lookup" });
  if (!tap.ok) return errorResponse(tap.error, tap.status);

  try {
    const txData: ListTransactionsResult = await listTransactions(env, tap.uidHex, 20);
    const charges = (txData.transactions || []).filter(isVoidablePosCharge);
    return jsonResponse({ transactions: charges, uid: tap.uidHex });
  } catch (error: unknown) {
    logger.error("Void transactions lookup failed", { action: "void_lookup", error: getErrorMessage(error) });
    return errorResponse("Lookup failed", 500);
  }
}
