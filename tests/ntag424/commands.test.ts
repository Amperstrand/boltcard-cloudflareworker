import { describe, expect, it } from "vitest";
import {
  ACCESS_FREE,
  ACCESS_NEVER,
  AUTH_DELAY_SEQ_THRESHOLD,
  DF_NAME_APP,
  DF_NAME_PICC,
  FID_APP,
  FID_CC,
  FID_MF,
  FID_NDEF,
  FID_PROPRIETARY,
  INS_ADDITIONAL_FRAME,
  INS_AUTH_EV2_FIRST,
  INS_AUTH_EV2_NON_FIRST,
  INS_CHANGE_FILE_SETTINGS,
  INS_CHANGE_KEY,
  INS_GET_CARD_UID,
  INS_GET_FILE_COUNTERS,
  INS_GET_FILE_SETTINGS,
  INS_GET_KEY_VERSION,
  INS_GET_VERSION,
  INS_READ_DATA,
  INS_READ_SIG,
  INS_SET_CONFIGURATION,
  INS_WRITE_DATA,
  Ntag424Card,
  SW_ADDITIONAL_FRAME,
  SW_AUTHENTICATION_DELAY,
  SW_AUTHENTICATION_ERROR,
  SW_BOUNDARY_ERROR,
  SW_COMMAND_ABORTED,
  SW_COMMAND_NOT_FOUND,
  SW_FILE_NOT_FOUND,
  SW_ILLEGAL_COMMAND_CODE,
  SW_INTEGRITY_ERROR,
  SW_ISO_CLA_NOT_SUPPORTED,
  SW_ISO_CONDITIONS_NOT_SATISFIED,
  SW_ISO_FILE_NOT_FOUND,
  SW_ISO_INS_NOT_SUPPORTED,
  SW_ISO_LC_INCONSISTENT,
  SW_ISO_OK,
  SW_ISO_SECURITY_NOT_SATISFIED,
  SW_ISO_WRONG_LENGTH,
  SW_ISO_WRONG_OFFSET,
  SW_ISO_WRONG_P1P2,
  SW_LENGTH_ERROR,
  SW_NO_SUCH_KEY,
  SW_OK,
  SW_PARAMETER_ERROR,
  SW_PERMISSION_DENIED,
  ZERO_IV,
  aesCbcDecrypt,
  aesCbcEncrypt,
  authenticateEv2First,
  authenticateEv2NonFirst,
  buildChangeFileSettingsPayload,
  buildIsoReadBinary,
  buildIsoSelectByAid,
  buildIsoSelectFile,
  buildIsoUpdateBinary,
  buildNativeApdu,
  buildNdefUriFile,
  bytesToHex,
  changeFileSettings,
  changeKey,
  concatBytes,
  createDisabledSdm,
  getCardUid,
  getFileCounters,
  getFileSettings,
  getKeyVersion,
  getVersion,
  hexToBytes,
  readData,
  readSig,
  rotLeft1,
  setConfiguration,
  splitResponse,
  tapNdefUrl,
  writeData,
  writeU24Le,
} from "../../tools/ntag424/index.js";

const H = (hex: string): Uint8Array => hexToBytes(hex.replace(/\s+/g, ""));
const ZEROS = new Uint8Array(16);
const KEY_A = H("11223344556677889900aabbccddeeff");
const KEY_B = H("ffeeddccbbaa00998877665544332211");
const KEY_C = H("0102030405060708090a0b0c0d0e0f10");

function selectApp(card: Ntag424Card): void {
  const resp = splitResponse(card.transceive(buildIsoSelectByAid(DF_NAME_APP, 0x0c)));
  expect(resp.sw).toBe(SW_ISO_OK);
}

function flipTrailingMacByte(apdu: Uint8Array): Uint8Array {
  const mutated = apdu.slice();
  const idx = mutated.length - 2;
  mutated[idx] = (mutated[idx] ?? 0) ^ 0x01;
  return mutated;
}

