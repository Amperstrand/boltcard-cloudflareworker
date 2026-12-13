import { jsonResponse, errorResponse } from "../utils/responses.js";
import { parseValidatedBody, cardTapBodySchema, type CardTapBody } from "../utils/schemas.js";
import { getErrorMessage } from "../utils/logger.js";
import type { Env, BalanceResult } from "../types/core.js";
import { getBalance } from "../replayProtection.js";
import { validateCardTap, type ValidateCardTapResult } from "../utils/validateCardTap.js";
import { logger } from "../utils/logger.js";
import { PAYMENT_METHOD, FETCH_TIMEOUT_MS } from "../utils/constants.js";
import { getUidConfig } from "../getUidConfig.js";

export async function handleBalanceCheck(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return errorResponse("Method not allowed", 405);
  const result = await parseValidatedBody<CardTapBody>(request, cardTapBodySchema);
  if (!result.ok) return errorResponse(result.error, 400);
  const { p: pHex, c: cHex } = result.data;

  const tap: ValidateCardTapResult = await validateCardTap(request, env, { pHex: pHex || "", cHex: cHex || "", context: "Balance check" });
  if (!tap.ok) return errorResponse(tap.error, tap.status);

  const config = tap.config;
  if (config.payment_method === PAYMENT_METHOD.CASHU && config.cashu?.backend_url) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const upstream = new URL(config.cashu.backend_url);
      upstream.searchParams.set("p", pHex || "");
      upstream.searchParams.set("c", cHex || "");
      const resp = await fetch(upstream.toString(), {
        method: "GET",
        signal: controller.signal,
        redirect: "manual",
      });
      // An error status is not an empty card: answer the failure instead of a balance of zero.
      if (!resp.ok) {
        logger.warn("Cashu backend refused the balance check", { uidHex: tap.uidHex, status: resp.status });
        return errorResponse("Cashu backend error", 502);
      }
      let onAbort: (() => void) | undefined;
      const abortPromise = new Promise<never>((_, reject) => {
        if (controller.signal.aborted) {
          void resp.body?.cancel().catch(() => {});
          reject(new DOMException("The operation was aborted.", "AbortError"));
          return;
        }
        onAbort = () => {
          void resp.body?.cancel().catch(() => {});
          reject(new DOMException("The operation was aborted.", "AbortError"));
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
      });
      let data: Record<string, unknown>;
      try {
        data = await Promise.race([
          resp.json() as Promise<Record<string, unknown>>,
          abortPromise,
        ]);
      } finally {
        if (onAbort) {
          controller.signal.removeEventListener("abort", onAbort);
        }
      }
      if (data.status === "ERROR") {
        return jsonResponse({ success: false, balance: 0, reason: data.reason || "Cashu backend error" });
      }
      const maxWithdrawable = typeof data.maxWithdrawable === "number" ? data.maxWithdrawable : 0;
      return jsonResponse({ success: true, balance: maxWithdrawable, uidHex: tap.uidHex, source: "cashu" });
    } catch (error: unknown) {
      logger.error("Cashu balance check failed", { uidHex: tap.uidHex, error: getErrorMessage(error) });
      return errorResponse("Failed to reach Cashu backend", 502);
    } finally {
      clearTimeout(timeoutId);
    }
  }

  try {
    const balanceData: BalanceResult = await getBalance(env, tap.uidHex);
    return jsonResponse({ success: true, balance: balanceData.balance, uidHex: tap.uidHex });
  } catch (error: unknown) {
    logger.error("Balance check failed", { uidHex: tap.uidHex, error: getErrorMessage(error) });
    return errorResponse("Failed to retrieve balance", 500);
  }
}
