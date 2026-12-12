import { splitResponse } from "./apdu.js";
import {
  aesCbcDecrypt,
  aesCbcEncrypt,
  bytesEqual,
  calcCommandIv,
  calcCommandMac,
  calcResponseIv,
  calcResponseMac,
  concatBytes,
  defaultRandomSource,
  deriveEv2SessionKeys,
  isoPad,
  isoUnpad,
  jamCrc32Le,
  rotLeft1,
  rotRight1,
  writeU24Le,
  xorBytes,
  ZERO_IV,
} from "./crypto.js";
import { extractNdefUriFromFile } from "./ndef.js";
import { commModeToBits, encodeAccessRights, encodeSdmAccessRights, encodeSdmOptions } from "./sdm.js";
import {
  ACCESS_FREE,
  ACCESS_NEVER,
  CLA_ISO,
  CLA_NATIVE,
  DF_NAME_APP,
  DF_NAME_PICC,
  FID_CC,
  FID_NDEF,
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
  INS_ISO_READ_BINARY,
  INS_ISO_SELECT,
  INS_ISO_UPDATE_BINARY,
  INS_READ_DATA,
  INS_READ_SIG,
  INS_SET_CONFIGURATION,
  INS_WRITE_DATA,
  SW_ADDITIONAL_FRAME,
  SW_ISO_OK,
  SW_OK,
  type AccessRights,
  type ApduResponse,
  type CommMode,
  type RandomSource,
  type SdmConfig,
} from "./types.js";

export interface ApduTransceiver {
  transceive(apdu: Uint8Array): Uint8Array;
}

export function buildIsoSelectByAid(aid: Uint8Array = DF_NAME_APP, p2 = 0x0c): Uint8Array {
  return concatBytes(new Uint8Array([CLA_ISO, INS_ISO_SELECT, 0x04, p2, aid.length]), aid, new Uint8Array([0x00]));
}

export function buildIsoSelectPicc(p2 = 0x0c): Uint8Array {
  return buildIsoSelectByAid(DF_NAME_PICC, p2);
}

export function buildIsoSelectFile(fileId: number, p1 = 0x00, p2 = 0x0c): Uint8Array {
  return new Uint8Array([
    CLA_ISO,
    INS_ISO_SELECT,
    p1,
    p2,
    0x02,
    (fileId >>> 8) & 0xff,
    fileId & 0xff,
  ]);
}

export function buildIsoReadBinary(offset: number, le = 0x00): Uint8Array {
  return new Uint8Array([CLA_ISO, INS_ISO_READ_BINARY, (offset >>> 8) & 0x7f, offset & 0xff, le & 0xff]);
}

export function buildIsoReadBinaryShortFid(shortFid: number, offset: number, le = 0x00): Uint8Array {
  return new Uint8Array([CLA_ISO, INS_ISO_READ_BINARY, 0x80 | (shortFid & 0x1f), offset & 0xff, le & 0xff]);
}

export function buildIsoUpdateBinary(offset: number, data: Uint8Array): Uint8Array {
  return concatBytes(
    new Uint8Array([CLA_ISO, INS_ISO_UPDATE_BINARY, (offset >>> 8) & 0x7f, offset & 0xff, data.length]),
    data,
  );
}

export function buildNativeApdu(ins: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  if (payload.length === 0) {
    return new Uint8Array([CLA_NATIVE, ins, 0x00, 0x00, 0x00]);
  }
  return concatBytes(new Uint8Array([CLA_NATIVE, ins, 0x00, 0x00, payload.length]), payload, new Uint8Array([0x00]));
}

