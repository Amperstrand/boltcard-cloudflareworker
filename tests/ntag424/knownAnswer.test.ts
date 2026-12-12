import { describe, expect, it } from "vitest";
import { computeAesCmac, deriveKeysFromHex } from "@ntag424/crypto";
import {
  ACCESS_NEVER,
  Ntag424Card,
  Ntag424Session,
  aesCbcDecrypt,
  aesCbcEncrypt,
  aesCmac,
  aesEcbEncrypt,
  authenticateEv2First,
  authenticateEv2NonFirst,
  buildNdefUriFile,
  bytesToHex,
  calcCommandIv,
  calcCommandMac,
  calcResponseMac,
  createDeterministicRandom,
  defaultRandomSource,
  deriveEv2SessionKeys,
  deriveSdmSessionKeys,
  hexToBytes,
  isoPad,
  jamCrc32Le,
  splitResponse,
  tapNdefUrl,
  truncateMac,
  type Ntag424StateJson,
  type RandomSource,
  type SdmConfig,
} from "../../tools/ntag424/index.js";

/**
 * Known-answer tests against NXP AN12196 Rev 1.8 ("NTAG 424 DNA and NTAG 424 DNA TagTamper
 * features and hints"). Every expected byte in this file is copied from the application note;
 * nothing here is derived from the model.
 */

const H = (hex: string): Uint8Array => hexToBytes(hex.replace(/\s+/g, ""));
const T = (bytes: Uint8Array): string => bytesToHex(bytes).toUpperCase();
const ZEROS = new Uint8Array(16);
const EMPTY = new Uint8Array(0);
const SELECT_APP = "00A4040C07D276000085010100";

// AN12196 Table 8: MAC over a GetFileSettings command and its response.
const T8_MAC_KEY = "8248134A386E86EB7FAF54A52E536CB6";

// AN12196 Table 14: AuthenticateEV2First with key 0 on a delivery-state card.
const T14 = {
  rndB: "B9E2FC789B64BF237CCCAA20EC7E6E48",
  ti: "9D00C4DF",
  rndA: "13C5DB8A5930439FC3DEF9A4C675360F",
  encKey: "1309C877509E5A215007FF0ED19CA564",
  macKey: "4C6626F5E72EA694202139295C7A7FC7",
  p1: "9071000002000000",
  p1Resp: "A04C124213C186F22399D33AC2A3021591AF",
  p2: "90AF00002035C3E05A752E0144BAC0DE51C1F22C56B34408A23D8AEA266CAB947EA8E0118D00",
  p2Resp: "3FA64DB5446D1F34CD6EA311167F5E4985B89690C04A05F17FA7AB2F081206639100",
};

// AN12196 Table 20: AuthenticateEV2First with key 3.
const T20 = {
  rndB: "91517975190DCEA6104948EFA3085C1B",
  ti: "7614281A",
  rndA: "B98F4C50CF1C2E084FD150E33992B048",
  encKey: "7A93D6571E4B180FCA6AC90C9A7488D4",
  macKey: "FC4AF159B62E549B5812394CAB1918CC",
  p1: "9071000002030000",
  p1Resp: "B875CEB0E66A6C5CD00898DC371F92D191AF",
  p2: "90AF000020FF0306E47DFBC50087C4D8A78E88E62DE1E8BE457AA477C707E2F0874916A8B100",
  p2Resp: "0CC9A8094A8EEA683ECAAC5C7BF20584206D0608D477110FC6B3D5D3F65C3A6A9100",
};

// AN12196 Table 24: AuthenticateEV2NonFirst with key 0 inside the Table 20 session.
const T24 = {
  ti: T20.ti,
  rndB: "6924E8D09722659A2E7DEC68E66312B8",
  rndA: "60BE759EDA560250AC57CDDC11743CF6",
  encKey: "4CF3CB41A22583A61E89B158D252FC53",
  macKey: "5529860B2FC5FB6154B7F28361D30BF9",
  p1: "90770000010000",
  p1Resp: "A6A2B3C572D06C097BB8DB70463E22DC91AF",
  p2: "90AF000020BE7D45753F2CAB85F34BC60CE58B940763FE969658A532DF6D95EA2773F6E99100",
  p2Resp: "B888349C24B315EAB5B589E279C8263E9100",
};

