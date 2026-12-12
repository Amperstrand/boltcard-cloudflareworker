import { describe, expect, it } from "vitest";
import { deriveKeysFromHex } from "@ntag424/crypto";
import { handleRequest } from "../../index.js";
import { buildMacWindowData, extractUIDAndCounter, validateCmac } from "../../boltCardHelper.js";
import { buildCardTestEnv } from "../testHelpers.js";
import vectorsDoc from "../conformance/ntag424-vectors/vectors.json";
import {
  ACCESS_FREE,
  ACCESS_NEVER,
  BOLT_CARD_URI_BODY_MAC_INPUT_OFFSET,
  DF_NAME_APP,
  Ntag424Card,
  SW_ISO_OK,
  authenticateEv2First,
  buildBoltcardUrlTemplate,
  buildChangeFileSettingsPayload,
  buildIsoSelectByAid,
  buildNdefUriFile,
  changeFileSettings,
  changeKey,
  computeBoltcardSdmOffsets,
  createDeterministicRandom,
  createDisabledSdm,
  extractNdefUriFromFile,
  getFileSettings,
  getKeyVersion,
  hexToBytes,
  readData,
  splitResponse,
  tapNdefUrl,
  writeData,
  type Ntag424StateJson,
} from "../../tools/ntag424/index.js";

const ZEROS = new Uint8Array(16);
const SYNTHETIC_UID = "04a1b2c3d4e5f6";
const SYNTHETIC_ISSUER_KEY = "00000000000000000000000000000001";
const WORKER_ORIGIN = "https://boltcard.test";

interface Vector {
  id: string;
  negative?: boolean;
  input: { [k: string]: unknown };
  expected: { [k: string]: unknown };
}

const vectors = (vectorsDoc as { vectors: Vector[] }).vectors;

function selectApp(card: Ntag424Card): void {
  expect(splitResponse(card.transceive(buildIsoSelectByAid(DF_NAME_APP, 0x0c))).sw).toBe(SW_ISO_OK);
}

function personaliseCardViaApdu(
  card: Ntag424Card,
  currentKeys: [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array],
  newKeys: [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array],
  keyVersion: number,
  urlBase: string,
): void {
  selectApp(card);
  const { session } = authenticateEv2First(card, 0, currentKeys[0]);

  const urlTemplate = buildBoltcardUrlTemplate(urlBase);
  const offsets = computeBoltcardSdmOffsets(urlTemplate);
  writeData(card, 2, 0, offsets.ndefBytes, "plain", session);

  const settingsPayload = buildChangeFileSettingsPayload({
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
  });
  changeFileSettings(card, session, 2, settingsPayload);

  for (let keyNo = 4; keyNo >= 1; keyNo -= 1) {
    changeKey(card, session, keyNo, newKeys[keyNo]!, keyVersion, currentKeys[keyNo]!);
  }
  changeKey(card, session, 0, newKeys[0], keyVersion);

  const verifySession = authenticateEv2First(card, 0, newKeys[0]).session;
  const ndefBack = readData(card, 2, 0, offsets.ndefBytes.length, "mac", verifySession);
  expect(extractNdefUriFromFile(ndefBack)).toBe(urlTemplate);
}

function wipeCardViaApdu(
  card: Ntag424Card,
  currentKeys: [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array],
): void {
  selectApp(card);
  const { session } = authenticateEv2First(card, 0, currentKeys[0]);
  const settings = getFileSettings(card, 2, session);
  expect(settings.length).toBeGreaterThan(7);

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

  for (let keyNo = 4; keyNo >= 1; keyNo -= 1) {
    changeKey(card, session, keyNo, ZEROS, 0, currentKeys[keyNo]!);
  }
  changeKey(card, session, 0, ZEROS, 0);
}

function derivedTuple(
  uid: string,
  issuerKey: string,
  version: number,
): [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array] {
  const d = deriveKeysFromHex(uid, issuerKey, version);
  return [
    hexToBytes(d.k0),
    hexToBytes(d.k1),
    hexToBytes(d.k2),
    hexToBytes(d.k3),
    hexToBytes(d.k4),
  ];
}

function flipLastHexChar(hex: string): string {
  const last = hex.slice(-1).toLowerCase();
  return `${hex.slice(0, -1)}${last === "0" ? "1" : "0"}`;
}

