// The three journeys, replayed in the browser by two executors. Each must
// read as the transcript recorded on the node tier (tests/journeys/golden.ts):
//
//   browser/virtual-widget          the page's own virtual card taps; the page's
//                                   own fetch talks to the Worker.
//   browser/programming-page+model  the programming page hands out the keys
//                                   URL; the programmer's stand-in writes the
//                                   NTAG 424 model over APDUs, in this process.
//
// After a journey the card page is given the card's URL through a reader and
// must show what the Worker answers for it. Without an operator session no
// step that needs one passes: the journeys report the steps they cannot run.
// Two controls run the write path short: a programmer that sends no APDU
// leaves nothing to tap, and a card written with other keys is refused.
//
// No request leaves the Worker under test: a request to any other origin is
// cut off before it is sent.

import { expect, test, type Page } from "@playwright/test";
import { MOCK_NDEF_READER_SCRIPT } from "./support/mock-ndef-reader.js";
import {
  ProgrammingPageCard,
  WidgetCard,
  browserHttpPort,
  cardPageOnNfcTap,
  hasOperatorSession,
  renderAsCardPage,
  without,
  type Write,
} from "../journeys/browser.js";
import type { JourneyCard } from "../journeys/cards.js";
import { GOLDEN, GOLDEN_SEED } from "../journeys/golden.js";
import { readJourneysText } from "../journeys/journeysFile.mjs";
import { parseJourneys } from "../journeys/ports.js";
import { formatTranscript, formatWireTranscript, runJourney, uidFor, type HttpPort, type Transcript } from "../journeys/runner.js";
import type { Journey } from "../journeys/schema.js";

const file = parseJourneys(readJourneysText());
const JOURNEY_IDS = ["provision-topup-charge", "withdraw-refuse-replay", "terminate-reprovision"];

const EXECUTORS = {
  widget: { name: "browser/virtual-widget", slot: "sun", startPage: "/virtual" },
  page: { name: "browser/programming-page+model", slot: "model", startPage: "/card" },
} as const;
type ExecutorName = keyof typeof EXECUTORS;

const NO_OPERATOR = "the programming page needs an operator session";

function journey(id: string): Journey {
  const found = file.journeys.find((entry) => entry.id === id);
  if (!found) throw new Error(`journeys.json has no journey ${id}`);
  return found;
}

/** The balance a journey ends on, as its last step that declares one says the Worker answers. */
function finalBalance(source: Journey): number {
  let balance: number | undefined;
  for (const step of source.steps) {
    const json = "http" in step ? step.expect?.json : undefined;
    if (!json || Array.isArray(json)) continue;
    const declared = (json as Record<string, unknown>).balance;
    if (typeof declared === "number") balance = declared;
  }
  if (balance === undefined) throw new Error(`${source.id} declares no final balance`);
  return balance;
}

interface Replay {
  transcript: Transcript;
  card: JourneyCard;
  http: HttpPort;
}

async function replay(page: Page, executor: ExecutorName, journeyId: string, seed: string, write: Write = "apdu"): Promise<Replay> {
  await page.goto(EXECUTORS[executor].startPage, { waitUntil: "domcontentloaded" });
  const http: HttpPort = await browserHttpPort(page);
  const uid = await uidFor(seed, journeyId, EXECUTORS[executor].slot);
  let card: JourneyCard;
  if (executor === "widget") {
    const widget = new WidgetCard(page, uid);
    await widget.mount();
    card = widget;
  } else {
    const model = new ProgrammingPageCard(page, uid, file.pullPaymentId, seed, write);
    // The programming page is an operator page: without a session it sends to the login, and hands out nothing.
    card = (await hasOperatorSession(page)) ? model : without(model, NO_OPERATOR, "card.provision", "card.tap");
  }
  const transcript = await runJourney(journey(journeyId), seed, { executor: EXECUTORS[executor].name, card, http }, file);
  return { transcript, card, http };
}

/** The card page, read like a phone reads a card: it must show what the Worker answers, and the journey's end state. */
async function expectCardPageToMatch(page: Page, replayed: Replay, source: Journey): Promise<void> {
  const shown = await cardPageOnNfcTap(page, replayed.card);
  const presented = new URL(shown.url);
  const answer = await replayed.http.request(`/?${presented.searchParams.toString()}`, { method: "GET" });
  const info = JSON.parse(
    await (await replayed.http.request(`/card/info?${presented.searchParams.toString()}`, { method: "GET" })).text,
  ) as { state: string; balance: number; uid: string; maskedUid?: string };
  const rendered = await renderAsCardPage(page, info.state, info.balance);
  await expect
    .poll(async () => ((await page.locator("#card-balance").textContent()) ?? "").trim(), { message: "the card page counts up to the Worker's balance" })
    .toBe(rendered.balance);
  expect(shown.state, "card page state against the Worker's").toBe(rendered.state);
  expect(shown.uid, "card page UID against the Worker's").toBe(info.maskedUid ?? info.uid);

  expect(info.state, `the Worker's state at the end of ${source.id}`).toBe("active");
  expect(info.balance, `the Worker's balance at the end of ${source.id}`).toBe(finalBalance(source));
  // The reader was given a tap the Worker still answers: the page showed a live card, not a remembered one.
  expect(answer.status, `the Worker's answer to the tap the card page read`).toBe(200);
}

