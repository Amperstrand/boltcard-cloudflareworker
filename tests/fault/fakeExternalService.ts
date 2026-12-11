import { sleep, type Deferred } from "./faultEnv.js";

export type ExternalAdapter = "clnrest" | "proxy" | "cashu" | "lnurlpay";

export type ExternalBehaviour =
  | { type: "success"; balanceMsat?: number; preimage?: string; pr?: string; k1?: string }
  | { type: "auth_failure"; status?: number; reason?: string }
  | { type: "insufficient_funds"; reason?: string }
  | { type: "invalid_invoice"; reason?: string }
  | { type: "expired_invoice"; reason?: string }
  | { type: "pending_status" }
  | { type: "delayed_settlement"; ms: number; preimage?: string; pr?: string }
  | { type: "hold"; arrived: Deferred<void>; release: Deferred<void>; settles?: boolean }
  | { type: "network_error"; message?: string }
  | { type: "timeout"; maxWaitMs?: number }
  | { type: "malformed_body"; settledExternally?: boolean; status?: number }
  | { type: "accepted_then_response_lost"; message?: string }
  | { type: "duplicate_request"; delayMs?: number };

export interface ExternalCallRecord {
  seq: number;
  adapter: ExternalAdapter;
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  behaviour: ExternalBehaviour["type"];
  transmitted: boolean;
  settledExternally: boolean;
  rejectedExternally: boolean;
  responseStatus: number | null;
  error: string | null;
  bolt11?: string;
  hasExplicitSignal: boolean;
}

export const FAKE_HOSTS = {
  clnrest: "https://cln.fault.example",
  proxy: "https://proxy.fault.example",
  cashu: "https://cashu.fault.example",
  lnurlpay: "https://lnurlpay.fault.example",
} as const;

export const FAKE_LNURLPAY_ADDRESS = "pos@lnurlpay.fault.example";

interface QueuedBehaviour {
  behaviour: ExternalBehaviour;
  step?: "metadata" | "callback";
}

