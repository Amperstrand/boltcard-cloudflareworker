// Integration test: the three journeys through the real pipeline (router,
// handlers, Durable Object, KV), with an operator session and CSRF as the
// pages use them. Two executors replay the data of tests/journeys:
// the arithmetic card and the NTAG 424 model programmed over APDUs. Each
// must read as the transcript recorded on the node tier.

import { beforeAll, describe, expect, it } from "vitest";
import { apiFetch, operatorLogin, virtualTap } from "./helpers.js";
import { ArithmeticCard, modelCardFor, type JourneyCard } from "../journeys/cards.js";
import { GOLDEN, GOLDEN_SEED } from "../journeys/golden.js";
import { loadJourneys } from "../journeys/journeysData.js";
import { formatTranscript, formatWireTranscript, runJourney, uidFor, type HttpPort, type Transcript } from "../journeys/runner.js";
import type { Journey } from "../journeys/schema.js";

const file = loadJourneys();
const JOURNEY_IDS = ["provision-topup-charge", "withdraw-refuse-replay", "terminate-reprovision"];

const http: HttpPort = {
  capabilities: ["http", "http.operator"],
  async request(path, init) {
    const response = await apiFetch(path, {
      method: init.method,
      contentType: init.json === undefined ? undefined : "application/json",
      body: init.json === undefined ? null : JSON.stringify(init.json),
    });
    return { status: response.status, text: await response.text() };
  },
};

const EXECUTORS: Record<string, { slot: string; card: (uid: string, seed: string) => JourneyCard }> = {
  "api/arithmetic": { slot: "sun", card: (uid) => new ArithmeticCard(uid, virtualTap) },
  "api/model": { slot: "model", card: modelCardFor },
};

function journey(id: string): Journey {
  const found = file.journeys.find((entry) => entry.id === id);
  if (!found) throw new Error(`journeys.json has no journey ${id}`);
  return found;
}

beforeAll(async () => {
  await operatorLogin();
});

describe.each(Object.entries(EXECUTORS))("journeys replayed by %s", (executor, { slot, card }) => {
  it.each(JOURNEY_IDS)("%s passes and reads as the recorded transcript", async (id) => {
    const uid = await uidFor(GOLDEN_SEED, id, slot);
    const transcript: Transcript = await runJourney(journey(id), GOLDEN_SEED, { executor, card: card(uid, GOLDEN_SEED), http }, file);
    console.log(formatTranscript(transcript));
    expect(transcript.result, formatTranscript(transcript)).toBe("passed");
    expect(formatWireTranscript(transcript), `transcript of ${id}.${slot} differs from golden.ts`).toBe(GOLDEN[`${id}.${slot}`]);
  });
});
