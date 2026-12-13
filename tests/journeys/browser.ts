// Executors that run in the browser. The HTTP port is the page's own fetch,
// with the operator session and the CSRF cookie the operator pages use. The
// card is either the page's virtual card (the widget's own SUN), or the
// NTAG 424 model of tools/ntag424, programmed over APDUs in this process
// after the programming page handed out the URL a programmer reads keys from.
//
// What this repository's programming page does and does not do: it has no
// NFC write layer. It shows a deep link, boltcard://program?url=<keys URL>,
// for a third-party programmer app. So the write path under test here is
// page -> deep link -> keys URL -> POST {UID} (the app's own request form,
// app/components/SetupBoltcard.tsx) -> the model over APDUs.

import { expect, type Page } from "@playwright/test";
import { corruptHex, modelCardFor, type DeliveredKeys, type JourneyCard, type Tap } from "./cards.js";
import type { HttpPort } from "./runner.js";

/** The key under which static/js/virtual-card-widget.js keeps the page's virtual card. */
const CARD_RECORD = "virtual_boltcard";
const DEEP_LINK_PREFIX = "boltcard://program?url=";

interface FetchInit {
  method: string;
  json?: unknown;
}

interface MockNfc {
  simulateTap: (url: string) => void;
  _readers: { _active: boolean }[];
}

/** The operator session, as the Worker sees it from this page: an operator page answers, or sends to the login. */
export async function hasOperatorSession(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    const response = await fetch("/operator/pos", { redirect: "manual" });
    // The Worker's runtime types its own Response here; a page's fetch answers "basic" only when nothing redirected it.
    const type = (response as { type: string }).type;
    return type === "basic" && response.status === 200;
  });
}

/** The page's own fetch. Paths only: everything stays on the Worker the page came from. */
export async function browserHttpPort(page: Page): Promise<HttpPort> {
  const operator = await hasOperatorSession(page);
  return {
    capabilities: operator ? ["http", "http.operator"] : ["http"],
    absent: (capability) => (capability === "http.operator" ? "nobody logged in as operator in this browser" : undefined),
    request: (path, init: FetchInit) =>
      page.evaluate(
        async ({ path, init }: { path: string; init: FetchInit }) => {
          const cookie = document.cookie.split("; ").find((part: string) => part.startsWith("op_csrf="));
          const headers: Record<string, string> = {};
          if (init.json !== undefined) headers["Content-Type"] = "application/json";
          if (cookie) headers["X-CSRF-Token"] = decodeURIComponent(cookie.slice("op_csrf=".length));
          const response = await fetch(path, {
            method: init.method,
            headers,
            redirect: "manual",
            body: init.json === undefined ? undefined : JSON.stringify(init.json),
          });
          return { status: response.status, text: await response.text() };
        },
        { path, init },
      ),
  };
}

/** The same card with capabilities taken away: no step may use them, and the transcript says why. */
export function without(card: JourneyCard, why: string, ...capabilities: string[]): JourneyCard {
  return {
    kind: card.kind,
    uid: card.uid,
    capabilities: card.capabilities.filter((capability) => !capabilities.includes(capability)),
    absent: (capability) => (capabilities.includes(capability) ? why : card.absent?.(capability)),
    loadKeys: (keys) => card.loadKeys(keys),
    tap: () => card.tap(),
  };
}

/**
 * The page's virtual card (static/js/virtual-card-widget.js). The widget
 * computes the chip's output itself, with the same arithmetic as
 * tests/testHelpers.ts virtualTap; so for the same UID, keys and counter it
 * taps with the same bytes as the arithmetic card.
 */
export class WidgetCard implements JourneyCard {
  readonly kind = "browser-widget";
  private holdsKeys = false;

  constructor(
    private readonly page: Page,
    readonly uid: string,
  ) {}