describe("NTAG 424 model: full hardware-free card lifecycle", () => {
  it("runs fresh -> personalise -> tap -> Worker accept -> tamper reject -> re-auth/key change -> wipe -> fresh", async () => {
    const card = Ntag424Card.factory({ uid: SYNTHETIC_UID });
    expect(card.isFresh()).toBe(true);
    expect(card.isPersonalised()).toBe(false);

    const factoryKeys: [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array] = [
      ZEROS,
      ZEROS,
      ZEROS,
      ZEROS,
      ZEROS,
    ];
    const v1Keys = derivedTuple(SYNTHETIC_UID, SYNTHETIC_ISSUER_KEY, 1);
    personaliseCardViaApdu(card, factoryKeys, v1Keys, 1, WORKER_ORIGIN);

    expect(card.isFresh()).toBe(false);
    expect(card.isPersonalised()).toBe(true);

    card.resetField();
    selectApp(card);
    expect(() => authenticateEv2First(card, 0, ZEROS)).toThrow(/91AE/);

    const env = buildCardTestEnv({
      uid: SYNTHETIC_UID,
      issuerKey: SYNTHETIC_ISSUER_KEY,
      balance: 50000,
    });

    card.resetField();
    const tap1Url = tapNdefUrl(card);
    const parsed1 = new URL(tap1Url);
    const p1 = parsed1.searchParams.get("p")!;
    const c1 = parsed1.searchParams.get("c")!;
    expect(p1).toMatch(/^[0-9A-F]{32}$/);
    expect(c1).toMatch(/^[0-9A-F]{16}$/);

    const extracted1 = extractUIDAndCounter(p1, env);
    expect(extracted1.success).toBe(true);
    if (!extracted1.success) return;
    expect(extracted1.uidHex).toBe(SYNTHETIC_UID);
    expect(extracted1.ctr).toBe("000001");

    const cmacCheck1 = validateCmac(
      hexToBytes(extracted1.uidHex),
      hexToBytes(extracted1.ctr),
      c1,
      v1Keys[2],
    );
    expect(cmacCheck1.cmac_validated).toBe(true);

    const resp1 = await handleRequest(new Request(tap1Url), env);
    expect(resp1.status).toBe(200);
    const body1 = (await resp1.json()) as { tag: string; k1: string; callback: string };
    expect(body1.tag).toBe("withdrawRequest");
    expect(body1.k1.toLowerCase()).toBe(c1.toLowerCase());

    const tamperedUrl = tap1Url.replace(`c=${c1}`, `c=${flipLastHexChar(c1)}`);
    const tamperedResp = await handleRequest(new Request(tamperedUrl), env);
    expect(tamperedResp.status).toBe(403);

    card.resetField();
    const tap2Url = tapNdefUrl(card);
    expect(tap2Url).not.toBe(tap1Url);
    const parsed2 = new URL(tap2Url);
    const p2 = parsed2.searchParams.get("p")!;
    const c2 = parsed2.searchParams.get("c")!;
    const extracted2 = extractUIDAndCounter(p2, env);
    expect(extracted2.success).toBe(true);
    if (extracted2.success) {
      expect(extracted2.ctr).toBe("000002");
    }
    const resp2 = await handleRequest(new Request(tap2Url), env);
    expect(resp2.status).toBe(200);
    const body2 = (await resp2.json()) as { tag: string; k1: string };
    expect(body2.k1.toLowerCase()).toBe(c2.toLowerCase());

    const v2Keys = derivedTuple(SYNTHETIC_UID, SYNTHETIC_ISSUER_KEY, 2);
    card.resetField();
    selectApp(card);
    const sV1 = authenticateEv2First(card, 0, v1Keys[0]).session;
    for (let keyNo = 4; keyNo >= 1; keyNo -= 1) {
      changeKey(card, sV1, keyNo, v2Keys[keyNo]!, 2, v1Keys[keyNo]!);
    }
    changeKey(card, sV1, 0, v2Keys[0], 2);

    card.resetField();
    selectApp(card);
    expect(() => authenticateEv2First(card, 0, v1Keys[0])).toThrow(/91AE/);
    const sV2 = authenticateEv2First(card, 0, v2Keys[0]).session;
    expect(getKeyVersion(card, 0, sV2)).toBe(2);
    expect(getKeyVersion(card, 2, sV2)).toBe(2);

    card.resetField();
    const tapV2Url = tapNdefUrl(card);
    const parsedV2 = new URL(tapV2Url);
    const pV2 = parsedV2.searchParams.get("p")!;
    const cV2 = parsedV2.searchParams.get("c")!;
    const extractedV2 = extractUIDAndCounter(pV2, env);
    expect(extractedV2.success).toBe(true);
    if (extractedV2.success) {
      const checkV2 = validateCmac(
        hexToBytes(extractedV2.uidHex),
        hexToBytes(extractedV2.ctr),
        cV2,
        v2Keys[2],
      );
      expect(checkV2.cmac_validated).toBe(true);
      const checkOldK2 = validateCmac(
        hexToBytes(extractedV2.uidHex),
        hexToBytes(extractedV2.ctr),
        cV2,
        v1Keys[2],
      );
      expect(checkOldK2.cmac_validated).toBe(false);
    }

    card.resetField();
    wipeCardViaApdu(card, v2Keys);

    expect(card.isFresh()).toBe(true);
    expect(card.isPersonalised()).toBe(false);
    card.resetField();
    selectApp(card);
    expect(() => authenticateEv2First(card, 0, v2Keys[0])).toThrow(/91AE/);
    const wipedSession = authenticateEv2First(card, 0, ZEROS).session;
    expect(getKeyVersion(card, 0, wipedSession)).toBe(0);
    expect(getFileSettings(card, 2, wipedSession).length).toBe(7);
  });

  it("boltcard preset defaults to standard empty MAC window and completes step-1 and step-2 against the Worker", async () => {
    const uid = "04c0ffee112233";
    const card = Ntag424Card.boltcard({
      uid,
      issuerKey: SYNTHETIC_ISSUER_KEY,
      urlBase: WORKER_ORIGIN,
    });
    const sdm = card.toJSON().files[1].sdm;
    expect(sdm.macInputOffset).toBe(sdm.macOffset);
    const env = buildCardTestEnv({
      uid,
      issuerKey: SYNTHETIC_ISSUER_KEY,
      balance: 25000,
    });

    const tapUrl = tapNdefUrl(card);
    const step1 = await handleRequest(new Request(tapUrl), env);
    expect(step1.status).toBe(200);
    const w = (await step1.json()) as {
      tag: string;
      callback: string;
      k1: string;
      minWithdrawable: number;
      maxWithdrawable: number;
    };
    expect(w.tag).toBe("withdrawRequest");
    expect(w.maxWithdrawable).toBeGreaterThan(0);

    const invResp = await handleRequest(new Request(`${WORKER_ORIGIN}/api/fake-invoice?amount=100`), env);
    expect(invResp.status).toBe(200);
    const { pr } = (await invResp.json()) as { pr: string };

    const cbUrl = new URL(w.callback);
    cbUrl.searchParams.set("k1", w.k1);
    cbUrl.searchParams.set("pr", pr);
    const step2 = await handleRequest(new Request(cbUrl.toString()), env);
    expect(step2.status).toBe(200);
    const cbBody = (await step2.json()) as { status: string };
    expect(cbBody.status).toBe("OK");
  });

  it("windowed-MAC boltcard (SDMMACInputOffset=7) settles step-2 under K1_FRESH=1 and exposes k1=c callback mismatch when K1_FRESH is off", async () => {
    const uid = "04c0ffee445566";
    const card = Ntag424Card.boltcard({
      uid,
      issuerKey: SYNTHETIC_ISSUER_KEY,
      urlBase: WORKER_ORIGIN,
      macInputOffset: BOLT_CARD_URI_BODY_MAC_INPUT_OFFSET,
    });

    const envDefault = buildCardTestEnv({
      uid,
      issuerKey: SYNTHETIC_ISSUER_KEY,
      balance: 25000,
    });
    const tap1 = tapNdefUrl(card);
    const tap1Url = new URL(tap1);
    const p1 = tap1Url.searchParams.get("p")!;
    const c1 = tap1Url.searchParams.get("c")!;
    const ext1 = extractUIDAndCounter(p1, envDefault);
    expect(ext1.success).toBe(true);
    if (ext1.success) {
      const k2 = derivedTuple(uid, SYNTHETIC_ISSUER_KEY, 1)[2];
      const window1 = buildMacWindowData(tap1, c1);
      expect(window1).not.toBeNull();
      expect(validateCmac(hexToBytes(ext1.uidHex), hexToBytes(ext1.ctr), c1, k2).cmac_validated).toBe(false);
      expect(validateCmac(hexToBytes(ext1.uidHex), hexToBytes(ext1.ctr), c1, k2, window1).cmac_validated).toBe(true);
    }
    const step1Default = await handleRequest(new Request(tap1), envDefault);
    expect(step1Default.status).toBe(200);
    const w1 = (await step1Default.json()) as { callback: string; k1: string };
    const inv1 = (await (
      await handleRequest(new Request(`${WORKER_ORIGIN}/api/fake-invoice?amount=100`), envDefault)
    ).json()) as { pr: string };
    const cb1 = new URL(w1.callback);
    cb1.searchParams.set("k1", w1.k1);
    cb1.searchParams.set("pr", inv1.pr);
    expect(buildMacWindowData(cb1.toString(), c1)).toBeNull();
    const step2Default = await handleRequest(new Request(cb1.toString()), envDefault);
    expect(step2Default.status).toBe(403);
    expect(((await step2Default.json()) as { status: string; reason: string }).reason).toBe(
      "CMAC validation failed",
    );

    const envFresh = buildCardTestEnv({
      uid,
      issuerKey: SYNTHETIC_ISSUER_KEY,
      balance: 25000,
      extraEnv: { K1_FRESH: "1" },
    });
    card.resetField();
    const tap2 = tapNdefUrl(card);
    const step1Fresh = await handleRequest(new Request(tap2), envFresh);
    expect(step1Fresh.status).toBe(200);
    const w2 = (await step1Fresh.json()) as { callback: string; k1: string };
    const inv2 = (await (
      await handleRequest(new Request(`${WORKER_ORIGIN}/api/fake-invoice?amount=100`), envFresh)
    ).json()) as { pr: string };
    const cb2 = new URL(w2.callback);
    cb2.searchParams.set("k1", w2.k1);
    cb2.searchParams.set("pr", inv2.pr);
    const step2Fresh = await handleRequest(new Request(cb2.toString()), envFresh);
    expect(step2Fresh.status).toBe(200);
    expect(((await step2Fresh.json()) as { status: string }).status).toBe("OK");
  });
});

