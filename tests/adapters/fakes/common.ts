import type { FakeBehaviour, FakeBehaviourConfig, RecordedRequest } from "./types.js";

export function normalizeBehaviour(behaviour?: FakeBehaviour): FakeBehaviourConfig {
  if (!behaviour) return { kind: "success" };
  if (typeof behaviour === "string") return { kind: behaviour };
  return behaviour;
}

export interface NormalizedFetchCall {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  redirect?: string;
  signal: AbortSignal | null;
  hasSignal: boolean;
}

export async function normalizeFetchCall(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<NormalizedFetchCall> {
  const isReq = input instanceof Request;
  const urlStr = typeof input === "string" ? input : isReq ? input.url : input.toString();
  const url = new URL(urlStr);
  const method = (init?.method ?? (isReq ? input.method : "GET")).toUpperCase();

  const headersObj: Record<string, string> = {};
  const merged = new Headers(isReq ? input.headers : undefined);
  if (init?.headers) {
    const initHeaders = new Headers(init.headers);
    initHeaders.forEach((v, k) => merged.set(k, v));
  }
  merged.forEach((v, k) => {
    headersObj[k.toLowerCase()] = v;
  });

  let body: string | null = null;
  if (init?.body !== undefined && init.body !== null) {
    if (typeof init.body === "string") {
      body = init.body;
    } else if (init.body instanceof URLSearchParams) {
      body = init.body.toString();
    } else {
      body = await new Response(init.body).text();
    }
  } else if (isReq && method !== "GET" && method !== "HEAD") {
    body = await input.clone().text();
    if (body === "") body = null;
  }

  const redirect = init?.redirect ?? (isReq ? input.redirect : undefined);
  const hasSignal = Boolean(init?.signal);
  const signal = init?.signal ?? (isReq ? input.signal : null);

  return {
    url,
    method,
    headers: headersObj,
    body,
    redirect,
    signal,
    hasSignal,
  };
}

export function waitAbortable(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function jsonResp(
  body: unknown,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({ "Content-Type": "application/json", ...extraHeaders });
  return new Response(JSON.stringify(body), { status, headers });
}

export function malformedResp(
  cfg: FakeBehaviourConfig,
  defaultStatus: number,
): Response {
  const status = cfg.status ?? defaultStatus;
  const rawBody = cfg.rawBody ?? "<html>502 Bad Gateway — truncated non-JSON";
  const contentType = cfg.contentType ?? "text/html";
  const headers = new Headers({ "Content-Type": contentType, ...cfg.headers });
  return new Response(rawBody, { status, headers });
}

export function createRecord(
  seq: number,
  call: NormalizedFetchCall,
  behaviour: FakeBehaviourConfig,
): RecordedRequest {
  return {
    seq,
    url: call.url.toString(),
    method: call.method,
    headers: call.headers,
    body: call.body,
    redirect: call.redirect,
    hasSignal: call.hasSignal,
    aborted: Boolean(call.signal?.aborted),
    behaviour: behaviour.kind,
    responseStatus: null,
    error: null,
  };
}
