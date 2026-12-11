// Opt-in feature flags for audited decisions (the #87 flag pattern:
// middleware/withKeyEndpointAuth.ts). Every flag is default-OFF — unset or
// any unrecognized value keeps the documented posture, so bench/HIL lanes
// are unaffected until the owner flips the wrangler binding.
//
// Truthy strings: "1", "true", "on", "enforce" (case-insensitive).

import type { Env } from "../types/core.js";

const TRUTHY = new Set(["1", "true", "on", "enforce"]);

export function isFlagOn(value: string | undefined | null): boolean {
  return TRUTHY.has((value ?? "").trim().toLowerCase());
}

// CARD_INFO_REQUIRE_CMAC (unit E2b, default OFF). Unset keeps /card/info as
// documented in THREAT-MODEL.md: a terminated card answers on possession of a
// past `p` alone, and a CMAC that fails for the configured key is accepted
// while some key version in the scan window validates it. Truthy makes
// /card/info refuse with 403 unless the CMAC validates, like every other
// card endpoint. Read by name until types/core.ts declares the binding.
export function cardInfoRequiresCmac(env: Env): boolean {
  const binding: unknown = Reflect.get(env, "CARD_INFO_REQUIRE_CMAC");
  return typeof binding === "string" && isFlagOn(binding);
}
