/**
 * The legacy-family scan of POST /api/identify-card refuses a tap that two of
 * its candidates verify (issue #149). The main path's refusal is held by
 * tests/issue149.test.ts; this one is the scan's own.
 *
 * Two real keys cannot both verify one tap, so the decode and the version scan
 * are stubbed to verify under every legacy candidate. The refusal, its answer
 * and the log line are the handler's own.
 */
import { describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ uid: "04b30000000007", ctr: "00000007", issuerKey: "00".repeat(15) + "01" }));

vi.mock("../boltCardHelper.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../boltCardHelper.js")>();
  return {
    ...actual,
    // The deployment's key cannot read the block, as for a card of an old
    // family; every legacy candidate reads it, to the same card.
    extractTapDecodings: vi.fn((_pHex: string, env: { ISSUER_KEY?: string }) =>
      env.ISSUER_KEY === fixture.issuerKey
        ? { success: false, decodings: [], error: "undecodable" }
        : { success: true, decodings: [{ uidHex: fixture.uid, ctr: fixture.ctr }] },
    ),
  };
});

vi.mock("../utils/cmacScan.js", () => ({
  // Every candidate's second key verifies the MAC, at version 1.
  cmacScanVersions: vi.fn(async () => ({ matchedVersion: 1 })),
}));

import { handleRequest } from "../index.js";
import { identifyLegacyCard } from "../handlers/identifyCardHandler.js";
import { AMBIGUOUS_TAP_MSG } from "../boltCardHelper.js";
import { deriveKeysFromHex } from "../keygenerator.js";
import { logger } from "../utils/logger.js";
import { buildCardTestEnv, virtualTap } from "./testHelpers.js";
import { makeReplayNamespace } from "./replayNamespace.js";
import type { Env } from "../types/core.js";

const ISSUER_KEY = fixture.issuerKey;

function deploymentEnv(): Env {
  return buildCardTestEnv({
    operatorAuth: true,
    extraEnv: {
      ISSUER_KEY,
      BOLT_CARD_K1: deriveKeysFromHex(fixture.uid, ISSUER_KEY, 1).k1,
      CARD_REPLAY: makeReplayNamespace(),
    },
  });
}

describe("POST /api/identify-card: two legacy candidates verify one tap (issue #149)", () => {
  it("the scan answers ambiguous, and the route refuses without naming a card", async () => {
    const env = deploymentEnv();
    const keys = deriveKeysFromHex(fixture.uid, ISSUER_KEY, 1);
    const { pHex, cHex } = virtualTap(fixture.uid, 7, keys.k1, keys.k2);

    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

    try {
      const scan = await identifyLegacyCard(pHex, cHex, env);
      expect(scan.kind).toBe("ambiguous");
      if (scan.kind !== "ambiguous") return;
      expect(scan.verified).toBeGreaterThan(1);

      const response = await handleRequest(
        new Request("https://test.local/api/identify-card", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: "op_session=test" },
          body: JSON.stringify({ p: pHex, c: cHex }),
        }),
        env,
      );

      expect(response.status).toBe(403);
      const body = (await response.json()) as { error?: string; ambiguous?: boolean };
      expect(body).toMatchObject({ error: AMBIGUOUS_TAP_MSG, ambiguous: true });
      // The scan's own line: the main path refuses with other words.
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^Legacy scan refused: two candidate keys/), expect.anything());
    } finally {
      warn.mockRestore();
    }
  });
});