describe("NTAG 424 model: APDU framing and ISO 7816-4 commands", () => {
  it("rejects unknown CLA and INS codes", () => {
    const card = Ntag424Card.factory();
    expect(splitResponse(card.transceive(H("80A4040C00"))).sw).toBe(SW_ISO_CLA_NOT_SUPPORTED);
    expect(splitResponse(card.transceive(H("00EE000000"))).sw).toBe(SW_ISO_INS_NOT_SUPPORTED);
    expect(splitResponse(card.transceive(H("90EE000000"))).sw).toBe(SW_ILLEGAL_COMMAND_CODE);
    expect(splitResponse(card.transceive(H("00A4"))).sw).toBe(SW_ISO_WRONG_LENGTH);
  });

  it("ISOSelectFile selects PICC, application and EFs without dropping an active session", () => {
    const card = Ntag424Card.factory();
    expect(splitResponse(card.transceive(buildIsoSelectByAid(DF_NAME_PICC, 0x0c))).sw).toBe(SW_ISO_OK);
    expect(splitResponse(card.transceive(buildIsoSelectFile(FID_CC))).sw).toBe(SW_ISO_FILE_NOT_FOUND);

    expect(splitResponse(card.transceive(buildIsoSelectByAid(DF_NAME_APP, 0x00))).sw).toBe(SW_ISO_OK);
    expect(splitResponse(card.transceive(buildIsoSelectFile(FID_CC))).sw).toBe(SW_ISO_OK);
    expect(splitResponse(card.transceive(buildIsoSelectFile(FID_NDEF))).sw).toBe(SW_ISO_OK);
    expect(splitResponse(card.transceive(buildIsoSelectFile(FID_PROPRIETARY))).sw).toBe(SW_ISO_OK);

    expect(splitResponse(card.transceive(H("00A4000C023F00"))).sw).toBe(SW_ISO_OK);
    expect(splitResponse(card.transceive(H("00A4010C02E110"))).sw).toBe(SW_ISO_OK);
    expect(splitResponse(card.transceive(H("00A4000C"))).sw).toBe(SW_ISO_OK);
    expect(splitResponse(card.transceive(H("00A4030C"))).sw).toBe(SW_ISO_OK);

    selectApp(card);
    const { session } = authenticateEv2First(card, 0, ZEROS);
    expect(splitResponse(card.transceive(buildIsoSelectByAid(DF_NAME_PICC, 0x0c))).sw).toBe(SW_ISO_OK);
    expect(splitResponse(card.transceive(buildIsoSelectByAid(DF_NAME_APP, 0x0c))).sw).toBe(SW_ISO_OK);
    expect(getKeyVersion(card, 0, session)).toBe(0);
  });

  it("ISOSelectFile rejects invalid P1, P2, length and unknown targets", () => {
    const card = Ntag424Card.factory();
    selectApp(card);
    expect(splitResponse(card.transceive(H("00A4040407D276000085010100"))).sw).toBe(SW_ISO_WRONG_P1P2);
    expect(splitResponse(card.transceive(H("00A4050C02E104"))).sw).toBe(SW_ISO_WRONG_P1P2);
    expect(splitResponse(card.transceive(H("00A4020C01E1"))).sw).toBe(SW_ISO_LC_INCONSISTENT);
    expect(splitResponse(card.transceive(H("00A4040C0701020304050607"))).sw).toBe(SW_ISO_FILE_NOT_FOUND);
    expect(splitResponse(card.transceive(H("00A4020C029999"))).sw).toBe(SW_ISO_FILE_NOT_FOUND);
  });

  it("ISOReadBinary reads selected free files and refuses auth state, protected files and bad offsets", () => {
    const card = Ntag424Card.factory();
    selectApp(card);
    expect(splitResponse(card.transceive(buildIsoReadBinary(0, 2))).sw).toBe(SW_ISO_CONDITIONS_NOT_SATISFIED);

    expect(splitResponse(card.transceive(buildIsoSelectFile(FID_CC))).sw).toBe(SW_ISO_OK);
    const ccResp = splitResponse(card.transceive(buildIsoReadBinary(0, 15)));
    expect(ccResp.sw).toBe(SW_ISO_OK);
    expect(ccResp.data.length).toBe(15);
    expect(ccResp.data[0]).toBe(0x00);
    expect(ccResp.data[1]).toBe(0x17);

    expect(splitResponse(card.transceive(buildIsoReadBinary(50, 2))).sw).toBe(SW_ISO_WRONG_OFFSET);
    const partial = splitResponse(card.transceive(buildIsoReadBinary(30, 5)));
    expect(partial.sw).toBe(SW_ISO_OK);
    expect(partial.data.length).toBe(2);

    expect(splitResponse(card.transceive(buildIsoSelectFile(FID_PROPRIETARY))).sw).toBe(SW_ISO_OK);
    expect(splitResponse(card.transceive(buildIsoReadBinary(0, 4))).sw).toBe(SW_ISO_SECURITY_NOT_SATISFIED);

    expect(splitResponse(card.transceive(buildIsoSelectFile(FID_CC))).sw).toBe(SW_ISO_OK);
    authenticateEv2First(card, 0, ZEROS);
    expect(splitResponse(card.transceive(buildIsoReadBinary(0, 2))).sw).toBe(SW_ISO_SECURITY_NOT_SATISFIED);
  });

  it("ISOUpdateBinary writes free-write files and refuses read-only files, auth state and bounds", () => {
    const card = Ntag424Card.factory();
    selectApp(card);
    expect(splitResponse(card.transceive(buildIsoSelectFile(FID_NDEF))).sw).toBe(SW_ISO_OK);
    const payload = buildNdefUriFile("https://example.test/hello");
    expect(splitResponse(card.transceive(buildIsoUpdateBinary(0, payload))).sw).toBe(SW_ISO_OK);
    expect(tapNdefUrl(card)).toBe("https://example.test/hello");

    expect(splitResponse(card.transceive(buildIsoSelectFile(FID_NDEF))).sw).toBe(SW_ISO_OK);
    expect(splitResponse(card.transceive(buildIsoUpdateBinary(255, H("AABB")))).sw).toBe(
      SW_ISO_CONDITIONS_NOT_SATISFIED,
    );
    expect(splitResponse(card.transceive(buildIsoUpdateBinary(300, H("AA")))).sw).toBe(
      SW_ISO_CONDITIONS_NOT_SATISFIED,
    );

    expect(splitResponse(card.transceive(buildIsoSelectFile(FID_CC))).sw).toBe(SW_ISO_OK);
    expect(splitResponse(card.transceive(buildIsoUpdateBinary(0, H("0017")))).sw).toBe(SW_ISO_SECURITY_NOT_SATISFIED);

    expect(splitResponse(card.transceive(buildIsoSelectFile(FID_NDEF))).sw).toBe(SW_ISO_OK);
    authenticateEv2First(card, 0, ZEROS);
    expect(splitResponse(card.transceive(buildIsoUpdateBinary(0, H("0000")))).sw).toBe(SW_ISO_SECURITY_NOT_SATISFIED);
  });
});