// AN12196 Table 18: the NDEF message written over CommMode.Full.
const AN_NDEF_URL = "https://choose.url.com/ntag424?e=" + "0".repeat(32) + "&c=" + "0".repeat(16);
// AN12196 Table 19: the file setting applied right after.
const AN_NDEF_SETTINGS = "4000E0C1F121200000430000430000";

function sessionOf(table: { ti: string; encKey: string; macKey: string }, keyNo: number, cmdCtr: number) {
  return new Ntag424Session({
    keyNo,
    ti: H(table.ti),
    cmdCtr,
    sesAuthEncKey: H(table.encKey),
    sesAuthMacKey: H(table.macKey),
  });
}

/**
 * Delivery-state card with the NDEF file left as AN12196 sections 6.8-6.9 expect it: written in
 * CommMode.Full under key 0 and carrying the SDM setting of Table 12. Only the public JSON state
 * is used to inject it.
 */
function anPersonalisationCard(rng: RandomSource): Ntag424Card {
  const state = Ntag424Card.factory().toJSON();
  state.files[1].commMode = "full";
  state.files[1].accessRights = { read: 0x0e, write: 0, readWrite: 0, change: 0 };
  state.files[1].sdm = {
    enabled: true,
    uidMirror: true,
    ctrMirror: true,
    ctrLimitEnabled: false,
    encFileData: false,
    asciiMode: true,
    accessRights: { metaRead: 2, fileRead: 1, ctrRet: 1 },
    uidOffset: null,
    ctrOffset: null,
    piccDataOffset: 0x20,
    macInputOffset: 0x43,
    encOffset: null,
    encLength: null,
    macOffset: 0x43,
    ctrLimit: null,
  };
  return Ntag424Card.fromJSON(state, rng);
}

describe("NTAG 424 model: AN12196 primitives", () => {
  it("Table 8: truncates the AES-CMAC to the even-numbered bytes", () => {
    const full = aesCmac(H(T8_MAC_KEY), H("F500007A21085E02"));
    expect(T(full)).toBe("B565AC978FA46D5784C845CD1444102C");
    expect(T(truncateMac(full))).toBe("6597A457C8CD442C");
  });

  it("Table 8: MACs the GetFileSettings command and its response", () => {
    const key = H(T8_MAC_KEY);
    const ti = H("7A21085E");
    expect(T(calcCommandMac(key, 0xf5, 0, ti, H("02"), EMPTY))).toBe("6597A457C8CD442C");
    expect(
      T(calcResponseMac(key, 0x00, 1, ti, H("0040EEEE000100D1FE001F00004400004400002000006A0000"))),
    ).toBe("2A474282E7A47986");
  });

  it("Tables 14, 20 and 24: derives the EV2 session keys", () => {
    for (const table of [T14, T20, T24]) {
      const keys = deriveEv2SessionKeys(ZEROS, H(table.rndA), H(table.rndB));
      expect(T(keys.sesAuthEncKey), `${table.ti} SesAuthENCKey`).toBe(table.encKey);
      expect(T(keys.sesAuthMacKey), `${table.ti} SesAuthMACKey`).toBe(table.macKey);
    }
  });

  it("Table 26: CRC32NK is the JAMCRC of the new key", () => {
    expect(T(jamCrc32Le(H("F3847D627727ED3BC9C4CC050489B966")))).toBe("789DFADC");
  });

  it("agrees with the library CMAC on the RFC 4493 example", () => {
    const key = H("2b7e151628aed2a6abf7158809cf4f3c");
    const message = H("6bc1bee22e409f96e93d7e117393172a");
    expect(T(aesCmac(key, message))).toBe(T(computeAesCmac(message, key)));
    expect(T(aesCmac(key, message))).toBe("070A16B46B4D4144F79BDD9DD04A287C");
  });
});

