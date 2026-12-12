import {
  aesCbcEncrypt,
  aesCmac,
  aesEcbEncrypt,
  byteAt,
  concatBytes,
  deriveSdmSessionKeys,
  encodeUpperHexAscii,
  readU24Le,
  truncateMac,
  writeU24Be,
  writeU24Le,
  ZERO_IV,
} from "./crypto.js";
import {
  ACCESS_FREE,
  ACCESS_NEVER,
  MAX_APP_KEY,
  SW_LENGTH_ERROR,
  SW_PARAMETER_ERROR,
  type AccessRights,
  type CommMode,
  type FileState,
  type SdmAccessRights,
  type SdmConfig,
} from "./types.js";

const UID_ASCII_LEN = 14;
const CTR_ASCII_LEN = 6;
const PICC_ASCII_LEN = 32;
const MAC_ASCII_LEN = 16;

export function createDisabledSdm(): SdmConfig {
  return {
    enabled: false,
    uidMirror: false,
    ctrMirror: false,
    ctrLimitEnabled: false,
    encFileData: false,
    asciiMode: true,
    accessRights: {
      metaRead: ACCESS_NEVER,
      fileRead: ACCESS_NEVER,
      ctrRet: ACCESS_NEVER,
    },
    uidOffset: null,
    ctrOffset: null,
    piccDataOffset: null,
    macInputOffset: null,
    encOffset: null,
    encLength: null,
    macOffset: null,
    ctrLimit: null,
  };
}

export function commModeToBits(mode: CommMode): number {
  if (mode === "mac") return 0x01;
  if (mode === "full") return 0x03;
  return 0x00;
}

export function bitsToCommMode(bits: number): CommMode | null {
  const low = bits & 0x03;
  if (low === 0x00 || low === 0x02) return "plain";
  if (low === 0x01) return "mac";
  if (low === 0x03) return "full";
  return null;
}

export function isValidAccessNibble(n: number): boolean {
  return (n >= 0 && n <= MAX_APP_KEY) || n === ACCESS_FREE || n === ACCESS_NEVER;
}

export function encodeAccessRights(ar: AccessRights): Uint8Array {
  return new Uint8Array([
    ((ar.readWrite & 0x0f) << 4) | (ar.change & 0x0f),
    ((ar.read & 0x0f) << 4) | (ar.write & 0x0f),
  ]);
}

export function decodeAccessRights(b0: number, b1: number): AccessRights {
  return {
    readWrite: (b0 >>> 4) & 0x0f,
    change: b0 & 0x0f,
    read: (b1 >>> 4) & 0x0f,
    write: b1 & 0x0f,
  };
}

export function encodeSdmAccessRights(sar: SdmAccessRights): Uint8Array {
  return new Uint8Array([
    0xf0 | (sar.ctrRet & 0x0f),
    ((sar.metaRead & 0x0f) << 4) | (sar.fileRead & 0x0f),
  ]);
}

export function encodeSdmOptions(sdm: SdmConfig): number {
  return (
    (sdm.uidMirror ? 0x80 : 0) |
    (sdm.ctrMirror ? 0x40 : 0) |
    (sdm.ctrLimitEnabled ? 0x20 : 0) |
    (sdm.encFileData ? 0x10 : 0) |
    (sdm.asciiMode ? 0x01 : 0)
  );
}