describe("NTAG 424 model: taps against vendored ntag424-vectors", () => {
  const sdmFullPositive = vectors.filter(
    (v) => v.input.op === "sdm_full" && !v.negative,
  );

  for (const v of sdmFullPositive) {
    const ctrLe = hexToBytes(v.expected.counter_bytes as string);
    const ctrVal = (ctrLe[0] ?? 0) | ((ctrLe[1] ?? 0) << 8) | ((ctrLe[2] ?? 0) << 16);
    if (ctrVal === 0) continue;

    it(`reproduces vector ${v.id} through APDU tapNdefUrl`, () => {
      const uid = v.expected.uid as string;
      const decryptedP = hexToBytes(v.expected.decrypted_p as string);
      const padding5 = decryptedP.subarray(11, 16);
      const pad16 = new Uint8Array(16);
      pad16.set(padding5, 0);

      const urlTemplate = buildBoltcardUrlTemplate("https://vector.test");
      const offsets = computeBoltcardSdmOffsets(urlTemplate);
      const state: Ntag424StateJson = Ntag424Card.factory({ uid }).toJSON();
      state.keysHex[1] = v.input.k1 as string;
      state.keysHex[2] = v.input.k2 as string;
      const ndefData = new Uint8Array(state.files[1].size);
      ndefData.set(buildNdefUriFile(urlTemplate), 0);
      state.files[1].dataHex = Array.from(ndefData, (b) => b.toString(16).padStart(2, "0")).join("");
      state.files[1].sdmReadCtr = ctrVal - 1;
      state.files[1].sdm = {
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
        macInputOffset: offsets.macOffset,
        encOffset: null,
        encLength: null,
        macOffset: offsets.macOffset,
        ctrLimit: null,
      };

      const card = Ntag424Card.fromJSON(state, createDeterministicRandom([pad16]));
      const tapped = new URL(tapNdefUrl(card));
      expect(tapped.searchParams.get("p")!.toLowerCase()).toBe(v.input.p);
      expect(tapped.searchParams.get("c")!.toLowerCase()).toBe(v.input.c);
    });
  }
});
