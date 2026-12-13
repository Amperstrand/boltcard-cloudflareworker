import { logger } from "../utils/logger.js";
import { getErrorMessage } from "../utils/logger.js";
import { errorResponse } from "../utils/responses.js";
import { FETCH_TIMEOUT_MS } from "../utils/constants.js";

const ALLOWED_REQUEST_HEADERS: string[] = [
  "content-type",
  "accept",
  "user-agent",
  "accept-language",
];

const ALLOWED_RESPONSE_HEADERS: string[] = [
  "content-type",
  "content-length",
  "cache-control",
  "x-boltcard-",
];

function filterHeaders(headers: Headers, allowList: string[]): Headers {
  const filtered = new Headers();
  for (const [key, value] of headers.entries()) {
    const lower = key.toLowerCase();
    if (allowList.some(allowed => lower.startsWith(allowed))) {
      filtered.set(key, value);
    }
  }
  return filtered;
}

export async function handleProxy(request: Request, uidHex: string, pHex: string, cHex: string, baseurl: string, verification: { cmacValidated?: boolean; validationDeferred?: boolean } = {}): Promise<Response> {
  let targetUrl: URL;
  try {
    targetUrl = new URL(baseurl);
  } catch (e: unknown) {
    logger.warn("Proxy baseurl parse failed", { baseurl, error: getErrorMessage(e) });
    return errorResponse("Invalid proxy baseurl", 400);
  }
  if (targetUrl.protocol !== "https:") {
    return errorResponse("Proxy baseurl must use HTTPS", 400);
  }
  targetUrl.searchParams.append('p', pHex);
  targetUrl.searchParams.append('c', cHex);

  logger.info("Proxying boltcard request", {
    uidHex,
    method: request.method,
    targetOrigin: targetUrl.origin,
    targetPathname: targetUrl.pathname,
  });

  let requestBody: string | null = null;

  try {
    if (request.method !== "GET") {
      const requestClone = request.clone();
      requestBody = await requestClone.text();
      logger.debug("Proxy request body captured", {
        uidHex,
        requestBodyLength: requestBody.length,
      });
    }
  } catch (error: unknown) {
    logger.error("Error reading proxy request body", { uidHex, error: getErrorMessage(error) });
  }

  const proxyHeaders = filterHeaders(request.headers, ALLOWED_REQUEST_HEADERS);
  proxyHeaders.set("X-BoltCard-UID", uidHex);
  proxyHeaders.set("X-BoltCard-CMAC-Validated", String(!!verification.cmacValidated));
  proxyHeaders.set("X-BoltCard-CMAC-Deferred", String(!!verification.validationDeferred));

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  const proxyRequest = new Request(targetUrl.toString(), {
    method: request.method,
    headers: proxyHeaders,
    body: requestBody ? requestBody : null,
    redirect: "manual",
  });

  try {
    const proxiedResponse = await fetch(proxyRequest, { signal: controller.signal });

    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) {
        void proxiedResponse.body?.cancel().catch(() => {});
        reject(new DOMException("The operation was aborted.", "AbortError"));
        return;
      }
      onAbort = () => {
        void proxiedResponse.body?.cancel().catch(() => {});
        reject(new DOMException("The operation was aborted.", "AbortError"));
      };
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });

    let responseBody: string;
    try {
      responseBody = await Promise.race([proxiedResponse.text(), abortPromise]);
    } finally {
      if (onAbort) {
        controller.signal.removeEventListener("abort", onAbort);
      }
    }

    logger.info("Proxy response received", {
      uidHex,
      status: proxiedResponse.status,
      responseBodyLength: responseBody.length,
    });

    return new Response(responseBody, {
      status: proxiedResponse.status,
      headers: filterHeaders(proxiedResponse.headers, ALLOWED_RESPONSE_HEADERS),
    });

  } catch (error: unknown) {
    logger.error("Error fetching from proxy", { uidHex, error: getErrorMessage(error) });
    return errorResponse("Internal error", 500);
  } finally {
    clearTimeout(timeoutId);
  }
}
