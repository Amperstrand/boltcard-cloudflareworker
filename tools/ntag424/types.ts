export const SW_ISO_OK = 0x9000;
export const SW_ISO_WRONG_LENGTH = 0x6700;
export const SW_ISO_SECURITY_NOT_SATISFIED = 0x6982;
export const SW_ISO_CONDITIONS_NOT_SATISFIED = 0x6985;
export const SW_ISO_INCORRECT_DATA = 0x6a80;
export const SW_ISO_FILE_NOT_FOUND = 0x6a82;
export const SW_ISO_WRONG_P1P2 = 0x6a86;
export const SW_ISO_LC_INCONSISTENT = 0x6a87;
export const SW_ISO_WRONG_OFFSET = 0x6b00;
export const SW_ISO_INS_NOT_SUPPORTED = 0x6d00;
export const SW_ISO_CLA_NOT_SUPPORTED = 0x6e00;
export const SW_ISO_INTERNAL_ERROR = 0x6f00;

export const SW_OK = 0x9100;
export const SW_COMMAND_NOT_FOUND = 0x910b;
export const SW_ILLEGAL_COMMAND_CODE = 0x911c;
export const SW_INTEGRITY_ERROR = 0x911e;
export const SW_NO_SUCH_KEY = 0x9140;
export const SW_LENGTH_ERROR = 0x917e;
export const SW_PERMISSION_DENIED = 0x919d;
export const SW_PARAMETER_ERROR = 0x919e;
export const SW_AUTHENTICATION_DELAY = 0x91ad;
export const SW_AUTHENTICATION_ERROR = 0x91ae;
export const SW_ADDITIONAL_FRAME = 0x91af;
export const SW_BOUNDARY_ERROR = 0x91be;
export const SW_COMMAND_ABORTED = 0x91ca;
export const SW_MEMORY_ERROR = 0x91ee;
export const SW_FILE_NOT_FOUND = 0x91f0;

export const CLA_ISO = 0x00;
export const CLA_NATIVE = 0x90;

export const INS_ISO_SELECT = 0xa4;
export const INS_ISO_READ_BINARY = 0xb0;
export const INS_ISO_UPDATE_BINARY = 0xd6;

export const INS_READ_SIG = 0x3c;
export const INS_GET_CARD_UID = 0x51;
export const INS_SET_CONFIGURATION = 0x5c;
export const INS_CHANGE_FILE_SETTINGS = 0x5f;
export const INS_GET_VERSION = 0x60;
export const INS_GET_KEY_VERSION = 0x64;
export const INS_AUTH_EV2_FIRST = 0x71;
export const INS_AUTH_EV2_NON_FIRST = 0x77;
export const INS_WRITE_DATA = 0x8d;
export const INS_READ_DATA = 0xad;
export const INS_ADDITIONAL_FRAME = 0xaf;
export const INS_CHANGE_KEY = 0xc4;
export const INS_GET_FILE_SETTINGS = 0xf5;
export const INS_GET_FILE_COUNTERS = 0xf6;

export const DF_NAME_PICC = new Uint8Array([0xd2, 0x76, 0x00, 0x00, 0x85, 0x01, 0x00]);
export const DF_NAME_APP = new Uint8Array([0xd2, 0x76, 0x00, 0x00, 0x85, 0x01, 0x01]);

export const FID_MF = 0x3f00;
export const FID_APP = 0xe110;
export const FID_CC = 0xe103;
export const FID_NDEF = 0xe104;
export const FID_PROPRIETARY = 0xe105;

export const ACCESS_FREE = 0x0e;
export const ACCESS_NEVER = 0x0f;
export const MAX_APP_KEY = 0x04;
export const SDM_CTR_MAX = 0xffffff;
export const AUTH_DELAY_SEQ_THRESHOLD = 50;

export type CommMode = "plain" | "mac" | "full";

export interface AccessRights {
  read: number;
  write: number;
  readWrite: number;
  change: number;
}

export interface SdmAccessRights {
  metaRead: number;
  fileRead: number;
  ctrRet: number;
}