export function buildChangeFileSettingsPayload(params: {
  commMode: CommMode;
  accessRights: AccessRights;
  sdm?: SdmConfig;
}): Uint8Array {
  const sdmEnabled = params.sdm?.enabled ?? false;
  const fileOption = (sdmEnabled ? 0x40 : 0x00) | commModeToBits(params.commMode);
  const parts: Uint8Array[] = [new Uint8Array([fileOption]), encodeAccessRights(params.accessRights)];
  if (sdmEnabled && params.sdm) {
    const s = params.sdm;
    parts.push(new Uint8Array([encodeSdmOptions(s)]));
    parts.push(encodeSdmAccessRights(s.accessRights));
    if (s.uidMirror && s.accessRights.metaRead === ACCESS_FREE && s.uidOffset !== null) {
      parts.push(writeU24Le(s.uidOffset));
    }
    if (s.ctrMirror && s.accessRights.metaRead === ACCESS_FREE && s.ctrOffset !== null) {
      parts.push(writeU24Le(s.ctrOffset));
    }
    if (s.accessRights.metaRead <= 4 && s.piccDataOffset !== null) {
      parts.push(writeU24Le(s.piccDataOffset));
    }
    if (s.accessRights.fileRead !== ACCESS_NEVER && s.macInputOffset !== null) {
      parts.push(writeU24Le(s.macInputOffset));
    }
    if (s.accessRights.fileRead !== ACCESS_NEVER && s.encFileData && s.encOffset !== null && s.encLength !== null) {
      parts.push(writeU24Le(s.encOffset));
      parts.push(writeU24Le(s.encLength));
    }
    if (s.accessRights.fileRead !== ACCESS_NEVER && s.macOffset !== null) {
      parts.push(writeU24Le(s.macOffset));
    }
    if (s.ctrLimitEnabled && s.ctrLimit !== null) {
      parts.push(writeU24Le(s.ctrLimit));
    }
  }
  return concatBytes(...parts);
}

export class Ntag424Session {
  keyNo: number;
  ti: Uint8Array;
  cmdCtr: number;
  sesAuthEncKey: Uint8Array;
  sesAuthMacKey: Uint8Array;

  constructor(params: {
    keyNo: number;
    ti: Uint8Array;
    cmdCtr: number;
    sesAuthEncKey: Uint8Array;
    sesAuthMacKey: Uint8Array;
  }) {
    this.keyNo = params.keyNo;
    this.ti = params.ti.slice();
    this.cmdCtr = params.cmdCtr;
    this.sesAuthEncKey = params.sesAuthEncKey.slice();
    this.sesAuthMacKey = params.sesAuthMacKey.slice();
  }

  wrapMacCommand(ins: number, header: Uint8Array, data: Uint8Array = new Uint8Array(0)): Uint8Array {
    const mac = calcCommandMac(this.sesAuthMacKey, ins, this.cmdCtr, this.ti, header, data);
    this.cmdCtr += 1;
    return buildNativeApdu(ins, concatBytes(header, data, mac));
  }

  wrapFullCommand(ins: number, header: Uint8Array, data: Uint8Array): Uint8Array {
    const iv = calcCommandIv(this.sesAuthEncKey, this.ti, this.cmdCtr);
    const enc = aesCbcEncrypt(this.sesAuthEncKey, iv, isoPad(data));
    const mac = calcCommandMac(this.sesAuthMacKey, ins, this.cmdCtr, this.ti, header, enc);
    this.cmdCtr += 1;
    return buildNativeApdu(ins, concatBytes(header, enc, mac));
  }

  unwrapMacResponse(resp: ApduResponse): Uint8Array {
    if (resp.sw !== SW_OK) {
      throw new Error(`Expected SW 9100, got ${resp.sw.toString(16).toUpperCase()}`);
    }
    if (resp.data.length < 8) {
      throw new Error(`MAC response too short: ${resp.data.length}`);
    }
    const body = resp.data.subarray(0, resp.data.length - 8);
    const recvMac = resp.data.subarray(resp.data.length - 8);
    const expected = calcResponseMac(this.sesAuthMacKey, 0x00, this.cmdCtr, this.ti, body);
    if (!bytesEqual(recvMac, expected)) {
      throw new Error("Response MAC verification failed");
    }
    return body;
  }

