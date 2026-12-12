import {
  createRecord,
  jsonResp,
  malformedResp,
  normalizeBehaviour,
  normalizeFetchCall,
  waitAbortable,
} from "./common.js";
import type { FakeBehaviour, FakeBehaviourConfig, FakeFetchService, RecordedRequest } from "./types.js";

export interface FakeClnRestOptions {
  behaviour?: FakeBehaviour;
  expectedRune?: string;
}

export interface FakeClnRestService extends FakeFetchService {
  readonly paidInvoices: ReadonlyMap<string, { payment_preimage: string; payment_hash: string }>;
}

const DEFAULT_PREIMAGE = "11".repeat(32);
const DEFAULT_PAYMENT_HASH = "22".repeat(32);

export function makeFakeClnRest(options: FakeClnRestOptions = {}): FakeClnRestService {
  let defaultBehaviour = normalizeBehaviour(options.behaviour);
  const queue: FakeBehaviourConfig[] = [];
  const requests: RecordedRequest[] = [];
  const paidInvoices = new Map<string, { payment_preimage: string; payment_hash: string }>();
  let seq = 0;

  const nextBehaviour = (): FakeBehaviourConfig =>
    queue.length > 0 ? queue.shift()! : defaultBehaviour;

  const completePayload = (cfg: FakeBehaviourConfig, bolt11: string) => {
    const existing = paidInvoices.get(bolt11);
    const payment_preimage = existing?.payment_preimage ?? cfg.preimage ?? DEFAULT_PREIMAGE;
    const payment_hash = existing?.payment_hash ?? cfg.paymentHash ?? DEFAULT_PAYMENT_HASH;
    if (!existing) {
      paidInvoices.set(bolt11, { payment_preimage, payment_hash });
    }
    return {
      status: cfg.payStatus ?? "complete",
      payment_preimage,
      payment_hash,
      created_at: 1738000000,
      parts: 1,
      amount_msat: 10000,
      amount_sent_msat: 10000,
    };
  };

  const handleFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call = await normalizeFetchCall(input, init);
    const cfg = nextBehaviour();
    const record = createRecord(++seq, call, cfg);
    requests.push(record);

    if (cfg.kind === "network_error") {
      const err = new TypeError(cfg.message ?? "fetch failed: ECONNREFUSED clnrest");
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
      const err = new TypeError(`FakeClnRest timeout guard elapsed (${maxWait}ms)`);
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
      const resp = malformedResp(cfg, 201);
      record.responseStatus = resp.status;
      return resp;
    }

    const rune = call.headers["rune"];
    if (!rune) {
      record.responseStatus = 403;
      return jsonResp({ code: 1501, message: "Not authorized: Missing rune" }, 403);
    }
    if (options.expectedRune && rune !== options.expectedRune && cfg.kind !== "auth_failure") {
      record.responseStatus = 401;
      return jsonResp({ code: 1502, message: "Rune is not valid" }, 401);
    }

    if (call.method !== "POST") {
      record.responseStatus = 405;
      return jsonResp({ code: -32601, message: "Method not allowed" }, 405);
    }
    if (call.url.pathname !== "/v1/pay") {
      record.responseStatus = 404;
      return jsonResp({ code: -32601, message: `Unknown command '${call.url.pathname}'` }, 404);
    }

    let bolt11 = "";
    if (call.body) {
      try {
        const parsed = JSON.parse(call.body) as { bolt11?: unknown };
        if (typeof parsed.bolt11 === "string") bolt11 = parsed.bolt11;
      } catch {
        record.responseStatus = 500;
        return jsonResp({ code: null, message: "Could not parse JSON request" }, 500);
      }
    }

    switch (cfg.kind) {
      case "auth_failure": {
        const status = cfg.status ?? 401;
        const code = cfg.code ?? (status === 403 ? 1501 : 1502);
        const message =
          cfg.message ??
          (status === 403 ? "Not authorized: Missing rune" : "Not authorized: Rune does not permit method=pay");
        record.responseStatus = status;
        return jsonResp({ code, message }, status, cfg.headers);
      }
      case "insufficient_funds": {
        const status = cfg.status ?? 500;
        record.responseStatus = status;
        return jsonResp(
          { code: cfg.code ?? 205, message: cfg.message ?? "Could not find a route: insufficient funds" },
          status,
          cfg.headers,
        );
      }
      case "invalid_invoice": {
        const status = cfg.status ?? 500;
        record.responseStatus = status;
        return jsonResp(
          { code: cfg.code ?? -32602, message: cfg.message ?? "Invalid bolt11: Bad bech32 string" },
          status,
          cfg.headers,
        );
      }
      case "expired_invoice": {
        const status = cfg.status ?? 500;
        record.responseStatus = status;
        return jsonResp(
          {
            code: cfg.code ?? 207,
            message: cfg.message ?? "Invoice expired",
            data: { now: 1738000500, expiry: 1738000000 },
          },
          status,
          cfg.headers,
        );
      }
      case "payment_failure": {
        const status = cfg.status ?? 500;
        record.responseStatus = status;
        return jsonResp(
          { code: cfg.code ?? 203, message: cfg.message ?? "Permanent failure at destination" },
          status,
          cfg.headers,
        );
      }
      case "unknown_outcome": {
        const status = cfg.status ?? 201;
        record.responseStatus = status;
        return jsonResp(
          {
            status: cfg.payStatus ?? "pending",
            payment_hash: cfg.paymentHash ?? DEFAULT_PAYMENT_HASH,
            created_at: 1738000000,
          },
          status,
          cfg.headers,
        );
      }
      case "duplicate_request": {
        if (cfg.duplicateMode === "conflict_error") {
          const status = cfg.status ?? 500;
          record.responseStatus = status;
          return jsonResp(
            {
              code: cfg.code ?? 201,
              message: cfg.message ?? "Already paid with this hash using different amount or destination",
            },
            status,
            cfg.headers,
          );
        }
        record.responseStatus = cfg.status ?? 201;
        return jsonResp(completePayload(cfg, bolt11 || "duplicate"), record.responseStatus, cfg.headers);
      }
      case "delayed_settlement":
      case "success": {
        record.responseStatus = cfg.status ?? 201;
        return jsonResp(completePayload(cfg, bolt11 || `inv-${seq}`), record.responseStatus, cfg.headers);
      }
    }
  };

  return {
    fetch: handleFetch as typeof globalThis.fetch,
    get requests() {
      return requests;
    },
    get paidInvoices() {
      return paidInvoices;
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
      paidInvoices.clear();
      seq = 0;
    },
  };
}
