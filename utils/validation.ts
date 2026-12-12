const UID_REGEX = /^[0-9a-f]{14}$/;

export function validateUid(uid: unknown): string | null {
  if (!uid || typeof uid !== 'string') return null;
  const normalized = uid.toLowerCase();
  if (!UID_REGEX.test(normalized)) return null;
  return normalized;
}

export function getRequestOrigin(request: Request): string {
  const url = new URL(request.url);
  return url.origin;
}

export function buildMaskedUid(uidHex: string): string {
  const upper = uidHex.toUpperCase();
  return upper.length >= 8
    ? upper.substring(0, 4) + "\u00b7\u00b7\u00b7" + upper.substring(upper.length - 4)
    : upper;
}

const DECIMAL_DIGITS_REGEX = /^[0-9]+$/;

export function parsePositiveInt(raw: unknown, max: number = Infinity): number | null {
  let n: number;
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw)) return null;
    n = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!DECIMAL_DIGITS_REGEX.test(trimmed)) return null;
    n = Number(trimmed);
    if (!Number.isSafeInteger(n)) return null;
  } else {
    return null;
  }
  if (n <= 0 || n > max) return null;
  return n;
}
