import { handleRequest } from "../index.js";
import { identifyLegacyCard } from "../handlers/identifyCardHandler.js";
import { deriveKeysFromHex } from "../keygenerator.js";
import { ISSUER_KEYS_BY_DOMAIN, PERCARD_KEYS } from "../utils/generatedKeyData.js";
import { fingerprintHex } from "../utils/keyLookup.js";
import { buildCardTestEnv, virtualTap } from "./testHelpers.js";
import { makeReplayNamespace } from "./replayNamespace.js";
import type { Env } from "../types/core.js";

function findBundledIssuerByLabel(label: string): string {
  for (const entries of Object.values(ISSUER_KEYS_BY_DOMAIN)) {
    for (const entry of entries) {
      if (entry.label === label) return entry.hex;
    }
  }
  throw new Error(`Bundled issuer label not found: ${label}`);
}

const DEV_ISSUER_KEY = "00".repeat(15) + "01";
const DEV_K1 = deriveKeysFromHex("04b30000000000", DEV_ISSUER_KEY, 1).k1;

function makeDeploymentEnv(): Env {
  return buildCardTestEnv({
    operatorAuth: true,
    extraEnv: {
      ISSUER_KEY: DEV_ISSUER_KEY,
      BOLT_CARD_K1: DEV_K1,
      CARD_REPLAY: makeReplayNamespace(),
    },
  });
}

async function postIdentifyCard(p: string, c: string, env: Env): Promise<Response> {
  return handleRequest(
    new Request("https://test.local/api/identify-card", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: "op_session=test" },
      body: JSON.stringify({ p, c }),
    }),
    env,
  );
}

