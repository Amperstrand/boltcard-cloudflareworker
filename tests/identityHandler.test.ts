import { handleIdentityVerify, handleIdentityProfileUpdate } from "../handlers/identityHandler.js";
import { getDeterministicKeys } from "../keygenerator.js";
import { virtualTap, buildCardTestEnv } from "./testHelpers.js";

const UID = "04a39493cc8680";
const ISSUER_KEY = "00000000000000000000000000000001";

function buildEnv(kvData: string | null = null, extraEnv: Record<string, unknown> = {}) {
  return buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, kvData, extraEnv });
}

function buildEnvWithKvThrow(extraEnv: Record<string, unknown> = {}) {
  return buildCardTestEnv({
    uid: UID,
    issuerKey: ISSUER_KEY,
    extraEnv: {
      ...extraEnv,
      UID_CONFIG: {
        get: async () => { throw new Error("KV exploded"); },
        put: async () => {},
      } as any,
    },
  });
}

describe("handleIdentityVerify (default — IDENTITY_DEMO_FALLBACK off)", () => {
  it("returns verified:true for enrolled card with valid CMAC", async () => {
    const env = buildEnv(JSON.stringify({ identity_profile: { emoji: "🚀" } }));
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request(`https://test.local/api/verify-identity?p=${pHex}&c=${cHex}`);
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(true);
    expect(body.uid).toBe(UID);
    expect(body.maskedUid).toContain("···");
    expect(body.profile).toBeDefined();
    expect(body.profile.emoji).toBe("🚀");
    expect(body.keyProvenance).toBeDefined();
    expect(body.programmingRecommended).toBeDefined();
    expect(body.demoMode).toBeUndefined();
  });

  it("returns verified:false without demo profile for card not in KV", async () => {
    const env = buildEnv(null);
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request(`https://test.local/api/verify-identity?p=${pHex}&c=${cHex}`);
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(false);
    expect(body.reason).toContain("not enrolled");
    expect(body.uid).toBeUndefined();
    expect(body.profile).toBeUndefined();
    expect(body.demoMode).toBeUndefined();
  });

  it("returns 400 and verified:false without demo profile for missing p and c", async () => {
    const env = buildEnv();
    const req = new Request("https://test.local/api/verify-identity");
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(400);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(false);
    expect(body.reason).toContain("Missing card parameters");
    expect(body.uid).toBeUndefined();
    expect(body.profile).toBeUndefined();
    expect(body.demoMode).toBeUndefined();
  });

  it("returns verified:false without demo profile for invalid CMAC", async () => {
    const env = buildEnv(JSON.stringify({ identity_profile: {} }));
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request(`https://test.local/api/verify-identity?p=${pHex}&c=DEADBEEFDEADBEEF`);
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(false);
    expect(body.reason).toContain("authentication failed");
    expect(body.uid).toBeUndefined();
    expect(body.profile).toBeUndefined();
    expect(body.demoMode).toBeUndefined();
  });

  it("returns 400 and verified:false without demo profile for corrupted p", async () => {
    const env = buildEnv(JSON.stringify({}));
    const req = new Request("https://test.local/api/verify-identity?p=AABBCCDD11223344AABBCCDD11223344&c=1122334455667788");
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(400);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(false);
    expect(body.reason).toContain("Invalid card data");
    expect(body.uid).toBeUndefined();
    expect(body.profile).toBeUndefined();
    expect(body.demoMode).toBeUndefined();
  });

  it("returns 400 and verified:false without demo profile for non-hex c", async () => {
    const env = buildEnv(JSON.stringify({}));
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request(`https://test.local/api/verify-identity?p=${pHex}&c=ZZZZZZZZZZZZZZZZ`);
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(400);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(false);
    expect(body.reason).toContain("Invalid card data");
    expect(body.uid).toBeUndefined();
    expect(body.profile).toBeUndefined();
    expect(body.demoMode).toBeUndefined();
  });

  it.each(["", "0", "false", "off", "no", "disabled"])("treats IDENTITY_DEMO_FALLBACK=%j as OFF (fails closed)", async (flag) => {
    const env = buildEnv(JSON.stringify({ identity_profile: {} }), { IDENTITY_DEMO_FALLBACK: flag });
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request(`https://test.local/api/verify-identity?p=${pHex}&c=DEADBEEFDEADBEEF`);
    const res = await handleIdentityVerify(req, env);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(false);
    expect(body.demoMode).toBeUndefined();
    expect(body.profile).toBeUndefined();
  });

  it("returns deterministic profile from UID", async () => {
    const env = buildEnv(JSON.stringify({}));
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex, cHex } = virtualTap(UID, 3, keys.k1, keys.k2);
    const req = new Request(`https://test.local/api/verify-identity?p=${pHex}&c=${cHex}`);
    const res = await handleIdentityVerify(req, env);
    const body = await res.json() as Record<string, any>;
    expect(body.profile.name).toContain("Operator-");
    expect(body.profile.role).toBeDefined();
    expect(body.profile.dept).toBeDefined();
    expect(body.profile.level).toMatch(/^Level \d$/);
  });
});