export interface SdmConfig {
  enabled: boolean;
  uidMirror: boolean;
  ctrMirror: boolean;
  ctrLimitEnabled: boolean;
  encFileData: boolean;
  asciiMode: boolean;
  accessRights: SdmAccessRights;
  uidOffset: number | null;
  ctrOffset: number | null;
  piccDataOffset: number | null;
  macInputOffset: number | null;
  encOffset: number | null;
  encLength: number | null;
  macOffset: number | null;
  ctrLimit: number | null;
}

export interface FileState {
  fileNo: number;
  isoFileId: number;
  shortFileId: number;
  size: number;
  commMode: CommMode;
  accessRights: AccessRights;
  sdm: SdmConfig;
  sdmReadCtr: number;
  data: Uint8Array;
}

export interface CardConfig {
  useRid: boolean;
  disableChainedWrite: boolean;
  lrpEnabled: boolean;
  pdCap2: Uint8Array;
  failedAuthCtrEnabled: boolean;
  totFailCtrLimit: number;
  totFailCtrDecr: number;
  totFailCtr: [number, number, number, number, number];
  seqFailCtr: [number, number, number, number, number];
  authDelayActive: [boolean, boolean, boolean, boolean, boolean];
  strongBackModulation: boolean;
}

export interface VersionInfo {
  hwVendorId: number;
  hwType: number;
  hwSubType: number;
  hwMajor: number;
  hwMinor: number;
  hwStorageSize: number;
  hwProtocol: number;
  swVendorId: number;
  swType: number;
  swSubType: number;
  swMajor: number;
  swMinor: number;
  swStorageSize: number;
  swProtocol: number;
  batchNo: Uint8Array;
  cwProd: number;
  yearProd: number;
}

export interface SessionState {
  keyNo: number;
  ti: Uint8Array;
  cmdCtr: number;
  sesAuthEncKey: Uint8Array;
  sesAuthMacKey: Uint8Array;
}

export interface PendingAuth {
  kind: "first" | "nonFirst";
  keyNo: number;
  rndB: Uint8Array;
  pcdCap2: Uint8Array;
  ti: Uint8Array;
}

export interface PendingGetVersion {
  frameIndex: 1 | 2;
  frames: [Uint8Array, Uint8Array, Uint8Array];
  authenticated: boolean;
  cmdCtrForResponse: number;
  ti: Uint8Array | null;
  sesAuthMacKey: Uint8Array | null;
}

export interface SdmReadSnapshot {
  kind: "isoReadBinary" | "readData";
  fileNo: number;
  data: Uint8Array;
}

export interface RandomSource {
  bytes(length: number): Uint8Array;
}

export interface ApduCommand {
  cla: number;
  ins: number;
  p1: number;
  p2: number;
  data: Uint8Array;
  hasLe: boolean;
  le: number;
}

export interface ApduResponse {
  data: Uint8Array;
  sw1: number;
  sw2: number;
  sw: number;
  raw: Uint8Array;
}

export interface FileStateJson {
  fileNo: number;
  isoFileId: number;
  shortFileId: number;
  size: number;
  commMode: CommMode;
  accessRights: AccessRights;
  sdm: SdmConfig;
  sdmReadCtr: number;
  dataHex: string;
}

export interface CardConfigJson {
  useRid: boolean;
  disableChainedWrite: boolean;
  lrpEnabled: boolean;
  pdCap2Hex: string;
  failedAuthCtrEnabled: boolean;
  totFailCtrLimit: number;
  totFailCtrDecr: number;
  totFailCtr: [number, number, number, number, number];
  seqFailCtr: [number, number, number, number, number];
  authDelayActive: [boolean, boolean, boolean, boolean, boolean];
  strongBackModulation: boolean;
}

export interface VersionInfoJson {
  hwVendorId: number;
  hwType: number;
  hwSubType: number;
  hwMajor: number;
  hwMinor: number;
  hwStorageSize: number;
  hwProtocol: number;
  swVendorId: number;
  swType: number;
  swSubType: number;
  swMajor: number;
  swMinor: number;
  swStorageSize: number;
  swProtocol: number;
  batchNoHex: string;
  cwProd: number;
  yearProd: number;
}

export interface Ntag424StateJson {
  schema: "ntag424-model/1";
  uidHex: string;
  keysHex: [string, string, string, string, string];
  keyVersions: [number, number, number, number, number];
  files: [FileStateJson, FileStateJson, FileStateJson];
  config: CardConfigJson;
  versionInfo: VersionInfoJson;
  originalitySigHex: string;
}