  /** Put a card nobody programmed on the page: it holds keys the Worker never delivered. */
  async mount(): Promise<void> {
    await this.page.evaluate(
      ({ key, uid }) => {
        localStorage.setItem(
          key,
          JSON.stringify({ uid, k1: "00".repeat(16), k2: "00".repeat(16), version: 1, counter: 1, createdAt: Date.now() }),
        );
      },
      { key: CARD_RECORD, uid: this.uid },
    );
    await this.page.reload({ waitUntil: "domcontentloaded" });
    await expect(this.page.locator("#vc-uid")).toHaveText(this.uid.toUpperCase());
  }

  get capabilities(): readonly string[] {
    return this.holdsKeys ? ["card.provision", "card.tap"] : ["card.provision"];
  }

  async loadKeys(keys: DeliveredKeys): Promise<string> {
    await this.page.evaluate(
      ({ key, keys, uid }) => {
        const current = (JSON.parse(localStorage.getItem(key) ?? "null") ?? {}) as Record<string, unknown>;
        localStorage.setItem(key, JSON.stringify({ ...current, uid, k1: keys.k1, k2: keys.k2, version: keys.version }));
      },
      { key: CARD_RECORD, keys, uid: this.uid },
    );
    await this.page.reload({ waitUntil: "domcontentloaded" });
    const held = await this.page.evaluate(() => {
      const card = (globalThis as unknown as { _vcGetKeys?: () => { k1: string; k2: string } | null })._vcGetKeys?.();
      return card ? { k1: card.k1, k2: card.k2 } : null;
    });
    if (!held || held.k1 !== keys.k1 || held.k2 !== keys.k2) {
      throw new Error("the page's card does not hold the keys the Worker delivered");
    }
    this.holdsKeys = true;
    return "browser-card-record";
  }

  async tap(): Promise<Tap> {
    if (!this.holdsKeys) throw new Error("the page has no programmed card to tap");
    const tap = await this.page.evaluate(() => {
      const card = (globalThis as unknown as { _vcTap?: () => { p: string; c: string } | null })._vcTap?.();
      return card ? { p: card.p, c: card.c } : null;
    });
    if (!tap) throw new Error("the page's virtual card did not tap");
    // The URL a bolt card carries for this Worker: what a reader would be given.
    return { p: tap.p.toLowerCase(), c: tap.c.toLowerCase(), url: `lnurlw://${new URL(this.page.url()).host}/?p=${tap.p}&c=${tap.c}` };
  }

  /**
   * Take the card off the page. The page's scanner reads a card only through
   * the simulator's own reader while a virtual card is stored, and it drops
   * that reader's taps on a Worker served over plain http (nfc.js accepts
   * https, lnurlw and lnurlp URLs only). Off the page, the tap bytes go
   * through the test reader instead.
   */
  async takeOffPage(): Promise<void> {
    await this.page.evaluate((key) => localStorage.removeItem(key), CARD_RECORD);
    this.holdsKeys = false;
  }
}

/** What the programmer's stand-in writes: the delivered keys, nothing, or a key the Worker never delivered. */
export type Write = "apdu" | "none" | "other-keys";

/** The keys URL as the programming page hands it out, for the record. */
export interface Handout {
  url: string;
  /** The origin the page names, next to the origin the page was served from. They differ on a developer's machine. */
  namesAnotherOrigin: boolean;
}

/**
 * The model card behind the programming page. The page hands out the keys URL;
 * the stand-in for the programmer app reads it, asks the Worker for the keys
 * and writes the card over APDUs in this process.
 */
export class ProgrammingPageCard implements JourneyCard {
  readonly kind = "model";
  private readonly model: ReturnType<typeof modelCardFor>;
  private handout: Handout | null = null;

  constructor(
    private readonly page: Page,
    readonly uid: string,
    private readonly pullPaymentId: string,
    seed: string,
    private readonly write: Write = "apdu",
  ) {
    this.model = modelCardFor(uid, seed);
  }

  /** What the page handed the programmer at the last provision; null before that. */
  get lastHandout(): Handout | null {
    return this.handout;
  }

  get capabilities(): readonly string[] {
    return this.model.capabilities;
  }

