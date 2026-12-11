import { logger } from "../utils/logger.js";
import { getErrorMessage } from "../utils/logger.js";
import type { CardConfig, ClaimTapResult, Env, OpResult, TapRecordResult } from "../types/core.js";
import type { ResolveResult } from "../utils/cardAuth.js";
import { jsonResponse, errorResponse } from "../utils/responses.js";
import { CARD_STATE, CLN_REST_PAY_PATH, PAYMENT_METHOD, UID_VALIDATION_MSG, canWithdraw } from "../utils/constants.js";
import { recordTap, updateTapStatus, debitCard, claimTap, verifyK1Challenge, k1FreshTtlSeconds } from "../replayProtection.js";
import { decodeBolt11Amount } from "../utils/bolt11.js";
import { resolveCardIdentity } from "../utils/cardAuth.js";
import { parsePositiveInt } from "../utils/validation.js";
import { isFlagOn } from "../utils/envFlags.js";

/**
 * Lifecycle gate of the LNURL callbacks — an ALLOW-LIST (canWithdraw): a state
 * the Worker does not know — a state string planted through a state import — is
 * refused like the two documented blocked states, with a reason that does not
 * echo it. Shared by /boltcards/api/v1/lnurl/cb and /lnurlp/cb (FAULT-FINDING-6c).
 */
export function withdrawLifecycleRefusal(cardStateName: string | undefined): { status: number; reason: string } | null {
  if (cardStateName && canWithdraw(cardStateName)) return null;
  if (cardStateName === CARD_STATE.TERMINATED) {
    return { status: 403, reason: "Card has been terminated. Re-activate to use." };
  }
  if (cardStateName === CARD_STATE.WIPE_REQUESTED) {
    return { status: 403, reason: "Card is pending wipe. Complete wipe and re-activate to use." };
  }
  return { status: 403, reason: "Card is not available for withdrawal." };
}

