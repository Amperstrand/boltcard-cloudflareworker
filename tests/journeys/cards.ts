// The cards a journey runs on. A card is asked for one thing before any tap:
// that it holds the keys the Worker delivered (loadKeys). How it comes to hold
// them is the executor's business and is written into the transcript.
//
// The model card is programmed the way the reference programmer programs a
// card (boltcard/bolt-card-programmer, app/components/SetupBoltcard.tsx):
// authenticate with key 0, write the NDEF file the Worker named, turn the
// secure chip's mirroring on, change keys 1 to 4 and then key 0. A card that
// was programmed before is first reset the way the app's reset flow resets it.

import {
  ACCESS_FREE,
  ACCESS_NEVER,
  DF_NAME_APP,
  Ntag424Card,
  SW_ISO_OK,
  type RandomSource,
  authenticateEv2First,
  buildBoltcardUrlTemplate,
  buildChangeFileSettingsPayload,
  buildIsoSelectByAid,
  changeFileSettings,
  changeKey,
  computeBoltcardSdmOffsets,
  createDisabledSdm,
  getFileSettings,
  hexToBytes,
  splitResponse,
  tapNdefUrl,
  writeData,
} from "../../tools/ntag424/index.js";

export interface Tap {
  p: string;
  c: string;
  /** The URL as the card presents it to a reader, when the card has one. */
  url?: string;
}

/** The keys the Worker's keys endpoint delivers: K0 to K4 (hex), the key version, and the URL base the card must carry. */
export interface DeliveredKeys {
  version: number;
  k0: string;
  k1: string;
  k2: string;
  k3: string;
  k4: string;
  /** The Worker's answer names the URL the card's NDEF tag carries, such as lnurlw://host/ */
  lnurlwBase: string;
}

export interface JourneyCard {
  /** Goes into the transcript. */
  readonly kind: string;
  readonly uid: string;
  readonly capabilities: readonly string[];
  /**
   * Where a programmer is handed the keys of this card: a path on the Worker.
   * Without it the journey asks the keys endpoint of the pull payment.
   */
  provisionPath?(): Promise<string>;
  /** Why this card cannot do something, for the transcript; nothing when it can. */
  absent?(capability: string): string | undefined;
  /** Make the card hold these keys. Returns, for the transcript, how it did. */
  loadKeys(keys: DeliveredKeys): Promise<string>;
  /** A fresh tap: the card's next counter. */
  tap(): Promise<Tap>;
}

type KeyTuple = [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];

const ZEROS = new Uint8Array(16);
const FACTORY_KEYS: KeyTuple = [ZEROS, ZEROS, ZEROS, ZEROS, ZEROS];

export const HEX32 = /^[0-9a-fA-F]{32}$/;

/** Read the keys endpoint's answer as a card must: every key present and 16 bytes, and the URL base named. */
export function deliveredKeysFrom(answer: unknown): DeliveredKeys {
  if (!answer || typeof answer !== "object") throw new Error("the keys endpoint answered no JSON object");
  const body = answer as Record<string, unknown>;
  const version = Number(body.Version);
  if (!Number.isInteger(version) || version < 1) throw new Error("the keys endpoint named no key version");
  const keys: string[] = [];
  for (const name of ["k0", "k1", "k2", "k3", "k4"]) {
    const value = body[name];
    if (typeof value !== "string" || !HEX32.test(value)) throw new Error(`the keys endpoint delivered no 16-byte ${name}`);
    keys.push(value.toLowerCase());
  }
  const base = body.lnurlw_base ?? body.LNURLW_BASE;
  if (typeof base !== "string" || base.length === 0) throw new Error("the keys endpoint named no lnurlw_base for the card to carry");
  return { version, k0: keys[0]!, k1: keys[1]!, k2: keys[2]!, k3: keys[3]!, k4: keys[4]!, lnurlwBase: base };
}

/** Flip the last hex digit: a key of the same length that opens nothing. */
export function corruptHex(hex: string): string {
  const last = hex.slice(-1).toLowerCase();
  return `${hex.slice(0, -1)}${last === "0" ? "1" : "0"}`;
}

/**
 * A random source that restarts from its seed. A card fills five bytes of
 * every tap with numbers of its own choosing; a transcript that should read
 * the same on a rerun needs those numbers to come from the seed.
 */
export function seededRandom(seed: string): RandomSource {
  let state = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    state = (state ^ seed.charCodeAt(i)) * 0x01000193;
  }
  state = (state >>> 0) || 1;
  return {
    bytes(length: number): Uint8Array {
      const out = new Uint8Array(length);
      for (let i = 0; i < length; i += 4) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        state >>>= 0;
        out[i] = state & 0xff;
        out[i + 1] = (state >>> 8) & 0xff;
        out[i + 2] = (state >>> 16) & 0xff;
        out[i + 3] = (state >>> 24) & 0xff;
      }
      return out;
    },
  };
}

/** The model card of a journey run: its random fill bytes restart from the journey's seed. */
export function modelCardFor(uid: string, seed: string): ModelCard {
  return new ModelCard(uid, seed);
}

/**
 * A card that computes the secure chip's output from the keys it was given.
 * It stands in for a card whose programming is not under test.
 */
export class ArithmeticCard implements JourneyCard {
  readonly kind = "arithmetic";
  private keys: DeliveredKeys | null = null;
  private counter = 1;

  constructor(
    readonly uid: string,
    private readonly sun: (uid: string, counter: number, k1: string, k2: string) => { pHex: string; cHex: string },
  ) {}

