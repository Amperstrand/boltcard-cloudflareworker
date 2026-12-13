import { handleRequest } from "../index.js";
import { resolvePerCardKeyset } from "../handlers/getKeysHandler.js";
import { deriveKeysFromHex } from "../keygenerator.js";
import { ISSUER_KEYS_BY_DOMAIN, PERCARD_KEYS } from "../utils/generatedKeyData.js";
import { buildCardTestEnv } from "./testHelpers.js";
import type { Env } from "../types/core.js";

const env: Env = buildCardTestEnv({ operatorAuth: true });

function findBundledIssuerByLabel(label: string): string {
  for (const entries of Object.values(ISSUER_KEYS_BY_DOMAIN)) {
    for (const entry of entries) {
      if (entry.label === label) return entry.hex;
    }
  }
  throw new Error(`Bundled issuer label not found: ${label}`);
}

async function requestKeys(path: string, method = "GET", body: Record<string, unknown> | null = null): Promise<Response> {
  const options: RequestInit = { method };
  if (body) {
    options.body = JSON.stringify(body);
    options.headers = { "Content-Type": "application/json" };
  }
  return handleRequest(new Request(`https://test.local${path}`, options), env);
}

describe("handlers/getKeysHandler — per-card K3/K4 derivation (C7 defect 1)", () => {
  const total = PERCARD_KEYS.length;
  const boltpoc3Hex = findBundledIssuerByLabel("boltpoc-3");

  test("POST /api/keys returns five distinct derived keys matching boltpoc-3 v1 for every per-card UID (counts only)", async () => {
    let status200Count = 0;
    let matchedDerivationCount = 0;
    let allFiveDistinctCount = 0;

    for (const row of PERCARD_KEYS) {
      const response = await requestKeys("/api/keys", "POST", { uid: row.uid });
      if (response.status !== 200) continue;
      status200Count++;

      const json = (await response.json()) as Record<string, string>;
      const expected = deriveKeysFromHex(row.uid, boltpoc3Hex, 1);

      const matches =
        json.K0?.toLowerCase() === expected.k0.toLowerCase() &&
        json.K1?.toLowerCase() === expected.k1.toLowerCase() &&
        json.K2?.toLowerCase() === expected.k2.toLowerCase() &&
        json.K3?.toLowerCase() === expected.k3.toLowerCase() &&
        json.K4?.toLowerCase() === expected.k4.toLowerCase() &&
        json.k0?.toLowerCase() === expected.k0.toLowerCase() &&
        json.k1?.toLowerCase() === expected.k1.toLowerCase() &&
        json.k2?.toLowerCase() === expected.k2.toLowerCase() &&
        json.k3?.toLowerCase() === expected.k3.toLowerCase() &&
        json.k4?.toLowerCase() === expected.k4.toLowerCase();

      if (matches) matchedDerivationCount++;

      const distinctKeys = new Set([json.K0, json.K1, json.K2, json.K3, json.K4].map((k) => k?.toLowerCase()));
      if (distinctKeys.size === 5) allFiveDistinctCount++;
    }

    expect(total).toBeGreaterThan(0);
    expect(status200Count).toBe(total);
    expect(matchedDerivationCount).toBe(total);
    expect(allFiveDistinctCount).toBe(total);
  });

  test("old fabricated answer (K3=K1 or K4=K2) is never returned on POST /api/keys, format=boltcard, or GET listing (counts only)", async () => {
    let postK3EqK1 = 0;
    let postK4EqK2 = 0;
    let boltcardK3EqK1 = 0;
    let boltcardK4EqK2 = 0;
    let listingMatchedCount = 0;
    let listingK3EqK1 = 0;
    let listingK4EqK2 = 0;

    for (const row of PERCARD_KEYS) {
      const expected = deriveKeysFromHex(row.uid, boltpoc3Hex, 1);

      const postRes = await requestKeys("/api/keys", "POST", { uid: row.uid });
      expect(postRes.status).toBe(200);
      const postJson = (await postRes.json()) as Record<string, string>;
      if (postJson.K3?.toLowerCase() === postJson.K1?.toLowerCase()) postK3EqK1++;
      if (postJson.K4?.toLowerCase() === postJson.K2?.toLowerCase()) postK4EqK2++;

      const fmtRes = await requestKeys(`/api/keys?uid=${row.uid}&format=boltcard`);
      expect(fmtRes.status).toBe(200);
      const fmtJson = (await fmtRes.json()) as Record<string, string>;
      if (fmtJson.K3?.toLowerCase() === fmtJson.K1?.toLowerCase()) boltcardK3EqK1++;
      if (fmtJson.K4?.toLowerCase() === fmtJson.K2?.toLowerCase()) boltcardK4EqK2++;

      const listRes = await requestKeys(`/api/keys?uid=${row.uid}`);
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { keysets: Array<Record<string, unknown>> };
      const percardEntry = listJson.keysets.find((ks) => ks.source === "percard");
      if (percardEntry) {
        const k1 = typeof percardEntry.k1 === "string" ? percardEntry.k1.toLowerCase() : "";
        const k2 = typeof percardEntry.k2 === "string" ? percardEntry.k2.toLowerCase() : "";
        const k3 = typeof percardEntry.k3 === "string" ? percardEntry.k3.toLowerCase() : "";
        const k4 = typeof percardEntry.k4 === "string" ? percardEntry.k4.toLowerCase() : "";
        if (k3 === k1) listingK3EqK1++;
        if (k4 === k2) listingK4EqK2++;
        if (k3 === expected.k3.toLowerCase() && k4 === expected.k4.toLowerCase()) {
          listingMatchedCount++;
        }
      }
    }

    expect(postK3EqK1).toBe(0);
    expect(postK4EqK2).toBe(0);
    expect(boltcardK3EqK1).toBe(0);
    expect(boltcardK4EqK2).toBe(0);
    expect(listingK3EqK1).toBe(0);
    expect(listingK4EqK2).toBe(0);
    expect(listingMatchedCount).toBe(total);
  });

  test("incomplete per-card entry that matches no issuer candidate is refused instead of fabricating K3=K1 / K4=K2", () => {
    const syntheticUid = "04b30000000001";
    const syntheticRecord = {
      k0: "11".repeat(16),
      k1: "22".repeat(16),
      k2: "33".repeat(16),
      card_name: "synthetic-orphan",
    };
    const resolved = resolvePerCardKeyset(syntheticUid, syntheticRecord, [
      { hex: "00".repeat(15) + "01", label: "dev-01" },
    ]);
    expect(resolved).toBeNull();
  });
});