test.beforeEach(async ({ page }, testInfo) => {
  await page.addInitScript({ content: MOCK_NDEF_READER_SCRIPT });
  const origin = new URL(testInfo.project.use.baseURL ?? "").origin;
  await page.route("**/*", (route) => {
    const target = new URL(route.request().url());
    const leaves = (target.protocol === "http:" || target.protocol === "https:") && target.origin !== origin;
    return leaves ? route.abort("blockedbyclient") : route.continue();
  });
});

for (const executor of Object.keys(EXECUTORS) as ExecutorName[]) {
  test.describe(`replayed by ${EXECUTORS[executor].name}`, () => {
    for (const id of JOURNEY_IDS) {
      test(`${id} passes, reads as the recorded transcript, and the card page shows it`, async ({ page }, testInfo) => {
        const { transcript, ...replayed } = await replay(page, executor, id, GOLDEN_SEED);
        console.log(formatTranscript(transcript));
        expect(transcript.result, formatTranscript(transcript)).toBe("passed");
        expect(formatWireTranscript(transcript), `transcript of ${id}.${EXECUTORS[executor].slot} differs from golden.ts`).toBe(
          GOLDEN[`${id}.${EXECUTORS[executor].slot}`],
        );
        if (replayed.card instanceof ProgrammingPageCard && replayed.card.lastHandout) {
          testInfo.annotations.push({
            type: "programming-page",
            description: `handed the programmer ${replayed.card.lastHandout.url}`,
          });
        }
        await expectCardPageToMatch(page, { transcript, ...replayed }, journey(id));
      });
    }
  });
}

test.describe("the write path run short", () => {
  test("a programmer that sends no APDU leaves nothing to tap", async ({ page }) => {
    const { transcript } = await replay(page, "page", "provision-topup-charge", `${GOLDEN_SEED}/controls`, "none");
    console.log(formatTranscript(transcript));
    expect(transcript.steps[0]).toMatchObject({ id: "provision", outcome: "passed", how: "keys-fetched-no-apdu-sent" });
    expect(transcript.result).toBe("skipped");
    expect(transcript.steps[1]).toMatchObject({ id: "first-tap-activates", outcome: "skipped", reason: "skipped: capability absent (card.tap)" });
  });

  test("a card written with a key the Worker never delivered is refused", async ({ page }) => {
    const { transcript } = await replay(page, "page", "provision-topup-charge", `${GOLDEN_SEED}/controls`, "other-keys");
    console.log(formatTranscript(transcript));
    expect(transcript.result).toBe("failed");
    expect(transcript.steps[1]).toMatchObject({ id: "first-tap-activates", outcome: "failed", status: 403 });
    expect(transcript.steps.slice(2).map((step) => step.outcome)).toEqual(["skipped", "skipped", "skipped", "skipped", "skipped"]);
  });
});

test.describe("without an operator session", () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test("browser/virtual-widget: the steps that need the operator are reported, never passed", async ({ page }) => {
    const { transcript, http } = await replay(page, "widget", "provision-topup-charge", `${GOLDEN_SEED}/anonymous`);
    console.log(formatTranscript(transcript));
    expect(http.capabilities, "a browser nobody logged into has no operator session").toEqual(["http"]);
    expect(transcript.result).toBe("skipped");
    expect(transcript.steps.slice(0, 3).map((step) => [step.id, step.outcome])).toEqual([
      ["provision", "passed"],
      ["first-tap-activates", "passed"],
      ["state-is-active-balance-zero", "passed"],
    ]);
    expect(transcript.steps.slice(3).map((step) => step.outcome)).toEqual(["skipped", "skipped", "skipped", "skipped"]);
    expect(transcript.steps[3]?.reason).toBe(`skipped: capability absent (http.operator): nobody logged in as operator in this browser`);
    expect(transcript.steps.some((step) => step.outcome === "failed")).toBe(false);
  });

  test("browser/virtual-widget: terminate and program again needs no operator", async ({ page }) => {
    const { transcript } = await replay(page, "widget", "terminate-reprovision", `${GOLDEN_SEED}/anonymous`);
    expect(transcript.result, formatTranscript(transcript)).toBe("passed");
    expect(transcript.steps.map((step) => step.outcome)).toEqual(transcript.steps.map(() => "passed"));
  });

  test("browser/programming-page+model: nothing can be programmed, so the whole journey is reported", async ({ page }) => {
    const { transcript } = await replay(page, "page", "terminate-reprovision", `${GOLDEN_SEED}/anonymous`);
    console.log(formatTranscript(transcript));
    expect(transcript.result).toBe("skipped");
    expect(transcript.steps.map((step) => step.outcome)).toEqual(transcript.steps.map(() => "skipped"));
    expect(transcript.steps[0]).toMatchObject({ id: "provision", outcome: "skipped", reason: `skipped: capability absent (card.provision): ${NO_OPERATOR}` });
    expect(transcript.steps[1]?.reason).toBe("skipped: after the skipped step provision");
  });
});
