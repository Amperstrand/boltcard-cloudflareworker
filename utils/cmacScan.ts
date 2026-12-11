import { cmacScanVersions as rawCmacScanVersions } from "@ntag424/crypto";
import type { CmacScanOptions, CmacScanResult } from "@ntag424/crypto";
import { isValidCmacHex } from "../boltCardHelper.js";

export type { CmacScanResult, CmacScanOptions, CmacScanAttempt } from "@ntag424/crypto";

export async function cmacScanVersions(
  uidBytes: Uint8Array,
  ctrBytes: Uint8Array,
  cHex: string,
  opts: CmacScanOptions,
): Promise<CmacScanResult> {
  if (!isValidCmacHex(cHex)) {
    return { matchedVersion: null, attempts: [] };
  }
  return rawCmacScanVersions(uidBytes, ctrBytes, cHex, opts);
}