  unwrapFullResponse(resp: ApduResponse): Uint8Array {
    const enc = this.unwrapMacResponse(resp);
    if (enc.length === 0) return new Uint8Array(0);
    const iv = calcResponseIv(this.sesAuthEncKey, this.ti, this.cmdCtr);
    const plain = isoUnpad(aesCbcDecrypt(this.sesAuthEncKey, iv, enc));
    if (!plain) {
      throw new Error("Response padding invalid");
    }
    return plain;
  }
}

export function authenticateEv2First(
  card: ApduTransceiver,
  keyNo: number,
  key: Uint8Array,
  pcdCap2: Uint8Array = new Uint8Array(0),
  rng: RandomSource = defaultRandomSource,
): { session: Ntag424Session; pdCap2: Uint8Array; pcdCap2Echo: Uint8Array } {
  const p1Payload = concatBytes(new Uint8Array([keyNo, pcdCap2.length]), pcdCap2);
  const resp1 = splitResponse(card.transceive(buildNativeApdu(INS_AUTH_EV2_FIRST, p1Payload)));
  if (resp1.sw !== SW_ADDITIONAL_FRAME || resp1.data.length !== 16) {
    throw new Error(`AuthenticateEV2First part 1 failed: SW=${resp1.sw.toString(16).toUpperCase()}`);
  }
  const rndB = aesCbcDecrypt(key, ZERO_IV, resp1.data);
  const rndA = rng.bytes(16);
  const encChallenge = aesCbcEncrypt(key, ZERO_IV, concatBytes(rndA, rotLeft1(rndB)));
  const resp2 = splitResponse(card.transceive(buildNativeApdu(INS_ADDITIONAL_FRAME, encChallenge)));
  if (resp2.sw !== SW_OK || resp2.data.length !== 32) {
    throw new Error(`AuthenticateEV2First part 2 failed: SW=${resp2.sw.toString(16).toUpperCase()}`);
  }
  const dec = aesCbcDecrypt(key, ZERO_IV, resp2.data);
  const ti = dec.subarray(0, 4);
  const rndARecv = rotRight1(dec.subarray(4, 20));
  if (!bytesEqual(rndARecv, rndA)) {
    throw new Error("AuthenticateEV2First RndA mismatch");
  }
  const { sesAuthEncKey, sesAuthMacKey } = deriveEv2SessionKeys(key, rndA, rndB);
  return {
    session: new Ntag424Session({ keyNo, ti, cmdCtr: 0, sesAuthEncKey, sesAuthMacKey }),
    pdCap2: dec.subarray(20, 26).slice(),
    pcdCap2Echo: dec.subarray(26, 32).slice(),
  };
}

export function authenticateEv2NonFirst(
  card: ApduTransceiver,
  currentSession: Ntag424Session,
  keyNo: number,
  key: Uint8Array,
  rng: RandomSource = defaultRandomSource,
): Ntag424Session {
  const resp1 = splitResponse(
    card.transceive(buildNativeApdu(INS_AUTH_EV2_NON_FIRST, new Uint8Array([keyNo]))),
  );
  if (resp1.sw !== SW_ADDITIONAL_FRAME || resp1.data.length !== 16) {
    throw new Error(`AuthenticateEV2NonFirst part 1 failed: SW=${resp1.sw.toString(16).toUpperCase()}`);
  }
  const rndB = aesCbcDecrypt(key, ZERO_IV, resp1.data);
  const rndA = rng.bytes(16);
  const encChallenge = aesCbcEncrypt(key, ZERO_IV, concatBytes(rndA, rotLeft1(rndB)));
  const resp2 = splitResponse(card.transceive(buildNativeApdu(INS_ADDITIONAL_FRAME, encChallenge)));
  if (resp2.sw !== SW_OK || resp2.data.length !== 16) {
    throw new Error(`AuthenticateEV2NonFirst part 2 failed: SW=${resp2.sw.toString(16).toUpperCase()}`);
  }
  const rndARecv = rotRight1(aesCbcDecrypt(key, ZERO_IV, resp2.data));
  if (!bytesEqual(rndARecv, rndA)) {
    throw new Error("AuthenticateEV2NonFirst RndA mismatch");
  }
  const { sesAuthEncKey, sesAuthMacKey } = deriveEv2SessionKeys(key, rndA, rndB);
  return new Ntag424Session({
    keyNo,
    ti: currentSession.ti,
    cmdCtr: currentSession.cmdCtr,
    sesAuthEncKey,
    sesAuthMacKey,
  });
}