function waitAbortable(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class FakeExternalPaymentService {
  private originalFetch: typeof globalThis.fetch | null = null;
  private behaviours = new Map<ExternalAdapter, ExternalBehaviour>();
  private queues = new Map<ExternalAdapter, QueuedBehaviour[]>();
  private calls: ExternalCallRecord[] = [];
  private settledInvoices = new Map<string, number>();
  private seq = 0;

  constructor() {
    this.reset();
  }

  reset(): void {
    this.behaviours.clear();
    this.queues.clear();
    this.calls = [];
    this.settledInvoices.clear();
    this.seq = 0;
    this.behaviours.set("clnrest", { type: "success" });
    this.behaviours.set("proxy", { type: "success" });
    this.behaviours.set("cashu", { type: "success", balanceMsat: 50000 });
    this.behaviours.set("lnurlpay", { type: "success" });
  }

  setBehaviour(adapter: ExternalAdapter, behaviour: ExternalBehaviour): void {
    this.behaviours.set(adapter, behaviour);
  }

  enqueueBehaviour(adapter: ExternalAdapter, behaviour: ExternalBehaviour, step?: "metadata" | "callback"): void {
    const list = this.queues.get(adapter) ?? [];
    list.push({ behaviour, step });
    this.queues.set(adapter, list);
  }

  getCalls(adapter?: ExternalAdapter): readonly ExternalCallRecord[] {
    return adapter ? this.calls.filter((c) => c.adapter === adapter) : this.calls;
  }

  getSettledInvoices(): ReadonlyMap<string, number> {
    return this.settledInvoices;
  }

  totalExternallySettledCount(adapter?: ExternalAdapter): number {
    return this.getCalls(adapter).filter((c) => c.settledExternally).length;
  }

  install(): void {
    if (this.originalFetch !== null) return;
    this.originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
      this.handleFetch(input, init)) as typeof globalThis.fetch;
  }

  uninstall(): void {
    if (this.originalFetch === null) return;
    globalThis.fetch = this.originalFetch;
    this.originalFetch = null;
  }

  private resolveAdapter(url: URL): ExternalAdapter | null {
    const origin = url.origin;
    if (origin === FAKE_HOSTS.clnrest) return "clnrest";
    if (origin === FAKE_HOSTS.proxy) return "proxy";
    if (origin === FAKE_HOSTS.cashu) return "cashu";
    if (origin === FAKE_HOSTS.lnurlpay) return "lnurlpay";
    return null;
  }

  private nextBehaviour(adapter: ExternalAdapter, step?: "metadata" | "callback"): ExternalBehaviour {
    const queue = this.queues.get(adapter);
    if (queue && queue.length > 0) {
      const idx = queue.findIndex((item) => !item.step || item.step === step);
      if (idx >= 0) {
        return queue.splice(idx, 1)[0]!.behaviour;
      }
    }
    return this.behaviours.get(adapter) ?? { type: "success" };
  }

  private async handleFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const adapter = this.resolveAdapter(url);

    if (!adapter) {
      throw new Error(`FakeExternalPaymentService fail-closed: unexpected outbound fetch to ${url.origin}${url.pathname}`);
    }

    const method = req.method.toUpperCase();
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    const body = method !== "GET" && method !== "HEAD" ? await req.clone().text() : null;
    const hasExplicitSignal = Boolean(init?.signal);
    const signal = init?.signal ?? req.signal;

    const step: "metadata" | "callback" | undefined =
      adapter === "lnurlpay"
        ? url.pathname.startsWith("/.well-known/lnurlp/")
          ? "metadata"
          : "callback"
        : undefined;

    const behaviour = this.nextBehaviour(adapter, step);

    let bolt11: string | undefined;
    if (adapter === "clnrest" && body) {
      try {
        const parsed = JSON.parse(body) as { bolt11?: string };
        if (typeof parsed.bolt11 === "string") bolt11 = parsed.bolt11;
      } catch {
        // leave undefined
      }
    }

    const record: ExternalCallRecord = {
      seq: ++this.seq,
      adapter,
      url: url.toString(),
      method,
      headers,
      body,
      behaviour: behaviour.type,
      transmitted: false,
      settledExternally: false,
      rejectedExternally: false,
      responseStatus: null,
      error: null,
      bolt11,
      hasExplicitSignal,
    };
    this.calls.push(record);

    if (behaviour.type === "network_error") {
      const err = new TypeError(behaviour.message ?? `fetch failed: ECONNRESET (${adapter})`);
      record.error = err.message;
      throw err;
    }

    if (behaviour.type === "timeout") {
      record.transmitted = true;
      const maxWait = behaviour.maxWaitMs ?? 60_000;
      try {
        await waitAbortable(maxWait, signal);
      } catch (err: unknown) {
        record.error = err instanceof Error ? err.message : String(err);
        throw err;
      }
      const err = new TypeError(`FakeExternalPaymentService timeout guard elapsed (${maxWait}ms) on ${adapter}`);
      record.error = err.message;
      throw err;
    }

    if (behaviour.type === "delayed_settlement") {
      record.transmitted = true;
      await waitAbortable(behaviour.ms, signal);
    } else if (behaviour.type === "hold") {
      // Upstream stays silent until the test releases it (or the Worker aborts it).
      record.transmitted = true;
      behaviour.arrived.resolve();
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
            return;
          }
          const onAbort = () => {
            const err = signal.reason ?? new DOMException("Aborted", "AbortError");
            record.error = err instanceof Error ? err.message : String(err);
            reject(err);
          };
          signal.addEventListener("abort", onAbort, { once: true });
          behaviour.release.promise.then(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          });
        });
      } else {
        await behaviour.release.promise;
      }
    } else if (behaviour.type === "duplicate_request" && behaviour.delayMs) {
      record.transmitted = true;
      await sleep(behaviour.delayMs);
    } else {
      record.transmitted = true;
    }

    const markSettled = (): void => {
      record.settledExternally = true;
      const key = bolt11 ?? `${adapter}:${url.pathname}${url.search}`;
      this.settledInvoices.set(key, (this.settledInvoices.get(key) ?? 0) + 1);
    };

    if (behaviour.type === "accepted_then_response_lost") {
      markSettled();
      const err = new TypeError(behaviour.message ?? `socket hang up: response lost after external settlement (${adapter})`);
      record.error = err.message;
      throw err;
    }

    if (behaviour.type === "malformed_body") {
      if (behaviour.settledExternally !== false) {
        markSettled();
      }
      const status = behaviour.status ?? (adapter === "clnrest" ? 201 : 200);
      record.responseStatus = status;
      return new Response("{{{truncated-non-json", {
        status,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (adapter === "clnrest") {
      return this.respondClnRest(record, behaviour, markSettled);
    }
    if (adapter === "proxy") {
      return this.respondProxy(record, behaviour, markSettled);
    }
    if (adapter === "cashu") {
      return this.respondCashu(record, behaviour, markSettled);
    }
    return this.respondLnurlPay(record, behaviour, step!, url, markSettled);
  }

  private respondClnRest(
    record: ExternalCallRecord,
    behaviour: ExternalBehaviour,
    markSettled: () => void,
  ): Response {
    if (!record.headers["rune"]) {
      record.rejectedExternally = true;
      record.responseStatus = 401;
      return Response.json({ code: -1, message: "Missing Rune header" }, { status: 401 });
    }
    switch (behaviour.type) {
      case "auth_failure": {
        record.rejectedExternally = true;
        record.responseStatus = behaviour.status ?? 401;
        return Response.json({ code: -1, message: behaviour.reason ?? "Invalid rune" }, { status: record.responseStatus });
      }
      case "insufficient_funds": {
        record.rejectedExternally = true;
        record.responseStatus = 500;
        return Response.json({ code: 205, message: behaviour.reason ?? "Insufficient funds" }, { status: 500 });
      }
      case "invalid_invoice": {
        record.rejectedExternally = true;
        record.responseStatus = 500;
        return Response.json({ code: -32602, message: behaviour.reason ?? "Invalid bolt11 invoice" }, { status: 500 });
      }
      case "expired_invoice": {
        record.rejectedExternally = true;
        record.responseStatus = 500;
        return Response.json({ code: 203, message: behaviour.reason ?? "Invoice expired" }, { status: 500 });
      }
      case "pending_status": {
        record.responseStatus = 201;
        return Response.json({ status: "pending", payment_hash: "aa".repeat(32) }, { status: 201 });
      }
      case "success":
      case "delayed_settlement":
      case "duplicate_request":
      case "hold": {
        if (behaviour.type === "hold" && behaviour.settles === false) {
          record.rejectedExternally = true;
          record.responseStatus = 500;
          return Response.json({ code: 999, message: "Held payment rejected on release" }, { status: 500 });
        }
        markSettled();
        record.responseStatus = 201;
        const preimage =
          behaviour.type === "success" || behaviour.type === "delayed_settlement"
            ? behaviour.preimage ?? "11".repeat(32)
            : "11".repeat(32);
        return Response.json({ status: "complete", payment_preimage: preimage, payment_hash: "22".repeat(32) }, { status: 201 });
      }
      default: {
        record.rejectedExternally = true;
        record.responseStatus = 500;
        return Response.json({ status: "error" }, { status: 500 });
      }
    }
  }

  private respondProxy(
    record: ExternalCallRecord,
    behaviour: ExternalBehaviour,
    markSettled: () => void,
  ): Response {
    switch (behaviour.type) {
      case "auth_failure": {
        record.rejectedExternally = true;
        record.responseStatus = behaviour.status ?? 401;
        return Response.json({ status: "ERROR", reason: behaviour.reason ?? "Unauthorized upstream" }, { status: record.responseStatus });
      }
      case "insufficient_funds": {
        record.rejectedExternally = true;
        record.responseStatus = 200;
        return Response.json({ status: "ERROR", reason: behaviour.reason ?? "Insufficient funds" }, { status: 200 });
      }
      case "invalid_invoice": {
        record.rejectedExternally = true;
        record.responseStatus = 400;
        return Response.json({ status: "ERROR", reason: behaviour.reason ?? "Invalid request" }, { status: 400 });
      }
      case "expired_invoice": {
        record.rejectedExternally = true;
        record.responseStatus = 410;
        return Response.json({ status: "ERROR", reason: behaviour.reason ?? "Expired withdraw request" }, { status: 410 });
      }
      case "pending_status": {
        record.responseStatus = 202;
        return Response.json({ status: "pending" }, { status: 202 });
      }
      default: {
        markSettled();
        record.responseStatus = 200;
        return Response.json({
          tag: "withdrawRequest",
          callback: `${FAKE_HOSTS.proxy}/cb`,
          k1: behaviour.type === "success" ? behaviour.k1 ?? "proxy-k1-0001" : "proxy-k1-0001",
          defaultDescription: "Proxied withdraw",
          minWithdrawable: 1000,
          maxWithdrawable: behaviour.type === "success" ? behaviour.balanceMsat ?? 25000 : 25000,
        });
      }
    }
  }

  private respondCashu(
    record: ExternalCallRecord,
    behaviour: ExternalBehaviour,
    markSettled: () => void,
  ): Response {
    switch (behaviour.type) {
      case "auth_failure": {
        record.rejectedExternally = true;
        record.responseStatus = behaviour.status ?? 401;
        return Response.json({ error: behaviour.reason ?? "Unauthorized Cashu backend" }, { status: record.responseStatus });
      }
      case "insufficient_funds": {
        record.rejectedExternally = true;
        record.responseStatus = 200;
        return Response.json({ status: "ERROR", reason: behaviour.reason ?? "Insufficient Cashu proofs" }, { status: 200 });
      }
      case "invalid_invoice": {
        record.rejectedExternally = true;
        record.responseStatus = 400;
        return Response.json({ status: "ERROR", reason: behaviour.reason ?? "Invalid card tap" }, { status: 400 });
      }
      case "expired_invoice": {
        record.rejectedExternally = true;
        record.responseStatus = 410;
        return Response.json({ status: "ERROR", reason: behaviour.reason ?? "Expired Cashu request" }, { status: 410 });
      }
      case "pending_status": {
        record.responseStatus = 202;
        return Response.json({ status: "pending" }, { status: 202 });
      }
      default: {
        markSettled();
        record.responseStatus = 200;
        return Response.json({
          tag: "withdrawRequest",
          callback: `${FAKE_HOSTS.cashu}/cb`,
          k1: behaviour.type === "success" ? behaviour.k1 ?? "cashu-k1-0001" : "cashu-k1-0001",
          defaultDescription: "Cashu withdraw",
          minWithdrawable: 1000,
          maxWithdrawable: behaviour.type === "success" ? behaviour.balanceMsat ?? 50000 : 50000,
        });
      }
    }
  }

  private respondLnurlPay(
    record: ExternalCallRecord,
    behaviour: ExternalBehaviour,
    step: "metadata" | "callback",
    url: URL,
    markSettled: () => void,
  ): Response {
    if (step === "metadata") {
      switch (behaviour.type) {
        case "auth_failure": {
          record.rejectedExternally = true;
          record.responseStatus = behaviour.status ?? 401;
          return Response.json({ status: "ERROR", reason: behaviour.reason ?? "Unauthorized LNURLP provider" }, { status: record.responseStatus });
        }
        case "insufficient_funds": {
          record.rejectedExternally = true;
          record.responseStatus = 200;
          return Response.json({ status: "ERROR", reason: behaviour.reason ?? "Insufficient liquidity" }, { status: 200 });
        }
        case "expired_invoice": {
          record.rejectedExternally = true;
          record.responseStatus = 410;
          return Response.json({ status: "ERROR", reason: behaviour.reason ?? "Pay link expired" }, { status: 410 });
        }
        default: {
          record.responseStatus = 200;
          return Response.json({
            tag: "payRequest",
            callback: `${FAKE_HOSTS.lnurlpay}/cb`,
            minSendable: 1000,
            maxSendable: 1000000,
            metadata: JSON.stringify([["text/plain", "Fault test POS"]]),
          });
        }
      }
    }

    switch (behaviour.type) {
      case "auth_failure": {
        record.rejectedExternally = true;
        record.responseStatus = behaviour.status ?? 401;
        return Response.json({ status: "ERROR", reason: behaviour.reason ?? "Unauthorized callback" }, { status: record.responseStatus });
      }
      case "insufficient_funds": {
        record.rejectedExternally = true;
        record.responseStatus = 200;
        return Response.json({ status: "ERROR", reason: behaviour.reason ?? "Provider insufficient funds" }, { status: 200 });
      }
      case "invalid_invoice": {
        record.rejectedExternally = true;
        record.responseStatus = 200;
        return Response.json({ routes: [] }, { status: 200 });
      }
      case "expired_invoice": {
        record.rejectedExternally = true;
        record.responseStatus = 410;
        return Response.json({ status: "ERROR", reason: behaviour.reason ?? "Invoice expired" }, { status: 410 });
      }
      case "pending_status": {
        record.responseStatus = 202;
        return Response.json({ status: "pending" }, { status: 202 });
      }
      default: {
        markSettled();
        record.responseStatus = 200;
        const amount = url.searchParams.get("amount") ?? "1000";
        const pr =
          behaviour.type === "success" || behaviour.type === "delayed_settlement"
            ? behaviour.pr ?? `lnbc10n1faultpay${amount}`
            : `lnbc10n1faultpay${amount}`;
        return Response.json({ pr, routes: [] }, { status: 200 });
      }
    }
  }
}
