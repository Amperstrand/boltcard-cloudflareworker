import { fetchBoltCardKeys } from "../handlers/fetchBoltCardKeys.js";
import { getDeterministicKeys } from "../keygenerator.js";
import { virtualTap, buildCardTestEnv } from "./testHelpers.js";
import type { CardConfig } from "../types/core.js";

const UID = "04a39493cc8680";
const ISSUER_KEY = "00000000000000000000000000000001";

function buildEnv(cardState: string = "new", config: CardConfig | null = null) {
  return buildCardTestEnv({ uid: UID, issuerKey: ISSUER_KEY, cardState, cardConfig: config });
}

function postRequest(url: string, body: Record<string, unknown>) {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("fetchBoltCardKeys", () => {
  it("rejects non-POST/GET methods", async () => {
    const env = buildEnv();
    const req = new Request("https://test.local/api/v1/pull-payments/test/boltcards", {
      method: "DELETE",
    });
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(405);
  });

  it("rejects invalid JSON body", async () => {
    const env = buildEnv();
    const req = new Request("https://test.local/api/v1/pull-payments/test/boltcards", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not json",
    });
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(400);
  });

  it("rejects missing UID and LNURLW", async () => {
    const env = buildEnv();
    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards",
      {}
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.reason).toContain("UID");
  });

  it("rejects invalid UID format", async () => {
    const env = buildEnv();
    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards?onExisting=UpdateVersion",
      { UID: "ZZZZZZ" }
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.reason).toContain("UID");
  });

  it("programs a new card with fakewallet defaults", async () => {
    const env = buildEnv("new");
    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards?onExisting=UpdateVersion",
      { UID }
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.PROTOCOL_NAME).toBe("NEW_BOLT_CARD_RESPONSE");
    expect(body.K0).toMatch(/^[0-9a-fA-F]{32}$/);
    expect(body.K1).toMatch(/^[0-9a-fA-F]{32}$/);
    expect(body.K2).toMatch(/^[0-9a-fA-F]{32}$/);
    expect(body.K3).toMatch(/^[0-9a-fA-F]{32}$/);
    expect(body.K4).toMatch(/^[0-9a-fA-F]{32}$/);
    expect(body.LNURLW).toContain("lnurlw://");
  });

  it("rejects programming an active card with 409", async () => {
    const env = buildEnv("active");
    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards?onExisting=UpdateVersion",
      { UID }
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(409);
    const body = await res.json() as any;
    expect(body.reason).toContain("active");
  });

  it("re-delivers keys for keys_delivered card (idempotent)", async () => {
    const env = buildEnv("keys_delivered");
    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards?onExisting=UpdateVersion",
      { UID }
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.PROTOCOL_NAME).toBe("NEW_BOLT_CARD_RESPONSE");
  });

  it("programs a POS card with lnurlpay", async () => {
    const env = buildEnv("new");
    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards?onExisting=UpdateVersion&card_type=pos&lightning_address=test@example.com",
      { UID }
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.LNURLW).toContain("lnurlp://");

    const storedConfig = (env.CARD_REPLAY as any).__cardConfigs.get(UID);
    expect(storedConfig.payment_method).toBe("lnurlpay");
  });

  it("rejects POS card without lightning_address", async () => {
    const env = buildEnv("new");
    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards?onExisting=UpdateVersion&card_type=pos",
      { UID }
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.reason).toContain("lightning_address");
  });

  it("programs a 2FA card", async () => {
    const env = buildEnv("new");
    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards?onExisting=UpdateVersion&card_type=2fa",
      { UID }
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.LNURLW).toContain("/2fa");

    const storedConfig = (env.CARD_REPLAY as any).__cardConfigs.get(UID);
    expect(storedConfig.payment_method).toBe("twofactor");
  });

  it("resets via LNURLW KeepVersion flow", async () => {
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const env = buildEnv("active", {
      K2: keys.k2,
      payment_method: "fakewallet",
    });
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const lnurlw = `lnurlw://boltcardpoc.psbt.me/lnurl?p=${pHex}&c=${cHex}`;

    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards?onExisting=KeepVersion",
      { LNURLW: lnurlw }
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.PROTOCOL_NAME).toBe("NEW_BOLT_CARD_RESPONSE");
  });

  it("rejects KeepVersion with UID but no LNURLW", async () => {
    const env = buildEnv();
    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards?onExisting=KeepVersion",
      { UID }
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.reason).toContain("LNURLW");
  });

  it("rejects UpdateVersion without UID", async () => {
    const env = buildEnv();
    const lnurlw = "lnurlw://example.com/?p=ABC&c=DEF";
    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards?onExisting=UpdateVersion",
      { LNURLW: lnurlw }
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.reason).toContain("UID");
  });

  it("resets via LNURLW without onExisting param", async () => {
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const env = buildEnv("active", {
      K2: keys.k2,
      payment_method: "fakewallet",
    });
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const lnurlw = `lnurlw://boltcardpoc.psbt.me/lnurl?p=${pHex}&c=${cHex}`;

    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards",
      { LNURLW: lnurlw }
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(200);
  });

  it("reset flow rejects keys_delivered card state", async () => {
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const env = buildEnv("active", {
      K2: keys.k2,
      payment_method: "fakewallet",
    });
    (env.CARD_REPLAY as any).__cardStates.get(UID).state = "keys_delivered";
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const lnurlw = `lnurlw://boltcardpoc.psbt.me/lnurl?p=${pHex}&c=${cHex}`;

    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards?onExisting=KeepVersion",
      { LNURLW: lnurlw }
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(409);
    const body = await res.json() as any;
    expect(body.reason).toContain("active, discovered or terminated");
  });

  it("reset flow rejects invalid CMAC", async () => {
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const env = buildEnv("active", {
      K2: keys.k2,
      payment_method: "fakewallet",
    });
    const { pHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const lnurlw = `lnurlw://boltcardpoc.psbt.me/lnurl?p=${pHex}&c=DEADBEEFDEADBEEF`;

    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards?onExisting=KeepVersion",
      { LNURLW: lnurlw }
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(403);
    const body = await res.json() as any;
    expect(body.reason).toContain("CMAC");
  });

  it("reset flow handles terminated card", async () => {
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const env = buildEnv("active", {
      K2: keys.k2,
      payment_method: "fakewallet",
    });
    (env.CARD_REPLAY as any).__cardStates.get(UID).state = "terminated";
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const lnurlw = `lnurlw://boltcardpoc.psbt.me/lnurl?p=${pHex}&c=${cHex}`;

    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards?onExisting=KeepVersion",
      { LNURLW: lnurlw }
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(200);
  });

  it("reset flow hands out the wipe keys for a card that a tap discovered", async () => {
    const keys = getDeterministicKeys(UID, { ISSUER_KEY } as any, 1);
    const env = buildEnv("active", {
      K2: keys.k2,
      payment_method: "fakewallet",
    });
    (env.CARD_REPLAY as any).__cardStates.get(UID).state = "discovered";
    const { pHex, cHex } = virtualTap(UID, 2, keys.k1, keys.k2);
    const lnurlw = `lnurlw://boltcardpoc.psbt.me/lnurl?p=${pHex}&c=${cHex}`;

    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards?onExisting=KeepVersion",
      { LNURLW: lnurlw }
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.PROTOCOL_NAME).toBe("NEW_BOLT_CARD_RESPONSE");
    // The card is left where it was: the flow hands out keys, it does not stop the card.
    expect((env.CARD_REPLAY as any).__cardStates.get(UID).state).toBe("discovered");
  });

  it("reset flow rejects LNURLW missing p param", async () => {
    const env = buildEnv();
    const lnurlw = "lnurlw://example.com/?c=ABCDEF";
    const req = postRequest(
      "https://test.local/api/v1/pull-payments/test/boltcards?onExisting=KeepVersion",
      { LNURLW: lnurlw }
    );
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.reason).toContain("p");
  });

  it("GET request is now supported (returns 400 for missing params)", async () => {
    const env = buildEnv();
    const req = new Request("https://test.local/api/v1/pull-payments/test/boltcards", { method: "GET" });
    const res = await fetchBoltCardKeys(req, env);
    expect(res.status).toBe(400);
  });
});
