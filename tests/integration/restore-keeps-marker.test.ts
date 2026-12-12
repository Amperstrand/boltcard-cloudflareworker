// C3c L2: state restore preserves taps.transmitted so an in-flight (paying) or
// ambiguous (unknown) tap never loses its transmission marker across export →
// restore into a fresh Durable Object. Older exports without `transmitted`
// still import cleanly with `transmitted: null`. Idempotency keys on
// transactions are intentionally NOT restored (PAYMENT-INTENTS.md §1/§2).

import { describe, it, expect, beforeAll } from "vitest";
import { env } from "cloudflare:workers";
import { operatorLogin, provisionCard, apiFetch, makeUid, resetAll } from "./helpers.js";

function cardStub(uid: string): DurableObjectStub {
  return env.CARD_REPLAY.get(env.CARD_REPLAY.idFromName(uid.toLowerCase()));
}

async function doPost(stub: DurableObjectStub, path: string, body: unknown): Promise<Response> {
  return stub.fetch(
    new Request(`https://card-replay.internal${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

describe("POST /operator/cards/:uid/restore — preserves taps.transmitted (C3c L2)", () => {
  beforeAll(async () => {
    resetAll();
    await operatorLogin();
  });

  it("exporting a paying tap with transmitted=1 and restoring into a fresh DO preserves the marker", async () => {
    const sourceUid = makeUid();
    const targetUid = makeUid();
    expect((await provisionCard(sourceUid)).status).toBe(200);

    const stub = cardStub(sourceUid);
    const rec = await doPost(stub, "/record-tap", {
      counterValue: 7,
      bolt11: "lnbc10n1restoremarker001",
      amountMsat: 1000,
    });
    expect(rec.status).toBe(200);

    const marked = await doPost(stub, "/mark-transmitted", { counter: 7 });
    expect(marked.status).toBe(200);

    const exportResp = await apiFetch(`/operator/cards/${sourceUid}/export`);
    expect(exportResp.status).toBe(200);
    const exported = (await exportResp.json()) as {
      taps: Array<{ counter: number; status: string; transmitted: number | null }>;
    };
    const exportedTap = exported.taps.find((t) => t.counter === 7);
    expect(exportedTap).toMatchObject({ counter: 7, status: "paying", transmitted: 1 });

    const restoreResp = await apiFetch(`/operator/cards/${targetUid}/restore`, {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify(exported),
    });
    expect(restoreResp.status).toBe(200);

    const reExportResp = await apiFetch(`/operator/cards/${targetUid}/export`);
    expect(reExportResp.status).toBe(200);
    const reExported = (await reExportResp.json()) as {
      taps: Array<{ counter: number; status: string; transmitted: number | null }>;
    };
    const restoredTap = reExported.taps.find((t) => t.counter === 7);
    expect(restoredTap).toMatchObject({ counter: 7, status: "paying", transmitted: 1 });
  });

  it("an older export omitting taps.transmitted still restores cleanly with transmitted=null", async () => {
    const sourceUid = makeUid();
    const targetUid = makeUid();
    expect((await provisionCard(sourceUid)).status).toBe(200);

    const stub = cardStub(sourceUid);
    expect((await doPost(stub, "/record-tap", { counterValue: 3, bolt11: "lnbc10n1legacy001", amountMsat: 1000 })).status).toBe(200);

    const exportResp = await apiFetch(`/operator/cards/${sourceUid}/export`);
    expect(exportResp.status).toBe(200);
    const exported = (await exportResp.json()) as Record<string, unknown> & {
      taps: Array<Record<string, unknown>>;
    };
    const withoutMarker = {
      ...exported,
      taps: exported.taps.map(({ transmitted: _dropped, ...rest }) => rest),
    };

    const restoreResp = await apiFetch(`/operator/cards/${targetUid}/restore`, {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify(withoutMarker),
    });
    expect(restoreResp.status).toBe(200);

    const reExportResp = await apiFetch(`/operator/cards/${targetUid}/export`);
    expect(reExportResp.status).toBe(200);
    const reExported = (await reExportResp.json()) as {
      taps: Array<{ counter: number; transmitted: number | null }>;
    };
    expect(reExported.taps.find((t) => t.counter === 3)?.transmitted).toBeNull();
  });
});
