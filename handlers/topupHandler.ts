import { getCurrencyLabel } from "../utils/currency.js";
import type { SessionPayload } from "../types/core.js";
import type { Env } from "../types/core.js";
import { htmlResponse, jsonResponse, errorResponse } from "../utils/responses.js";
import { creditCard } from "../card/balance.js";
import { renderTopupPage } from "../templates/topupPage.js";
import { getRequestOrigin } from "../utils/validation.js";
import { topupBodySchema, type TopupBody } from "../utils/schemas.js";
import { withCardTap, validateAmount, handleOpFailure, logSuccess } from "../utils/cardHandler.js";
import { logger } from "../utils/logger.js";

export function handleTopupPage(request: Request, env: Env): Response {
  const host = getRequestOrigin(request);
  const currencyLabel = getCurrencyLabel(env);
  return htmlResponse(renderTopupPage({ host, currencyLabel }));
}

export async function handleTopupApply(request: Request, env: Env, session: SessionPayload): Promise<Response> {
  return withCardTap<TopupBody>(request, env, session, topupBodySchema, "Top-up", async ({ data, tap, shiftId, env }) => {
    const amountOrError = validateAmount(data.amount, env);
    if (amountOrError instanceof Response) return amountOrError;
    const parsedAmount = amountOrError;

    const note = `topup:${shiftId}`;
    const result = await creditCard(env, tap.uidHex, parsedAmount, note, data.idempotencyKey);

    const failure = handleOpFailure(result, "topup", tap.uidHex, parsedAmount, "Top-up", "Credit failed");
    if (failure) return failure;

    const newBalance = result.balance ?? 0;
    // A retry whose first attempt committed but whose answer was lost. The
    // ledger already holds this operation; the Durable Object returned the
    // original result. The audit entry is written here (the first attempt
    // never got this far), so the ledger is exactly-once and the audit log
    // at-least-once. The shift summary counts the operation once: its record
    // is named after the idempotency key (PAYMENT-INTENTS.md §1).
    const replayed = result.idempotentReplay === true;
    if (replayed) {
      logger.warn("Top-up retry absorbed: the operation was already applied", { action: "topup", uidHex: tap.uidHex, amount: parsedAmount, shiftId });
    }
    const replayDetail = replayed ? { idempotentReplay: true } : {};
    const shiftDedupeKey = data.idempotencyKey ? `${tap.uidHex}:topup:${data.idempotencyKey}` : undefined;
    await logSuccess(env, "topup", tap.uidHex, shiftId, { amount: parsedAmount, balance: newBalance, ...replayDetail }, shiftDedupeKey);

    return jsonResponse({ success: true, amount: parsedAmount, balance: newBalance, note, ...replayDetail });
  }, "Top-up failed");
}