export async function handleLnurlpPayment(request: Request, env: Env): Promise<Response> {
  try {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const lnurlpBase = "/boltcards/api/v1/lnurl/cb";
    
    let p: string | undefined;
    let c: string | undefined;
    let k1Challenge: string | undefined;

    if (request.method === "POST") {
      return errorResponse("Method Not Allowed", 405);
    } else if (request.method === "GET") {
      const extra: string[] = pathname.slice(lnurlpBase.length).split("/").filter(Boolean);
      if (extra.length >= 1) {
        p = extra[0];
      }

      const params = url.searchParams;
      const k1 = params.get("k1");
      if (!k1) {
        return jsonResponse({ status: "ERROR", reason: "Missing k1 parameter in query string" }, 400);
      }

      if (!p) {
        const k1Params = new URLSearchParams(k1);
        p = k1Params.get("p") || undefined;
        c = k1Params.get("c") || undefined;
        if (!p || !c) {
          return jsonResponse({ status: "ERROR", reason: "Invalid k1 format, missing p or c" }, 400);
        }
      } else if (isFlagOn(env.K1_FRESH)) {
        // K1_FRESH (audit #13): k1 is the random challenge issued at step 1
        // (NOT the card CMAC). Keep c undefined; identity resolves with
        // skipCmac and the challenge is verified against the card DO below —
        // possession of the unguessable, single-use, TTL-bound k1 is the
        // callback authorization (Go parity: lnurlw_callback.go).
        k1Challenge = k1;
      } else {
        c = k1;
      }

      logger.trace("Parsed LNURL callback GET params", {
        hasP: Boolean(p),
        hasC: Boolean(c),
      });

      const invoice = params.get("pr");
      const explicitAmount = params.get("amount");
      if (!invoice && !explicitAmount) {
        return jsonResponse({ status: "ERROR", reason: "Missing pr or amount parameter" }, 400);
      }

      const auth: ResolveResult = await resolveCardIdentity(
        p,
        k1Challenge !== undefined ? k1Challenge : c,
        env,
        { context: "lnurl-callback", requireState: true, skipCmac: k1Challenge !== undefined, requestUrl: request.url }
      );
      if (!auth.ok) {
        return jsonResponse({ status: "ERROR", reason: auth.error }, auth.status);
      }

      const refusal = withdrawLifecycleRefusal(auth.cardState?.state);
      if (refusal) {
        return jsonResponse({ status: "ERROR", reason: refusal.reason }, refusal.status);
      }

      const normalizedUidHex: string = auth.uidHex.toLowerCase();
      const counterValue: number = auth.counterValue;

      // K1_FRESH: the challenge must match this exact tap, be unexpired, and
      // is consumed here (single-use) — before any tap/claim state changes.
      if (k1Challenge !== undefined) {
        let verify;
        try {
          verify = await verifyK1Challenge(env, normalizedUidHex, k1Challenge, counterValue, k1FreshTtlSeconds(env));
        } catch (error: unknown) {
          logger.error("k1 challenge verification failed", { uidHex: normalizedUidHex, counterValue, error: getErrorMessage(error) });
          return errorResponse("k1 challenge store unavailable", 500);
        }
        if (!verify.valid) {
          logger.warn("k1 challenge rejected", { uidHex: normalizedUidHex, counterValue, reason: verify.reason });
          return jsonResponse({ status: "ERROR", reason: verify.reason || "Invalid k1" }, 400);
        }
      }

      const amountMsat: number | null = explicitAmount !== null ? parsePositiveInt(explicitAmount) : decodeBolt11Amount(invoice!);
      if (explicitAmount !== null && !amountMsat) {
        return jsonResponse({ status: "ERROR", reason: "Invalid amount" }, 400);
      }

      try {
        const tapResult: TapRecordResult = await recordTap(env, normalizedUidHex, counterValue, {
          bolt11: invoice ?? undefined,
          amountMsat: amountMsat ?? undefined,
          userAgent: request.headers.get("user-agent") || undefined,
          requestUrl: request.url,
        });
        if (!tapResult.accepted) {
          const claim: ClaimTapResult = await claimTap(env, normalizedUidHex, counterValue, {
            bolt11: invoice ?? undefined,
            amountMsat: amountMsat ?? undefined,
          });
          if (!claim.claimed) {
            logger.warn("Callback replay detected — rejecting duplicate callback", {
              uidHex: normalizedUidHex,
              counterValue,
              reason: claim.reason,
            });
            return jsonResponse({ status: "ERROR", reason: claim.reason || "Tap already claimed" }, 409);
          }
        }
      } catch (error: unknown) {
        logger.error("Tap recording failed", { uidHex: normalizedUidHex, counterValue, error: getErrorMessage(error) });
        return errorResponse("Replay protection unavailable", 500);
      }

      const withdrawalResponse: Response = await processWithdrawalPayment(normalizedUidHex, invoice || null, env, counterValue, explicitAmount ? (parsePositiveInt(explicitAmount) ?? undefined) : undefined, auth.config);

      if (withdrawalResponse.status === 200 || withdrawalResponse.status === 201) {
        await updateTapStatus(env, normalizedUidHex, counterValue, "completed").catch((e: unknown) => logger.warn("Failed to update tap status to completed", { uidHex: normalizedUidHex, error: getErrorMessage(e) }));
      } else {
        await updateTapStatus(env, normalizedUidHex, counterValue, "failed").catch((e: unknown) => logger.warn("Failed to update tap status to failed", { uidHex: normalizedUidHex, error: getErrorMessage(e) }));
      }
      
      if (withdrawalResponse instanceof Response) {
        return withdrawalResponse;
      }
      
      logger.error("processWithdrawalPayment returned unexpected value", { uidHex: normalizedUidHex });
      return errorResponse("Payment processing failed", 500);
    }
  } catch (err: unknown) {
    logger.error("Error processing LNURL withdraw request", { error: getErrorMessage(err) });
    return errorResponse("Internal error", 500);
  }

  return errorResponse("Internal error", 500);
}

