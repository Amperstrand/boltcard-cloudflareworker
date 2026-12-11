import { describe, it, expect, beforeEach } from "vitest";
import {
  operatorLogin,
  provisionCard,
  topUp,
  posCharge,
  apiFetch,
  makeUid,
  virtualTap,
  resetAll,
  cardInfo,
} from "./helpers.js";

describe("F5 strict amount parsing across routes", () => {
  beforeEach(async () => {
    resetAll();
    await operatorLogin();
  });

  it("rejects non-integer, signed, exponent, trailing-text, and unsafe-integer amounts on topup and leaves balance untouched", async () => {
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    expect((await topUp(uid, 1000, k1, k2, 1)).status).toBe(200);

    const invalidAmounts: unknown[] = [
      "5.5",
      5.5,
      "1e3",
      "1E3",
      "+50",
      "-50",
      "50abc",
      "1_000",
      "1,000",
      "1.0",
      "0x10",
      "0",
      "00",
      "",
      "   ",
      "9007199254740992",
      "9007199254740993",
      Number.MAX_SAFE_INTEGER + 1,
    ];

    let ctr = 2;
    for (const amount of invalidAmounts) {
      const { pHex, cHex } = virtualTap(uid, ctr++, k1, k2);
      const res = await apiFetch("/operator/topup/apply", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ p: pHex, c: cHex, amount }),
      });
      expect(res.status, `topup amount=${JSON.stringify(amount)}`).toBe(400);
    }

    const bal = (await (await cardInfo(uid, k1, k2, ctr++)).json()) as { balance: number };
    expect(bal.balance).toBe(1000);

    const { pHex: pWs, cHex: cWs } = virtualTap(uid, ctr++, k1, k2);
    const resWs = await apiFetch("/operator/topup/apply", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ p: pWs, c: cWs, amount: " 50 " }),
    });
    expect(resWs.status).toBe(200);

    const { pHex: pLz, cHex: cLz } = virtualTap(uid, ctr++, k1, k2);
    const resLz = await apiFetch("/operator/topup/apply", {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify({ p: pLz, c: cLz, amount: "007" }),
    });
    expect(resLz.status).toBe(200);

    const balAfter = (await (await cardInfo(uid, k1, k2, ctr++)).json()) as { balance: number };
    expect(balAfter.balance).toBe(1057);
  });

  it("rejects non-integer amounts on POS charge, refund, void txnId, fake-invoice, and LNURL callback", async () => {
    const uid = makeUid();
    const { k1, k2 } = await provisionCard(uid);
    expect((await topUp(uid, 1000, k1, k2, 1)).status).toBe(200);

    let ctr = 2;
    for (const bad of ["5.5", "1e3", "+10", "50abc"]) {
      const { pHex, cHex } = virtualTap(uid, ctr++, k1, k2);
      const chargeRes = await apiFetch("/operator/pos/charge", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ p: pHex, c: cHex, amount: bad }),
      });
      expect(chargeRes.status, `charge bad=${bad}`).toBe(400);

      const refundRes = await apiFetch("/operator/refund/apply", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ p: pHex, c: cHex, amount: bad }),
      });
      expect(refundRes.status, `refund bad=${bad}`).toBe(400);

      const voidRes = await apiFetch("/operator/void/apply", {
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ p: pHex, c: cHex, transactionId: bad }),
      });
      expect(voidRes.status, `void bad=${bad}`).toBe(400);

      const invRes = await apiFetch(`/api/fake-invoice?amount=${encodeURIComponent(bad)}`);
      expect(invRes.status, `fake-invoice bad=${bad}`).toBe(400);
    }

    for (const bad of ["5.5", "1e3", "+50", "9007199254740993"]) {
      const { pHex, cHex } = virtualTap(uid, ctr++, k1, k2);
      const cbRes = await apiFetch(`/boltcards/api/v1/lnurl/cb/${pHex}?k1=${cHex}&amount=${encodeURIComponent(bad)}`);
      expect(cbRes.status, `lnurl cb bad=${bad}`).toBe(400);
    }

    const balBefore = (await (await cardInfo(uid, k1, k2, ctr++)).json()) as { balance: number };
    expect(balBefore.balance).toBe(1000);

    const chargeOk = await posCharge(uid, 25, k1, k2, ctr++);
    expect(chargeOk.status).toBe(200);

    const invWs = await apiFetch("/api/fake-invoice?amount=%20500%20");
    expect(invWs.status).toBe(200);

    const invLz = await apiFetch("/api/fake-invoice?amount=00500");
    expect(invLz.status).toBe(200);

    const { pHex: pCb, cHex: cCb } = virtualTap(uid, ctr++, k1, k2);
    const cbWs = await apiFetch(`/boltcards/api/v1/lnurl/cb/${pCb}?k1=${cCb}&amount=${encodeURIComponent(" 50 ")}`);
    expect(cbWs.status).toBe(200);

    const balFinal = (await (await cardInfo(uid, k1, k2, ctr++)).json()) as { balance: number };
    expect(balFinal.balance).toBe(925);
  });
});