describe("NTAG 424 model: authentication, session lifecycle and failed-auth counters", () => {
  it("AuthenticateEV2First supports plain auth, LRP capability negotiation, and rejects bad keys/lengths", () => {
    const card = Ntag424Card.factory();
    selectApp(card);

    expect(splitResponse(card.transceive(buildNativeApdu(INS_AUTH_EV2_FIRST, H("0500")))).sw).toBe(SW_NO_SUCH_KEY);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_AUTH_EV2_FIRST, H("00")))).sw).toBe(SW_LENGTH_ERROR);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_AUTH_EV2_FIRST, H("00030102")))).sw).toBe(SW_LENGTH_ERROR);

    const negotiated = authenticateEv2First(card, 0, ZEROS, H("020000000000"));
    expect(negotiated.pcdCap2Echo).toEqual(H("020000000000"));
    expect(negotiated.session.keyNo).toBe(0);

    const relaxedP1 = splitResponse(
      card.transceive(buildNativeApdu(INS_AUTH_EV2_FIRST, H("0000AABB"))),
    );
    expect(relaxedP1.sw).toBe(SW_ADDITIONAL_FRAME);

    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_KEY_VERSION, H("00")))).sw).toBe(SW_COMMAND_ABORTED);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);
  });

  it("AuthenticateEV2First rejects wrong key in part 2 and tracks per-key delay and lock counters", () => {
    const card = Ntag424Card.factory();
    selectApp(card);

    const { session } = authenticateEv2First(card, 0, ZEROS);
    setConfiguration(card, session, 0x0a, H("0103000100"));
    card.resetField();
    selectApp(card);

    expect(() => authenticateEv2First(card, 1, KEY_A)).toThrow(/91AE/);
    expect(() => authenticateEv2First(card, 1, KEY_A)).toThrow(/91AE/);
    expect(() => authenticateEv2First(card, 1, KEY_A)).toThrow(/91AE/);
    const locked = splitResponse(card.transceive(buildNativeApdu(INS_AUTH_EV2_FIRST, H("0100"))));
    expect(locked.sw).toBe(SW_PERMISSION_DENIED);

    const k0StillWorks = authenticateEv2First(card, 0, ZEROS);
    expect(k0StillWorks.session.keyNo).toBe(0);
    changeKey(card, k0StillWorks.session, 1, KEY_A, 1, ZEROS);
    card.resetField();
    selectApp(card);
    expect(authenticateEv2First(card, 1, KEY_A).session.keyNo).toBe(1);
  });

  it("triggers per-key authentication delay after sequential failures, persists it in JSON, and clears via ChangeKey or resetField", () => {
    const card = Ntag424Card.factory();
    selectApp(card);

    for (let i = 0; i < AUTH_DELAY_SEQ_THRESHOLD; i += 1) {
      expect(() => authenticateEv2First(card, 2, KEY_A)).toThrow(/91AE/);
    }
    const delayed = splitResponse(card.transceive(buildNativeApdu(INS_AUTH_EV2_FIRST, H("0200"))));
    expect(delayed.sw).toBe(SW_AUTHENTICATION_DELAY);
    expect(card.toJSON().config.authDelayActive).toEqual([false, false, true, false, false]);

    const k0WhileK2Delayed = authenticateEv2First(card, 0, ZEROS);
    expect(k0WhileK2Delayed.session.keyNo).toBe(0);

    const restored = Ntag424Card.fromJSON(card.toJSON());
    selectApp(restored);
    expect(splitResponse(restored.transceive(buildNativeApdu(INS_AUTH_EV2_FIRST, H("0200")))).sw).toBe(
      SW_AUTHENTICATION_DELAY,
    );
    const restoredK0 = authenticateEv2First(restored, 0, ZEROS);
    changeKey(restored, restoredK0.session, 2, KEY_B, 1, ZEROS);
    expect(restored.toJSON().config.authDelayActive[2]).toBe(false);
    expect(authenticateEv2First(restored, 2, KEY_B).session.keyNo).toBe(2);

    card.resetField();
    selectApp(card);
    const recovered = authenticateEv2First(card, 2, ZEROS);
    expect(recovered.session.keyNo).toBe(2);
    expect(card.toJSON().config.seqFailCtr[2]).toBe(0);
    expect(card.toJSON().config.totFailCtr[2]).toBe(AUTH_DELAY_SEQ_THRESHOLD - 10);
    expect(card.toJSON().config.authDelayActive[2]).toBe(false);
  });

  it("AuthenticateEV2NonFirst keeps TI and CmdCtr, rejects unauthenticated, bad key and wrong key", () => {
    const card = Ntag424Card.factory();
    selectApp(card);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_AUTH_EV2_NON_FIRST, H("00")))).sw).toBe(
      SW_PERMISSION_DENIED,
    );

    const { session } = authenticateEv2First(card, 0, ZEROS);
    getKeyVersion(card, 0, session);
    expect(session.cmdCtr).toBe(1);

    const next = authenticateEv2NonFirst(card, session, 2, ZEROS);
    expect(next.ti).toEqual(session.ti);
    expect(next.cmdCtr).toBe(1);
    expect(getKeyVersion(card, 2, next)).toBe(0);

    expect(splitResponse(card.transceive(buildNativeApdu(INS_AUTH_EV2_NON_FIRST, H("09")))).sw).toBe(SW_NO_SUCH_KEY);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_AUTH_EV2_NON_FIRST, H("0000")))).sw).toBe(SW_LENGTH_ERROR);

    const s2 = authenticateEv2First(card, 0, ZEROS).session;
    expect(() => authenticateEv2NonFirst(card, s2, 1, KEY_A)).toThrow(/91AE/);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);
  });

  it("unexpected AF returns COMMAND_ABORTED and aborting GetVersion keeps session", () => {
    const card = Ntag424Card.factory();
    selectApp(card);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_ADDITIONAL_FRAME))).sw).toBe(SW_COMMAND_ABORTED);

    const { session } = authenticateEv2First(card, 0, ZEROS);
    const gv1 = splitResponse(card.transceive(session.wrapMacCommand(INS_GET_VERSION, new Uint8Array(0))));
    expect(gv1.sw).toBe(SW_ADDITIONAL_FRAME);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_KEY_VERSION, H("00")))).sw).toBe(SW_COMMAND_ABORTED);
    expect(getKeyVersion(card, 0, session)).toBe(0);
  });
});

