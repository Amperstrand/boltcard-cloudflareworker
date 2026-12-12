import {
  createRecord,
  jsonResp,
  malformedResp,
  normalizeBehaviour,
  normalizeFetchCall,
  waitAbortable,
} from "./common.js";
import type { FakeBehaviour, FakeBehaviourConfig, FakeFetchService, RecordedRequest } from "./types.js";

export interface FakeProxyOptions {
  behaviour?: FakeBehaviour;
  callbackUrl?: string;
}

export function makeFakeProxy(options: FakeProxyOptions = {}): FakeFetchService {
  let defaultBehaviour = normalizeBehaviour(options.behaviour);
  const queue: FakeBehaviourConfig[] = [];
  const requests: RecordedRequest[] = [];
  let seq = 0;
  const callbackUrl = options.callbackUrl ?? "https://downstream.example.com/boltcards/api/v1/lnurl/cb";

  const nextBehaviour = (): FakeBehaviourConfig =>
    queue.length > 0 ? queue.shift()! : defaultBehaviour;

  const withdrawPayload = (cfg: FakeBehaviourConfig) => ({
    tag: "withdrawRequest",
    callback: callbackUrl,
    k1: cfg.k1 ?? "proxy-k1-00000001",
    defaultDescription: "Proxied boltcard withdraw",
    minWithdrawable: cfg.minWithdrawable ?? 1000,
    maxWithdrawable: cfg.maxWithdrawable ?? cfg.balanceMsat ?? 50000,
  });

  const handleFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call = await normalizeFetchCall(input, init);
    const cfg = nextBehaviour();
    const record = createRecord(++seq, call, cfg);
    requests.push(record);

    if (cfg.kind === "network_error") {
      const err = new TypeError(cfg.message ?? "fetch failed: ECONNREFUSED proxy upstream");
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
      const err = new TypeError(`FakeProxy timeout guard elapsed (${maxWait}ms)`);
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
        const status = cfg.status ?? 401;
        record.responseStatus = status;
        return jsonResp(
          { status: "ERROR", reason: cfg.reason ?? "Invalid CMAC or unauthorized card" },
          status,
          cfg.headers,
        );
      }
      case "insufficient_funds": {
        const status = cfg.status ?? 200;
        record.responseStatus = status;
        return jsonResp(
          { status: "ERROR", reason: cfg.reason ?? "Insufficient balance on downstream wallet" },
          status,
          cfg.headers,
        );
      }
      case "invalid_invoice": {
        const status = cfg.status ?? 400;
        record.responseStatus = status;
        return jsonResp(
          { status: "ERROR", reason: cfg.reason ?? "Invalid tap parameters" },
          status,
          cfg.headers,
        );
      }
      case "expired_invoice": {
        const status = cfg.status ?? 410;
        record.responseStatus = status;
        return jsonResp(
          { status: "ERROR", reason: cfg.reason ?? "Withdraw link expired" },
          status,
          cfg.headers,
        );
      }
      case "payment_failure": {
        const status = cfg.status ?? 502;
        record.responseStatus = status;
        return jsonResp(
          { status: "ERROR", reason: cfg.reason ?? "Downstream payment settlement failed" },
          status,
          cfg.headers,
        );
      }
      case "duplicate_request": {
        const status = cfg.status ?? 409;
        record.responseStatus = status;
        return jsonResp(
          { status: "ERROR", reason: cfg.reason ?? "Counter replay detected" },
          status,
          cfg.headers,
        );
      }
      case "unknown_outcome": {
        const status = cfg.status ?? 202;
        record.responseStatus = status;
        return jsonResp(
          { status: "pending", reason: cfg.reason ?? "Upstream settlement status unknown" },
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