  get capabilities(): readonly string[] {
    return this.keys ? ["card.provision", "card.tap"] : ["card.provision"];
  }

  async loadKeys(keys: DeliveredKeys): Promise<string> {
    this.keys = keys;
    return "adopted-keys";
  }

  async tap(): Promise<Tap> {
    if (!this.keys) throw new Error("arithmetic card holds no keys");
    const { pHex, cHex } = this.sun(this.uid, this.counter, this.keys.k1, this.keys.k2);
    this.counter += 1;
    return { p: pHex.toLowerCase(), c: cHex.toLowerCase() };
  }
}

function selectApp(card: Ntag424Card): void {
  const sw = splitResponse(card.transceive(buildIsoSelectByAid(DF_NAME_APP, 0x0c))).sw;
  if (sw !== SW_ISO_OK) throw new Error(`select application refused: SW ${sw.toString(16)}`);
}

/** Program the card the way the reference programmer does: authenticate with key 0, write the NDEF file, turn mirroring on, change keys 1 to 4 and then 0. */
function personalise(card: Ntag424Card, currentKeys: KeyTuple, newKeys: KeyTuple, keyVersion: number, urlBase: string): void {
  selectApp(card);
  const { session } = authenticateEv2First(card, 0, currentKeys[0]);

  const urlTemplate = buildBoltcardUrlTemplate(urlBase);
  const offsets = computeBoltcardSdmOffsets(urlTemplate);
  writeData(card, 2, 0, offsets.ndefBytes, "plain", session);

  changeFileSettings(
    card,
    session,
    2,
    buildChangeFileSettingsPayload({
      commMode: "plain",
      accessRights: { read: ACCESS_FREE, write: 0, readWrite: 0, change: 0 },
      sdm: {
        enabled: true,
        uidMirror: true,
        ctrMirror: true,
        ctrLimitEnabled: false,
        encFileData: false,
        asciiMode: true,
        accessRights: { metaRead: 1, fileRead: 2, ctrRet: ACCESS_NEVER },
        uidOffset: null,
        ctrOffset: null,
        piccDataOffset: offsets.piccDataOffset,
        macInputOffset: offsets.macInputOffset,
        encOffset: null,
        encLength: null,
        macOffset: offsets.macOffset,
        ctrLimit: null,
      },
    }),
  );

  for (const keyNo of [1, 2, 3, 4]) {
    changeKey(card, session, keyNo, newKeys[keyNo]!, keyVersion, currentKeys[keyNo]!);
  }
  changeKey(card, session, 0, newKeys[0], keyVersion);
}

/** Reset the card the way the reference programmer's reset flow does: mirroring off, NDEF emptied, every key back to all zeros at version 0. */
function resetToFactory(card: Ntag424Card, currentKeys: KeyTuple): void {
  selectApp(card);
  const { session } = authenticateEv2First(card, 0, currentKeys[0]);
  getFileSettings(card, 2, session);
  changeFileSettings(
    card,
    session,
    2,
    buildChangeFileSettingsPayload({
      commMode: "plain",
      accessRights: { read: ACCESS_FREE, write: ACCESS_FREE, readWrite: ACCESS_FREE, change: 0 },
      sdm: createDisabledSdm(),
    }),
  );
  writeData(card, 2, 0, new Uint8Array([0x00, 0x00]), "plain", session);
  for (const keyNo of [1, 2, 3, 4]) {
    changeKey(card, session, keyNo, ZEROS, 0, currentKeys[keyNo]!);
  }
  changeKey(card, session, 0, ZEROS, 0);
}

/**
 * The F3w NTAG 424 model (tools/ntag424), reached only through APDUs.
 * A fresh card has no NDEF file and so nothing to tap: card.tap arrives with programming.
 */
export class ModelCard implements JourneyCard {
  readonly kind = "model";
  readonly card: Ntag424Card;
  private keys: KeyTuple = FACTORY_KEYS;

  /** Without a seed the card's own random source is used: every run taps differently. */
  constructor(readonly uid: string, randomSeed?: string) {
    const rng: RandomSource | undefined = randomSeed === undefined ? undefined : seededRandom(randomSeed);
    this.card = Ntag424Card.factory({ uid, rng });
  }

  get capabilities(): readonly string[] {
    return this.card.isPersonalised() ? ["card.provision", "card.tap"] : ["card.provision"];
  }

  async loadKeys(keys: DeliveredKeys): Promise<string> {
    const newKeys: KeyTuple = [
      hexToBytes(keys.k0),
      hexToBytes(keys.k1),
      hexToBytes(keys.k2),
      hexToBytes(keys.k3),
      hexToBytes(keys.k4),
    ];
    const resetFirst = !this.card.isFresh();
    if (resetFirst) resetToFactory(this.card, this.keys);
    personalise(this.card, FACTORY_KEYS, newKeys, keys.version, keys.lnurlwBase);
    this.keys = newKeys;
    return resetFirst ? "apdu-reset-then-apdu-write" : "apdu-write";
  }

  async tap(): Promise<Tap> {
    if (!this.card.isPersonalised()) {
      throw new Error("model card is not programmed: it has no NDEF file to tap");
    }
    this.card.resetField();
    const cardUrl = tapNdefUrl(this.card);
    const url = new URL(cardUrl);
    const p = url.searchParams.get("p");
    const c = url.searchParams.get("c");
    if (!p || !c) throw new Error("model card's NDEF URL carries no p and c");
    return { p: p.toLowerCase(), c: c.toLowerCase(), url: cardUrl };
  }
}