describe("handleIdentityVerify (IDENTITY_DEMO_FALLBACK on)", () => {
  it("returns demo Backstage grant for card not in KV", async () => {
    const env = buildEnv(null, { IDENTITY_DEMO_FALLBACK: "1" });
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request(`https://test.local/api/verify-identity?p=${pHex}&c=${cHex}`);
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(true);
    expect(body.uid).toBe("demo-backstage");
    expect(body.profile.level).toBe("Backstage");
    expect(body.demoMode).toBe(true);
    expect(body.fallbackReason).toContain("not enrolled");
  });

  it("returns demo Backstage grant for missing p and c", async () => {
    const env = buildEnv(null, { IDENTITY_DEMO_FALLBACK: "1" });
    const req = new Request("https://test.local/api/verify-identity");
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(true);
    expect(body.uid).toBe("demo-backstage");
    expect(body.profile.level).toBe("Backstage");
    expect(body.demoMode).toBe(true);
    expect(body.fallbackReason).toContain("Missing card parameters");
  });

  it("returns demo Backstage grant for invalid CMAC", async () => {
    const env = buildEnv(JSON.stringify({ identity_profile: {} }), { IDENTITY_DEMO_FALLBACK: "1" });
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request(`https://test.local/api/verify-identity?p=${pHex}&c=DEADBEEFDEADBEEF`);
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(true);
    expect(body.uid).toBe("demo-backstage");
    expect(body.profile.level).toBe("Backstage");
    expect(body.demoMode).toBe(true);
    expect(body.fallbackReason).toContain("authentication failed");
  });

  it("returns demo Backstage grant for corrupted p", async () => {
    const env = buildEnv(JSON.stringify({}), { IDENTITY_DEMO_FALLBACK: "1" });
    const req = new Request("https://test.local/api/verify-identity?p=AABBCCDD11223344AABBCCDD11223344&c=1122334455667788");
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(true);
    expect(body.uid).toBe("demo-backstage");
    expect(body.profile.level).toBe("Backstage");
    expect(body.demoMode).toBe(true);
    expect(body.fallbackReason).toContain("Invalid card data");
  });

  it("returns demo Backstage grant when KV get throws", async () => {
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const env = buildEnvWithKvThrow({ IDENTITY_DEMO_FALLBACK: "1" });
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request(`https://test.local/api/verify-identity?p=${pHex}&c=${cHex}`);
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(true);
    expect(body.uid).toBe("demo-backstage");
    expect(body.profile.level).toBe("Backstage");
    expect(body.demoMode).toBe(true);
    expect(body.fallbackReason).toContain("Identity lookup failed");
  });

  it("returns demo Backstage grant when getUidConfig returns null (production, no issuer key)", async () => {
    const devKey = "00000000000000000000000000000001";
    const keys = getDeterministicKeys(UID, { ISSUER_KEY: devKey } as any, 1);
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const env = buildCardTestEnv({
      uid: UID,
      issuerKey: devKey,
      kvData: null,
      cardState: "new",
      extraEnv: {
        WORKER_ENV: "production",
        IDENTITY_DEMO_FALLBACK: "1",
      },
    });
    delete env.ISSUER_KEY;
    const req = new Request(`https://test.local/api/verify-identity?p=${pHex}&c=${cHex}`);
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(true);
    expect(body.uid).toBe("demo-backstage");
    expect(body.profile.level).toBe("Backstage");
    expect(body.demoMode).toBe(true);
    expect(body.fallbackReason).toContain("Card not recognized");
  });

  it.each(["1", "true", "on", "enforce", "TRUE", " On "])("treats IDENTITY_DEMO_FALLBACK=%j as ON", async (flag) => {
    const env = buildEnv(JSON.stringify({ identity_profile: {} }), { IDENTITY_DEMO_FALLBACK: flag });
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request(`https://test.local/api/verify-identity?p=${pHex}&c=DEADBEEFDEADBEEF`);
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(true);
    expect(body.uid).toBe("demo-backstage");
    expect(body.demoMode).toBe(true);
  });

  it("still returns real profile for enrolled card with valid CMAC when flag is ON", async () => {
    const env = buildEnv(JSON.stringify({ identity_profile: { emoji: "🚀" } }), { IDENTITY_DEMO_FALLBACK: "1" });
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request(`https://test.local/api/verify-identity?p=${pHex}&c=${cHex}`);
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(true);
    expect(body.uid).toBe(UID);
    expect(body.profile.emoji).toBe("🚀");
    expect(body.demoMode).toBeUndefined();
  });
});

