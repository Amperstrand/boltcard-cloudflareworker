// The three journeys, declared once in journeys.json, replayed on the Worker's
// own fetch handler with two cards: the arithmetic card and the NTAG 424 model
// programmed over APDUs. The integration tier and the browser tier replay the
// same data through the real pipeline.

import { afterAll, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { handleRequest } from "../../index.js";
import { GOLDEN, GOLDEN_SEED } from "./golden.js";
import { extractUIDAndCounter } from "../../boltCardHelper.js";
import { buildCardTestEnv, virtualTap } from "../testHelpers.js";
import { ArithmeticCard, ModelCard, corruptHex, modelCardFor, type DeliveredKeys, type JourneyCard } from "./cards.js";
import { loadJourneys, workerFetchPort } from "./ports.js";
import {
  JourneyError,
  formatTranscript,
  formatWireTranscript,
  runJourney,
  uidFor,
  type RunPorts,
  type Transcript,
} from "./runner.js";
import type { Journey, JourneysFile, Step } from "./schema.js";

/**
 * JOURNEY_RECORD=1 rewrites ./golden.ts from this tier's transcripts instead
 * of comparing with it. A recording is a decision: read the diff.
 */
const RECORD = process.env.JOURNEY_RECORD === "1";
const SEED = GOLDEN_SEED;
const ORIGIN = "https://boltcard.test";
const file: JourneysFile = loadJourneys();
const JOURNEY_IDS = ["provision-topup-charge", "withdraw-refuse-replay", "terminate-reprovision"];
const recorded: Record<string, string> = {};

type CardKind = "arithmetic" | "model";

/** Executors whose cards tap with the same bytes for the same keys share a slot. */
const SLOT: Record<CardKind, string> = { arithmetic: "sun", model: "model" };

afterAll(() => {
  if (!RECORD) return;
  const entries = Object.entries(recorded).sort(([a], [b]) => a.localeCompare(b));
  const lines = [
    "// Recorded wire transcripts of the journeys in journeys.json, one per journey and slot.",
    `// Recorded by: JOURNEY_RECORD=1 npx vitest run tests/journeys/journeys.test.ts (seed ${GOLDEN_SEED}).`,
    "// Every executor compares its own transcript with these. A change here is a change in what",
    "// reaches the Worker or in what the Worker answers: read it before accepting it.",
    `export const GOLDEN_SEED = ${JSON.stringify(GOLDEN_SEED)};`,
    "export const GOLDEN: Record<string, string> = {",
    ...entries.map(([key, text]) => `  ${JSON.stringify(key)}: ${JSON.stringify(text)},`),
    "};",
    "",
  ];
  writeFileSync(path.join(import.meta.dirname, "golden.ts"), lines.join("\n"));
});

type Env = ReturnType<typeof buildCardTestEnv>;

function port(env: Env): RunPorts["http"] {
  return workerFetchPort((request) => handleRequest(request, env), ORIGIN);
}

async function replay(
  journey: Journey,
  cardKind: CardKind,
  env: Env,
  executor = `worker-fetch/${cardKind}`,
): Promise<{ transcript: Transcript; card: JourneyCard }> {
  const uid = await uidFor(SEED, journey.id, SLOT[cardKind]);
  const card = cardKind === "model" ? modelCardFor(uid, SEED) : new ArithmeticCard(uid, virtualTap);
  const transcript = await runJourney(journey, SEED, { executor, card, http: port(env) }, file);
  return { transcript, card };
}

function journey(id: string): Journey {
  const found = file.journeys.find((entry) => entry.id === id);
  if (!found) throw new Error(`journeys.json has no journey ${id}`);
  return found;
}

function withSteps(source: Journey, steps: Step[]): Journey {
  return { ...source, steps };
}

describe("journeys.json", () => {
  it("declares the three journeys, each with the capabilities its steps need", () => {
    expect(file.journeys.map((entry) => entry.id)).toEqual(JOURNEY_IDS);
    expect(file.pullPaymentId).toMatch(/^[a-zA-Z0-9]{20,}$/);
  });

  it("the runner refuses a journey that asks for a capability it does not declare", async () => {
    const source = journey("terminate-reprovision");
    const undeclared = withSteps(source, [{ id: "charge", http: { method: "POST", path: "/operator/pos/charge" }, needs: ["http.operator"], expect: { status: 200 } }]);
    await expect(replay(undeclared, "arithmetic", buildCardTestEnv({ operatorAuth: true }))).rejects.toThrow(JourneyError);
  });

  it("the runner refuses a journey that refers to a tap before the step that takes it", async () => {
    const source = journey("withdraw-refuse-replay");
    const early = withSteps(source, [
      { id: "early", http: { method: "GET", path: "/?p={t9.p}&c={t9.c}" }, expect: { status: 200 } },
      ...source.steps,
    ]);
    await expect(replay(early, "arithmetic", buildCardTestEnv({ operatorAuth: true }))).rejects.toThrow(/t9/);
  });
});

describe.each(JOURNEY_IDS)("journey %s", (id) => {
  it.each(["arithmetic", "model"] as const)("passes on the %s card and reads as the recorded transcript", async (cardKind) => {
    const { transcript } = await replay(journey(id), cardKind, buildCardTestEnv({ operatorAuth: true }));
    console.log(formatTranscript(transcript));
    expect(transcript.result, formatTranscript(transcript)).toBe("passed");
    expect(transcript.steps.map((step) => step.outcome)).toEqual(transcript.steps.map(() => "passed"));
    expect(transcript.steps[0]?.how).toBe(cardKind === "model" ? "apdu-write" : "adopted-keys");
    const wire = formatWireTranscript(transcript);
    const key = `${id}.${SLOT[cardKind]}`;
    if (RECORD) {
      recorded[key] = wire;
      return;
    }
    expect(wire, `transcript of ${key} differs from golden.ts`).toBe(GOLDEN[key]);
  });
});

describe("the transcript is exact for a seed", () => {
  it("two runs in fresh storage print the same text and carry the same digest", async () => {
    const source = journey("provision-topup-charge");
    const first = (await replay(source, "arithmetic", buildCardTestEnv({ operatorAuth: true }))).transcript;
    const second = (await replay(source, "arithmetic", buildCardTestEnv({ operatorAuth: true }))).transcript;
    expect(formatTranscript(second)).toBe(formatTranscript(first));
    expect(second.digest).toBe(first.digest);
  });

  it("carries every tap as bytes: 16 of p and 8 of c", async () => {
    const { transcript } = await replay(journey("withdraw-refuse-replay"), "model", buildCardTestEnv({ operatorAuth: true }));
    const taps = transcript.steps.flatMap((step) => (step.tap ? [step.tap] : []));
    expect(taps.length).toBeGreaterThan(5);
    for (const tap of taps) {
      expect(tap.p).toMatch(/^[0-9a-f]{32}$/);
      expect(tap.c).toMatch(/^[0-9a-f]{16}$/);
    }
  });

  it("the invoice the callback carries is in it as its shape only", async () => {
    const { transcript } = await replay(journey("withdraw-refuse-replay"), "arithmetic", buildCardTestEnv({ operatorAuth: true }));
    const text = formatTranscript(transcript);
    expect(text).toContain("pr=<redacted:invoice.pr>");
    expect(text).not.toMatch(/lnbc/);
  });

  it("the refused step names what the Worker answered against what the journey expects", async () => {
    const source = journey("withdraw-refuse-replay");
    const steps = source.steps.map((step) =>
      step.id === "same-tap-callback-again-is-refused" ? { ...step, expect: { status: 200 } } : step,
    );
    const { transcript } = await replay(withSteps(source, steps), "arithmetic", buildCardTestEnv({ operatorAuth: true }));
    expect(transcript.result).toBe("failed");
    const refused = transcript.steps.find((step) => step.id === "same-tap-callback-again-is-refused");
    expect(refused?.status).toBe(409);
    expect(refused?.checks.find((check) => check.field === "status")).toMatchObject({ ok: false, actual: "409", expected: "200" });
    expect(transcript.steps.at(-1)?.outcome).toBe("skipped");
  });
});

describe("what is the card's and what is the journey's", () => {
  it("two runs on the model card carry the same digest: its random fill bytes come from the seed", async () => {
    const source = journey("provision-topup-charge");
    const first = (await replay(source, "model", buildCardTestEnv({ operatorAuth: true }))).transcript;
    const second = (await replay(source, "model", buildCardTestEnv({ operatorAuth: true }))).transcript;
    expect(second.result).toBe("passed");
    expect(formatTranscript(second)).toBe(formatTranscript(first));
  });

  it("the model card and the arithmetic card tap with the same c and with a p of their own", async () => {
    const source = journey("provision-topup-charge");
    const uid = await uidFor(SEED, source.id, "one-uid-two-cards");
    const envArithmetic = buildCardTestEnv({ operatorAuth: true });
    const envModel = buildCardTestEnv({ operatorAuth: true });
    const onArithmetic = await runJourney(source, SEED, { executor: "arithmetic", card: new ArithmeticCard(uid, virtualTap), http: port(envArithmetic) }, file);
    const onModel = await runJourney(source, SEED, { executor: "model", card: modelCardFor(uid, SEED), http: port(envModel) }, file);
    expect(onArithmetic.result).toBe("passed");
    expect(onModel.result).toBe("passed");
    const tapsOf = (transcript: Transcript) => transcript.steps.flatMap((step) => (step.tap ? [step.tap] : []));
    expect(tapsOf(onModel).length).toBe(6);
    expect(tapsOf(onModel).map((tap) => tap.c)).toEqual(tapsOf(onArithmetic).map((tap) => tap.c));
    expect(tapsOf(onModel).map((tap) => tap.p)).not.toEqual(tapsOf(onArithmetic).map((tap) => tap.p));
    for (const [modelTap, arithmeticTap] of tapsOf(onModel).map((tap, i) => [tap, tapsOf(onArithmetic)[i]!] as const)) {
      const decryptedModel = extractUIDAndCounter(modelTap.p, envModel);
      const decryptedArithmetic = extractUIDAndCounter(arithmeticTap.p, envArithmetic);
      expect(decryptedModel.success && decryptedArithmetic.success).toBe(true);
      if (!decryptedModel.success || !decryptedArithmetic.success) return;
      expect(decryptedModel.uidHex).toBe(uid);
      expect(decryptedModel.uidHex).toBe(decryptedArithmetic.uidHex);
      expect(decryptedModel.ctr).toBe(decryptedArithmetic.ctr);
    }
  });

  it("the Worker refuses a model card that holds any key but the ones it delivered", async () => {
    const uid = "04f4a1b2c3d4e5";
    const http = port(buildCardTestEnv({ operatorAuth: true }));
    const answer = await http.request(`/api/v1/pull-payments/${file.pullPaymentId}/boltcards?onExisting=UpdateVersion`, {
      method: "POST",
      json: { UID: uid },
    });
    expect(answer.status).toBe(200);
    const body = JSON.parse(answer.text) as Record<string, string>;
    const delivered: DeliveredKeys = {
      version: Number(body.Version),
      k0: body.k0!,
      k1: body.k1!,
      k2: body.k2!,
      k3: body.k3!,
      k4: body.k4!,
    };
    const programmed = (keys: DeliveredKeys): { p: string; c: string } => {
      const card = new ModelCard(uid);
      card.loadKeys(keys);
      return card.tap();
    };
    const good = programmed(delivered);
    const wrongCmac = programmed({ ...delivered, k2: corruptHex(delivered.k2) });
    const undecryptable = programmed({ ...delivered, k1: corruptHex(delivered.k1) });
    const accepted = await http.request(`/?p=${good.p}&c=${good.c}`, { method: "GET" });
    const refusedCmac = await http.request(`/?p=${wrongCmac.p}&c=${wrongCmac.c}`, { method: "GET" });
    const refusedUndecryptable = await http.request(`/?p=${undecryptable.p}&c=${undecryptable.c}`, { method: "GET" });
    expect(accepted.status).toBe(200);
    expect(refusedCmac.status).toBe(403);
    expect(refusedUndecryptable.status).toBe(400);
  });
});

describe("a step whose capability the executor lacks is reported, never passed", () => {
  it("a model card nobody programmed has nothing to tap", async () => {
    const source = withSteps(
      journey("withdraw-refuse-replay"),
      journey("withdraw-refuse-replay").steps.filter((step) => !("provision" in step)),
    );
    const env = buildCardTestEnv({ operatorAuth: true });
    const uid = await uidFor(SEED, source.id, "model");
    const card = modelCardFor(uid, SEED);
    expect(card.capabilities).toEqual(["card.provision"]);
    expect(() => card.tap()).toThrow(/not programmed/);
    const transcript = await runJourney(source, SEED, { executor: "model/unprogrammed", card, http: port(env) }, file);
    const text = formatTranscript(transcript);
    expect(transcript.result).toBe("skipped");
    expect(transcript.steps[0]).toMatchObject({ outcome: "skipped", reason: "skipped: capability absent (card.tap)" });
    expect(text).toContain("SKIPPED");
    expect(text).not.toContain("PASSED");
  });

  it("an HTTP port without an operator session cannot top up", async () => {
    const source = journey("provision-topup-charge");
    const uid = await uidFor(SEED, source.id, "arithmetic");
    const card = new ArithmeticCard(uid, virtualTap);
    const env = buildCardTestEnv({ operatorAuth: true });
    const http = workerFetchPort((request) => handleRequest(request, env), ORIGIN, ["http"]);
    const transcript = await runJourney(source, SEED, { executor: "no-operator-session", card, http }, file);
    expect(transcript.result).toBe("skipped");
    expect(transcript.steps.map((step) => [step.id, step.outcome])).toEqual([
      ["provision", "passed"],
      ["first-tap-activates", "passed"],
      ["state-is-active-balance-zero", "passed"],
      ["topup-5000", "skipped"],
      ["balance-is-5000", "skipped"],
      ["charge-1000", "skipped"],
      ["balance-is-4000", "skipped"],
    ]);
    expect(transcript.steps[3]?.reason).toBe("skipped: capability absent (http.operator)");
  });
});