  /**
   * The keys URL as a programmer reads it off the page: from the deep link
   * the page shows. Checked against what a programmer may expect of this page.
   */
  async provisionPath(): Promise<string> {
    await this.page.goto(`/experimental/activate?pullPaymentId=${this.pullPaymentId}`, { waitUntil: "domcontentloaded" });
    const deepLink = ((await this.page.locator("#link-program").textContent()) ?? "").trim();
    const curl = ((await this.page.locator("#curl-program").textContent()) ?? "").replace(/\s+/g, " ");
    if (!deepLink.startsWith(DEEP_LINK_PREFIX)) throw new Error(`the programming page shows no program deep link; it shows ${deepLink || "nothing"}`);
    const programUrl = new URL(decodeURIComponent(deepLink.slice(DEEP_LINK_PREFIX.length)));
    const expectedPath = `/api/v1/pull-payments/${this.pullPaymentId}/boltcards?onExisting=UpdateVersion`;
    if (`${programUrl.pathname}${programUrl.search}` !== expectedPath) {
      throw new Error(`the programming page hands out ${programUrl.href}, whose path is not the Worker's keys endpoint ${expectedPath}`);
    }
    if (!curl.includes(`curl -X POST '${programUrl.href}'`) || !curl.includes('"UID"')) {
      throw new Error(`the page does not show a programmer the request form POST '${programUrl.href}' with a UID`);
    }
    this.handout = { url: programUrl.href, namesAnotherOrigin: programUrl.origin !== new URL(this.page.url()).origin };
    return `${programUrl.pathname}${programUrl.search}`;
  }

  async loadKeys(keys: DeliveredKeys): Promise<string> {
    if (this.write === "none") return "keys-fetched-no-apdu-sent";
    if (this.write === "other-keys") return this.model.loadKeys({ ...keys, k2: corruptHex(keys.k2) });
    return this.model.loadKeys(keys);
  }

  tap(): Promise<Tap> {
    return this.model.tap();
  }
}

/** What the card page showed after a reader presented it the card's URL. */
export interface CardPage {
  /** The URL the reader was given. */
  url: string;
  state: string;
  balance: string;
  uid: string;
}

/**
 * The card page, read like a phone reads a card: its reader is given the
 * card's URL and nothing else, and the page must show what the Worker answers.
 * The card's URL goes to the page through the test reader, as a phone's
 * reader would give it: an NDEF message, nothing else.
 */
export async function cardPageOnNfcTap(page: Page, card: JourneyCard): Promise<CardPage> {
  const url = await readerUrl(card);
  if (card instanceof WidgetCard) await card.takeOffPage();
  await page.goto("/card", { waitUntil: "domcontentloaded" });
  await presentWithTestReader(page, url);
  await expect(page.locator("#card-info")).toBeVisible();
  return page.evaluate((url) => ({
    url,
    state: document.getElementById("card-state")?.textContent ?? "",
    balance: document.getElementById("card-balance")?.textContent ?? "",
    uid: document.getElementById("card-uid")?.textContent ?? "",
  }), url);
}

async function readerUrl(card: JourneyCard): Promise<string> {
  const tap = await card.tap();
  if (!tap.url) throw new Error(`${card.kind} card presents no URL to a reader`);
  return tap.url;
}

async function presentWithTestReader(page: Page, cardUrl: string): Promise<string> {
  await page.waitForFunction(() => {
    const mock = (globalThis as unknown as { __mockNFC?: MockNfc }).__mockNFC;
    return Boolean(mock && mock._readers.some((reader) => reader._active));
  });
  await page.evaluate((url) => {
    (globalThis as unknown as { __mockNFC: MockNfc }).__mockNFC.simulateTap(url);
  }, cardUrl);
  return cardUrl;
}

/** The page's own rendering of a Worker answer, as the card page would write it. Must run on /card. */
export function renderAsCardPage(page: Page, state: string, balance: number): Promise<{ state: string; balance: string }> {
  return page.evaluate(
    ({ state, balance }) => {
      const render = globalThis as unknown as { stateLabel: (state: string) => string; formatBalance: (raw: number) => string };
      return { state: render.stateLabel(state), balance: render.formatBalance(balance) };
    },
    { state, balance },
  );
}