describe("NTAG 424 model: key, version, configuration and UID/signature commands", () => {
  it("GetVersion works plain and MAC-protected and rejects bad lengths", () => {
    const card = Ntag424Card.factory();
    const plainVer = getVersion(card);
    expect(plainVer.length).toBe(28);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_VERSION, H("00")))).sw).toBe(SW_LENGTH_ERROR);

    selectApp(card);
    const { session } = authenticateEv2First(card, 0, ZEROS);
    const macVer = getVersion(card, session);
    expect(macVer).toEqual(plainVer);
  });

  it("GetKeyVersion works plain and MAC-protected and validates keyNo and MAC", () => {
    const card = Ntag424Card.factory();
    selectApp(card);
    expect(getKeyVersion(card, 0)).toBe(0);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_KEY_VERSION, H("05")))).sw).toBe(SW_NO_SUCH_KEY);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_KEY_VERSION))).sw).toBe(SW_LENGTH_ERROR);

    const { session } = authenticateEv2First(card, 0, ZEROS);
    const badMac = session.wrapMacCommand(INS_GET_KEY_VERSION, H("00"));
    badMac[badMac.length - 2] = (badMac[badMac.length - 2] ?? 0) ^ 0xff;
    expect(splitResponse(card.transceive(badMac)).sw).toBe(SW_INTEGRITY_ERROR);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);
  });

  it("ChangeKey updates K1..K4 and K0, rejects wrong old key, non-K0 session and invalid keyNo", () => {
    const card = Ntag424Card.factory();
    selectApp(card);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_CHANGE_KEY, H("00")))).sw).toBe(SW_AUTHENTICATION_ERROR);

    const nonMaster = authenticateEv2First(card, 1, ZEROS).session;
    const apduNonMaster = nonMaster.wrapFullCommand(INS_CHANGE_KEY, H("01"), concatBytes(KEY_A, H("01")));
    expect(splitResponse(card.transceive(apduNonMaster)).sw).toBe(SW_AUTHENTICATION_ERROR);

    const s1 = authenticateEv2First(card, 0, ZEROS).session;
    changeKey(card, s1, 1, KEY_A, 3, ZEROS);
    expect(getKeyVersion(card, 1, s1)).toBe(3);

    expect(() => changeKey(card, s1, 1, KEY_B, 4, KEY_C)).toThrow(/911E/);

    const s2 = authenticateEv2First(card, 0, ZEROS).session;
    const badKeyNo = s2.wrapFullCommand(INS_CHANGE_KEY, H("05"), concatBytes(KEY_A, H("01")));
    expect(splitResponse(card.transceive(badKeyNo)).sw).toBe(SW_NO_SUCH_KEY);

    const s3 = authenticateEv2First(card, 0, ZEROS).session;
    changeKey(card, s3, 0, KEY_B, 2);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);

    const s4 = authenticateEv2First(card, 0, KEY_B).session;
    expect(getKeyVersion(card, 0, s4)).toBe(2);
  });

  it("GetCardUID returns the 7-byte UID when authenticated and rejects unauthenticated or bad MAC", () => {
    const card = Ntag424Card.factory({ uid: "04112233445566" });
    selectApp(card);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);

    const { session } = authenticateEv2First(card, 0, ZEROS);
    expect(bytesToHex(getCardUid(card, session))).toBe("04112233445566");

    const bad = session.wrapMacCommand(INS_GET_CARD_UID, new Uint8Array(0));
    bad[bad.length - 2] = (bad[bad.length - 2] ?? 0) ^ 0x01;
    expect(splitResponse(card.transceive(bad)).sw).toBe(SW_INTEGRITY_ERROR);
  });

  it("Read_Sig returns 56-byte signature plain and Full-protected, disabled when Random ID enabled", () => {
    const card = Ntag424Card.factory();
    const sigPlain = readSig(card);
    expect(sigPlain.length).toBe(56);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_READ_SIG, H("01")))).sw).toBe(SW_PARAMETER_ERROR);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_READ_SIG))).sw).toBe(SW_LENGTH_ERROR);

    selectApp(card);
    const { session } = authenticateEv2First(card, 0, ZEROS);
    expect(readSig(card, session)).toEqual(sigPlain);

    setConfiguration(card, session, 0x00, H("02"));
    expect(card.getAnticollisionUid().length).toBe(4);
    expect(card.getAnticollisionUid()[0]).toBe(0x08);
    card.resetField();
    expect(splitResponse(card.transceive(buildNativeApdu(INS_READ_SIG, H("00")))).sw).toBe(SW_COMMAND_NOT_FOUND);
  });

  it("SetConfiguration handles options 0x00/0x04/0x05/0x0A/0x0B and rejects bad options and auth", () => {
    const card = Ntag424Card.factory();
    selectApp(card);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_SET_CONFIGURATION, H("0000")))).sw).toBe(
      SW_AUTHENTICATION_ERROR,
    );

    const s1 = authenticateEv2First(card, 0, ZEROS).session;
    setConfiguration(card, s1, 0x04, H("0400"));
    setConfiguration(card, s1, 0x0b, H("01"));
    expect(card.toJSON().config.disableChainedWrite).toBe(true);
    expect(card.toJSON().config.strongBackModulation).toBe(true);

    const badOpt = s1.wrapFullCommand(INS_SET_CONFIGURATION, H("FF"), H("00"));
    expect(splitResponse(card.transceive(badOpt)).sw).toBe(SW_PARAMETER_ERROR);

    const s2 = authenticateEv2First(card, 0, ZEROS).session;
    setConfiguration(card, s2, 0x05, H("00000000020000000102"));
    card.resetField();
    selectApp(card);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_AUTH_EV2_FIRST, H("0000")))).sw).toBe(
      SW_PERMISSION_DENIED,
    );
  });
});

