import { test, expect } from "@playwright/test";
import aesjs from "aes-js";

function hexToBytes(h: string): Uint8Array {
  return Uint8Array.from(h.match(/.{2}/g)!.map((b) => parseInt(b, 16)));
}

function bytesToHex(b: Uint8Array): string {
  return Array.from(b)
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

function cmac(key: Uint8Array, msg: Uint8Array): Uint8Array {
  const aes = new aesjs.ModeOfOperation.ecb(key);
  const L = aes.encrypt(new Uint8Array(16));
  const dbl = (b: Uint8Array): Uint8Array => {
    const out = new Uint8Array(16);
    let carry = 0;
    for (let i = 15; i >= 0; i--) {
      const v = b[i] ?? 0;
      out[i] = ((v << 1) | carry) & 0xff;
      carry = v & 0x80 ? 1 : 0;
    }
    if ((b[0] ?? 0) & 0x80) out[15] = (out[15] ?? 0) ^ 0x87;
    return out;
  };
  const K1 = dbl(L);
  const K2 = dbl(K1);
  const n = msg.length === 0 ? 1 : Math.ceil(msg.length / 16);
  const complete = msg.length > 0 && msg.length % 16 === 0;
  const last = new Uint8Array(16);
  if (complete) {
    last.set(msg.slice((n - 1) * 16));
    for (let i = 0; i < 16; i++) last[i] = (last[i] ?? 0) ^ (K1[i] ?? 0);
  } else {
    const rem = msg.slice((n - 1) * 16);
    last.set(rem);
    last[rem.length] = 0x80;
    for (let i = 0; i < 16; i++) last[i] = (last[i] ?? 0) ^ (K2[i] ?? 0);
  }
  let X: Uint8Array = new Uint8Array(16);
  for (let i = 0; i < n - 1; i++) {
    const block = msg.slice(i * 16, (i + 1) * 16);
    for (let j = 0; j < 16; j++) X[j] = (X[j] ?? 0) ^ (block[j] ?? 0);
    X = aes.encrypt(X);
  }
  for (let j = 0; j < 16; j++) X[j] = (X[j] ?? 0) ^ (last[j] ?? 0);
  return aes.encrypt(X);
}

function makeSyntheticTap(uidHex: string, counter: number): { p: string; c: string } {
  const issuerKey = hexToBytes("00000000000000000000000000000001");
  const uid = hexToBytes(uidHex);
  const ver = new Uint8Array([1, 0, 0, 0]);
  const cardKey = cmac(issuerKey, new Uint8Array([...hexToBytes("2d003f75"), ...uid, ...ver]));
  const k1 = cmac(issuerKey, hexToBytes("2d003f77"));
  const k2 = cmac(cardKey, hexToBytes("2d003f78"));
  const ctr = new Uint8Array([counter & 0xff, (counter >> 8) & 0xff, (counter >> 16) & 0xff]);
  const picc = new Uint8Array([0xc7, ...uid, ...ctr, 0, 0, 0, 0, 0]);
  const p = bytesToHex(new aesjs.ModeOfOperation.ecb(k1).encrypt(picc));
  const sv2 = new Uint8Array([0x3c, 0xc3, 0x00, 0x01, 0x00, 0x80, ...uid, ...ctr]);
  const sesMac = cmac(k2, sv2);
  const fullMac = cmac(sesMac, new Uint8Array(0));
  const cBytes = new Uint8Array(8);
  for (let i = 0; i < 8; i++) cBytes[i] = fullMac[i * 2 + 1] ?? 0;
  const c = bytesToHex(cBytes);
  return { p, c };
}

test.describe("Cardholder /card?p&c direct tap URL", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("shows the card from the URL without waiting for NFC, asks for the reader once, and the first /card/info fetch succeeds even with an active service worker", async ({ page, request }) => {
    const tap = makeSyntheticTap("04B10000000077", 1);
    const tapResp = await request.get(`/?p=${tap.p}&c=${tap.c}`, {
      headers: { Accept: "application/json" },
    });
    expect(tapResp.status()).toBe(200);

    await page.addInitScript(() => {
      (window as unknown as Record<string, unknown>).__nfcScanCalls = 0;
      (window as unknown as Record<string, unknown>).NDEFReader = class MockNDEFReader {
        scan() {
          const w = window as unknown as Record<string, number>;
          w.__nfcScanCalls = (w.__nfcScanCalls || 0) + 1;
          return Promise.resolve();
        }
      };
    });

    await page.goto("/card", { waitUntil: "networkidle" });
    await page.evaluate(async () => {
      const sw = (navigator as unknown as { serviceWorker?: { ready: Promise<unknown> } }).serviceWorker;
      if (sw) {
        await sw.ready;
      }
    });

    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto(`/card?p=${tap.p}&c=${tap.c}`, { waitUntil: "networkidle" });

    await expect(page.locator("#card-info")).toBeVisible();
    await expect(page.locator("#card-uid")).toContainText("04B1");
    await expect(page.locator("#scan-section")).toBeHidden();
    await expect(page.locator("#error-display")).toBeHidden();

    const scanCalls = await page.evaluate(
      () => (window as unknown as Record<string, number>).__nfcScanCalls
    );
    // Issue #128: a visible page asks for the reader once (the passive gate in nfc-gate.js), so that a
    // second tap cannot be handed to another application. The card itself comes from the URL; nothing
    // waits for the reader. Asking once is not asking again and again.
    expect(scanCalls).toBe(1);
    expect(consoleErrors).toEqual([]);
  });
});