export function changeKey(
  card: ApduTransceiver,
  session: Ntag424Session,
  keyNo: number,
  newKey: Uint8Array,
  keyVersion: number,
  oldKey?: Uint8Array,
): void {
  const keyData =
    keyNo === 0
      ? concatBytes(newKey, new Uint8Array([keyVersion & 0xff]))
      : concatBytes(
          xorBytes(newKey, oldKey ?? new Uint8Array(16)),
          new Uint8Array([keyVersion & 0xff]),
          jamCrc32Le(newKey),
        );
  const apdu = session.wrapFullCommand(INS_CHANGE_KEY, new Uint8Array([keyNo]), keyData);
  const resp = splitResponse(card.transceive(apdu));
  if (keyNo === 0) {
    if (resp.sw !== SW_OK || resp.data.length !== 0) {
      throw new Error(`ChangeKey 0 failed: SW=${resp.sw.toString(16).toUpperCase()}`);
    }
    return;
  }
  session.unwrapMacResponse(resp);
}

export function getKeyVersion(
  card: ApduTransceiver,
  keyNo: number,
  session?: Ntag424Session,
): number {
  if (session) {
    const resp = splitResponse(
      card.transceive(session.wrapMacCommand(INS_GET_KEY_VERSION, new Uint8Array([keyNo]))),
    );
    const body = session.unwrapMacResponse(resp);
    return body[0] ?? 0;
  }
  const resp = splitResponse(card.transceive(buildNativeApdu(INS_GET_KEY_VERSION, new Uint8Array([keyNo]))));
  if (resp.sw !== SW_OK || resp.data.length !== 1) {
    throw new Error(`GetKeyVersion failed: SW=${resp.sw.toString(16).toUpperCase()}`);
  }
  return resp.data[0] ?? 0;
}

export function getVersion(card: ApduTransceiver, session?: Ntag424Session): Uint8Array {
  const r1 = splitResponse(
    card.transceive(
      session
        ? session.wrapMacCommand(INS_GET_VERSION, new Uint8Array(0))
        : buildNativeApdu(INS_GET_VERSION),
    ),
  );
  if (r1.sw !== SW_ADDITIONAL_FRAME) {
    throw new Error(`GetVersion part 1 failed: SW=${r1.sw.toString(16).toUpperCase()}`);
  }
  const r2 = splitResponse(card.transceive(buildNativeApdu(INS_ADDITIONAL_FRAME)));
  if (r2.sw !== SW_ADDITIONAL_FRAME) {
    throw new Error(`GetVersion part 2 failed: SW=${r2.sw.toString(16).toUpperCase()}`);
  }
  const r3 = splitResponse(card.transceive(buildNativeApdu(INS_ADDITIONAL_FRAME)));
  if (r3.sw !== SW_OK) {
    throw new Error(`GetVersion part 3 failed: SW=${r3.sw.toString(16).toUpperCase()}`);
  }
  if (session) {
    if (r3.data.length < 8) throw new Error("GetVersion missing MAC");
    const part3Body = r3.data.subarray(0, r3.data.length - 8);
    const recvMac = r3.data.subarray(r3.data.length - 8);
    const all = concatBytes(r1.data, r2.data, part3Body);
    const expected = calcResponseMac(session.sesAuthMacKey, 0x00, session.cmdCtr, session.ti, all);
    if (!bytesEqual(recvMac, expected)) {
      throw new Error("GetVersion cumulative MAC mismatch");
    }
    return all;
  }
  return concatBytes(r1.data, r2.data, r3.data);
}