describe("NTAG 424 model: file settings, comm modes, ReadData/WriteData, counters and SDM", () => {
  it("GetFileSettings and ChangeFileSettings validate access, RFU bits, file scope and counter reset", () => {
    const card = Ntag424Card.factory();
    selectApp(card);

    expect(getFileSettings(card, 1).length).toBe(7);
    expect(getFileSettings(card, 2).length).toBe(7);
    expect(getFileSettings(card, 3).length).toBe(7);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_FILE_SETTINGS, H("09")))).sw).toBe(SW_FILE_NOT_FOUND);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_FILE_SETTINGS, H("22")))).sw).toBe(SW_PARAMETER_ERROR);

    expect(
      splitResponse(card.transceive(buildNativeApdu(INS_CHANGE_FILE_SETTINGS, H("0200EEEE")))).sw,
    ).toBe(SW_AUTHENTICATION_ERROR);

    const s1 = authenticateEv2First(card, 0, ZEROS).session;
    const sdmOnFile1 = s1.wrapFullCommand(
      INS_CHANGE_FILE_SETTINGS,
      H("01"),
      H("4000E0C1F121200000430000430000"),
    );
    expect(splitResponse(card.transceive(sdmOnFile1)).sw).toBe(SW_PARAMETER_ERROR);

    const s2 = authenticateEv2First(card, 0, ZEROS).session;
    const badRfu = s2.wrapFullCommand(INS_CHANGE_FILE_SETTINGS, H("02"), H("80EEEE"));
    expect(splitResponse(card.transceive(badRfu)).sw).toBe(SW_PARAMETER_ERROR);

    const s3 = authenticateEv2First(card, 0, ZEROS).session;
    const freeChange = buildChangeFileSettingsPayload({
      commMode: "plain",
      accessRights: { read: ACCESS_FREE, write: ACCESS_FREE, readWrite: ACCESS_FREE, change: ACCESS_FREE },
      sdm: createDisabledSdm(),
    });
    changeFileSettings(card, s3, 2, freeChange);
    card.resetField();
    selectApp(card);

    const unauthDisable = buildNativeApdu(
      INS_CHANGE_FILE_SETTINGS,
      concatBytes(
        H("02"),
        buildChangeFileSettingsPayload({
          commMode: "plain",
          accessRights: { read: ACCESS_FREE, write: 0, readWrite: 0, change: ACCESS_NEVER },
          sdm: createDisabledSdm(),
        }),
      ),
    );
    expect(splitResponse(card.transceive(unauthDisable)).sw).toBe(SW_OK);

    const s4 = authenticateEv2First(card, 0, ZEROS).session;
    const lockedChange = s4.wrapFullCommand(INS_CHANGE_FILE_SETTINGS, H("02"), H("00EEEE"));
    expect(splitResponse(card.transceive(lockedChange)).sw).toBe(SW_PERMISSION_DENIED);
  });

  it("ReadData and WriteData enforce CommMode minimum, upgrades, free-access Plain and error session rules", () => {
    const card = Ntag424Card.factory();
    selectApp(card);

    const s0 = authenticateEv2First(card, 0, ZEROS).session;
    changeFileSettings(
      card,
      s0,
      2,
      buildChangeFileSettingsPayload({
        commMode: "plain",
        accessRights: { read: ACCESS_FREE, write: 0, readWrite: 0, change: 0 },
        sdm: createDisabledSdm(),
      }),
    );

    writeData(card, 2, 0, H("01020304"), "plain", s0);
    writeData(card, 2, 4, H("05060708"), "mac", s0);
    writeData(card, 2, 8, H("090A0B0C"), "full", s0);

    expect(readData(card, 2, 0, 12, "plain", s0)).toEqual(H("0102030405060708090A0B0C"));
    expect(readData(card, 2, 0, 12, "mac", s0)).toEqual(H("0102030405060708090A0B0C"));

    const plainOob = buildNativeApdu(INS_READ_DATA, concatBytes(H("02"), writeU24Le(250), writeU24Le(10)));
    expect(splitResponse(card.transceive(plainOob)).sw).toBe(SW_BOUNDARY_ERROR);
    expect(getKeyVersion(card, 0, s0)).toBe(0);

    const macOob = s0.wrapMacCommand(INS_READ_DATA, concatBytes(H("02"), writeU24Le(250), writeU24Le(10)));
    expect(splitResponse(card.transceive(macOob)).sw).toBe(SW_BOUNDARY_ERROR);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);

    const s3 = authenticateEv2First(card, 3, ZEROS).session;
    const plainWriteFullFile = buildNativeApdu(
      INS_WRITE_DATA,
      concatBytes(H("03"), writeU24Le(0), writeU24Le(4), H("DEADBEEF")),
    );
    expect(splitResponse(card.transceive(plainWriteFullFile)).sw).toBe(SW_LENGTH_ERROR);

    const s3b = authenticateEv2First(card, 3, ZEROS).session;
    const macWriteFullFile = s3b.wrapMacCommand(
      INS_WRITE_DATA,
      concatBytes(H("03"), writeU24Le(0), writeU24Le(4)),
      H("DEADBEEF"),
    );
    expect(splitResponse(card.transceive(macWriteFullFile)).sw).toBe(SW_LENGTH_ERROR);

    const s3c = authenticateEv2First(card, 3, ZEROS).session;
    writeData(card, 3, 0, H("DEADBEEF"), "full", s3c);
    expect(readData(card, 3, 0, 4, "full", s3c)).toEqual(H("DEADBEEF"));

    const s1 = authenticateEv2First(card, 1, ZEROS).session;
    const macReadFreeOnly = s1.wrapMacCommand(INS_READ_DATA, concatBytes(H("02"), writeU24Le(0), writeU24Le(4)));
    expect(splitResponse(card.transceive(macReadFreeOnly)).sw).toBe(SW_LENGTH_ERROR);

    const s1b = authenticateEv2First(card, 1, ZEROS).session;
    expect(readData(card, 2, 0, 4, "plain", s1b)).toEqual(H("01020304"));
  });

  it("GetFileCounters enforces SDMCtrRet and tracks SDMReadCtr across taps and ChangeFileSettings resets", () => {
    const card = Ntag424Card.boltcard({
      uid: "04aabbccddeeff",
      issuerKey: "00000000000000000000000000000001",
      urlBase: "https://example.test",
    });

    selectApp(card);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_FILE_COUNTERS, H("02")))).sw).toBe(
      SW_PERMISSION_DENIED,
    );

    const k0 = hexToBytes(card.toJSON().keysHex[0]);
    const s0 = authenticateEv2First(card, 0, k0).session;
    const curSdm = card.toJSON().files[1].sdm;
    changeFileSettings(
      card,
      s0,
      2,
      buildChangeFileSettingsPayload({
        commMode: "plain",
        accessRights: { read: ACCESS_FREE, write: 0, readWrite: 0, change: 0 },
        sdm: { ...curSdm, accessRights: { ...curSdm.accessRights, ctrRet: 0 } },
      }),
    );
    expect(getFileCounters(card, 2, s0)).toBe(0);

    card.resetField();
    selectApp(card);
    expect(splitResponse(card.transceive(buildIsoSelectFile(FID_NDEF))).sw).toBe(SW_ISO_OK);
    const r1 = splitResponse(card.transceive(buildIsoReadBinary(0, 128)));
    const r2 = splitResponse(card.transceive(buildIsoReadBinary(0, 128)));
    expect(r1.sw).toBe(SW_ISO_OK);
    expect(r2.sw).toBe(SW_ISO_OK);
    expect(r2.data).toEqual(r1.data);
    expect(card.getSdmReadCounter()).toBe(1);

    const nativeReadAfterIso = readData(card, 2, 0, 128, "plain");
    expect(nativeReadAfterIso).not.toEqual(r1.data);
    expect(card.getSdmReadCounter()).toBe(2);

    card.resetField();
    const tap3 = tapNdefUrl(card);
    expect(tap3).toContain("?p=");
    expect(card.getSdmReadCounter()).toBe(3);

    const s0b = authenticateEv2First(card, 0, k0).session;
    expect(getFileCounters(card, 2, s0b)).toBe(3);

    changeFileSettings(
      card,
      s0b,
      2,
      buildChangeFileSettingsPayload({
        commMode: "plain",
        accessRights: { read: ACCESS_FREE, write: 0, readWrite: 0, change: 0 },
        sdm: { ...curSdm, accessRights: { ...curSdm.accessRights, ctrRet: ACCESS_FREE } },
      }),
    );
    expect(card.getSdmReadCounter()).toBe(0);

    card.resetField();
    selectApp(card);
    expect(getFileCounters(card, 2)).toBe(0);
  });

  it("enforces SDMReadCtrLimit and round-trips full card state through JSON", () => {
    const card = Ntag424Card.boltcard({
      uid: "04102030405060",
      issuerKey: "00000000000000000000000000000001",
      urlBase: "https://example.test",
    });
    const state = card.toJSON();
    state.files[1].sdm.ctrLimitEnabled = true;
    state.files[1].sdm.ctrLimit = 2;

    const restored = Ntag424Card.fromJSON(state);
    expect(restored.toJSON()).toEqual(state);

    expect(tapNdefUrl(restored)).toContain("?p=");
    restored.resetField();
    expect(tapNdefUrl(restored)).toContain("?p=");
    restored.resetField();
    expect(() => tapNdefUrl(restored)).toThrow(/6982/);
  });
});

