import { jsonResponse, errorResponse } from "../utils/responses.js";
import type { SessionPayload } from "../types/core.js";
import type { Env } from "../types/core.js";
import { debitCard } from "../card/balance.js";
import { recordAuditEvent } from "../utils/auditLog.js";
import { posChargeBodySchema, type PosChargeBody } from "../utils/schemas.js";
import { withCardTap, validateAmount, handleOpFailure, logSuccess } from "../utils/cardHandler.js";
import { logger } from "../utils/logger.js";

export async function handlePosCharge(request: Request, env: Env, session: SessionPayload): Promise<Response> {
  return withCardTap<PosChargeBody>(request, env, session, posChargeBodySchema, "POS charge", async ({ data, tap, shiftId, env }) => {
    const terminalId = data.terminalId || "unknown";

    const amountOrError = validateAmount(data.amount, env);
    if (amountOrError instanceof Response) return amountOrError;
    const parsedAmount = amountOrError;

    const noteParts: string[] = ["pos", shiftId, terminalId];
    if (data.items && data.items.length > 0) {
      // "<name>:<qty>@<unit price>": a line that carries no price has no "@" part.
      noteParts.push(data.items.map((i) => `${i.name || "item"}:${i.qty || 1}${typeof i.price === "number" ? `@${i.price}` : ""}`).join(","));
    }
    const note = noteParts.join(":");

    const result = await debitCard(env, tap.uidHex, tap.counterValue, parsedAmount, note, data.idempotencyKey);

    const failure = handleOpFailure(result, "pos_charge", tap.uidHex, parsedAmount, "POS charge", "Debit failed");
    if (failure) return failure;

    const newBalance = result.balance ?? 0;
    // A retry whose first attempt committed but whose answer was lost: the
    // Durable Object returned the original transaction and applied nothing a
    // second time. See handlers/topupHandler.ts and PAYMENT-INTENTS.md §1.
    const replayed = result.idempotentReplay === true;
    if (replayed) {
      logger.warn("POS charge retry absorbed: the operation was already applied", { action: "pos_charge", uidHex: tap.uidHex, amount: parsedAmount, shiftId, terminalId });
    }
    const replayDetail = replayed ? { idempotentReplay: true } : {};
    const shiftDedupeKey = data.idempotencyKey ? `${tap.uidHex}:pos_charge:${data.idempotencyKey}` : undefined;
    await logSuccess(env, "pos_charge", tap.uidHex, shiftId, { amount: parsedAmount, balance: newBalance, terminalId, ...replayDetail }, shiftDedupeKey);

    return jsonResponse({
      success: true,
      amount: parsedAmount,
      balance: newBalance,
      txnId: result.transaction?.id || null,
      note,
      ...replayDetail,
    });
  }, "Charge failed");
}