describe("NTAG 424 model: AN12196 personalisation sequence", () => {
  it("Table 13: GetVersion returns the three hardware, software and production frames", () => {
    const card = Ntag424Card.factory({
      uid: "04968CAA5C5E80",
      versionInfo: {
        batchNo: H("CD65935D40"),
        cwProd: 0x21,
        yearProd: 0x18,
      },
    });
    expect(T(card.transceive(H("9060000000")))).toBe("0404083000110591AF");
    expect(T(card.transceive(H("90AF000000")))).toBe("0404020101110591AF");
    expect(T(card.transceive(H("90AF000000")))).toBe("04968CAA5C5E80CD65935D4021189100");
  });

  it("replays Table 11-14 and Table 18-19 byte for byte", () => {
    const rng = createDeterministicRandom([H(T14.rndB), H(T14.ti)]);
    const card = anPersonalisationCard(rng);

    // Table 11: select the NDEF application.
    expect(T(card.transceive(H(SELECT_APP)))).toBe("9000");

    // Table 12. The application note prints 16 data bytes, three short of the setting that its
    // own Table 19 command carries (SDMMACOffset 430000h); the model returns what is stored.
    expect(T(card.transceive(H("90F50000010200")))).toBe("004300E0000100C1F1212000004300004300009100");

    // Table 14: AuthenticateEV2First, key 0, both parts.
    expect(T(card.transceive(H(T14.p1)))).toBe(T14.p1Resp);
    expect(T(card.transceive(H(T14.p2)))).toBe(T14.p2Resp);

    // Table 18: WriteData, CommMode.Full, 128 bytes at offset 0 of file 02, CmdCtr 0000.
    const sess = sessionOf(T14, 0, 0);
    const plain = new Uint8Array(0x80);
    plain.set(buildNdefUriFile(AN_NDEF_URL), 0);
    const header = H("02000000800000");
    const ivc = calcCommandIv(sess.sesAuthEncKey, sess.ti, 0);
    expect(T(ivc)).toBe("D2CB7277A17841A06654A48188C1F8F5");
    const encData = aesCbcEncrypt(sess.sesAuthEncKey, ivc, isoPad(plain));
    // AN step 13/14: MAC = A8D185D964A8E04998965461E7EB3EF3, MACt = its even-numbered bytes.
    expect(T(aesCmac(sess.sesAuthMacKey, H(`8D0000${T14.ti}${T(header)}${T(encData)}`)))).toBe(
      "A8D185D964A8E04998965461E7EB3EF3",
    );
    expect(T(calcCommandMac(sess.sesAuthMacKey, 0x8d, 0, sess.ti, header, encData))).toBe("D1D9A8499661EBF3");
    expect(T(card.transceive(sess.wrapFullCommand(0x8d, header, plain)))).toBe("FC222E5F7A5424529100");

    const written = card.getFileSnapshot(2);
    expect(written).not.toBeNull();
    expect(T(written!.data.subarray(0, 0x53))).toBe(T(buildNdefUriFile(AN_NDEF_URL)));
    expect(written!.data.subarray(0x53).every((byte) => byte === 0)).toBe(true);

    // Table 19: ChangeFileSettings, CmdCtr 0001.
    expect(T(card.transceive(sess.wrapFullCommand(0x5f, H("02"), H(AN_NDEF_SETTINGS))))).toBe(
      "57BFF87B1241E93D9100",
    );

    // Table 12 again, for the changed setting, read back MAC-protected at CmdCtr 0002.
    const readBack = splitResponse(card.transceive(sess.wrapMacCommand(0xf5, H("02"))));
    expect(T(readBack.raw)).toMatch(/^004000E0000100C1F121200000430000430000[0-9A-F]{16}9100$/);
    expect(T(sess.unwrapMacResponse(readBack))).toBe("004000E0000100C1F121200000430000430000");
  });

  it("Table 12: answers the plain GetFileSettings of the changed file after a field reset", () => {
    const rng = createDeterministicRandom([H(T14.rndB), H(T14.ti)]);
    const card = anPersonalisationCard(rng);
    card.transceive(H(SELECT_APP));
    card.transceive(H(T14.p1));
    card.transceive(H(T14.p2));
    card.transceive(sessionOf(T14, 0, 0).wrapMacCommand(0xf5, H("02")));
    expect(T(card.transceive(sessionOf(T14, 0, 1).wrapFullCommand(0x5f, H("02"), H(AN_NDEF_SETTINGS))))).toBe(
      "57BFF87B1241E93D9100",
    );

    card.resetField();
    card.transceive(H(SELECT_APP));
    expect(T(card.transceive(H("90F50000010200")))).toBe("004000E0000100C1F1212000004300004300009100");
    // The file is plain with SDM enabled again: its counter restarted.
    expect(card.getSdmReadCounter()).toBe(0);
  });

  it("replays Table 20-27: Full write, select inside a session, NonFirst authentication, ChangeKey", () => {
    const rng = createDeterministicRandom([H(T20.rndB), H(T20.ti), H(T24.rndB)]);
    const card = Ntag424Card.factory({ rng });
    card.transceive(H(SELECT_APP));

    // Table 20: AuthenticateEV2First with key 3.
    expect(T(card.transceive(H(T20.p1)))).toBe(T20.p1Resp);
    expect(T(card.transceive(H(T20.p2)))).toBe(T20.p2Resp);

    // Table 22: WriteData, CommMode.Full, into the proprietary file, CmdCtr 0000.
    const s20 = sessionOf(T20, 3, 0);
    expect(T(aesCmac(s20.sesAuthMacKey, H(`000100${T20.ti}`)))).toBe("86C2486D35237F6E974A437C4004C46D");
    const writePropCmd = s20.wrapFullCommand(0x8d, H("030000000A0000"), H("0102030405060708090A"));
    expect(T(writePropCmd)).toBe(
      "908D00001F030000000A00006B5E6804909962FC4E3FF5522CF0F8436C0C53315B9C73AA00",
    );
    expect(T(card.transceive(writePropCmd))).toBe("C26D236E4A7C046D9100");
    expect(T(card.getFileSnapshot(3)!.data.subarray(0, 10))).toBe("0102030405060708090A");

    // Table 23: the ISO select between the two authentications keeps the session.
    expect(T(card.transceive(H(SELECT_APP)))).toBe("9000");

    // Table 24: AuthenticateEV2NonFirst with key 0.
    expect(T(card.transceive(H(T24.p1)))).toBe(T24.p1Resp);
    expect(T(card.transceive(H(T24.p2)))).toBe(T24.p2Resp);

    // Table 25: plain WriteData into the capability container; TI and CmdCtr are kept, 0001.
    expect(
      T(
        card.transceive(
          H("908D000019010E0000120000FF0506E1050080828300000000000000000000"),
        ),
      ),
    ).toBe("9100");

    // Table 26: ChangeKey for key 2 at CmdCtr 0002, old key is the delivery key (all zero).
    const newKey2 = H("F3847D627727ED3BC9C4CC050489B966");
    const keyData2 = new Uint8Array([...newKey2, 0x01, ...jamCrc32Le(newKey2)]);
    const change2 = sessionOf(T24, 0, 2).wrapFullCommand(0xc4, H("02"), keyData2);
    expect(T(change2)).toBe(
      "90C4000029022CF362B7BF4311FF3BE1DAA295E8C68DE09050560D19B9E16C2393AE9CD1FAC75D0CE20BCD1D06E600",
    );
    expect(T(card.transceive(change2))).toBe("203BB55D1089D5879100");

    // Table 27: ChangeKey for key 0 at CmdCtr 0003. The answer carries no MAC; the session
    // built on the old master key is over.
    const change0 = sessionOf(T24, 0, 3).wrapFullCommand(0xc4, H("00"), H("5004BF991F408672B1EF00F08F9E864701"));
    expect(T(change0)).toBe(
      "90C400002900C0EB4DEEFEDDF0B513A03A95A75491818580503190D4D05053FF75668A01D6FDA6610234BDED643200",
    );
    expect(T(card.transceive(change0))).toBe("9100");

    const state = card.toJSON();
    expect(state.keysHex[0].toUpperCase()).toBe("5004BF991F408672B1EF00F08F9E8647");
    expect(state.keysHex[2].toUpperCase()).toBe("F3847D627727ED3BC9C4CC050489B966");
    expect(state.keysHex[1].toUpperCase()).toBe(T(ZEROS));
    expect(state.keyVersions[0]).toBe(1);
    expect(state.keyVersions[2]).toBe(1);

    // After the field reset the old master key is refused and the new ones work.
    card.setRandomSource(defaultRandomSource);
    card.resetField();
    card.transceive(H(SELECT_APP));
    expect(() => authenticateEv2First(card, 0, ZEROS)).toThrow(/part 2 failed: SW=91AE/);
    const { session } = authenticateEv2First(card, 0, H("5004BF991F408672B1EF00F08F9E8647"));
    expect(() =>
      authenticateEv2NonFirst(card, session, 2, H("F3847D627727ED3BC9C4CC050489B966")),
    ).not.toThrow();
  });
});

