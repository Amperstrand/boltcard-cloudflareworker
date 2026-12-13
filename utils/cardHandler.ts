import type * as v from "valibot";
import type { Env, SessionPayload, OpResult } from "../types/core.js";
import type { ValidateCardTapResult } from "./validateCardTap.js";
import { errorResponse, jsonResponse } from "./responses.js";
import { parseValidatedBody } from "./schemas.js";
import { validateCardTap } from "./validateCardTap.js";
import { logger, getErrorMessage } from "./logger.js";
import { recordAuditEvent } from "./auditLog.js";
import { parsePositiveInt } from "./validation.js";
import { PAYMENT_METHOD } from "./constants.js";

type ValidatedTap = Extract<ValidateCardTapResult, { ok: true }>;

export interface CardTapContext<T> {
  data: T;
  tap: ValidatedTap;
  shiftId: string;
  env: Env;
}

export async function withCardTap<T>(
  request: Request,
  env: Env,
  session: SessionPayload,
  schema: v.BaseSchema<any, T, any>,
  context: string,
  execute: (ctx: CardTapContext<T>) => Promise<Response>,
  failureMessage = "Internal error",
): Promise<Response> {
  if (request.method !== "POST") return errorResponse("Method not allowed", 405);

  const result = await parseValidatedBody<T>(request, schema);
  if (!result.ok) return errorResponse(result.error, 400);

  const { p: pHex, c: cHex } = result.data as { p?: string; c?: string };
  const tap = await validateCardTap(request, env, { pHex: pHex || "", cHex: cHex || "", context });
  if (!tap.ok) return errorResponse(tap.error, tap.status);

  if (tap.config.payment_method === PAYMENT_METHOD.CASHU) {
    return errorResponse("This card uses Cashu settlement. Use the card tap withdraw flow instead of operator-initiated charges.", 400);
  }

  const shiftId = session?.shiftId || "unknown";

  try {
    return await execute({ data: result.data, tap, shiftId, env });  } catch (error: unknown) {
    logger.error(`${context} failed`, { action: context.toLowerCase().replace(/\s+/g, "_"), error: getErrorMessage(error) });
    return errorResponse(failureMessage, 500);
  }
}

export function validateAmount(amount: unknown, env?: Env): number | Response {
  const parsed = parsePositiveInt(amount);
  if (!parsed) return errorResponse("Amount must be a positive integer", 400);

  if (env?.MAX_TOPUP_AMOUNT) {
    const max = parsePositiveInt(env.MAX_TOPUP_AMOUNT);
    if (max === null) {
      // A limit that is bound but unreadable must not disappear (C2b review, finding 2).
      logger.error("MAX_TOPUP_AMOUNT is set but is not a positive integer; refusing the operation", {
        value: env.MAX_TOPUP_AMOUNT,
      });
      return errorResponse("Server is misconfigured: the top-up limit is unreadable", 500);
    }
    if (parsed > max) {
      return errorResponse(`Amount exceeds maximum of ${max}`, 400);
    }
  }
  return parsed;
}

export function handleOpFailure(
  result: OpResult,
  action: string,
  uidHex: string,
  amount: number,
  context: string,
  fallbackMessage = "Operation failed",
): Response | null {
  if (result.ok) return null;

  const reason = (result.reason || "").toLowerCase();
  const isInsufficient = reason.includes("insufficient");
  // Lifecycle refusals are the Durable Object's (FAULT-FINDING-6a: the card was
  // terminated between the handler's state check and the write); an idempotency
  // conflict is the Durable Object refusing a key that already names a different
  // operation (FAULT-FINDING-2). Neither is an internal error.
  const isLifecycle = reason.startsWith("card has been terminated") || reason.startsWith("card is pending wipe") || reason.startsWith("card is not available");
  const isInvalidIdempotencyKey = reason.startsWith("invalid idempotency key");
  const isIdempotencyConflict = reason.startsWith("idempotency key");
  const status = isInsufficient ? 402 : isLifecycle ? 403 : isIdempotencyConflict ? 409 : isInvalidIdempotencyKey ? 400 : 500;
  const extra = result.balance != null ? { currentBalance: result.balance } : {};

  logger.warn(`${context}: operation failed`, { action, uidHex, amount, reason: result.reason, currentBalance: result.balance });
  return errorResponse(result.reason || fallbackMessage, status, extra);
}

export async function logSuccess(
  env: Env,
  action: string,
  uidHex: string,
  shiftId: string,
  details: Record<string, unknown>,
  shiftDedupeKey?: string,
): Promise<void> {
  logger.info(`${action} successful`, { action, uidHex, ...details, shiftId });
  await recordAuditEvent(env, { action, uidHex, operatorShiftId: shiftId, details, shiftDedupeKey });
}
