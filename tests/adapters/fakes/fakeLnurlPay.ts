import {
  createRecord,
  jsonResp,
  malformedResp,
  normalizeBehaviour,
  normalizeFetchCall,
  waitAbortable,
} from "./common.js";
import type { FakeBehaviour, FakeBehaviourConfig, FakeFetchService, RecordedRequest } from "./types.js";

export interface FakeLnurlPayOptions {
  behaviour?: FakeBehaviour;
  domain?: string;
  user?: string;
  minSendable?: number;
  maxSendable?: number;
}

export function makeFakeLnurlPay(options: FakeLnurlPayOptions = {}): FakeFetchService {
  let defaultBehaviour = normalizeBehaviour(options.behaviour);
  const queue: FakeBehaviourConfig[] = [];
  const requests: RecordedRequest[] = [];
  let seq = 0;
  const domain = options.domain ?? "pay.example.com";
  const minSendable = options.minSendable ?? 1000;
  const maxSendable = options.maxSendable ?? 1_000_000;

  const pickBehaviour = (step: "metadata" | "callback"): FakeBehaviourConfig => {
    const idx = queue.findIndex((b) => !b.step || b.step === step);
    if (idx >= 0) {
      return queue.splice(idx, 1)[0]!;
    }
    if (defaultBehaviour.step && defaultBehaviour.step !== step) {
      return { kind: "success" };
    }
    if (!defaultBehaviour.step && defaultBehaviour.kind !== "success" && step === "metadata") {
      return { kind: "success" };
    }
    return defaultBehaviour;
  };

  const handleFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call = await normalizeFetchCall(input, init);
    const step: "metadata" | "callback" = call.url.pathname.startsWith("/.well-known/lnurlp/")
      ? "metadata"
      : "callback";
    const cfg = pickBehaviour(step);
    const record = createRecord(++seq, call, cfg);
    requests.push(record);

    if (cfg.kind === "network_error") {
      const err = new TypeError(cfg.message ?? `fetch failed: ECONNREFUSED lnurlpay (${step})`);
      record.error = err.message;
      throw err;
    }

    if (cfg.kind === "timeout") {
      const maxWait = cfg.maxWaitMs ?? 60_000;
      try {
        await waitAbortable(maxWait, call.signal);
      } catch (err: unknown) {
        record.aborted = Boolean(call.signal?.aborted);
        record.error = err instanceof Error ? err.message : String(err);
        throw err;
      }
      const err = new TypeError(`FakeLnurlPay timeout guard elapsed (${maxWait}ms)`);
      record.error = err.message;
      throw err;
    }

    if (cfg.kind === "delayed_settlement") {
      try {
        await waitAbortable(cfg.delayMs ?? 25, call.signal);
      } catch (err: unknown) {
        record.aborted = Boolean(call.signal?.aborted);
        record.error = err instanceof Error ? err.message : String(err);
        throw err;
      }
    }

    if (cfg.kind === "malformed_body") {
      const resp = malformedResp(cfg, 200);
      record.responseStatus = resp.status;
      return resp;
    }

    if (step === "metadata") {
      switch (cfg.kind) {
        case "auth_failure": {
          const status = cfg.status ?? 401;
          record.responseStatus = status;
          return jsonResp({ status: "ERROR", reason: cfg.reason ?? "Unauthorized LNURL-pay provider" }, status);
        }
        case "insufficient_funds": {
          record.responseStatus = cfg.status ?? 200;
          return jsonResp({ status: "ERROR", reason: cfg.reason ?? "Provider inbound liquidity exhausted" }, record.responseStatus);
        }
        case "invalid_invoice": {
          record.responseStatus = cfg.status ?? 200;
          return jsonResp({ tag: "wrongTag", callback: `https://${domain}/lnurlp/cb` }, record.responseStatus);
        }
        case "expired_invoice": {
          record.responseStatus = cfg.status ?? 410;
          return jsonResp({ status: "ERROR", reason: cfg.reason ?? "Pay link expired" }, record.responseStatus);
        }
        case "payment_failure": {
          record.responseStatus = cfg.status ?? 500;
          return jsonResp({ status: "ERROR", reason: cfg.reason ?? "Provider error" }, record.responseStatus);
        }
        case "duplicate_request": {
          record.responseStatus = cfg.status ?? 409;
          return jsonResp({ status: "ERROR", reason: cfg.reason ?? "Duplicate request" }, record.responseStatus);
        }
        case "unknown_outcome": {
          record.responseStatus = cfg.status ?? 202;
          return jsonResp({ status: "pending" }, record.responseStatus);
        }
        case "delayed_settlement":
        case "success": {
          record.responseStatus = cfg.status ?? 200;
          return jsonResp(
            {
              tag: "payRequest",
              callback: `https://${domain}/lnurlp/cb`,
              minSendable,
              maxSendable,
              metadata: JSON.stringify([["text/plain", `Pay ${options.user ?? "pos"}@${domain}`]]),
            },
            record.responseStatus,
            cfg.headers,
          );
        }
      }
    }

    const amount = call.url.searchParams.get("amount") ?? "1000";
    switch (cfg.kind) {
      case "auth_failure": {
        const status = cfg.status ?? 401;
        record.responseStatus = status;
        return jsonResp({ status: "ERROR", reason: cfg.reason ?? "Unauthorized invoice callback" }, status);
      }
      case "insufficient_funds": {
        record.responseStatus = cfg.status ?? 200;
        return jsonResp({ status: "ERROR", reason: cfg.reason ?? "Insufficient liquidity to create invoice" }, record.responseStatus);
      }
      case "invalid_invoice": {
        record.responseStatus = cfg.status ?? 200;
        return jsonResp({ routes: [] }, record.responseStatus);
      }
      case "expired_invoice": {
        record.responseStatus = cfg.status ?? 410;
        return jsonResp({ status: "ERROR", reason: cfg.reason ?? "Invoice expired" }, record.responseStatus);
      }
      case "payment_failure": {
        record.responseStatus = cfg.status ?? 500;
        return jsonResp({ status: "ERROR", reason: cfg.reason ?? "Invoice generation failed" }, record.responseStatus);
      }
      case "duplicate_request": {
        record.responseStatus = cfg.status ?? 409;
        return jsonResp({ status: "ERROR", reason: cfg.reason ?? "Duplicate invoice callback" }, record.responseStatus);
      }
      case "unknown_outcome": {
        record.responseStatus = cfg.status ?? 202;
        return jsonResp({ status: "pending" }, record.responseStatus);
      }
      case "delayed_settlement":
      case "success": {
        record.responseStatus = cfg.status ?? 200;
        return jsonResp(
          {
            pr: cfg.pr ?? `lnbc10n1synthetic${amount}`,
            routes: [],
          },
          record.responseStatus,
          cfg.headers,
        );
      }
    }
  };

  return {
    fetch: handleFetch as typeof globalThis.fetch,
    get requests() {
      return requests;
    },
    setBehaviour(behaviour: FakeBehaviour) {
      defaultBehaviour = normalizeBehaviour(behaviour);
    },
    enqueueBehaviour(behaviour: FakeBehaviour) {
      queue.push(normalizeBehaviour(behaviour));
    },
    reset() {
      defaultBehaviour = normalizeBehaviour(options.behaviour);
      queue.length = 0;
      requests.length = 0;
      seq = 0;
    },
  };
}
