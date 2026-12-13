import { logger } from "../utils/logger.js";
import { getErrorMessage } from "../utils/logger.js";
import type { CardConfig, ClaimTapResult, Env, OpResult, TapRecordResult } from "../types/core.js";
import type { ResolveResult } from "../utils/cardAuth.js";
import { jsonResponse, errorResponse } from "../utils/responses.js";
import { CARD_STATE, CLN_REST_PAY_PATH, FETCH_TIMEOUT_MS, PAYMENT_METHOD, UID_VALIDATION_MSG, canWithdraw } from "../utils/constants.js";
import { recordTap, updateTapStatus, debitCard, claimTap, verifyK1Challenge, k1FreshTtlSeconds, authenticatingKeyVersion } from "../replayProtection.js";
import { decodeBolt11Amount } from "../utils/bolt11.js";
import { doPost, getCardStub, requireDo } from "../card/doFacade.js";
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

      // The claim is filed under the key version that authenticated this tap
      // (C3e). K1_FRESH skips the CMAC, so there the card's active version
      // is assumed: the challenge is single-use either way.
      const keyVersion: number = k1Challenge !== undefined
        ? (auth.activeVersion ?? 1)
        : authenticatingKeyVersion(normalizedUidHex, auth.config?.K2, env, auth.cardState);

      try {
        const tapResult: TapRecordResult = await recordTap(env, normalizedUidHex, counterValue, {
          keyVersion,
          bolt11: invoice ?? undefined,
          amountMsat: amountMsat ?? undefined,
          userAgent: request.headers.get("user-agent") || undefined,
          requestUrl: request.url,
        });
        if (!tapResult.accepted) {
          const claim: ClaimTapResult = await claimTap(env, normalizedUidHex, counterValue, {
            keyVersion,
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

      const withdrawal: WithdrawalResult = await processWithdrawalPayment(normalizedUidHex, invoice || null, env, counterValue, explicitAmount ? (parsePositiveInt(explicitAmount) ?? undefined) : undefined, auth.config);

      // What is durably recorded follows the backend's own answer
      // (FAULT-FINDING-3, PAYMENT-INTENTS.md §2):
      //   completed — the backend confirmed the payment;
      //   failed    — the request was never handed off, or the backend refused it;
      //   unknown   — the request was sent and no usable answer came back.
      if (withdrawal.outcome === "completed") {
        await updateTapStatus(env, normalizedUidHex, counterValue, "completed").catch((e: unknown) => logger.warn("Failed to update tap status to completed", { uidHex: normalizedUidHex, error: getErrorMessage(e) }));
      } else {
        await updateTapStatus(env, normalizedUidHex, counterValue, withdrawal.outcome).catch((e: unknown) => logger.warn("Failed to update tap status after settlement", { uidHex: normalizedUidHex, outcome: withdrawal.outcome, error: getErrorMessage(e) }));
      }

      if (withdrawal.response instanceof Response) {
        return withdrawal.response;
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

/**
 * What the Worker durably records for a withdrawal (FAULT-FINDING-3,
 * docs/engineering-campaign/evidence/C/PAYMENT-INTENTS.md §2).
 *
 *   completed — the backend confirmed the payment;
 *   failed    — the request was never handed off, or the backend refused it;
 *   unknown   — the request was sent and no usable answer came back. The
 *               payment may or may not have been made. Nothing is retried
 *               (first-callback-wins) and the tap is left for reconciliation.
 *
 * The wallet-facing reply is NOT derived from this: the Worker answers with
 * what it has, exactly as it did before this status existed.
 */
type SettlementOutcome = "completed" | "failed" | "unknown";

interface WithdrawalResult {
  response: Response;
  outcome: SettlementOutcome;
}

const settled = (response: Response, outcome: SettlementOutcome): WithdrawalResult => ({ response, outcome });

/**
 * B3 duplicate debit. CLN answers a repeated `pay` for an already-settled
 * bolt11 with `201 complete` immediately (doc/pay.7.md:18): the node does not
 * pay a second time, so a second debit would take money off the card for
 * nothing. The Worker therefore asks, before it sends anything, whether an
 * earlier tap on this card already `completed` with this very invoice. Throws
 * when the lookup itself fails — the caller then sends nothing.
 */
async function findSettledInvoice(env: Env, uidHex: string, bolt11: string): Promise<{ settled: boolean; counter: number | null }> {
  requireDo(env);
  const res = await doPost(getCardStub(env, uidHex), "/find-settled-invoice", { bolt11 });
  if (!res.ok) {
    throw new Error(`Settled-invoice lookup failed (${res.status})`);
  }
  return (await res.json()) as { settled: boolean; counter: number | null };
}

// CLN keeps finding routes and retrying the payment until `retry_for` seconds
// have passed — 60 by default (doc/pay.7.md:29). The Worker stops waiting at
// FETCH_TIMEOUT_MS, so at the default the node's retry loop can outlast that
// wait and settle a payment the Worker has already recorded `unknown`. Keep
// the search inside the Worker's window, two seconds short of it, so the
// node's final answer has time to come back. This bounds the retry loop
// only: an attempt already in flight is not cut off (measured on regtest,
// PAYMENT-INTENTS.md §5), and such a tap stays `unknown`, as it should.
export function clnRetryForSeconds(timeoutMs: number): number {
  // Never below one second: with a shorter timeout the plain difference would
  // be zero or negative and the node would refuse every payment (review of
  // C3f, L6).
  return Math.max(1, Math.floor(timeoutMs / 1000) - 2);
}
const CLN_RETRY_FOR_SECONDS = clnRetryForSeconds(FETCH_TIMEOUT_MS);

/**
 * The node address must be an http(s) URL without credentials. Anything else
 * is refused before anything is looked up or marked (review of C3f, L4, and of
 * the orchestrator's first fix, M1): `host:port`, the likeliest typo, parses
 * as a URL whose scheme is the host, and the runtime would refuse it only at
 * the call, leaving an `unknown` tap to reconcile by hand.
 */
/** A runtime error message can quote the whole request URL. Nothing that looks like a URL reaches the log. */
function redactUrls(message: string): string {
  return message.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>");
}

/** The request strings go first: the runtime can quote the URL with or without its scheme (review ORCH-REQ, L3). */
function redactRequestUrls(message: string, requestUrl: URL): string {
  let out = message;
  for (const part of [requestUrl.href, `${requestUrl.host}${requestUrl.pathname}`, requestUrl.host]) {
    out = out.split(part).join("<url>");
  }
  return redactUrls(out);
}

function parseNodeUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username !== "" || url.password !== "") return null;
    return url;
  } catch {
    return null;
  }
}

function isClnErrorObject(body: unknown): boolean {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return false;
  }
  return (
    "code" in body &&
    typeof body.code === "number" &&
    Number.isFinite(body.code) &&
    "message" in body &&
    typeof body.message === "string"
  );
}

async function readJsonWithAbort(response: Response, signal: AbortSignal): Promise<Record<string, unknown> | null> {
  if (signal.aborted) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      void response.body?.cancel().catch(() => {});
      reject(new DOMException("The operation was aborted.", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return (await Promise.race([
      response.json() as Promise<Record<string, unknown>>,
      abortPromise,
    ])) as Record<string, unknown>;
  } catch (error: unknown) {
    if (signal.aborted) {
      throw error;
    }
    return null;
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

async function processWithdrawalPayment(rawUid: string, pr: string | null, env: Env, counterValue: number, explicitAmount: number | undefined, config: CardConfig): Promise<WithdrawalResult> {
  if (!rawUid) {
    logger.error("Received undefined UID in processWithdrawalPayment");
    return settled(jsonResponse({ status: "ERROR", reason: UID_VALIDATION_MSG }, 400), "failed");
  }

  const normalizedUid = rawUid.toLowerCase();

  if (!config) {
    logger.error("No configuration found for UID", { uid: normalizedUid });
    return settled(jsonResponse({ status: "ERROR", reason: "UID configuration not found" }, 404), "failed");
  }

  if (config.payment_method === PAYMENT_METHOD.FAKEWALLET) {
    // Internal accounting: there is no external call that can be lost, so
    // nothing is transmitted and the outcome is always known.
    const amount: number = explicitAmount != null ? explicitAmount : (decodeBolt11Amount(pr ?? "") || 0);
    let result: OpResult;
    try {
      result = await debitCard(env, normalizedUid, counterValue, amount, `Payment: ${amount} units`);
    } catch (error: unknown) {
      logger.error("Fakewallet debit threw", { uid: normalizedUid, amountMsat: amount, error: getErrorMessage(error) });
      return settled(jsonResponse({ status: "ERROR", reason: "Debit failed" }, 500), "failed");
    }
    if (result.ok) {
      logger.info("Fakewallet payment processed", { uid: normalizedUid, amountMsat: amount, balance: result.balance });
      return settled(jsonResponse({ status: "OK", message: "Payment processed", balance: result.balance }, 200), "completed");
    }
    const isInsufficient = !!result.reason && result.reason.toLowerCase().includes("insufficient");
    const status = isInsufficient ? 402 : 500;
    logger.error("Fakewallet debit failed", { uid: normalizedUid, amountMsat: amount, reason: result.reason });
    return settled(jsonResponse({ status: "ERROR", reason: result.reason || "Debit failed" }, status), "failed");
  }

  if (config.payment_method === PAYMENT_METHOD.CLNREST) {
    if (!config.clnrest || !config.clnrest.rune) {
      logger.error("Missing CLN REST configuration or rune", { uid: normalizedUid });
      return settled(jsonResponse({ status: "ERROR", reason: "Invalid CLN REST configuration" }, 400), "failed");
    }

    const clnrest = config.clnrest;
    const clnrest_endpoint = `${clnrest.host ?? ""}`;
    // One pre-send failure the Worker can prove: the address must be an http(s)
    // URL without credentials, query or fragment. The request is then built
    // from the parsed address and never by appending to the raw string: a
    // trailing space survived the first parse and landed inside the authority
    // once the path was appended. An address that carries a `?` or a `#` is
    // refused by the delimiter itself, because a bare one reads as an empty
    // query or fragment (reviews: C3f L4; ORCH-C3F M1; ORCH-URL M1 and L2;
    // ORCH-REQ M1 and L1). Every rejection of the outbound call itself is
    // `unknown` (C3c L5).
    const nodeUrl = parseNodeUrl(clnrest_endpoint);
    // The pay path is resolved on the node's origin: a trailing slash on the
    // base address is dropped, a path prefix is kept.
    const requestUrl = nodeUrl
      ? parseNodeUrl(`${nodeUrl.origin}${nodeUrl.pathname.replace(/\/+$/, "")}${CLN_REST_PAY_PATH}`)
      : null;
    if (!nodeUrl || !requestUrl || /[?#]/.test(clnrest_endpoint)) {
      logger.error("CLN REST host is not a usable http(s) node address", { uid: normalizedUid });
      return settled(jsonResponse({ status: "ERROR", reason: "Invalid CLN REST configuration" }, 400), "failed");
    }

    // A fresh-counter tap carrying an invoice this card already settled is
    // refused like a replay: nothing is marked transmitted and the node is
    // not called (CLN would answer `201 complete` again without paying — see
    // findSettledInvoice above).
    if (pr) {
      let prior: { settled: boolean; counter: number | null };
      try {
        prior = await findSettledInvoice(env, normalizedUid, pr);
      } catch (error: unknown) {
        logger.error("Failed to look up earlier settlements of this invoice — payment not sent", { uid: normalizedUid, counterValue, error: getErrorMessage(error) });
        return settled(errorResponse("Replay protection unavailable", 500), "failed");
      }
      if (prior.settled) {
        logger.warn("Duplicate invoice settlement rejected — invoice already settled", { uid: normalizedUid, counterValue, priorCounter: prior.counter });
        return settled(jsonResponse({ status: "ERROR", reason: "Invoice already settled" }, 409), "failed");
      }
    }

    const headers = new Headers();
    headers.set("Content-Type", "application/json");
    headers.set("Rune", clnrest.rune);
    const requestBody = JSON.stringify({ bolt11: pr, retry_for: CLN_RETRY_FOR_SECONDS });

    // Record "this request is being sent" BEFORE the outbound call
    // (FAULT-FINDING-3). A request whose marker cannot be written is not sent:
    // without the marker a crash mid-payment would be indistinguishable from a
    // payment that never started.
    try {
      requireDo(env);
      const markRes = await doPost(getCardStub(env, normalizedUid), "/mark-transmitted", { counter: counterValue });
      const markBody = markRes.ok
        ? ((await markRes.json().catch(() => null)) as { updated?: boolean } | null)
        : null;
      if (!markRes.ok || markBody?.updated !== true) {
        throw new Error("Transmission marker not recorded");
      }
    } catch (error: unknown) {
      logger.error("Failed to record the transmission marker — payment not sent", { uid: normalizedUid, counterValue, error: getErrorMessage(error) });
      return settled(errorResponse("Replay protection unavailable", 500), "failed");
    }

    let response: Response;
    let responseBody: Record<string, unknown> | null = null;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      logger.info("Calling CLN REST pay endpoint", {
        uid: normalizedUid,
        node: requestUrl.origin,
      });

      response = await fetch(requestUrl, {
        method: "POST",
        headers,
        body: requestBody,
        signal: controller.signal,
        redirect: "manual",
      });

      if (response.status >= 300 && response.status < 400) {
        logger.error("CLN REST returned a redirect", { uid: normalizedUid, status: response.status });
        return settled(jsonResponse({ status: "ERROR", reason: "Payment request failed" }, 500), "unknown");
      }

      responseBody = await readJsonWithAbort(response, controller.signal);
    } catch (error: unknown) {
      // The runtime's message can quote the whole request URL; it is redacted
      // before it reaches the log (review ORCH-URL, L3).
      logger.error("CLN REST pay request failed", { uid: normalizedUid, error: redactRequestUrls(getErrorMessage(error), requestUrl) });
      // Once the transmission marker is written and fetch() has been invoked,
      // any rejection (TypeError, AbortError/TimeoutError from our signal or
      // the runtime, or workerd's Error("Network connection lost")) leaves the
      // Worker unable to prove the node did not settle the payment. Default
      // every fetch rejection to unknown (C3c L5).
      return settled(jsonResponse({ status: "ERROR", reason: "Payment request failed" }, 500), "unknown");
    } finally {
      clearTimeout(timeoutId);
    }

    if (response.status === 201) {
      if (responseBody?.status === "complete") {
        logger.info("CLN payment complete", { uid: normalizedUid, status: responseBody.status });
        return settled(jsonResponse({ status: "OK", message: "Payment processed successfully" }, 200), "completed");
      }
      if (responseBody === null) {
        // The node accepted (201) and the answer cannot be read.
        logger.error("CLN REST returned an unreadable body", { uid: normalizedUid, status: response.status });
        return settled(jsonResponse({ status: "ERROR", reason: "Payment request failed" }, 500), "unknown");
      }
      logger.warn("CLN payment not complete", { uid: normalizedUid, status: responseBody.status });
      return settled(jsonResponse({ status: "ERROR", reason: "Payment not completed" }, 202), "unknown");
    }

    const isOther2xx = response.status >= 200 && response.status < 300;
    const outcome: SettlementOutcome = isOther2xx
      ? (responseBody?.status === "failed" ? "failed" : "unknown")
      : (isClnErrorObject(responseBody) ? "failed" : "unknown");

    logger.error("CLN REST error", { uid: normalizedUid, status: response.status });
    if (responseBody === null) {
      // The reply an unreadable body has always produced.
      return settled(jsonResponse({ status: "ERROR", reason: "Payment request failed" }, 500), outcome);
    }
    // The node answered with an error status (or a non-201 2xx): keep the
    // wallet reply unchanged; any non-201 2xx is unknown unless the body
    // positively reports failure, and any non-2xx is unknown unless the body
    // is the node's JSON-RPC error object (numeric code and string message).
    return settled(jsonResponse({ status: "ERROR", reason: `Payment failed with status ${response.status}` }, response.status), outcome);
  }

  logger.error("Unsupported payment method", { uid: normalizedUid, paymentMethod: config.payment_method });
  return settled(jsonResponse({ status: "ERROR", reason: `Unsupported payment method: ${config.payment_method}` }, 400), "failed");
}
