// Opt-in feature flags for audited decisions (the #87 flag pattern:
// middleware/withKeyEndpointAuth.ts). Every flag is default-OFF — unset or
// any unrecognized value keeps the documented posture, so bench/HIL lanes
// are unaffected until the owner flips the wrangler binding.
//
// Truthy strings: "1", "true", "on", "enforce" (case-insensitive).

import type { Env } from "../types/core.js";

const TRUTHY = new Set(["1", "true", "on", "enforce"]);

export function isFlagOn(value: string | boolean | number | undefined | null): boolean {
  return TRUTHY.has(String(value ?? "").trim().toLowerCase());
}

// CARD_INFO_REQUIRE_CMAC (unit E2b, default OFF). Unset keeps /card/info as
// documented in THREAT-MODEL.md: a terminated card answers on possession of a
// past `p` alone, and a CMAC that fails for the configured key is accepted
// while some key version in the scan window validates it. Truthy makes
// /card/info refuse with 403 unless the CMAC validates, like every other
// card endpoint. The binding is declared in types/core.ts.
export function cardInfoRequiresCmac(env: Env): boolean {
  return isFlagOn(env.CARD_INFO_REQUIRE_CMAC);
}

// REFUSE_WINDOWED_MAC (issue #132, default OFF). Unset keeps the withdraw
// request answering a card whose CMAC verifies only with its URL MAC window,
// although the k1 = c callback must then refuse the payment (it has no
// window). Truthy makes step 1 refuse the same tap with 403, before anything
// is recorded. No effect under K1_FRESH, where the callback authorizes by
// challenge. The binding is declared in types/core.ts.
export function refusesWindowedMac(env: Env): boolean {
  return isFlagOn(env.REFUSE_WINDOWED_MAC);
}

// IDENTITY_DEMO_FALLBACK (unit C9w, issue #135, default OFF). Unset fails
// closed: GET /api/verify-identity returns verified: false with its real
// reason on failed/missing card checks. Truthy restores the demo Backstage
// Guest fallback profile for demonstrations. The binding is declared in
// types/core.ts.
export function identityDemoFallbackEnabled(env: Env): boolean {
  return isFlagOn(env.IDENTITY_DEMO_FALLBACK);
}
