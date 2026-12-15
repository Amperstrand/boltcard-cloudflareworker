import { renderOperatorLoginPage } from "../templates/operatorLoginPage.js";
import { getErrorMessage } from "../utils/logger.js";
import type { Env } from "../types/core.js";
import { htmlResponse, errorResponse, redirect } from "../utils/responses.js";
import {
  requireOperator,
  validatePinConfig,
  checkPin,
  createSession,
  buildExpiredCookie,
} from "../middleware/operatorAuth.js";
import { withNoStore } from "../middleware/withOperatorAuth.js";
import { checkRateLimit } from "../rateLimiter.js";
import { logger } from "../utils/logger.js";
import { isHttpsRequest } from "../utils/cookies.js";
import { LOGIN_RATE_LIMIT_REQUESTS, LOGIN_RATE_LIMIT_WINDOW } from "../utils/constants.js";

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function sanitizeReturnUrl(raw: string | null, fallback: string): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\") || CONTROL_CHAR_RE.test(raw)) {
    return fallback;
  }
  try {
    const parsed = new URL(raw, "https://return.invalid");
    if (parsed.origin !== "https://return.invalid") {
      return fallback;
    }
    return parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return fallback;
  }
}

export function handleOperatorLoginPage(request: Request): Response {
  const url = new URL(request.url);
  const returnTo: string = sanitizeReturnUrl(url.searchParams.get("return"), "");
  return withNoStore(htmlResponse(renderOperatorLoginPage({ error: undefined, returnTo })));
}

export async function handleOperatorLogin(request: Request, env: Env): Promise<Response> {
  if (!validatePinConfig(env)) {
    logger.error("Operator login attempted but OPERATOR_PIN not configured");
    return withNoStore(errorResponse("Operator PIN not configured", 500));
  }

  // The counter is named after this limiter: with the address alone it would be the request-wide
  // counter of the same address whenever the two windows start together (issue #209).
  const loginKey = `login:${request.headers.get("CF-Connecting-IP") || "unknown"}`;
  const rateLimit: Awaited<ReturnType<typeof checkRateLimit>> = await checkRateLimit(request, env, { maxRequests: LOGIN_RATE_LIMIT_REQUESTS, windowSeconds: LOGIN_RATE_LIMIT_WINDOW, customKey: loginKey });
  if (!rateLimit.allowed) {
    return withNoStore(errorResponse("Too many login attempts. Try again later.", 429));
  }

  let body: FormData;
  try {
    body = await request.formData();
  } catch (e: unknown) {
    logger.warn("FormData parse failed on login", { error: getErrorMessage(e) });
    return withNoStore(errorResponse("Invalid form data", 400));
  }

  const pin: string | null = body.get("pin") as string | null;
  if (!pin) {
    return withNoStore(htmlResponse(renderOperatorLoginPage({ error: "PIN is required" })));
  }

  if (!checkPin(pin, env)) {
    logger.warn("Operator login failed — wrong PIN");
    return withNoStore(htmlResponse(renderOperatorLoginPage({ error: "Incorrect PIN" })));
  }

  const returnUrl: string = sanitizeReturnUrl(body.get("return") as string | null, "/operator/pos");

  try {
    const { cookie, shiftId }: { cookie: string; shiftId: string } = createSession(env, isHttpsRequest(request));
    logger.info("Operator logged in", { shiftId });

    const resp: Response = redirect(returnUrl);
    resp.headers.append("Set-Cookie", cookie);
    return withNoStore(resp);
  } catch (error: unknown) {
    logger.error("Session creation failed", { error: getErrorMessage(error) });
    return withNoStore(errorResponse("Session error", 500));
  }
}

export function handleOperatorLogout(request: Request, env: Env): Response {
  requireOperator(request, env);
  logger.info("Operator logged out");
  const resp: Response = redirect("/operator/login");
  resp.headers.append("Set-Cookie", buildExpiredCookie(isHttpsRequest(request)));
  return withNoStore(resp);
}
