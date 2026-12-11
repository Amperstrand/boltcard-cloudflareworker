import { DEFAULT_FALLBACK_HOST, MISSING_PARAMS_MSG, PAYMENT_METHOD } from "../utils/constants.js";
import { getErrorMessage } from "../utils/logger.js";
import type { Env, CardConfig, TapRecordResult } from "../types/core.js";
import { logger } from "../utils/logger.js";
import { jsonResponse, errorResponse } from "../utils/responses.js";
import { recordTap, updateTapStatus } from "../replayProtection.js";
import { withdrawLifecycleRefusal } from "./lnurlHandler.js";
import { resolveLightningAddress } from "../utils/lightningAddress.js";
import { resolveCardIdentity, type ResolveResult } from "../utils/cardAuth.js";
import { isFlagOn } from "../utils/envFlags.js";

function getPosAddressPool(env: Env): string[] {
  if (env?.POS_ADDRESS_POOL) {
    return env.POS_ADDRESS_POOL.split(",").map((addr: string) => addr.trim()).filter((addr: string) => addr.length > 0);
  }
  return [];
}

function pickRandomAddress(config: CardConfig | null, env: Env): string | null {
  const configured = config?.lnurlpay?.lightning_address;
  if (configured && !configured.includes("coinos")) {
    return configured;
  }
  const pool = getPosAddressPool(env);
  if (pool.length === 0) return null;
  const idx = crypto.getRandomValues(new Uint32Array(1))[0]! % pool.length;
  return pool[idx] ?? null;
}

export function constructPayRequest(uidHex: string, pHex: string, cHex: string, counterValue: number, baseUrl: string, config: CardConfig | null, env: Env): Record<string, unknown> {
  const host = baseUrl || DEFAULT_FALLBACK_HOST;
  const callbackUrl = new URL("/lnurlp/cb", host);
  callbackUrl.searchParams.set("p", pHex);
  callbackUrl.searchParams.set("c", cHex);

  const minSendable = config?.lnurlpay?.min_sendable ?? 1000;
  const maxSendable = config?.lnurlpay?.max_sendable ?? 1000;
  const destination = pickRandomAddress(config, env);

  return {
    tag: "payRequest",
    callback: callbackUrl.toString(),
    minSendable,
    maxSendable,
    metadata: JSON.stringify([["text/plain", `${destination} - Order #${counterValue}`]]),
  };
}

export async function handleLnurlPayCallback(request: Request, env: Env): Promise<Response> {
  try {
    const url = new URL(request.url);
    const pHex = url.searchParams.get("p");
    const cHex = url.searchParams.get("c");
    const amountParam = url.searchParams.get("amount");

    if (!pHex || !cHex) {
      logger.error("Missing LNURL-pay callback parameters", { hasP: Boolean(pHex), hasC: Boolean(cHex) });
      return errorResponse(MISSING_PARAMS_MSG);
    }

    if (!amountParam) {
      return errorResponse("Missing required parameter: amount", 400);
    }

    const amountMsat = Number(amountParam);
    if (!Number.isInteger(amountMsat) || amountMsat <= 0) {
      return errorResponse("Invalid amount parameter", 400);
    }

    // requireState: the callback needs the lifecycle state for the gate below
    // (FAULT-FINDING-6c). A card without a Durable Object row resolves to the
    // documented legacy state and passes the gate.
    const auth: ResolveResult = await resolveCardIdentity(pHex, cHex, env, { context: "lnurl-pay", requireState: true, requestUrl: request.url });
    if (!auth.ok) {
      return errorResponse(auth.error, auth.status);
    }

    // Same allow-list as the LNURL-withdraw callback: a terminated or
    // wipe-requested card gets no invoice, and the upstream Lightning Address is
    // not contacted.
    const refusal = withdrawLifecycleRefusal(auth.cardState?.state);
    if (refusal) {
      logger.warn("LNURL-pay callback refused — card not available", { uidHex: auth.uidHex, reason: refusal.reason });
      return errorResponse(refusal.reason, refusal.status);
    }

    const { uidHex, counterValue, config } = auth;

    if (config.payment_method !== PAYMENT_METHOD.LNURLPAY) {
      return errorResponse(`Unsupported payment method: ${config.payment_method}`, 400);
    }

    const lightningAddress = pickRandomAddress(config, env);
    if (typeof lightningAddress !== "string" || !lightningAddress) {
      return errorResponse("No Lightning Address available", 503);
    }

    const minSendable = config.lnurlpay?.min_sendable ?? 1000;
    const maxSendable = config.lnurlpay?.max_sendable ?? 1000;
    if (amountMsat < minSendable || amountMsat > maxSendable) {
      return errorResponse(`Amount ${amountMsat} is outside allowed range ${minSendable}-${maxSendable}`, 400);
    }

    try {
      const tapResult: TapRecordResult = await recordTap(env, uidHex, counterValue, {
        amountMsat: amountMsat,
        userAgent: request.headers.get("user-agent") || null,
        requestUrl: request.url,
      });
      if (!tapResult.accepted) {
        // DESIGN DECISION: Replay enforcement disabled by default — LNURL-pay
        // callbacks may be retried by the wallet on network errors. Double-
        // spend is prevented by the atomic bolt11 claim in the DO (claimTap),
        // not by counter enforcement.
        //
        // REPLAY_ENFORCE (audit #10, default OFF): reject the replayed
        // counter with 409 instead (SPEC.md:39 / Go reference behavior).
        if (isFlagOn(env.REPLAY_ENFORCE)) {
          logger.warn("LNURL-pay callback replay detected — rejecting (REPLAY_ENFORCE)", {
            uidHex,
            counterValue,
            lastCounter: tapResult.lastCounter,
            reason: tapResult.reason,
          });
          return errorResponse("Counter replay detected — callback rejected (REPLAY_ENFORCE)", 409);
        }
        logger.warn("LNURL-pay callback replay detected — continuing (replay enforcement disabled by design, see AGENTS.md)", {
          uidHex,
          counterValue,
          lastCounter: tapResult.lastCounter,
          reason: tapResult.reason,
        });
      }
    } catch (error: unknown) {
      logger.error("LNURL-pay callback tap recording failed", {
        uidHex,
        counterValue,
        error: getErrorMessage(error),
      });
      return errorResponse("Replay protection unavailable", 500);
    }

    const invoice: { pr: string; routes: never[] } = await resolveLightningAddress(lightningAddress, amountMsat);

    await updateTapStatus(env, uidHex, counterValue, invoice.pr ? "completed" : "failed").catch((e: unknown) => logger.warn("Failed to update tap status", { uidHex, error: getErrorMessage(e) }));

    return jsonResponse(invoice);
  } catch (error: unknown) {
    logger.error("Error handling LNURL-pay callback", { error: getErrorMessage(error) });
    return errorResponse("Internal error", 500);
  }
}
