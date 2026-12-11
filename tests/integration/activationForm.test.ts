import { describe, it, expect, beforeAll } from "vitest";
import {
  apiFetch,
  makeUid,
  deriveKeys,
  virtualTap,
  operatorLogin,
  provisionCard,
  topUp,
  cardTap,
  cardInfo,
} from "./helpers.js";

const PULL_PAYMENT_ID = "fUDXsnySxvb5LYZ1bSLiWzLjVuT";

interface ExportedConfig {
  K2: string | null;
  payment_method: string | null;
  config_json: string | null;
  pull_payment_id: string | null;
}

interface Export {
  card_state: { balance: number; state: string; active_version: number | null; latest_issued_version: number };
  card_config: ExportedConfig | unknown[];
  taps: { counter: number; status: string }[];
}

/** The operator activation form: `POST /experimental/activate/form {uid}` with session and CSRF. */
function submitForm(uid: string): Promise<Response> {
  return apiFetch("/experimental/activate/form", {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({ uid }),
  });
}

async function exportState(uid: string): Promise<Export> {
  const res = await apiFetch(`/operator/cards/${uid}/export`);
  expect(res.status).toBe(200);
  return (await res.json()) as Export;
}

async function storedConfig(uid: string): Promise<ExportedConfig> {
  const { card_config } = await exportState(uid);
  expect(Array.isArray(card_config), "the card has a stored config").toBe(false);
  return card_config as ExportedConfig;
}

function callback(pHex: string, cHex: string, amount: number): Promise<Response> {
  return apiFetch(`/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&amount=${amount}`);
}

describe("operator activation form: what it may and may not write (C2R-4)", () => {
  beforeAll(async () => {
    await operatorLogin();
  });

  async function batchAction(uid: string, action: "terminate" | "reprovision") {
    const res = await apiFetch("/operator/cards/batch", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ uids: [uid], action }),
    });
    expect(res.status).toBe(200);
  }

  /** Funded, terminated, re-provisioned and activated with its version-2 keys. */
  async function rekeyedCard() {
    const uid = makeUid();
    const v1 = deriveKeys(uid, 1);
    const v2 = deriveKeys(uid, 2);
    await provisionCard(uid);
    expect((await topUp(uid, 1000, v1.k1, v1.k2, 1)).status).toBe(200);
    await batchAction(uid, "terminate");
    await batchAction(uid, "reprovision");
    expect((await cardTap(uid, v2.k1, v2.k2, 1)).status).toBe(200);
    return { uid, v1, v2 };
  }

  it("does not give a re-keyed card its version-1 keys back", async () => {
    const { uid, v1, v2 } = await rekeyedCard();
    const recorded = virtualTap(uid, 5, v1.k1, v1.k2);

    // The old keys are locked out: that is what re-provisioning is for.
    expect((await callback(recorded.pHex, recorded.cHex, 100)).status).toBe(403);
    const before = await storedConfig(uid);
    expect(before.K2).toBe(v2.k2);

    const form = await submitForm(uid);

    const replayAfterForm = (await callback(recorded.pHex, recorded.cHex, 100)).status;
    const after = await storedConfig(uid);
    const { card_state } = await exportState(uid);
    expect(
      {
        form: form.status,
        callbackAfterForm: replayAfterForm,
        k2: after.K2 === v2.k2 ? "version 2" : "version 1",
        paymentMethod: after.payment_method,
        state: card_state.state,
        activeVersion: card_state.active_version,
        latestIssuedVersion: card_state.latest_issued_version,
        balance: card_state.balance,
      },
      "C2R-4 — one submission of the form must not undo a key rotation",
    ).toEqual({
      form: 409,
      callbackAfterForm: 403,
      k2: "version 2",
      paymentMethod: "fakewallet",
      state: "active",
      activeVersion: 2,
      latestIssuedVersion: 2,
      balance: 1000,
    });
  });

  it("does not re-route a card that is not a fake-wallet card", async () => {
    const uid = makeUid();
    const keys = deriveKeys(uid, 1);
    const program = await apiFetch(
      `/api/v1/pull-payments/${PULL_PAYMENT_ID}/boltcards?onExisting=UpdateVersion&card_type=pos` +
        `&lightning_address=merchant%40example.com&min_sendable=1000&max_sendable=1000`,
      { method: "POST", contentType: "application/json", body: JSON.stringify({ UID: uid }) },
    );
    expect(program.status).toBe(200);
    const before = await storedConfig(uid);
    expect(before.payment_method).toBe("lnurlpay");

    const form = await submitForm(uid);

    const after = await storedConfig(uid);
    expect(
      {
        form: form.status,
        paymentMethod: after.payment_method,
        keysKept: after.K2 === before.K2,
        posConfigKept: after.config_json === before.config_json,
        pullPaymentIdKept: after.pull_payment_id === before.pull_payment_id,
      },
      "C2R-4 — the form must not turn a POS, Cashu or CLN REST card into a fake-wallet card",
    ).toEqual({ form: 409, paymentMethod: "lnurlpay", keysKept: true, posConfigKept: true, pullPaymentIdKept: true });
  });

  it("still registers a version-1 fake-wallet card and keeps the rest of its config", async () => {
    const uid = makeUid();
    const keys = deriveKeys(uid, 1);
    await provisionCard(uid);
    expect((await topUp(uid, 1000, keys.k1, keys.k2, 1)).status).toBe(200);
    const settled = virtualTap(uid, 2, keys.k1, keys.k2);
    expect((await callback(settled.pHex, settled.cHex, 100)).status).toBe(200);

    const first = await submitForm(uid);
    const second = await submitForm(uid);

    const config = await storedConfig(uid);
    const exp = await exportState(uid);
    expect(
      {
        first: first.status,
        second: second.status,
        K2: config.K2 === keys.k2 ? "version 1" : "other",
        paymentMethod: config.payment_method,
        pullPaymentIdKept: config.pull_payment_id === PULL_PAYMENT_ID,
        claimKept: exp.taps.some((t) => t.counter === 2),
        replay: (await callback(settled.pHex, settled.cHex, 100)).status,
        balance: exp.card_state.balance,
      },
      "the form stays a registration of the version-1 fake-wallet config, and changes nothing else",
    ).toEqual({
      first: 201,
      second: 201,
      K2: "version 1",
      paymentMethod: "fakewallet",
      pullPaymentIdKept: true,
      claimKept: true,
      replay: 409,
      balance: 900,
    });
  });

  it("registers a card that has no config yet", async () => {
    const uid = makeUid();
    const keys = deriveKeys(uid, 1);

    const form = await submitForm(uid);

    expect(form.status).toBe(201);
    const config = await storedConfig(uid);
    expect(config.K2).toBe(keys.k2);
    expect(config.payment_method).toBe("fakewallet");
    // The card can be funded and spent with exactly the keys the form registered.
    expect((await topUp(uid, 500, keys.k1, keys.k2, 1)).status).toBe(200);
    const info = await cardInfo(uid, keys.k1, keys.k2, 2);
    expect(((await info.json()) as { balance: number }).balance).toBe(500);
  });
});