describe("NTAG 424 model: raw-APDU authentication and secure-messaging MAC negatives", () => {
  it("raw AuthenticateEV2First and NonFirst Part 2 with wrong RndB' return 91AE directly", () => {
    const card = Ntag424Card.factory();
    selectApp(card);

    const p1First = splitResponse(card.transceive(buildNativeApdu(INS_AUTH_EV2_FIRST, H("0000"))));
    expect(p1First.sw).toBe(SW_ADDITIONAL_FRAME);
    expect(p1First.data.length).toBe(16);

    const rndBFirst = aesCbcDecrypt(ZEROS, ZERO_IV, p1First.data);
    const badRndBPrimeFirst = rotLeft1(rndBFirst);
    badRndBPrimeFirst[0] = (badRndBPrimeFirst[0] ?? 0) ^ 0x01;
    const rndA = H("0102030405060708090a0b0c0d0e0f10");
    const encPart2First = aesCbcEncrypt(ZEROS, ZERO_IV, concatBytes(rndA, badRndBPrimeFirst));
    const p2First = splitResponse(card.transceive(buildNativeApdu(INS_ADDITIONAL_FRAME, encPart2First)));
    expect(p2First.sw).toBe(SW_AUTHENTICATION_ERROR);
    expect(p2First.data.length).toBe(0);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);
    expect(card.toJSON().config.seqFailCtr[0]).toBe(1);

    authenticateEv2First(card, 0, ZEROS);
    const p1NonFirst = splitResponse(card.transceive(buildNativeApdu(INS_AUTH_EV2_NON_FIRST, H("01"))));
    expect(p1NonFirst.sw).toBe(SW_ADDITIONAL_FRAME);
    expect(p1NonFirst.data.length).toBe(16);

    const rndBNonFirst = aesCbcDecrypt(ZEROS, ZERO_IV, p1NonFirst.data);
    const badRndBPrimeNonFirst = rotLeft1(rndBNonFirst);
    badRndBPrimeNonFirst[15] = (badRndBPrimeNonFirst[15] ?? 0) ^ 0x80;
    const encPart2NonFirst = aesCbcEncrypt(ZEROS, ZERO_IV, concatBytes(rndA, badRndBPrimeNonFirst));
    const p2NonFirst = splitResponse(card.transceive(buildNativeApdu(INS_ADDITIONAL_FRAME, encPart2NonFirst)));
    expect(p2NonFirst.sw).toBe(SW_AUTHENTICATION_ERROR);
    expect(p2NonFirst.data.length).toBe(0);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);
    expect(card.toJSON().config.seqFailCtr[1]).toBe(1);
  });

  it("WriteData (CommMode.Full and CommMode.MAC) rejects forged trailing MACt with 911E and leaves file bytes unchanged", () => {
    const card = Ntag424Card.factory();
    selectApp(card);

    const s3 = authenticateEv2First(card, 3, ZEROS).session;
    writeData(card, 3, 0, H("AABBCCDD"), "full", s3);
    const file3Before = card.getFileSnapshot(3)!.data.slice();

    const fullWriteApdu = s3.wrapFullCommand(
      INS_WRITE_DATA,
      concatBytes(H("03"), writeU24Le(0), writeU24Le(4)),
      H("11223344"),
    );
    const fullResp = splitResponse(card.transceive(flipTrailingMacByte(fullWriteApdu)));
    expect(fullResp.sw).toBe(SW_INTEGRITY_ERROR);
    expect(fullResp.data.length).toBe(0);
    expect(card.getFileSnapshot(3)!.data).toEqual(file3Before);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);

    const s0 = authenticateEv2First(card, 0, ZEROS).session;
    changeFileSettings(
      card,
      s0,
      2,
      buildChangeFileSettingsPayload({
        commMode: "mac",
        accessRights: { read: ACCESS_FREE, write: 0, readWrite: 0, change: 0 },
        sdm: createDisabledSdm(),
      }),
    );
    writeData(card, 2, 0, H("CAFEBABE"), "mac", s0);
    const file2Before = card.getFileSnapshot(2)!.data.slice();

    const macWriteApdu = s0.wrapMacCommand(
      INS_WRITE_DATA,
      concatBytes(H("02"), writeU24Le(0), writeU24Le(4)),
      H("DEADBEEF"),
    );
    const macResp = splitResponse(card.transceive(flipTrailingMacByte(macWriteApdu)));
    expect(macResp.sw).toBe(SW_INTEGRITY_ERROR);
    expect(macResp.data.length).toBe(0);
    expect(card.getFileSnapshot(2)!.data).toEqual(file2Before);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);
  });

  it("ChangeFileSettings rejects forged trailing MACt with 911E and leaves file settings unchanged", () => {
    const card = Ntag424Card.factory();
    selectApp(card);

    const s0 = authenticateEv2First(card, 0, ZEROS).session;
    const settingsBefore = getFileSettings(card, 2, s0).slice();
    const file2JsonBefore = card.toJSON().files[1];

    const changeApdu = s0.wrapFullCommand(
      INS_CHANGE_FILE_SETTINGS,
      H("02"),
      buildChangeFileSettingsPayload({
        commMode: "full",
        accessRights: { read: ACCESS_NEVER, write: ACCESS_NEVER, readWrite: ACCESS_NEVER, change: ACCESS_NEVER },
        sdm: createDisabledSdm(),
      }),
    );
    const resp = splitResponse(card.transceive(flipTrailingMacByte(changeApdu)));
    expect(resp.sw).toBe(SW_INTEGRITY_ERROR);
    expect(resp.data.length).toBe(0);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);
    expect(getFileSettings(card, 2)).toEqual(settingsBefore);
    expect(card.toJSON().files[1]).toEqual(file2JsonBefore);
  });

  it("ReadData (CommMode.Full and CommMode.MAC) rejects forged trailing MACt with 911E and returns no file data", () => {
    const card = Ntag424Card.factory();
    selectApp(card);

    const s3 = authenticateEv2First(card, 3, ZEROS).session;
    writeData(card, 3, 0, H("01020304"), "full", s3);
    const fullReadApdu = s3.wrapMacCommand(
      INS_READ_DATA,
      concatBytes(H("03"), writeU24Le(0), writeU24Le(4)),
    );
    const fullResp = splitResponse(card.transceive(flipTrailingMacByte(fullReadApdu)));
    expect(fullResp.sw).toBe(SW_INTEGRITY_ERROR);
    expect(fullResp.data.length).toBe(0);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);

    const s0 = authenticateEv2First(card, 0, ZEROS).session;
    changeFileSettings(
      card,
      s0,
      2,
      buildChangeFileSettingsPayload({
        commMode: "mac",
        accessRights: { read: 0, write: 0, readWrite: 0, change: 0 },
        sdm: createDisabledSdm(),
      }),
    );
    writeData(card, 2, 0, H("09080706"), "mac", s0);
    const macReadApdu = s0.wrapMacCommand(
      INS_READ_DATA,
      concatBytes(H("02"), writeU24Le(0), writeU24Le(4)),
    );
    const macResp = splitResponse(card.transceive(flipTrailingMacByte(macReadApdu)));
    expect(macResp.sw).toBe(SW_INTEGRITY_ERROR);
    expect(macResp.data.length).toBe(0);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);
  });

  it("SetConfiguration rejects forged trailing MACt with 911E and leaves card configuration unchanged", () => {
    const card = Ntag424Card.factory();
    selectApp(card);

    const s0 = authenticateEv2First(card, 0, ZEROS).session;
    const configBefore = card.toJSON().config;
    const setCfgApdu = s0.wrapFullCommand(INS_SET_CONFIGURATION, H("00"), H("02"));
    const resp = splitResponse(card.transceive(flipTrailingMacByte(setCfgApdu)));
    expect(resp.sw).toBe(SW_INTEGRITY_ERROR);
    expect(resp.data.length).toBe(0);
    expect(card.toJSON().config).toEqual(configBefore);
    expect(card.getAnticollisionUid().length).toBe(7);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);
  });

  it("GetFileCounters rejects forged trailing MACt with 911E and drops the session", () => {
    const card = Ntag424Card.boltcard({
      uid: "04aabbccddeeff",
      issuerKey: "00000000000000000000000000000001",
      urlBase: "https://example.test",
    });
    selectApp(card);
    const k0 = hexToBytes(card.toJSON().keysHex[0]);
    const s0 = authenticateEv2First(card, 0, k0).session;
    const curSdm = card.toJSON().files[1].sdm;
    changeFileSettings(
      card,
      s0,
      2,
      buildChangeFileSettingsPayload({
        commMode: "plain",
        accessRights: { read: ACCESS_FREE, write: 0, readWrite: 0, change: 0 },
        sdm: { ...curSdm, accessRights: { ...curSdm.accessRights, ctrRet: 0 } },
      }),
    );

    card.resetField();
    expect(tapNdefUrl(card)).toContain("?p=");
    expect(card.getSdmReadCounter()).toBe(1);

    const s0b = authenticateEv2First(card, 0, k0).session;
    const ctrApdu = s0b.wrapMacCommand(INS_GET_FILE_COUNTERS, H("02"));
    const resp = splitResponse(card.transceive(flipTrailingMacByte(ctrApdu)));
    expect(resp.sw).toBe(SW_INTEGRITY_ERROR);
    expect(resp.data.length).toBe(0);
    expect(card.getSdmReadCounter()).toBe(1);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);
  });

  it("ChangeKey, GetFileSettings, GetVersion and Read_Sig reject forged trailing MACt with 911E", () => {
    const card = Ntag424Card.factory();
    selectApp(card);

    const sKey = authenticateEv2First(card, 0, ZEROS).session;
    const keyBefore = card.toJSON().keysHex[0];
    const verBefore = card.toJSON().keyVersions[0];
    const badChangeKey = sKey.wrapFullCommand(INS_CHANGE_KEY, H("00"), concatBytes(KEY_A, H("07")));
    const ckResp = splitResponse(card.transceive(flipTrailingMacByte(badChangeKey)));
    expect(ckResp.sw).toBe(SW_INTEGRITY_ERROR);
    expect(ckResp.data.length).toBe(0);
    expect(card.toJSON().keysHex[0]).toBe(keyBefore);
    expect(card.toJSON().keyVersions[0]).toBe(verBefore);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);

    const sFs = authenticateEv2First(card, 0, ZEROS).session;
    const badGfs = sFs.wrapMacCommand(INS_GET_FILE_SETTINGS, H("02"));
    const gfsResp = splitResponse(card.transceive(flipTrailingMacByte(badGfs)));
    expect(gfsResp.sw).toBe(SW_INTEGRITY_ERROR);
    expect(gfsResp.data.length).toBe(0);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);

    const sVer = authenticateEv2First(card, 0, ZEROS).session;
    const badGv = sVer.wrapMacCommand(INS_GET_VERSION, new Uint8Array(0));
    const gvResp = splitResponse(card.transceive(flipTrailingMacByte(badGv)));
    expect(gvResp.sw).toBe(SW_INTEGRITY_ERROR);
    expect(gvResp.data.length).toBe(0);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);

    const sSig = authenticateEv2First(card, 0, ZEROS).session;
    const badSig = sSig.wrapMacCommand(INS_READ_SIG, H("00"));
    const sigResp = splitResponse(card.transceive(flipTrailingMacByte(badSig)));
    expect(sigResp.sw).toBe(SW_INTEGRITY_ERROR);
    expect(sigResp.data.length).toBe(0);
    expect(splitResponse(card.transceive(buildNativeApdu(INS_GET_CARD_UID))).sw).toBe(SW_AUTHENTICATION_ERROR);
  });
});