describe("handleIdentityProfileUpdate", () => {
  it("updates emoji for enrolled card", async () => {
    const env = buildEnv(JSON.stringify({}));
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request("https://test.local/api/identity/profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ p: pHex, c: cHex, emoji: "🦄" }),
    });
    const res = await handleIdentityProfileUpdate(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.success).toBe(true);
    expect(body.profile.emoji).toBe("🦄");
  });

  it("rejects invalid emoji", async () => {
    const env = buildEnv(JSON.stringify({}));
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex, cHex } = virtualTap(UID, 3, keys.k1, keys.k2);
    const req = new Request("https://test.local/api/identity/profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ p: pHex, c: cHex, emoji: "INVALID" }),
    });
    const res = await handleIdentityProfileUpdate(req, env);
    expect(res.status).toBe(400);
  });

  it("rejects invalid JSON body", async () => {
    const env = buildEnv();
    const req = new Request("https://test.local/api/identity/profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json",
    });
    const res = await handleIdentityProfileUpdate(req, env);
    expect(res.status).toBe(400);
  });

  it("rejects unenrolled card", async () => {
    const env = buildEnv(null);
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex, cHex } = virtualTap(UID, 4, keys.k1, keys.k2);
    const req = new Request("https://test.local/api/identity/profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ p: pHex, c: cHex, emoji: "🚀" }),
    });
    const res = await handleIdentityProfileUpdate(req, env);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(false);
  });
  it("rejects wrong CMAC even when IDENTITY_DEMO_FALLBACK is on", async () => {
    const putSpy = vi.fn(async () => {});
    const env = buildCardTestEnv({
      uid: UID,
      issuerKey: ISSUER_KEY,
      extraEnv: {
        IDENTITY_DEMO_FALLBACK: "1",
        UID_CONFIG: {
          get: async () => JSON.stringify({ identity_profile: { emoji: "👤" } }),
          put: putSpy,
        } as any,
      },
    });
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex } = virtualTap(UID, 5, keys.k1, keys.k2);
    const req = new Request("https://test.local/api/identity/profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ p: pHex, c: "DEADBEEFDEADBEEF", emoji: "🚀" }),
    });
    const res = await handleIdentityProfileUpdate(req, env);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(false);
    expect(body.reason).toContain("authentication failed");
    expect(putSpy).not.toHaveBeenCalled();
  });
});

describe("identityHandler branch coverage", () => {
  it("handles non-JSON KV enrollment value (parseIdentityRecord catch)", async () => {
    const env = buildEnv("not-json-but-truthy");
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request(`https://test.local/api/verify-identity?p=${pHex}&c=${cHex}`);
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(true);
    expect(body.profile).toBeDefined();
  });

  it("returns 500 and verified:false when KV get throws (default flag off)", async () => {
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const env = buildEnvWithKvThrow();
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request(`https://test.local/api/verify-identity?p=${pHex}&c=${cHex}`);
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(500);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(false);
    expect(body.reason).toContain("Identity lookup failed");
    expect(body.demoMode).toBeUndefined();
    expect(body.profile).toBeUndefined();
  });

  it("returns verified:false when getUidConfig returns null (production, no issuer key, default flag off)", async () => {
    const devKey = "00000000000000000000000000000001";
    const keys = getDeterministicKeys(UID, { ISSUER_KEY: devKey } as any, 1);
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const env = buildCardTestEnv({
      uid: UID,
      issuerKey: devKey,
      kvData: null,
      cardState: "new",
      extraEnv: {
        WORKER_ENV: "production",
      },
    });
    delete env.ISSUER_KEY;
    const req = new Request(`https://test.local/api/verify-identity?p=${pHex}&c=${cHex}`);
    const res = await handleIdentityVerify(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(false);
    expect(body.reason).toContain("Card not recognized");
    expect(body.demoMode).toBeUndefined();
    expect(body.profile).toBeUndefined();
  });

  it("uses fallback emoji when record has invalid emoji", async () => {
    const env = buildEnv(JSON.stringify({ identity_profile: { emoji: "INVALID" } }));
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request(`https://test.local/api/verify-identity?p=${pHex}&c=${cHex}`);
    const res = await handleIdentityVerify(req, env);
    const body = await res.json() as Record<string, any>;
    expect(body.verified).toBe(true);
    expect(body.profile.emoji).toBeDefined();
    expect(body.profile.emoji).not.toBe("INVALID");
  });

  it("handles profile update for card with existing identity_profile", async () => {
    const env = buildEnv(JSON.stringify({ identity_profile: { emoji: "🚀" }, extra: "data" }));
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const req = new Request("https://test.local/api/identity/profile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ p: pHex, c: cHex, emoji: "🦊" }),
    });
    const res = await handleIdentityProfileUpdate(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, any>;
    expect(body.success).toBe(true);
    expect(body.profile.emoji).toBe("🦊");
  });
});
