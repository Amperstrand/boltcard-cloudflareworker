import {
  createRecord,
  jsonResp,
  malformedResp,
  normalizeBehaviour,
  normalizeFetchCall,
  waitAbortable,
} from "./common.js";
import type { FakeBehaviour, FakeBehaviourConfig, FakeFetchService, RecordedRequest } from "./types.js";

export interface FakeCashuOptions {
  behaviour?: FakeBehaviour;
  host?: string;
  cardName?: string;
  balanceMsat?: number;
}

export function makeFakeCashu(options: FakeCashuOptions = {}): FakeFetchService {
  let defaultBehaviour = normalizeBehaviour(options.behaviour);
  const queue: FakeBehaviourConfig[] = [];
  const requests: RecordedRequest[] = [];
  let seq = 0;
  const host = options.host ?? "cashu.example.com";
  const cardName = options.cardName ?? "alice";
  const defaultBalanceMsat = options.balanceMsat ?? 50000;

  const nextBehaviour = (): FakeBehaviourConfig =>
    queue.length > 0 ? queue.shift()! : defaultBehaviour;

  const withdrawPayload = (cfg: FakeBehaviourConfig) => {
    const balanceMsat = cfg.maxWithdrawable ?? cfg.balanceMsat ?? defaultBalanceMsat;
    return {
      tag: "withdrawRequest",
      callback: `https://${host}/withdraw/${cardName}/callback`,
      k1: cfg.k1 ?? "0123456789abcdef0123456789abcdef",
      balanceCheck: `https://${host}/withdraw/${cardName}/balance`,
      minWithdrawable: cfg.minWithdrawable ?? 1000,
      maxWithdrawable: balanceMsat,
      defaultDescription: `Withdraw from ${cardName}`,
    };
  };

  const handleFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call = await normalizeFetchCall(input, init);
    const cfg = nextBehaviour();
    const record = createRecord(++seq, call, cfg);
    requests.push(record);

    if (cfg.kind === "network_error") {
      const err = new TypeError(cfg.message ?? "fetch failed: ECONNREFUSED lnforward");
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
      const err = new TypeError(`FakeCashu timeout guard elapsed (${maxWait}ms)`);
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
      const resp = malformedResp(cfg, 502);
      record.responseStatus = resp.status;
      return resp;
    }

    switch (cfg.kind) {
      case "auth_failure": {
        const status = cfg.status ?? 200;
        record.responseStatus = status;
        return jsonResp(
          { status: "ERROR", reason: cfg.reason ?? "CMAC validation failed" },
          status,
          cfg.headers,
        );
      }
      case "insufficient_funds": {
        const status = cfg.status ?? 200;
        record.responseStatus = status;
        return jsonResp(
          { status: "ERROR", reason: cfg.reason ?? "No balance available for withdrawal" },
          status,
          cfg.headers,
        );
      }
      case "invalid_invoice": {
        const status = cfg.status ?? 200;
        record.responseStatus = status;
        return jsonResp(
          { status: "ERROR", reason: cfg.reason ?? "Failed to decrypt card data" },
          status,
          cfg.headers,
        );
      }
      case "expired_invoice": {
        const status = cfg.status ?? 200;
        record.responseStatus = status;
        return jsonResp(
          { status: "ERROR", reason: cfg.reason ?? "Invalid or expired k1" },
          status,
          cfg.headers,
        );
      }
      case "payment_failure": {
        const status = cfg.status ?? 200;
        record.responseStatus = status;
        return jsonResp(
          { status: "ERROR", reason: cfg.reason ?? "Failed to get balance: mint unreachable" },
          status,
          cfg.headers,
        );
      }
      case "duplicate_request": {
        const status = cfg.status ?? 200;
        record.responseStatus = status;
        return jsonResp(
          { status: "ERROR", reason: cfg.reason ?? "Card counter replay detected" },
          status,
          cfg.headers,
        );
      }
      case "unknown_outcome": {
        const status = cfg.status ?? 202;
        record.responseStatus = status;
        return jsonResp(
          { status: "pending", reason: cfg.reason ?? "Melt quote status pending" },
          status,
          cfg.headers,
        );
      }
      case "delayed_settlement":
      case "success": {
        const status = cfg.status ?? 200;
        record.responseStatus = status;
        return jsonResp(withdrawPayload(cfg), status, cfg.headers);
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