describe("POST /api/identify-card — legacy/old-family cards (C7 defect 2)", () => {
  const boltpoc3Hex = findBundledIssuerByLabel("boltpoc-3");
  const boltpoc2Hex = findBundledIssuerByLabel("boltpoc-2");
  const boltpoc3Fingerprint = fingerprintHex(boltpoc3Hex);
  const boltpoc2Fingerprint = fingerprintHex(boltpoc2Hex);

  test("identifies all 104 per-card old-family cards without ENABLE_PERCARD_FALLBACK and without leaking raw keys (counts only)", async () => {
    const env = makeDeploymentEnv();
    const total = PERCARD_KEYS.length;
    let status200Count = 0;
    let uidMatchedCount = 0;
    let cmacMatchedCount = 0;
    let metadataMatchedCount = 0;
    let leakedKeyCount = 0;

    for (const row of PERCARD_KEYS) {
      const { pHex, cHex } = virtualTap(row.uid, 7, row.k1, row.k2);
      const res = await postIdentifyCard(pHex, cHex, env);
      if (res.status !== 200) continue;
      status200Count++;

      const rawText = await res.text();
      const lowerBody = rawText.toLowerCase();
      if (
        lowerBody.includes(boltpoc3Hex.toLowerCase()) ||
        (row.k0 && lowerBody.includes(row.k0.toLowerCase())) ||
        lowerBody.includes(row.k1.toLowerCase()) ||
        lowerBody.includes(row.k2.toLowerCase())
      ) {
        leakedKeyCount++;
      }

      const json = JSON.parse(rawText) as Record<string, unknown>;
      if (json.uid === row.uid && json.counter === 7) uidMatchedCount++;

      const matched = json.matched as Record<string, unknown> | null;
      if (matched && matched.cmac_validated === true && matched.source === "legacy_percard" && matched.version === 1) {
        cmacMatchedCount++;
      }

      if (
        json.legacy_family === true &&
        json.is_percard === true &&
        json.issuer_label === "boltpoc-3" &&
        json.issuer_fingerprint === boltpoc3Fingerprint
      ) {
        metadataMatchedCount++;
      }
    }

    expect(total).toBeGreaterThan(0);
    expect(status200Count).toBe(total);
    expect(uidMatchedCount).toBe(total);
    expect(cmacMatchedCount).toBe(total);
    expect(metadataMatchedCount).toBe(total);
    expect(leakedKeyCount).toBe(0);
  });

  test("identifies a non-percard old-family issuer card (boltpoc-2) with synthetic UID", async () => {
    const env = makeDeploymentEnv();
    const syntheticUid = "04b30000000002";
    const derived = deriveKeysFromHex(syntheticUid, boltpoc2Hex, 1);
    const { pHex, cHex } = virtualTap(syntheticUid, 3, derived.k1, derived.k2);

    const res = await postIdentifyCard(pHex, cHex, env);
    expect(res.status).toBe(200);

    const rawText = await res.text();
    const lowerBody = rawText.toLowerCase();
    expect(lowerBody.includes(boltpoc2Hex.toLowerCase())).toBe(false);
    expect(lowerBody.includes(derived.k0.toLowerCase())).toBe(false);
    expect(lowerBody.includes(derived.k1.toLowerCase())).toBe(false);
    expect(lowerBody.includes(derived.k2.toLowerCase())).toBe(false);

    const json = JSON.parse(rawText) as Record<string, unknown>;
    expect(json.uid).toBe(syntheticUid);
    expect(json.counter).toBe(3);
    expect(json.legacy_family).toBe(true);
    expect(json.is_percard).toBe(false);
    expect(json.issuer_label).toBe("boltpoc-2");
    expect(json.issuer_fingerprint).toBe(boltpoc2Fingerprint);
    expect(json.matched).toMatchObject({
      source: "legacy_issuer",
      version: 1,
      cmac_validated: true,
      issuer_label: "boltpoc-2",
      issuerKeyFingerprint: boltpoc2Fingerprint,
      is_percard: false,
      legacy_family: true,
    });
  });

  test("reports legacy_family with matched=null when old-family p decrypts but CMAC is invalid", async () => {
    const env = makeDeploymentEnv();
    const syntheticUid = "04b30000000003";
    const derived = deriveKeysFromHex(syntheticUid, boltpoc3Hex, 1);
    const { pHex } = virtualTap(syntheticUid, 5, derived.k1, derived.k2);

    const res = await postIdentifyCard(pHex, "00".repeat(8), env);
    expect(res.status).toBe(200);

    const json = (await res.json()) as Record<string, unknown>;
    expect(json.uid).toBe(syntheticUid);
    expect(json.counter).toBe(5);
    expect(json.legacy_family).toBe(true);
    expect(json.issuer_label).toBe("boltpoc-3");
    expect(json.issuer_fingerprint).toBe(boltpoc3Fingerprint);
    expect(json.matched).toBeNull();
    expect(Array.isArray(json.all_attempts)).toBe(true);
    expect((json.all_attempts as Array<Record<string, unknown>>).length).toBeGreaterThan(0);
    expect((json.all_attempts as Array<Record<string, unknown>>)[0]?.cmac_validated).toBe(false);
  });

  test("still returns 400 when p cannot be decrypted by deployment or any bundled issuer key", async () => {
    const env = makeDeploymentEnv();
    const res = await postIdentifyCard("ff".repeat(16), "ff".repeat(8), env);
    expect(res.status).toBe(400);
    const json = (await res.json()) as Record<string, unknown>;
    expect(String(json.reason)).toMatch(/unable to decode/i);
  });

  test("per-card K1 loop refuses an invalid all-zero CMAC when no issuer candidate matches (M1)", async () => {
    const env = makeDeploymentEnv();
    const row = PERCARD_KEYS[0]!;
    const { pHex } = virtualTap(row.uid, 7, row.k1, row.k2);

    const outcome = await identifyLegacyCard(pHex, "00".repeat(8), env, []);

    expect(outcome.kind).toBe("none");
    const result = outcome.kind === "none" ? outcome.result : null;
    expect(result).not.toBeNull();
    expect(result?.uidHex).toBe(row.uid);
    expect(result?.counterValue).toBe(7);
    expect(result?.isPercard).toBe(true);
    expect(result?.cmacValid).toBe(false);
    expect(result?.version).toBeNull();
    expect(result?.issuerFingerprint).toBe(fingerprintHex(row.k1));
  });

  test("per-card K1 loop accepts a valid CMAC when no issuer candidate matches (M1)", async () => {
    const env = makeDeploymentEnv();
    const row = PERCARD_KEYS[0]!;
    const { pHex, cHex } = virtualTap(row.uid, 7, row.k1, row.k2);

    const outcome = await identifyLegacyCard(pHex, cHex, env, []);

    expect(outcome.kind).toBe("match");
    const result = outcome.kind === "match" ? outcome.result : null;
    expect(result).not.toBeNull();
    expect(result?.uidHex).toBe(row.uid);
    expect(result?.counterValue).toBe(7);
    expect(result?.isPercard).toBe(true);
    expect(result?.cmacValid).toBe(true);
    expect(result?.version).toBe(1);
    expect(result?.issuerFingerprint).toBe(fingerprintHex(row.k1));
  });
});