export function getFileSettings(
  card: ApduTransceiver,
  fileNo: number,
  session?: Ntag424Session,
): Uint8Array {
  if (session) {
    const resp = splitResponse(
      card.transceive(session.wrapMacCommand(INS_GET_FILE_SETTINGS, new Uint8Array([fileNo]))),
    );
    return session.unwrapMacResponse(resp);
  }
  const resp = splitResponse(card.transceive(buildNativeApdu(INS_GET_FILE_SETTINGS, new Uint8Array([fileNo]))));
  if (resp.sw !== SW_OK) {
    throw new Error(`GetFileSettings failed: SW=${resp.sw.toString(16).toUpperCase()}`);
  }
  return resp.data;
}

export function changeFileSettings(
  card: ApduTransceiver,
  session: Ntag424Session,
  fileNo: number,
  settingsPayload: Uint8Array,
): void {
  const resp = splitResponse(
    card.transceive(session.wrapFullCommand(INS_CHANGE_FILE_SETTINGS, new Uint8Array([fileNo]), settingsPayload)),
  );
  session.unwrapMacResponse(resp);
}

export function getFileCounters(
  card: ApduTransceiver,
  fileNo: number,
  session?: Ntag424Session,
): number {
  let bytes: Uint8Array;
  if (session) {
    const resp = splitResponse(
      card.transceive(session.wrapMacCommand(INS_GET_FILE_COUNTERS, new Uint8Array([fileNo]))),
    );
    bytes = session.unwrapFullResponse(resp);
  } else {
    const resp = splitResponse(card.transceive(buildNativeApdu(INS_GET_FILE_COUNTERS, new Uint8Array([fileNo]))));
    if (resp.sw !== SW_OK) {
      throw new Error(`GetFileCounters failed: SW=${resp.sw.toString(16).toUpperCase()}`);
    }
    bytes = resp.data;
  }
  if (bytes.length < 3) throw new Error(`GetFileCounters too short: ${bytes.length}`);
  return (bytes[0] ?? 0) | ((bytes[1] ?? 0) << 8) | ((bytes[2] ?? 0) << 16);
}

export function writeData(
  card: ApduTransceiver,
  fileNo: number,
  offset: number,
  data: Uint8Array,
  commMode: CommMode,
  session?: Ntag424Session,
): void {
  const header = concatBytes(new Uint8Array([fileNo]), writeU24Le(offset), writeU24Le(data.length));
  if (!session || commMode === "plain") {
    if (session) session.cmdCtr += 1;
    const resp = splitResponse(card.transceive(buildNativeApdu(INS_WRITE_DATA, concatBytes(header, data))));
    if (resp.sw !== SW_OK) {
      throw new Error(`WriteData plain failed: SW=${resp.sw.toString(16).toUpperCase()}`);
    }
    return;
  }
  const apdu =
    commMode === "mac"
      ? session.wrapMacCommand(INS_WRITE_DATA, header, data)
      : session.wrapFullCommand(INS_WRITE_DATA, header, data);
  const resp = splitResponse(card.transceive(apdu));
  session.unwrapMacResponse(resp);
}

export function readData(
  card: ApduTransceiver,
  fileNo: number,
  offset: number,
  length: number,
  commMode: CommMode,
  session?: Ntag424Session,
): Uint8Array {
  const header = concatBytes(new Uint8Array([fileNo]), writeU24Le(offset), writeU24Le(length));
  if (!session || commMode === "plain") {
    if (session) session.cmdCtr += 1;
    const resp = splitResponse(card.transceive(buildNativeApdu(INS_READ_DATA, header)));
    if (resp.sw !== SW_OK) {
      throw new Error(`ReadData plain failed: SW=${resp.sw.toString(16).toUpperCase()}`);
    }
    return resp.data;
  }
  const apdu = session.wrapMacCommand(INS_READ_DATA, header);
  const resp = splitResponse(card.transceive(apdu));
  return commMode === "mac" ? session.unwrapMacResponse(resp) : session.unwrapFullResponse(resp);
}