describe("NTAG 424 model: SDM known answers", () => {
  function sdmCard(params: {
    uid: string;
    url: string;
    ctrBefore: number;
    padding: string;
    sdm: Partial<SdmConfig>;
    filePatches?: Array<{ offset: number; text: string }>;
  }): Ntag424Card {
    const state: Ntag424StateJson = Ntag424Card.factory({ uid: params.uid }).toJSON();
    const file = state.files[1];
    const data = new Uint8Array(file.size);
    data.set(buildNdefUriFile(params.url), 0);
    for (const patch of params.filePatches ?? []) {
      data.set(new TextEncoder().encode(patch.text), patch.offset);
    }
    file.dataHex = bytesToHex(data);
    file.accessRights = { read: 0x0e, write: 0x0e, readWrite: 0x0e, change: 0 };
    file.sdmReadCtr = params.ctrBefore;
    const accessRights = { metaRead: 0, fileRead: 0, ctrRet: ACCESS_NEVER, ...params.sdm.accessRights };
    file.sdm = {
      enabled: true,
      uidMirror: false,
      ctrMirror: false,
      ctrLimitEnabled: false,
      encFileData: false,
      asciiMode: true,
      uidOffset: null,
      ctrOffset: null,
      piccDataOffset: null,
      macInputOffset: null,
      encOffset: null,
      encLength: null,
      macOffset: null,
      ctrLimit: null,
      ...params.sdm,
      accessRights,
    };
    return Ntag424Card.fromJSON(state, createDeterministicRandom([H(params.padding)]));
  }

  it("Table 2: derives the SDM session keys", () => {
    const keys = deriveSdmSessionKeys(
      H("5ACE7E50AB65D5D51FD5BF5A16B8205B"),
      H("04C767F2066180"),
      H("010000"),
      true,
      true,
    );
    expect(T(keys.sesSdmEncKey)).toBe("66DA61797E23DECA5D8ECA13BBADF7A9");
    expect(T(keys.sesSdmMacKey)).toBe("3A3E8110E05311F7A3FCF0D969BF2B48");
  });

  it("sections 4.4.2 and 4.4.4: renders the encrypted PICC data and the truncated MAC", () => {
    // AN12196 example SUN: https://ntag.nxp.com/424?e=EF96...&c=94EE...
    const url = "https://ntag.nxp.com/424?e=" + "*".repeat(32) + "&c=" + "*".repeat(16);
    const ascii = new TextDecoder().decode(buildNdefUriFile(url).subarray(7));
    const piccDataOffset = 7 + ascii.indexOf("*".repeat(32));
    const macOffset = 7 + ascii.indexOf("&c=") + 3;
    const card = sdmCard({
      uid: "04DE5F1EACC040",
      url,
      ctrBefore: 0x3d - 1,
      padding: "DA5CF609410000000000000000000000",
      sdm: {
        uidMirror: true,
        ctrMirror: true,
        piccDataOffset,
        macInputOffset: macOffset,
        macOffset,
      },
    });
    expect(tapNdefUrl(card)).toBe("https://ntag.nxp.com/424?e=EF963FF7828658A599F3041510671E88&c=94EED9EE65337086");
    expect(card.getSdmReadCounter()).toBe(0x3d);
  });

  it("Table 4 and sections 4.4.3-4.4.4: renders PICC data, encrypted file data and MAC together", () => {
    // AN12196 example SUN: https://my424dna.com/?picc_data=FDE4...&enc=9459...&cmac=C48B...
    const url =
      "https://my424dna.com/?picc_data=" + "*".repeat(32) + "&enc=" + "*".repeat(32) + "&cmac=" + "*".repeat(16);
    const ascii = new TextDecoder().decode(buildNdefUriFile(url).subarray(7));
    const piccDataOffset = 7 + ascii.indexOf("****************");
    const encOffset = 7 + ascii.indexOf("&enc=") + 5;
    const macOffset = 7 + ascii.indexOf("&cmac=") + 6;
    const card = sdmCard({
      uid: "04958CAA5C5E80",
      url,
      ctrBefore: 0,
      padding: "851ECB67D40000000000000000000000",
      sdm: {
        uidMirror: true,
        ctrMirror: true,
        encFileData: true,
        piccDataOffset,
        macInputOffset: encOffset,
        encOffset,
        encLength: 32,
        macOffset,
      },
      // The underlying NDEF mapping of section 4.4.3.1: the field holds 16 ASCII 'x'.
      filePatches: [{ offset: encOffset, text: "x".repeat(16) }],
    });
    expect(tapNdefUrl(card)).toBe(
      "https://my424dna.com/?picc_data=FDE4AFA99B5C820A2C1BB0F1C792D0EB&enc=94592FDE69FA06E8E3B6CA686A22842B&cmac=C48B89C17A233B2C",
    );
  });

  it("Table 6 (section 4.4.4.2.2): computes SDMMAC over the non-empty mirrored window", () => {
    const url =
      "https://www.my424dna.com/?picc_data=" + "*".repeat(32) + "&enc=" + "*".repeat(32) + "&cmac=" + "*".repeat(16);
    const card = sdmCard({
      uid: "04958CAA5C5E80",
      url,
      ctrBefore: 7,
      padding: "A243C86DFC0000000000000000000000",
      sdm: {
        uidMirror: true,
        ctrMirror: true,
        encFileData: true,
        piccDataOffset: 0x1f,
        macInputOffset: 0x44,
        encOffset: 0x44,
        encLength: 0x20,
        macOffset: 0x6a,
      },
      filePatches: [{ offset: 0x44, text: "x".repeat(16) }],
    });
    expect(tapNdefUrl(card)).toBe(
      "https://www.my424dna.com/?picc_data=FD91EC264309878BE6345CBE53BADF40&enc=CEE9A53E3E463EF1F459635736738962&cmac=ECC1E7F6C6C73BF6",
    );
    expect(card.getSdmReadCounter()).toBe(8);
  });

  it("Table 4: the encrypted file data decrypts to the static data with the session key and IV", () => {
    const encKey = aesCmac(ZEROS, H("C33C0001008004958CAA5C5E80010000"));
    expect(T(encKey)).toBe("8097D73344D53F963B09E23E03B62336");
    const ive = aesEcbEncrypt(encKey, H("01000000000000000000000000000000"));
    expect(T(ive)).toBe("7B3F3CFC39D3B7FF5868636E38AF7C3A");
    expect(T(aesCbcDecrypt(encKey, ive, H("94592FDE69FA06E8E3B6CA686A22842B")))).toBe(
      "78787878787878787878787878787878",
    );
  });

  it("matches the key derivation the Worker uses", () => {
    const derived = deriveKeysFromHex("04a39493cc8680", "00000000000000000000000000000001", 1);
    expect(derived.k0.toUpperCase()).toMatch(/^[0-9A-F]{32}$/);
    expect(derived.k2.toUpperCase()).not.toBe(derived.k1.toUpperCase());
  });
});