export function encodeFileSettings(file: FileState): Uint8Array {
  const fileOption = (file.sdm.enabled ? 0x40 : 0x00) | commModeToBits(file.commMode);
  const parts: Uint8Array[] = [
    new Uint8Array([0x00, fileOption]),
    encodeAccessRights(file.accessRights),
    writeU24Le(file.size),
  ];

  if (file.sdm.enabled) {
    const s = file.sdm;
    parts.push(new Uint8Array([encodeSdmOptions(s)]));
    parts.push(encodeSdmAccessRights(s.accessRights));

    if (s.uidMirror && s.accessRights.metaRead === ACCESS_FREE && s.uidOffset !== null) {
      parts.push(writeU24Le(s.uidOffset));
    }
    if (s.ctrMirror && s.accessRights.metaRead === ACCESS_FREE && s.ctrOffset !== null) {
      parts.push(writeU24Le(s.ctrOffset));
    }
    if (s.accessRights.metaRead <= MAX_APP_KEY && s.piccDataOffset !== null) {
      parts.push(writeU24Le(s.piccDataOffset));
    }
    if (s.accessRights.fileRead !== ACCESS_NEVER && s.macInputOffset !== null) {
      parts.push(writeU24Le(s.macInputOffset));
    }
    if (
      s.accessRights.fileRead !== ACCESS_NEVER &&
      s.encFileData &&
      s.encOffset !== null &&
      s.encLength !== null
    ) {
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

interface Region {
  start: number;
  end: number;
}

function regionsOverlap(a: Region, b: Region): boolean {
  return !(a.end <= b.start || b.end <= a.start);
}

export function decodeAndValidateChangeFileSettings(
  payload: Uint8Array,
  file: FileState,
):
  | { ok: true; commMode: CommMode; accessRights: AccessRights; sdm: SdmConfig }
  | { ok: false; sw: number } {
  if (payload.length < 3) {
    return { ok: false, sw: SW_LENGTH_ERROR };
  }

  const fileOption = byteAt(payload, 0);
  if ((fileOption & 0xbc) !== 0) {
    return { ok: false, sw: SW_PARAMETER_ERROR };
  }

  const sdmEnabled = (fileOption & 0x40) !== 0;
  const commMode = bitsToCommMode(fileOption & 0x03);
  if (!commMode) {
    return { ok: false, sw: SW_PARAMETER_ERROR };
  }

  const accessRights = decodeAccessRights(byteAt(payload, 1), byteAt(payload, 2));
  if (
    !isValidAccessNibble(accessRights.read) ||
    !isValidAccessNibble(accessRights.write) ||
    !isValidAccessNibble(accessRights.readWrite) ||
    !isValidAccessNibble(accessRights.change)
  ) {
    return { ok: false, sw: SW_PARAMETER_ERROR };
  }

  if (!sdmEnabled) {
    if (payload.length !== 3) {
      return { ok: false, sw: SW_LENGTH_ERROR };
    }
    return {
      ok: true,
      commMode,
      accessRights,
      sdm: createDisabledSdm(),
    };
  }

  if (file.fileNo !== 0x02) {
    return { ok: false, sw: SW_PARAMETER_ERROR };
  }

  if (payload.length < 6) {
    return { ok: false, sw: SW_LENGTH_ERROR };
  }

  const sdmOptions = byteAt(payload, 3);
  if ((sdmOptions & 0x0e) !== 0 || (sdmOptions & 0x01) !== 0x01) {
    return { ok: false, sw: SW_PARAMETER_ERROR };
  }

  const uidMirror = (sdmOptions & 0x80) !== 0;
  const ctrMirror = (sdmOptions & 0x40) !== 0;
  const ctrLimitEnabled = (sdmOptions & 0x20) !== 0;
  const encFileData = (sdmOptions & 0x10) !== 0;

  const sarB0 = byteAt(payload, 4);
  const sarB1 = byteAt(payload, 5);
  if ((sarB0 >>> 4) !== 0x0f) {
    return { ok: false, sw: SW_PARAMETER_ERROR };
  }

  const ctrRet = sarB0 & 0x0f;
  const metaRead = (sarB1 >>> 4) & 0x0f;
  const fileRead = sarB1 & 0x0f;

  if (
    !isValidAccessNibble(metaRead) ||
    !isValidAccessNibble(ctrRet) ||
    !((fileRead >= 0 && fileRead <= MAX_APP_KEY) || fileRead === ACCESS_NEVER)
  ) {
    return { ok: false, sw: SW_PARAMETER_ERROR };
  }

  // Datasheet NT4H2421Gx Rev 3.0 Table 71, change_file_settings_PARA_ERROR conditions.
  if (metaRead !== ACCESS_NEVER && !uidMirror && !ctrMirror) {
    return { ok: false, sw: SW_PARAMETER_ERROR };
  }
  if (metaRead === ACCESS_NEVER && uidMirror) {
    return { ok: false, sw: SW_PARAMETER_ERROR };
  }
  if (ctrRet !== ACCESS_NEVER && !ctrMirror) {
    return { ok: false, sw: SW_PARAMETER_ERROR };
  }
  // Model-defined: with SDMFileRead = Fh the SDMENCOffset/SDMENCLength fields are not carried,
  // so a set SDMENCFileData flag cannot be realised.
  if (encFileData && fileRead === ACCESS_NEVER) {
    return { ok: false, sw: SW_PARAMETER_ERROR };
  }

  let cursor = 6;
  const readOpt24 = (): number | null => {
    if (cursor + 3 > payload.length) return null;
    const v = readU24Le(payload, cursor);
    cursor += 3;
    return v;
  };
  const paramErr = () => ({ ok: false as const, sw: SW_PARAMETER_ERROR });
  const lenErr = () => ({ ok: false as const, sw: SW_LENGTH_ERROR });

  let uidOffset: number | null = null;
  let ctrOffset: number | null = null;
  let piccDataOffset: number | null = null;
  let macInputOffset: number | null = null;
  let encOffset: number | null = null;
  let encLength: number | null = null;
  let macOffset: number | null = null;
  let ctrLimit: number | null = null;

  // Datasheet Table 69: which optional fields are carried by this payload.
  if (uidMirror && metaRead === ACCESS_FREE) {
    uidOffset = readOpt24();
    if (uidOffset === null) return lenErr();
  }
  if (ctrMirror && metaRead === ACCESS_FREE) {
    ctrOffset = readOpt24();
    if (ctrOffset === null) return lenErr();
  }
  if (metaRead <= MAX_APP_KEY) {
    piccDataOffset = readOpt24();
    if (piccDataOffset === null) return lenErr();
  }
  const sdmForRead = fileRead !== ACCESS_NEVER;
  if (sdmForRead) {
    macInputOffset = readOpt24();
    if (macInputOffset === null) return lenErr();
  }
  if (sdmForRead && encFileData) {
    encOffset = readOpt24();
    encLength = readOpt24();
    if (encOffset === null || encLength === null) return lenErr();
  }
  if (sdmForRead) {
    macOffset = readOpt24();
    if (macOffset === null) return lenErr();
  }
  if (ctrLimitEnabled) {
    ctrLimit = readOpt24();
    if (ctrLimit === null) return lenErr();
  }

  if (cursor !== payload.length) {
    return lenErr();
  }

  // Datasheet Table 69: value ranges.
  if (uidOffset !== null && uidOffset + UID_ASCII_LEN > file.size) return paramErr();
  if (
    ctrOffset !== null &&
    ctrOffset !== 0xffffff &&
    ctrOffset + CTR_ASCII_LEN > file.size
  ) {
    return paramErr();
  }
  if (piccDataOffset !== null && piccDataOffset + PICC_ASCII_LEN > file.size) {
    return paramErr();
  }
  if (macInputOffset !== null && macOffset !== null) {
    if (macInputOffset > macOffset) return paramErr();
    if (macOffset + MAC_ASCII_LEN > file.size) return paramErr();
    if (encOffset !== null && encLength !== null) {
      if (encOffset < macInputOffset) return paramErr();
      if (encLength < 32 || encLength % 32 !== 0) return paramErr();
      if (encOffset + encLength > macOffset) return paramErr();
    }
  }

  // Datasheet Table 71: SDMMAC, SDMENCFileData, UID and SDMReadCtr mirrors must not overlap.
  const regions: Region[] = [];
  const push = (start: number, end: number): boolean => {
    const region = { start, end };
    for (const other of regions) {
      if (regionsOverlap(region, other)) return false;
    }
    regions.push(region);
    return true;
  };

  if (uidOffset !== null && !push(uidOffset, uidOffset + UID_ASCII_LEN)) return paramErr();
  if (ctrOffset !== null && ctrOffset !== 0xffffff && !push(ctrOffset, ctrOffset + CTR_ASCII_LEN)) {
    return paramErr();
  }
  if (piccDataOffset !== null && !push(piccDataOffset, piccDataOffset + PICC_ASCII_LEN)) {
    return paramErr();
  }
  if (encOffset !== null && encLength !== null && !push(encOffset, encOffset + encLength)) {
    return paramErr();
  }
  if (macOffset !== null && !push(macOffset, macOffset + MAC_ASCII_LEN)) return paramErr();

  return {
    ok: true,
    commMode,
    accessRights,
    sdm: {
      enabled: true,
      uidMirror,
      ctrMirror,
      ctrLimitEnabled,
      encFileData,
      asciiMode: true,
      accessRights: { metaRead, fileRead, ctrRet },
      uidOffset,
      ctrOffset,
      piccDataOffset,
      macInputOffset,
      encOffset,
      encLength,
      macOffset,
      ctrLimit,
    },
  };
}

export function renderSdmFile(
  file: FileState,
  uid: Uint8Array,
  keys: Uint8Array[],
  counter: number,
  randomPadding: Uint8Array,
): Uint8Array {
  const dynamicData = file.data.slice();
  const s = file.sdm;
  if (!s.enabled) return dynamicData;

  const ctrLe = writeU24Le(counter);
  const ctrBe = writeU24Be(counter);

  if (s.accessRights.metaRead === ACCESS_FREE) {
    if (s.uidMirror && s.uidOffset !== null) {
      dynamicData.set(encodeUpperHexAscii(uid), s.uidOffset);
    }
    if (s.ctrMirror && s.ctrOffset !== null && s.ctrOffset !== 0xffffff) {
      dynamicData.set(encodeUpperHexAscii(ctrBe), s.ctrOffset);
    }
  } else if (s.accessRights.metaRead <= MAX_APP_KEY && s.piccDataOffset !== null) {
    const metaKey = keys[s.accessRights.metaRead];
    if (!metaKey) {
      throw new Error(`Missing SDMMetaRead key ${s.accessRights.metaRead}`);
    }
    const tag = (s.uidMirror ? 0x80 : 0) | (s.ctrMirror ? 0x40 : 0) | (s.uidMirror ? 0x07 : 0);
    const plain = new Uint8Array(16);
    let pos = 0;
    plain[pos] = tag;
    pos += 1;
    if (s.uidMirror) {
      plain.set(uid, pos);
      pos += uid.length;
    }
    if (s.ctrMirror) {
      plain.set(ctrLe, pos);
      pos += 3;
    }
    for (let i = pos; i < 16; i++) {
      plain[i] = byteAt(randomPadding, i - pos);
    }
    const encPicc = aesCbcEncrypt(metaKey, ZERO_IV, plain);
    dynamicData.set(encodeUpperHexAscii(encPicc), s.piccDataOffset);
  }

  if (s.accessRights.fileRead <= MAX_APP_KEY) {
    const fileReadKey = keys[s.accessRights.fileRead];
    if (!fileReadKey) {
      throw new Error(`Missing SDMFileRead key ${s.accessRights.fileRead}`);
    }
    const { sesSdmEncKey, sesSdmMacKey } = deriveSdmSessionKeys(
      fileReadKey,
      uid,
      ctrLe,
      s.uidMirror,
      s.ctrMirror,
    );

    if (s.encFileData && s.encOffset !== null && s.encLength !== null) {
      const ivInput = new Uint8Array(16);
      ivInput.set(ctrLe, 0);
      const iv = aesEcbEncrypt(sesSdmEncKey, ivInput);
      const plainLen = s.encLength / 2;
      const plainSlice = file.data.subarray(s.encOffset, s.encOffset + plainLen);
      const encSlice = aesCbcEncrypt(sesSdmEncKey, iv, plainSlice);
      dynamicData.set(encodeUpperHexAscii(encSlice), s.encOffset);
    }

    if (s.macInputOffset !== null && s.macOffset !== null) {
      const macInput = dynamicData.subarray(s.macInputOffset, s.macOffset);
      const macT = truncateMac(aesCmac(sesSdmMacKey, macInput));
      dynamicData.set(encodeUpperHexAscii(macT), s.macOffset);
    }
  }

  return dynamicData;
}