export function setConfiguration(
  card: ApduTransceiver,
  session: Ntag424Session,
  option: number,
  data: Uint8Array,
): void {
  const resp = splitResponse(
    card.transceive(session.wrapFullCommand(INS_SET_CONFIGURATION, new Uint8Array([option]), data)),
  );
  session.unwrapMacResponse(resp);
}

export function getCardUid(card: ApduTransceiver, session: Ntag424Session): Uint8Array {
  const resp = splitResponse(
    card.transceive(session.wrapMacCommand(INS_GET_CARD_UID, new Uint8Array(0))),
  );
  return session.unwrapFullResponse(resp);
}

export function readSig(card: ApduTransceiver, session?: Ntag424Session): Uint8Array {
  if (session) {
    const resp = splitResponse(
      card.transceive(session.wrapMacCommand(INS_READ_SIG, new Uint8Array([0x00]))),
    );
    return session.unwrapFullResponse(resp);
  }
  const resp = splitResponse(card.transceive(buildNativeApdu(INS_READ_SIG, new Uint8Array([0x00]))));
  if (resp.sw !== SW_OK) {
    throw new Error(`Read_Sig failed: SW=${resp.sw.toString(16).toUpperCase()}`);
  }
  return resp.data;
}

export function tapNdefUrl(card: ApduTransceiver): string {
  const selApp = splitResponse(card.transceive(buildIsoSelectByAid(DF_NAME_APP, 0x00)));
  if (selApp.sw !== SW_ISO_OK) {
    throw new Error(`Select NDEF app failed: SW=${selApp.sw.toString(16).toUpperCase()}`);
  }
  const selCc = splitResponse(card.transceive(buildIsoSelectFile(FID_CC)));
  if (selCc.sw !== SW_ISO_OK) {
    throw new Error(`Select CC failed: SW=${selCc.sw.toString(16).toUpperCase()}`);
  }
  const ccLenResp = splitResponse(card.transceive(buildIsoReadBinary(0, 2)));
  if (ccLenResp.sw !== SW_ISO_OK) {
    throw new Error(`Read CC len failed: SW=${ccLenResp.sw.toString(16).toUpperCase()}`);
  }
  const ccLen = ((ccLenResp.data[0] ?? 0) << 8) | (ccLenResp.data[1] ?? 0);
  const ccRest = splitResponse(card.transceive(buildIsoReadBinary(2, ccLen - 2)));
  if (ccRest.sw !== SW_ISO_OK) {
    throw new Error(`Read CC body failed: SW=${ccRest.sw.toString(16).toUpperCase()}`);
  }
  const cc = concatBytes(ccLenResp.data, ccRest.data);
  const ndefFid = ((cc[9] ?? 0) << 8) | (cc[10] ?? 0);
  if (ndefFid !== FID_NDEF) {
    throw new Error(`Unexpected NDEF FID in CC: ${ndefFid.toString(16)}`);
  }

  const selNdef = splitResponse(card.transceive(buildIsoSelectFile(ndefFid)));
  if (selNdef.sw !== SW_ISO_OK) {
    throw new Error(`Select NDEF failed: SW=${selNdef.sw.toString(16).toUpperCase()}`);
  }
  const nlenResp = splitResponse(card.transceive(buildIsoReadBinary(0, 2)));
  if (nlenResp.sw !== SW_ISO_OK) {
    throw new Error(`Read NDEF length failed: SW=${nlenResp.sw.toString(16).toUpperCase()}`);
  }
  const nlen = ((nlenResp.data[0] ?? 0) << 8) | (nlenResp.data[1] ?? 0);
  if (nlen === 0) {
    throw new Error("NDEF message is empty");
  }
  const bodyResp = splitResponse(card.transceive(buildIsoReadBinary(2, nlen)));
  if (bodyResp.sw !== SW_ISO_OK) {
    throw new Error(`Read NDEF body failed: SW=${bodyResp.sw.toString(16).toUpperCase()}`);
  }
  const url = extractNdefUriFromFile(concatBytes(nlenResp.data, bodyResp.data));
  if (!url) {
    throw new Error("No NDEF URI record found");
  }
  return url;
}
