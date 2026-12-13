import { describe, it, expect, beforeAll } from "vitest";
import { operatorLogin, provisionCard, apiFetch, cardTap, deriveKeys, makeUid, resetAll } from "./helpers.js";

describe("POST /operator/cards/:uid/restore — tap authenticates with restored K2 (C7 defect 3)", () => {
  beforeAll(async () => {
    resetAll();
    await operatorLogin();
  });

  it("restores a non-default K2 through the real handler and authenticates a tap against it in the Worker pipeline", async () => {
    const uid = makeUid();
    const provisioned = await provisionCard(uid);
    expect(provisioned.status).toBe(200);

    const v1 = deriveKeys(uid, 1);
    const v2 = deriveKeys(uid, 2);
    expect(v2.k2.toLowerCase()).not.toBe(v1.k2.toLowerCase());

    const exportResp = await apiFetch(`/operator/cards/${uid}/export`);
    expect(exportResp.status).toBe(200);
    const exportData = (await exportResp.json()) as Record<string, unknown>;

    const restorePayload = {
      ...exportData,
      card_state: {
        ...((exportData.card_state as Record<string, unknown> | null) ?? {}),
        singleton: 1,
        state: "active",
        latest_issued_version: 1,
        active_version: 1,
        balance: 5000,
      },
      card_config: {
        ...((exportData.card_config as Record<string, unknown> | null) ?? {}),
        singleton: 1,
        K2: v2.k2,
        payment_method: "fakewallet",
        config_json: null,
      },
    };

    const restoreResp = await apiFetch(`/operator/cards/${uid}/restore`, {
      method: "POST",
      contentType: "application/json",
      body: JSON.stringify(restorePayload),
    });
    expect(restoreResp.status).toBe(200);
    const restoreBody = (await restoreResp.json()) as { restored: boolean; tables: Record<string, number> };
    expect(restoreBody.restored).toBe(true);
    expect(restoreBody.tables.card_config).toBe(1);

    const okTap = await cardTap(uid, v1.k1, v2.k2, 10);
    expect(okTap.status).toBe(200);
    const okJson = (await okTap.json()) as Record<string, unknown>;
    expect(okJson.tag).toBe("withdrawRequest");

    const defaultK2Tap = await cardTap(uid, v1.k1, v1.k2, 11);
    expect(defaultK2Tap.status).toBe(403);

    const reExportResp = await apiFetch(`/operator/cards/${uid}/export`);
    expect(reExportResp.status).toBe(200);
    const reExported = (await reExportResp.json()) as { card_config: { K2: string } | null };
    const reExportMatchesRestoredK2 = reExported.card_config?.K2?.toLowerCase() === v2.k2.toLowerCase();
    expect(reExportMatchesRestoredK2).toBe(true);
  });
});
