// The cards a journey runs on. A card is asked for one thing before any tap:
// that it holds the keys the Worker delivered (loadKeys). How it comes to hold
// them is the executor's business and is written into the transcript.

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
  hexToBytes,
  splitResponse,
  tapNdefUrl,
  writeData,
} from "../../tools/ntag424/index.js";

export interface Tap {
  p: string;
  c: string;
}

/** The keys the Worker's keys endpoint delivers: K0 to K4 (hex) and the key version. */
export interface DeliveredKeys {
  version: number;
  k0: string;
  k1: string;
  k2: string;
  k3: string;
  k4: string;
}

export interface JourneyCard {
  /** Goes into the transcript. */
  readonly kind: string;
  readonly uid: string;
  readonly capabilities: readonly string[];
  /** Make the card hold these keys. Returns, for the transcript, how it did. */
  loadKeys(keys: DeliveredKeys): string;
  /** A fresh tap: the card's next counter. */
  tap(): Tap;
}

type KeyTuple = [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];

/** The model card of a journey run: its random fill bytes restart from the journey's seed. */
export function modelCardFor(uid: string, seed: string): ModelCard {
  return new ModelCard(uid, seed);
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

const ZEROS = new Uint8Array(16);
const FACTORY_KEYS: KeyTuple = [ZEROS, ZEROS, ZEROS, ZEROS, ZEROS];

/** The NDEF URL template of the model card. A reserved top-level domain: the Worker is reached through the journey's own paths. */
export const MODEL_URL_BASE = "https://boltcard.example";

export const HEX32 = /^[0-9a-fA-F]{32}$/;

/** Read the keys endpoint's answer as a card must: every key present and 16 bytes. */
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
  return { version, k0: keys[0]!, k1: keys[1]!, k2: keys[2]!, k3: keys[3]!, k4: keys[4]! };
}

/** Flip the last hex digit: a key of the same length that opens nothing. */
export function corruptHex(hex: string): string {
  const last = hex.slice(-1).toLowerCase();
  return `${hex.slice(0, -1)}${last === "0" ? "1" : "0"}`;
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

  loadKeys(keys: DeliveredKeys): string {
    this.keys = keys;
    return "adopted-keys";
  }

  tap(): Tap {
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

/** Program the card the way a programmer does: authenticate with key 0, write the NDEF file, turn SDM on, change every key. */
function personalise(card: Ntag424Card, currentKeys: KeyTuple, newKeys: KeyTuple, keyVersion: number): void {
  selectApp(card);
  const { session } = authenticateEv2First(card, 0, currentKeys[0]);

  const urlTemplate = buildBoltcardUrlTemplate(MODEL_URL_BASE);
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

  for (let keyNo = 4; keyNo >= 1; keyNo -= 1) {
    changeKey(card, session, keyNo, newKeys[keyNo]!, keyVersion, currentKeys[keyNo]!);
  }
  changeKey(card, session, 0, newKeys[0], keyVersion);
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

  loadKeys(keys: DeliveredKeys): string {
    const newKeys: KeyTuple = [
      hexToBytes(keys.k0),
      hexToBytes(keys.k1),
      hexToBytes(keys.k2),
      hexToBytes(keys.k3),
      hexToBytes(keys.k4),
    ];
    personalise(this.card, this.keys, newKeys, keys.version);
    this.keys = newKeys;
    return "apdu-write";
  }

  tap(): Tap {
    if (!this.card.isPersonalised()) {
      throw new Error("model card is not programmed: it has no NDEF file to tap");
    }
    this.card.resetField();
    const url = new URL(tapNdefUrl(this.card));
    const p = url.searchParams.get("p");
    const c = url.searchParams.get("c");
    if (!p || !c) throw new Error("model card's NDEF URL carries no p and c");
    return { p: p.toLowerCase(), c: c.toLowerCase() };
  }
}
