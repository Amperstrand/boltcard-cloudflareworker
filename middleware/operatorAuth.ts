import { base64url } from "@scure/base";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { getCookieValue, constantTimeEqual } from "../utils/cookies.js";
import { OPERATOR_SESSION_MAX_AGE, OPERATOR_CSRF_MAX_AGE } from "../utils/constants.js";
import { redirect } from "../utils/responses.js";
import type { Env, SessionPayload } from "../types/core.js";

interface CsrfToken {
  value: string;
  expiresAt: number;
}

interface RequireOperatorResult {
  authorized: true;
  session: SessionPayload;
}

interface RequireOperatorDenied {
  authorized: false;
  response: Response;
}

export type OperatorAuthResult = RequireOperatorResult | RequireOperatorDenied;

function authRedirect(request: Request): Response {
  const url = new URL(request.url);
  const returnUrl = encodeURIComponent(url.pathname + url.search);
  return redirect(`/operator/login?return=${returnUrl}`);
}

const COOKIE_NAME = "op_session";
const CSRF_COOKIE_NAME = "op_csrf";
const SESSION_MAX_AGE = OPERATOR_SESSION_MAX_AGE;
const CSRF_MAX_AGE = OPERATOR_CSRF_MAX_AGE;
const MIN_PIN_LENGTH = 4;
const DEV_PIN = "1234";
const DEV_SESSION_SECRET = "dev-only-session-secret-do-not-use-in-production";

function hmacSign(key: string | Uint8Array, data: string | Uint8Array): string {
  const keyBuf = typeof key === "string" ? new TextEncoder().encode(key) : key;
  const dataBuf = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const sig = hmac(sha256, keyBuf, dataBuf);
  return base64url.encode(sig);
}

function hmacVerify(key: string | Uint8Array, data: string | Uint8Array, sig: string): boolean {
  const expected = hmacSign(key, data);
  return constantTimeEqual(expected, sig);
}

function constantTimeComparePin(provided: string | undefined, expected: string | undefined): boolean {
  const a = String(provided || "");
  const b = String(expected || "");
  return constantTimeEqual(a, b);
}

function createSessionPayload(shiftId: string): string {
  return JSON.stringify({
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + SESSION_MAX_AGE,
    shiftId: shiftId || crypto.randomUUID(),
  });
}

function signSession(payload: string, secret: string): string {
  const b64 = btoa(payload).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const sig = hmacSign(secret, b64);
  return `${b64}.${sig}`;
}

function verifyAndParseSession(cookieValue: string, secret: string): SessionPayload | null {
  const parts = cookieValue.split(".");
  if (parts.length !== 2) return null;
  const [b64, sig] = parts as [string, string];
  const valid = hmacVerify(secret, b64!, sig!);
  if (!valid) return null;

  try {
    const payload = JSON.parse(atob(b64!.replace(/-/g, "+").replace(/_/g, "/")));
    const now = Math.floor(Date.now() / 1000);
    if (!payload || typeof payload !== "object" || typeof payload.exp !== "number" || now > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function getSessionCookie(request: Request): string | null {
  return getCookieValue(request.headers.get("Cookie"), COOKIE_NAME);
}

function buildSessionCookie(value: string, secure: boolean): string {
  return `${COOKIE_NAME}=${value}; HttpOnly;${secure ? " Secure;" : ""} SameSite=Strict; Max-Age=${SESSION_MAX_AGE}; Path=/`;
}

function buildExpiredCookie(secure: boolean): string {
  return `${COOKIE_NAME}=; HttpOnly;${secure ? " Secure;" : ""} SameSite=Strict; Max-Age=0; Path=/`;
}

export function isValidTestOperatorSession(value: unknown): value is SessionPayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.shiftId !== "string" || record.shiftId.trim().length === 0) {
    return false;
  }
  if (record.iat !== undefined && (typeof record.iat !== "number" || !Number.isFinite(record.iat))) {
    return false;
  }
  if (record.exp !== undefined && (typeof record.exp !== "number" || !Number.isFinite(record.exp))) {
    return false;
  }
  return true;
}

export function getTestOperatorSession(env: Env | null | undefined): SessionPayload | null {
  if (!env || env.WORKER_ENV === "production") {
    return null;
  }
  return isValidTestOperatorSession(env.__TEST_OPERATOR_SESSION)
    ? env.__TEST_OPERATOR_SESSION
    : null;
}

export function requireOperator(request: Request, env: Env): OperatorAuthResult {
  const secret = env.OPERATOR_SESSION_SECRET || DEV_SESSION_SECRET;

  const testSession = getTestOperatorSession(env);
  if (testSession) {
    return { authorized: true, session: testSession };
  }

  const sessionCookie = getSessionCookie(request);
  if (!sessionCookie) {
    return { authorized: false, response: authRedirect(request) };
  }

  const session = verifyAndParseSession(sessionCookie, secret);
  if (!session) {
    return { authorized: false, response: authRedirect(request) };
  }

  return { authorized: true, session };
}

export function validatePinConfig(env: Env): boolean {
  if (env.WORKER_ENV === "production") {
    if (!env.OPERATOR_PIN || typeof env.OPERATOR_PIN !== "string" || env.OPERATOR_PIN.length < MIN_PIN_LENGTH) {
      return false;
    }
    if (!env.OPERATOR_SESSION_SECRET || typeof env.OPERATOR_SESSION_SECRET !== "string") {
      return false;
    }
  }
  if (env.OPERATOR_PIN !== undefined && env.OPERATOR_PIN !== null && env.OPERATOR_PIN !== "") {
    const pin = env.OPERATOR_PIN;
    return typeof pin === "string" && pin.length >= MIN_PIN_LENGTH;
  }
  return true;
}

export function checkPin(provided: string | undefined, env: Env): boolean {
  if (env.WORKER_ENV === "production" && !env.OPERATOR_PIN) {
    throw new Error("OPERATOR_PIN must be set in production");
  }
  const expected = env.OPERATOR_PIN || DEV_PIN;
  return constantTimeComparePin(provided, expected);
}

export function createSession(env: Env, secure: boolean): { cookie: string; shiftId: string } {
  if (env.WORKER_ENV === "production" && !env.OPERATOR_SESSION_SECRET) {
    throw new Error("OPERATOR_SESSION_SECRET must be set in production");
  }
  const secret = env.OPERATOR_SESSION_SECRET || DEV_SESSION_SECRET;
  const shiftId = crypto.randomUUID();
  const payload = createSessionPayload(shiftId);
  const signed = signSession(payload, secret);
  return { cookie: buildSessionCookie(signed, secure), shiftId };
}

export { buildExpiredCookie, COOKIE_NAME, MIN_PIN_LENGTH, CSRF_COOKIE_NAME };

export function buildCsrfCookie(token: string, secure: boolean): string {
  return `${CSRF_COOKIE_NAME}=${token};${secure ? " Secure;" : ""} SameSite=Strict; Max-Age=${CSRF_MAX_AGE}; Path=/`;
}