async function processWithdrawalPayment(rawUid: string, pr: string | null, env: Env, counterValue: number, explicitAmount: number | undefined, config: CardConfig): Promise<Response> {
  if (!rawUid) {
    logger.error("Received undefined UID in processWithdrawalPayment");
    return jsonResponse({ status: "ERROR", reason: UID_VALIDATION_MSG }, 400);
  }

  const normalizedUid = rawUid.toLowerCase();

  if (!config) {
    logger.error("No configuration found for UID", { uid: normalizedUid });
    return jsonResponse({ status: "ERROR", reason: "UID configuration not found" }, 404);
  }

  if (config.payment_method === PAYMENT_METHOD.FAKEWALLET) {
    const amount: number = explicitAmount != null ? explicitAmount : (decodeBolt11Amount(pr ?? "") || 0);
    let result: OpResult;
    try {
      result = await debitCard(env, normalizedUid, counterValue, amount, `Payment: ${amount} units`);
    } catch (error: unknown) {
      logger.error("Fakewallet debit threw", { uid: normalizedUid, amountMsat: Math.round(amount / 1000) * 1000, error: getErrorMessage(error) });
      return jsonResponse({ status: "ERROR", reason: "Debit failed" }, 500);
    }
    if (result.ok) {
      logger.info("Fakewallet payment processed", { uid: normalizedUid, amountMsat: Math.round(amount / 1000) * 1000, balance: result.balance });
      return jsonResponse({ status: "OK", message: "Payment processed", balance: result.balance }, 200);
    }
    const isInsufficient = !!result.reason && result.reason.toLowerCase().includes("insufficient");
    const status = isInsufficient ? 402 : 500;
    logger.error("Fakewallet debit failed", { uid: normalizedUid, amountMsat: Math.round(amount / 1000) * 1000, reason: result.reason });
    return jsonResponse({ status: "ERROR", reason: result.reason || "Debit failed" }, status);
  }

  if (config.payment_method === PAYMENT_METHOD.CLNREST) {
    if (!config.clnrest || !config.clnrest.rune) {
      logger.error("Missing CLN REST configuration or rune", { uid: normalizedUid });
      return jsonResponse({ status: "ERROR", reason: "Invalid CLN REST configuration" }, 400);
    }

    try {
      const clnrest = config.clnrest;
      const clnrest_endpoint = `${clnrest.host}`;

      const headers = new Headers();
      headers.set("Content-Type", "application/json");
      headers.set("Rune", clnrest.rune);

      const requestBody = JSON.stringify({ bolt11: pr });
      logger.info("Calling CLN REST pay endpoint", {
        uid: normalizedUid,
        endpoint: `${clnrest_endpoint}/v1/pay`,
      });

      const response = await fetch(clnrest_endpoint + CLN_REST_PAY_PATH, {
        method: "POST",
        headers,
        body: requestBody,
      });

      const responseBody: Record<string, unknown> = await response.json() as Record<string, unknown>;

      if (response.status === 201) {
        if (responseBody.status === "complete") {
          logger.info("CLN payment complete", { uid: normalizedUid, status: responseBody.status });
          return jsonResponse({ status: "OK", message: "Payment processed successfully" }, 200);
        }
        logger.warn("CLN payment not complete", { uid: normalizedUid, status: responseBody.status });
        return jsonResponse({ status: "ERROR", reason: "Payment not completed" }, 202);
      }

      logger.error("CLN REST error", { uid: normalizedUid, status: response.status });
      return jsonResponse({ status: "ERROR", reason: `Payment failed with status ${response.status}` }, response.status);
    } catch (error: unknown) {
      logger.error("CLN REST pay request failed", { uid: normalizedUid, error: getErrorMessage(error) });
      return jsonResponse({ status: "ERROR", reason: "Payment request failed" }, 500);
    }
  }

  logger.error("Unsupported payment method", { uid: normalizedUid, paymentMethod: config.payment_method });
  return jsonResponse({ status: "ERROR", reason: `Unsupported payment method: ${config.payment_method}` }, 400);
}
