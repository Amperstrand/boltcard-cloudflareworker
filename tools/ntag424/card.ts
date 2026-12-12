import { deriveKeysFromHex } from "@ntag424/crypto";
import { encodeResponse, encodeStatus, parseApdu } from "./apdu.js";
import {
  aesCbcDecrypt,
  aesCbcEncrypt,
  byteAt,
  bytesEqual,
  bytesToHex,
  calcCommandIv,
  calcCommandMac,
  calcResponseIv,
  calcResponseMac,
  concatBytes,
  defaultRandomSource,
  deriveEv2SessionKeys,
  FACTORY_KEY,
  hexToBytes,
  isoPad,
  isoUnpad,
  jamCrc32Le,
  readU16Le,
  readU24Le,
  rotLeft1,
  writeU24Le,
  xorBytes,
  ZERO_IV,
} from "./crypto.js";
import {
  buildBoltcardUrlTemplate,
  computeBoltcardSdmOffsets,
} from "./ndef.js";
import {
  createDisabledSdm,
  decodeAndValidateChangeFileSettings,
  encodeAccessRights,
  encodeFileSettings,
  encodeSdmAccessRights,
  encodeSdmOptions,
  renderSdmFile,
} from "./sdm.js";
import {
  ACCESS_FREE,
  ACCESS_NEVER,
  CLA_ISO,
  CLA_NATIVE,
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
  INS_ISO_READ_BINARY,
  INS_ISO_SELECT,
  INS_ISO_UPDATE_BINARY,
  INS_READ_DATA,
  INS_READ_SIG,
  INS_SET_CONFIGURATION,
  INS_WRITE_DATA,
  AUTH_DELAY_SEQ_THRESHOLD,
  MAX_APP_KEY,
  SDM_CTR_MAX,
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
  type ApduCommand,
  type CardConfig,
  type CommMode,
  type FileState,
  type FileStateJson,
  type Ntag424StateJson,
  type PendingAuth,
  type PendingGetVersion,
  type RandomSource,
  type SdmReadSnapshot,
  type SessionState,
  type VersionInfo,
} from "./types.js";

const DEFAULT_UID_HEX = "04b10000000001";
const FACTORY_CC_HEX = "001720010000ff0406e104010000000506e10500808283";

function createFactoryFiles(): [FileState, FileState, FileState] {
  const ccData = new Uint8Array(32);
  ccData.set(hexToBytes(FACTORY_CC_HEX), 0);

  const f1: FileState = {
    fileNo: 0x01,
    isoFileId: FID_CC,
    shortFileId: 0x01,
    size: 32,
    commMode: "plain",
    accessRights: { read: ACCESS_FREE, write: 0, readWrite: 0, change: 0 },
    sdm: createDisabledSdm(),
    sdmReadCtr: 0,
    data: ccData,
  };

  const f2: FileState = {
    fileNo: 0x02,
    isoFileId: FID_NDEF,
    shortFileId: 0x02,
    size: 256,
    commMode: "plain",
    accessRights: { read: ACCESS_FREE, write: ACCESS_FREE, readWrite: ACCESS_FREE, change: 0 },
    sdm: createDisabledSdm(),
    sdmReadCtr: 0,
    data: new Uint8Array(256),
  };

  const f3: FileState = {
    fileNo: 0x03,
    isoFileId: FID_PROPRIETARY,
    shortFileId: 0x03,
    size: 128,
    commMode: "full",
    accessRights: { read: 2, write: 3, readWrite: 3, change: 0 },
    sdm: createDisabledSdm(),
    sdmReadCtr: 0,
    data: new Uint8Array(128),
  };

  return [f1, f2, f3];
}

function createFactoryConfig(): CardConfig {
  return {
    useRid: false,
    disableChainedWrite: false,
    lrpEnabled: false,
    pdCap2: new Uint8Array(6),
    failedAuthCtrEnabled: true,
    totFailCtrLimit: 1000,
    totFailCtrDecr: 10,
    totFailCtr: [0, 0, 0, 0, 0],
    seqFailCtr: [0, 0, 0, 0, 0],
    authDelayActive: [false, false, false, false, false],
    strongBackModulation: true,
  };
}

/**
 * AN12196 Rev 1.8 Table 13 is the only byte-level oracle for the version block:
 * `04040830001105` / `04040201011105`. HW sub-type X8h = 50 pF with strong back modulation.
 */
const DEFAULT_BATCH_NO = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x00]);

function createDefaultVersionInfo(overrides: Partial<VersionInfo> = {}): VersionInfo {
  return {
    hwVendorId: 0x04,
    hwType: 0x04,
    hwSubType: 0x08,
    hwMajor: 0x30,
    hwMinor: 0x00,
    hwStorageSize: 0x11,
    hwProtocol: 0x05,
    swVendorId: 0x04,
    swType: 0x04,
    swSubType: 0x02,
    swMajor: 0x01,
    swMinor: 0x01,
    swStorageSize: 0x11,
    swProtocol: 0x05,
    cwProd: 0x26,
    yearProd: 0x26,
    ...overrides,
    batchNo: overrides.batchNo?.slice() ?? DEFAULT_BATCH_NO.slice(),
  };
}

function cloneFile(file: FileState): FileState {
  return {
    fileNo: file.fileNo,
    isoFileId: file.isoFileId,
    shortFileId: file.shortFileId,
    size: file.size,
    commMode: file.commMode,
    accessRights: { ...file.accessRights },
    sdm: {
      ...file.sdm,
      accessRights: { ...file.sdm.accessRights },
    },
    sdmReadCtr: file.sdmReadCtr,
    data: file.data.slice(),
  };
}

export interface FactoryCardOptions {
  uid?: Uint8Array | string;
  rng?: RandomSource;
  originalitySig?: Uint8Array;
  versionInfo?: Partial<VersionInfo>;
}

export interface BoltcardOptions {
  uid: string;
  issuerKey: string;
  urlBase: string;
  version?: number;
  startCounter?: number;
  /**
   * SDMMACInputOffset. Defaults to `"empty"` (`SDMMACInputOffset === SDMMACOffset`, NXP AN12196
   * §4.4.4.2.1 Table 5), matching standard Bolt Card programmers (`bolt-card-programmer`,
   * `bolt-nfc-android-app`, `bolty-rs`, `tools/vpcsc/sun.py`) and `vpcd-bridge.mjs`.
   * Pass `BOLT_CARD_URI_BODY_MAC_INPUT_OFFSET` (7) for the non-empty URI-body MAC window written
   * by `scripts/pcscd-bridge.py`, or `AN_EXAMPLE_MAC_INPUT_OFFSET` (0x43) for AN12196's example.
   */
  macInputOffset?: "empty" | number;
  rng?: RandomSource;
}

export class Ntag424Card {
  private uid: Uint8Array;
  private keys: [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
  private keyVersions: [number, number, number, number, number];
  private files: [FileState, FileState, FileState];
  private config: CardConfig;
  private versionInfo: VersionInfo;
  private originalitySig: Uint8Array;
  private rng: RandomSource;

  private selectedLevel: "picc" | "app" = "picc";
  private selectedFileNo: number | null = null;
  private session: SessionState | null = null;
  private pendingAuth: PendingAuth | null = null;
  private pendingGetVersion: PendingGetVersion | null = null;
  private sdmReadSnapshot: SdmReadSnapshot | null = null;

  private constructor(params: {
    uid: Uint8Array;
    keys: [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array];
    keyVersions: [number, number, number, number, number];
    files: [FileState, FileState, FileState];
    config: CardConfig;
    versionInfo: VersionInfo;
    originalitySig: Uint8Array;
    rng: RandomSource;
  }) {
    this.uid = params.uid;
    this.keys = params.keys;
    this.keyVersions = params.keyVersions;
    this.files = params.files;
    this.config = params.config;
    this.versionInfo = params.versionInfo;
    this.originalitySig = params.originalitySig;
    this.rng = params.rng;
  }

  static factory(options: FactoryCardOptions = {}): Ntag424Card {
    const uidBytes =
      options.uid === undefined
        ? hexToBytes(DEFAULT_UID_HEX)
        : typeof options.uid === "string"
          ? hexToBytes(options.uid)
          : options.uid.slice();
    if (uidBytes.length !== 7) {
      throw new Error(`NTAG 424 UID must be 7 bytes, got ${uidBytes.length}`);
    }
    const sig = options.originalitySig ? options.originalitySig.slice() : new Uint8Array(56);
    if (sig.length !== 56) {
      throw new Error(`Originality signature must be 56 bytes, got ${sig.length}`);
    }
    return new Ntag424Card({
      uid: uidBytes,
      keys: [
        FACTORY_KEY.slice(),
        FACTORY_KEY.slice(),
        FACTORY_KEY.slice(),
        FACTORY_KEY.slice(),
        FACTORY_KEY.slice(),
      ],
      keyVersions: [0, 0, 0, 0, 0],
      files: createFactoryFiles(),
      config: createFactoryConfig(),
      versionInfo: createDefaultVersionInfo(options.versionInfo),
      originalitySig: sig,
      rng: options.rng ?? defaultRandomSource,
    });
  }

  static boltcard(options: BoltcardOptions): Ntag424Card {
    const version = options.version ?? 1;
    const startCounter = options.startCounter ?? 1;
    if (startCounter < 1 || startCounter > SDM_CTR_MAX) {
      throw new Error(`startCounter must be in [1, ${SDM_CTR_MAX}], got ${startCounter}`);
    }
    const card = Ntag424Card.factory({ uid: options.uid, rng: options.rng });
    const derived = deriveKeysFromHex(options.uid, options.issuerKey, version);
    const urlTemplate = buildBoltcardUrlTemplate(options.urlBase);
    const { ndefBytes, piccDataOffset, macInputOffset, macOffset } = computeBoltcardSdmOffsets(
      urlTemplate,
      options.macInputOffset ?? "empty",
    );

    const ndefFile = card.files[1];
    ndefFile.data.fill(0);
    ndefFile.data.set(ndefBytes, 0);
    ndefFile.commMode = "plain";
    ndefFile.accessRights = { read: ACCESS_FREE, write: 0, readWrite: 0, change: 0 };
    ndefFile.sdm = {
      enabled: true,
      uidMirror: true,
      ctrMirror: true,
      ctrLimitEnabled: false,
      encFileData: false,
      asciiMode: true,
      accessRights: { metaRead: 1, fileRead: 2, ctrRet: ACCESS_NEVER },
      uidOffset: null,
      ctrOffset: null,
      piccDataOffset,
      macInputOffset,
      encOffset: null,
      encLength: null,
      macOffset,
      ctrLimit: null,
    };
    ndefFile.sdmReadCtr = startCounter - 1;

    card.keys = [
      hexToBytes(derived.k0),
      hexToBytes(derived.k1),
      hexToBytes(derived.k2),
      hexToBytes(derived.k3),
      hexToBytes(derived.k4),
    ];
    card.keyVersions = [version, version, version, version, version];
    return card;
  }

  static fromJSON(input: Ntag424StateJson | string, rng: RandomSource = defaultRandomSource): Ntag424Card {
    const state: Ntag424StateJson = typeof input === "string" ? (JSON.parse(input) as Ntag424StateJson) : input;
    if (state.schema !== "ntag424-model/1") {
      throw new Error(`Unsupported NTAG 424 state schema: ${String(state.schema)}`);
    }
    const uid = hexToBytes(state.uidHex);
    if (uid.length !== 7) {
      throw new Error(`Invalid UID length: ${uid.length}`);
    }
    const keys: [Uint8Array, Uint8Array, Uint8Array, Uint8Array, Uint8Array] = [
      hexToBytes(state.keysHex[0]),
      hexToBytes(state.keysHex[1]),
      hexToBytes(state.keysHex[2]),
      hexToBytes(state.keysHex[3]),
      hexToBytes(state.keysHex[4]),
    ];
    for (const k of keys) {
      if (k.length !== 16) throw new Error(`Invalid key length: ${k.length}`);
    }
    const loadFile = (fj: FileStateJson): FileState => {
      const data = hexToBytes(fj.dataHex);
      if (data.length !== fj.size) {
        throw new Error(`File ${fj.fileNo} size mismatch: ${data.length} vs ${fj.size}`);
      }
      return {
        fileNo: fj.fileNo,
        isoFileId: fj.isoFileId,
        shortFileId: fj.shortFileId,
        size: fj.size,
        commMode: fj.commMode,
        accessRights: { ...fj.accessRights },
        sdm: { ...fj.sdm, accessRights: { ...fj.sdm.accessRights } },
        sdmReadCtr: fj.sdmReadCtr,
        data,
      };
    };
    const files: [FileState, FileState, FileState] = [
      loadFile(state.files[0]),
      loadFile(state.files[1]),
      loadFile(state.files[2]),
    ];
    const pdCap2 = hexToBytes(state.config.pdCap2Hex);
    const batchNo = hexToBytes(state.versionInfo.batchNoHex);
    const originalitySig = hexToBytes(state.originalitySigHex);
    if (pdCap2.length !== 6) throw new Error(`Invalid pdCap2 length: ${pdCap2.length}`);
    if (batchNo.length !== 5) throw new Error(`Invalid batchNo length: ${batchNo.length}`);
    if (originalitySig.length !== 56) {
      throw new Error(`Invalid originality signature length: ${originalitySig.length}`);
    }
    const rawDelay: readonly boolean[] | undefined = state.config.authDelayActive;
    const authDelayActive: [boolean, boolean, boolean, boolean, boolean] = rawDelay
      ? [
          Boolean(rawDelay[0]),
          Boolean(rawDelay[1]),
          Boolean(rawDelay[2]),
          Boolean(rawDelay[3]),
          Boolean(rawDelay[4]),
        ]
      : [false, false, false, false, false];
    return new Ntag424Card({
      uid,
      keys,
      keyVersions: [
        state.keyVersions[0],
        state.keyVersions[1],
        state.keyVersions[2],
        state.keyVersions[3],
        state.keyVersions[4],
      ],
      files,
      config: {
        useRid: state.config.useRid,
        disableChainedWrite: state.config.disableChainedWrite,
        lrpEnabled: state.config.lrpEnabled,
        pdCap2,
        failedAuthCtrEnabled: state.config.failedAuthCtrEnabled,
        totFailCtrLimit: state.config.totFailCtrLimit,
        totFailCtrDecr: state.config.totFailCtrDecr,
        totFailCtr: [
          state.config.totFailCtr[0],
          state.config.totFailCtr[1],
          state.config.totFailCtr[2],
          state.config.totFailCtr[3],
          state.config.totFailCtr[4],
        ],
        seqFailCtr: [
          state.config.seqFailCtr[0],
          state.config.seqFailCtr[1],
          state.config.seqFailCtr[2],
          state.config.seqFailCtr[3],
          state.config.seqFailCtr[4],
        ],
        authDelayActive,
        strongBackModulation: state.config.strongBackModulation,
      },
      versionInfo: {
        ...state.versionInfo,
        batchNo,
      },
      originalitySig,
      rng,
    });
  }

  toJSON(): Ntag424StateJson {
    const dumpFile = (f: FileState): FileStateJson => ({
      fileNo: f.fileNo,
      isoFileId: f.isoFileId,
      shortFileId: f.shortFileId,
      size: f.size,
      commMode: f.commMode,
      accessRights: { ...f.accessRights },
      sdm: { ...f.sdm, accessRights: { ...f.sdm.accessRights } },
      sdmReadCtr: f.sdmReadCtr,
      dataHex: bytesToHex(f.data),
    });
    return {
      schema: "ntag424-model/1",
      uidHex: bytesToHex(this.uid),
      keysHex: [
        bytesToHex(this.keys[0]),
        bytesToHex(this.keys[1]),
        bytesToHex(this.keys[2]),
        bytesToHex(this.keys[3]),
        bytesToHex(this.keys[4]),
      ],
      keyVersions: [
        this.keyVersions[0],
        this.keyVersions[1],
        this.keyVersions[2],
        this.keyVersions[3],
        this.keyVersions[4],
      ],
      files: [dumpFile(this.files[0]), dumpFile(this.files[1]), dumpFile(this.files[2])],
      config: {
        useRid: this.config.useRid,
        disableChainedWrite: this.config.disableChainedWrite,
        lrpEnabled: this.config.lrpEnabled,
        pdCap2Hex: bytesToHex(this.config.pdCap2),
        failedAuthCtrEnabled: this.config.failedAuthCtrEnabled,
        totFailCtrLimit: this.config.totFailCtrLimit,
        totFailCtrDecr: this.config.totFailCtrDecr,
        totFailCtr: [
          this.config.totFailCtr[0],
          this.config.totFailCtr[1],
          this.config.totFailCtr[2],
          this.config.totFailCtr[3],
          this.config.totFailCtr[4],
        ],
        seqFailCtr: [
          this.config.seqFailCtr[0],
          this.config.seqFailCtr[1],
          this.config.seqFailCtr[2],
          this.config.seqFailCtr[3],
          this.config.seqFailCtr[4],
        ],
        authDelayActive: [
          this.config.authDelayActive[0],
          this.config.authDelayActive[1],
          this.config.authDelayActive[2],
          this.config.authDelayActive[3],
          this.config.authDelayActive[4],
        ],
        strongBackModulation: this.config.strongBackModulation,
      },
      versionInfo: {
        hwVendorId: this.versionInfo.hwVendorId,
        hwType: this.versionInfo.hwType,
        hwSubType: this.versionInfo.hwSubType,
        hwMajor: this.versionInfo.hwMajor,
        hwMinor: this.versionInfo.hwMinor,
        hwStorageSize: this.versionInfo.hwStorageSize,
        hwProtocol: this.versionInfo.hwProtocol,
        swVendorId: this.versionInfo.swVendorId,
        swType: this.versionInfo.swType,
        swSubType: this.versionInfo.swSubType,
        swMajor: this.versionInfo.swMajor,
        swMinor: this.versionInfo.swMinor,
        swStorageSize: this.versionInfo.swStorageSize,
        swProtocol: this.versionInfo.swProtocol,
        batchNoHex: bytesToHex(this.versionInfo.batchNo),
        cwProd: this.versionInfo.cwProd,
        yearProd: this.versionInfo.yearProd,
      },
      originalitySigHex: bytesToHex(this.originalitySig),
    };
  }

  getUidHex(): string {
    return bytesToHex(this.uid).toUpperCase();
  }

  getAnticollisionUid(): Uint8Array {
    if (this.config.useRid) {
      const rid = this.rng.bytes(4);
      rid[0] = 0x08;
      return rid;
    }
    return this.uid.slice();
  }

  isFresh(): boolean {
    for (let i = 0; i < 5; i++) {
      const k = this.keys[i];
      const v = this.keyVersions[i];
      if (!k || !bytesEqual(k, FACTORY_KEY) || v !== 0) return false;
    }
    const ndef = this.files[1];
    if (ndef.sdm.enabled) return false;
    const nlen = (byteAt(ndef.data, 0) << 8) | byteAt(ndef.data, 1);
    if (nlen !== 0) return false;
    return true;
  }

  isPersonalised(): boolean {
    return !this.isFresh();
  }

  setRandomSource(rng: RandomSource): void {
    this.rng = rng;
  }

  setSdmReadCounter(counter: number): void {
    if (counter < 0 || counter > SDM_CTR_MAX) {
      throw new RangeError(`SDMReadCtr out of range: ${counter}`);
    }
    this.files[1].sdmReadCtr = counter;
    this.sdmReadSnapshot = null;
  }

  getSdmReadCounter(): number {
    return this.files[1].sdmReadCtr;
  }

  getFileSnapshot(fileNo: number): FileState | null {
    const file = this.getFileByNo(fileNo);
    return file ? cloneFile(file) : null;
  }

  resetField(): void {
    this.selectedLevel = "picc";
    this.selectedFileNo = null;
    this.session = null;
    this.pendingAuth = null;
    this.pendingGetVersion = null;
    this.sdmReadSnapshot = null;
    this.config.authDelayActive = [false, false, false, false, false];
  }

  transceiveHex(apduHex: string): string {
    return bytesToHex(this.transceive(hexToBytes(apduHex))).toUpperCase();
  }

  transceive(rawApdu: Uint8Array): Uint8Array {
    const parsed = parseApdu(rawApdu);
    if (!parsed) {
      const cla = rawApdu.length > 0 ? byteAt(rawApdu, 0) : 0x00;
      return encodeStatus(cla === CLA_NATIVE ? SW_LENGTH_ERROR : SW_ISO_WRONG_LENGTH);
    }

    if (parsed.cla !== CLA_ISO && parsed.cla !== CLA_NATIVE) {
      this.abortPending();
      return encodeStatus(SW_ISO_CLA_NOT_SUPPORTED);
    }

    const isAdditionalFrame = parsed.cla === CLA_NATIVE && parsed.ins === INS_ADDITIONAL_FRAME;
    if (!isAdditionalFrame && (this.pendingAuth !== null || this.pendingGetVersion !== null)) {
      const hadPendingAuth = this.pendingAuth !== null;
      this.pendingAuth = null;
      this.pendingGetVersion = null;
      if (hadPendingAuth) {
        this.session = null;
      }
      this.sdmReadSnapshot = null;
      return encodeStatus(
        parsed.cla === CLA_ISO ? SW_ISO_CONDITIONS_NOT_SATISFIED : SW_COMMAND_ABORTED,
      );
    }

    const isIsoRead = parsed.cla === CLA_ISO && parsed.ins === INS_ISO_READ_BINARY;
    const isNativeRead = parsed.cla === CLA_NATIVE && parsed.ins === INS_READ_DATA;
    if (!isIsoRead && !isNativeRead) {
      this.sdmReadSnapshot = null;
    }

    if (parsed.cla === CLA_ISO) {
      return this.handleIsoCommand(parsed);
    }
    return this.handleNativeCommand(parsed);
  }

  private abortPending(): void {
    if (this.pendingAuth !== null) {
      this.pendingAuth = null;
      this.session = null;
    }
    this.pendingGetVersion = null;
    this.sdmReadSnapshot = null;
  }

  /**
   * Datasheet NT4H2421Gx Rev 3.0 section 8.1 and AN12196 Rev 1.8 section 7.4: every app key owns a
   * TotFailCtr and a SeqFailCtr. Returns the status word that AuthenticateEV2* Part1 must answer
   * with, or null when the authentication may proceed.
   */
  private authLockStatus(keyNo: number): number | null {
    if (!this.config.failedAuthCtrEnabled) return null;
    if ((this.config.totFailCtr[keyNo] ?? 0) >= this.config.totFailCtrLimit) {
      return SW_PERMISSION_DENIED;
    }
    if (this.config.authDelayActive[keyNo]) {
      return SW_AUTHENTICATION_DELAY;
    }
    return null;
  }

  private recordAuthFailure(keyNo: number): void {
    if (!this.config.failedAuthCtrEnabled) return;
    this.config.totFailCtr[keyNo] = Math.min(0xffff, (this.config.totFailCtr[keyNo] ?? 0) + 1);
    this.config.seqFailCtr[keyNo] = Math.min(0xff, (this.config.seqFailCtr[keyNo] ?? 0) + 1);
    if ((this.config.seqFailCtr[keyNo] ?? 0) >= AUTH_DELAY_SEQ_THRESHOLD) {
      this.config.authDelayActive[keyNo] = true;
    }
  }

  private recordAuthSuccess(keyNo: number): void {
    if (!this.config.failedAuthCtrEnabled) return;
    this.config.totFailCtr[keyNo] = Math.max(0, (this.config.totFailCtr[keyNo] ?? 0) - this.config.totFailCtrDecr);
    this.config.seqFailCtr[keyNo] = 0;
    this.config.authDelayActive[keyNo] = false;
  }

  private resetKeyFailCounters(keyNo: number): void {
    this.config.totFailCtr[keyNo] = 0;
    this.config.seqFailCtr[keyNo] = 0;
    this.config.authDelayActive[keyNo] = false;
  }

  private failAuthSession(sw: number): Uint8Array {
    this.session = null;
    this.pendingAuth = null;
    this.pendingGetVersion = null;
    return encodeStatus(sw);
  }

  private getFileByNo(fileNo: number): FileState | null {
    for (const f of this.files) {
      if (f.fileNo === fileNo) return f;
    }
    return null;
  }

  private getFileByIsoId(fid: number): FileState | null {
    for (const f of this.files) {
      if (f.isoFileId === fid) return f;
    }
    return null;
  }

  private getFileByShortId(sfid: number): FileState | null {
    for (const f of this.files) {
      if (f.shortFileId === sfid) return f;
    }
    return null;
  }

  private handleIsoCommand(cmd: ApduCommand): Uint8Array {
    switch (cmd.ins) {
      case INS_ISO_SELECT:
        return this.handleIsoSelect(cmd);
      case INS_ISO_READ_BINARY:
        return this.handleIsoReadBinary(cmd);
      case INS_ISO_UPDATE_BINARY:
        return this.handleIsoUpdateBinary(cmd);
      default:
        return encodeStatus(SW_ISO_INS_NOT_SUPPORTED);
    }
  }

  private handleIsoSelect(cmd: ApduCommand): Uint8Array {
    // Datasheet NT4H2421Gx Rev 3.0, section 10.9.1 / Tables 84-86. The command never touches the
    // EV2 session: AN12196 sections 6.12-6.14 interleave an ISO select between an
    // AuthenticateEV2First and an AuthenticateEV2NonFirst of the same session.
    if (cmd.p2 !== 0x00 && cmd.p2 !== 0x0c) {
      return encodeStatus(SW_ISO_WRONG_P1P2);
    }

    const selectLevel = (level: "picc" | "app"): Uint8Array => {
      this.selectedLevel = level;
      this.selectedFileNo = null;
      return encodeStatus(SW_ISO_OK);
    };

    if (cmd.p1 === 0x04) {
      if (cmd.data.length === 0 || cmd.data.length > 16) {
        return encodeStatus(SW_ISO_LC_INCONSISTENT);
      }
      if (bytesEqual(cmd.data, DF_NAME_PICC)) {
        return selectLevel("picc");
      }
      if (bytesEqual(cmd.data, DF_NAME_APP)) {
        return selectLevel("app");
      }
      return encodeStatus(SW_ISO_FILE_NOT_FOUND);
    }

    if (cmd.p1 === 0x03 || (cmd.p1 === 0x00 && cmd.data.length === 0)) {
      if (cmd.data.length !== 0) {
        return encodeStatus(SW_ISO_LC_INCONSISTENT);
      }
      return selectLevel("picc");
    }

    if (cmd.p1 === 0x00 || cmd.p1 === 0x01 || cmd.p1 === 0x02) {
      if (cmd.data.length !== 2) {
        return encodeStatus(SW_ISO_LC_INCONSISTENT);
      }
      const fid = (byteAt(cmd.data, 0) << 8) | byteAt(cmd.data, 1);
      if (cmd.p1 !== 0x02) {
        if (fid === FID_MF) {
          return selectLevel("picc");
        }
        if (fid === FID_APP) {
          return selectLevel("app");
        }
      }
      if (this.selectedLevel === "app") {
        const ef = this.getFileByIsoId(fid);
        if (ef) {
          this.selectedFileNo = ef.fileNo;
          return encodeStatus(SW_ISO_OK);
        }
      }
      return encodeStatus(SW_ISO_FILE_NOT_FOUND);
    }

    return encodeStatus(SW_ISO_WRONG_P1P2);
  }

  private resolveIsoFileAndOffset(
    cmd: ApduCommand,
  ): { ok: true; file: FileState; offset: number } | { ok: false; sw: number } {
    if ((cmd.p1 & 0x80) !== 0) {
      if ((cmd.p1 & 0x60) !== 0) {
        return { ok: false, sw: SW_ISO_WRONG_P1P2 };
      }
      const sfid = cmd.p1 & 0x1f;
      if (sfid === 0x1f) {
        return { ok: false, sw: SW_ISO_WRONG_P1P2 };
      }
      let file: FileState | null;
      if (sfid === 0x00) {
        if (this.selectedLevel !== "app" || this.selectedFileNo === null) {
          return { ok: false, sw: SW_ISO_CONDITIONS_NOT_SATISFIED };
        }
        file = this.getFileByNo(this.selectedFileNo);
      } else {
        if (this.selectedLevel !== "app") {
          return { ok: false, sw: SW_ISO_FILE_NOT_FOUND };
        }
        file = this.getFileByShortId(sfid);
        if (file) {
          this.selectedFileNo = file.fileNo;
        }
      }
      if (!file) {
        return { ok: false, sw: SW_ISO_FILE_NOT_FOUND };
      }
      return { ok: true, file, offset: cmd.p2 };
    }

    if (this.selectedLevel !== "app" || this.selectedFileNo === null) {
      return { ok: false, sw: SW_ISO_CONDITIONS_NOT_SATISFIED };
    }
    const file = this.getFileByNo(this.selectedFileNo);
    if (!file) {
      return { ok: false, sw: SW_ISO_FILE_NOT_FOUND };
    }
    return { ok: true, file, offset: (cmd.p1 << 8) | cmd.p2 };
  }

  private getUnauthenticatedFileView(
    file: FileState,
    kind: "isoReadBinary" | "readData",
  ): { ok: true; data: Uint8Array } | { ok: false; sw: number } {
    if (!file.sdm.enabled) {
      return { ok: true, data: file.data };
    }
    if (
      this.sdmReadSnapshot !== null &&
      this.sdmReadSnapshot.kind === kind &&
      this.sdmReadSnapshot.fileNo === file.fileNo
    ) {
      return { ok: true, data: this.sdmReadSnapshot.data };
    }

    if (file.sdmReadCtr >= SDM_CTR_MAX) {
      return {
        ok: false,
        sw: kind === "isoReadBinary" ? SW_ISO_SECURITY_NOT_SATISFIED : SW_INTEGRITY_ERROR,
      };
    }
    if (
      file.sdm.ctrLimitEnabled &&
      file.sdm.ctrLimit !== null &&
      file.sdmReadCtr >= file.sdm.ctrLimit
    ) {
      return {
        ok: false,
        sw: kind === "isoReadBinary" ? SW_ISO_SECURITY_NOT_SATISFIED : SW_PERMISSION_DENIED,
      };
    }

    file.sdmReadCtr += 1;
    const randomPadding = this.rng.bytes(16);
    const rendered = renderSdmFile(file, this.uid, this.keys, file.sdmReadCtr, randomPadding);
    this.sdmReadSnapshot = { kind, fileNo: file.fileNo, data: rendered };
    return { ok: true, data: rendered };
  }

  private handleIsoReadBinary(cmd: ApduCommand): Uint8Array {
    if (cmd.data.length !== 0) {
      return encodeStatus(SW_ISO_WRONG_LENGTH);
    }
    // Table 89: "AuthenticatedEV2 not allowed. AuthenticatedLRP not allowed."
    if (this.session !== null) {
      return encodeStatus(SW_ISO_SECURITY_NOT_SATISFIED);
    }
    const resolved = this.resolveIsoFileAndOffset(cmd);
    if (!resolved.ok) {
      return encodeStatus(resolved.sw);
    }
    const { file, offset } = resolved;
    const canReadUnauth =
      file.accessRights.read === ACCESS_FREE ||
      file.accessRights.readWrite === ACCESS_FREE ||
      (file.sdm.enabled && file.sdm.accessRights.fileRead <= MAX_APP_KEY);
    if (!canReadUnauth) {
      return encodeStatus(SW_ISO_SECURITY_NOT_SATISFIED);
    }
    if (offset >= file.size) {
      return encodeStatus(SW_ISO_WRONG_OFFSET);
    }

    const view = this.getUnauthenticatedFileView(file, "isoReadBinary");
    if (!view.ok) {
      return encodeStatus(view.sw);
    }

    const requestedLen = cmd.hasLe ? cmd.le : 256;
    const end = Math.min(file.size, offset + requestedLen);
    return encodeResponse(view.data.subarray(offset, end), SW_ISO_OK);
  }

  private handleIsoUpdateBinary(cmd: ApduCommand): Uint8Array {
    if (cmd.data.length === 0) {
      return encodeStatus(SW_ISO_WRONG_LENGTH);
    }
    // Table 92: "AuthenticatedEV2 not allowed. AuthenticatedLRP not allowed."
    if (this.session !== null) {
      return encodeStatus(SW_ISO_SECURITY_NOT_SATISFIED);
    }
    const resolved = this.resolveIsoFileAndOffset(cmd);
    if (!resolved.ok) {
      return encodeStatus(resolved.sw);
    }
    const { file, offset } = resolved;
    // Table 92: only free write with Write or ReadWrite equal to Eh is allowed. The file's
    // communication mode does not take part: the command is always plain.
    const canFreeWrite =
      file.accessRights.write === ACCESS_FREE || file.accessRights.readWrite === ACCESS_FREE;
    if (!canFreeWrite) {
      return encodeStatus(SW_ISO_SECURITY_NOT_SATISFIED);
    }
    if (offset + cmd.data.length > file.size) {
      return encodeStatus(SW_ISO_CONDITIONS_NOT_SATISFIED);
    }
    file.data.set(cmd.data, offset);
    return encodeStatus(SW_ISO_OK);
  }

  private handleNativeCommand(cmd: ApduCommand): Uint8Array {
    if (cmd.p1 !== 0x00 || cmd.p2 !== 0x00) {
      return this.failAuthSession(SW_PARAMETER_ERROR);
    }

    switch (cmd.ins) {
      case INS_ADDITIONAL_FRAME:
        return this.handleAdditionalFrame(cmd);
      case INS_GET_VERSION:
        return this.handleGetVersion(cmd);
      case INS_AUTH_EV2_FIRST:
        return this.handleAuthFirstPart1(cmd);
      case INS_AUTH_EV2_NON_FIRST:
        return this.handleAuthNonFirstPart1(cmd);
      case INS_GET_KEY_VERSION:
        return this.handleGetKeyVersion(cmd);
      case INS_CHANGE_KEY:
        return this.handleChangeKey(cmd);
      case INS_GET_FILE_SETTINGS:
        return this.handleGetFileSettings(cmd);
      case INS_CHANGE_FILE_SETTINGS:
        return this.handleChangeFileSettings(cmd);
      case INS_GET_FILE_COUNTERS:
        return this.handleGetFileCounters(cmd);
      case INS_READ_DATA:
        return this.handleReadData(cmd);
      case INS_WRITE_DATA:
        return this.handleWriteData(cmd);
      case INS_SET_CONFIGURATION:
        return this.handleSetConfiguration(cmd);
      case INS_GET_CARD_UID:
        return this.handleGetCardUid(cmd);
      case INS_READ_SIG:
        return this.handleReadSig(cmd);
      default:
        return this.failAuthSession(SW_ILLEGAL_COMMAND_CODE);
    }
  }

  private verifyCmdCtrAvailable(): boolean {
    if (!this.session) return true;
    return this.session.cmdCtr < 0xffff;
  }

  private verifyIncomingMac(
    session: SessionState,
    ins: number,
    header: Uint8Array,
    data: Uint8Array,
    receivedMac: Uint8Array,
  ): boolean {
    const expected = calcCommandMac(
      session.sesAuthMacKey,
      ins,
      session.cmdCtr,
      session.ti,
      header,
      data,
    );
    return bytesEqual(expected, receivedMac);
  }

  private buildMacResponse(session: SessionState, data: Uint8Array, rc = 0x00): Uint8Array {
    const mac = calcResponseMac(session.sesAuthMacKey, rc, session.cmdCtr, session.ti, data);
    return encodeResponse(concatBytes(data, mac), 0x9100 | rc);
  }

  private buildFullResponse(session: SessionState, plainData: Uint8Array, rc = 0x00): Uint8Array {
    if (plainData.length === 0) {
      return this.buildMacResponse(session, new Uint8Array(0), rc);
    }
    const iv = calcResponseIv(session.sesAuthEncKey, session.ti, session.cmdCtr);
    const enc = aesCbcEncrypt(session.sesAuthEncKey, iv, isoPad(plainData));
    const mac = calcResponseMac(session.sesAuthMacKey, rc, session.cmdCtr, session.ti, enc);
    return encodeResponse(concatBytes(enc, mac), 0x9100 | rc);
  }

  private handleAdditionalFrame(cmd: ApduCommand): Uint8Array {
    if (this.pendingAuth !== null) {
      return this.handleAuthPart2(cmd);
    }
    if (this.pendingGetVersion !== null) {
      return this.handleGetVersionContinuation(cmd);
    }
    return this.failAuthSession(SW_COMMAND_ABORTED);
  }

  private handleGetVersion(cmd: ApduCommand): Uint8Array {
    const v = this.versionInfo;
    const hwSubType = this.config.strongBackModulation ? v.hwSubType & 0x7f : v.hwSubType | 0x80;
    const frame1 = new Uint8Array([
      v.hwVendorId,
      v.hwType,
      hwSubType,
      v.hwMajor,
      v.hwMinor,
      v.hwStorageSize,
      v.hwProtocol,
    ]);
    const frame2 = new Uint8Array([
      v.swVendorId,
      v.swType,
      v.swSubType,
      v.swMajor,
      v.swMinor,
      v.swStorageSize,
      v.swProtocol,
    ]);
    const uidOut = this.config.useRid ? new Uint8Array(7) : this.uid.slice();
    const frame3 = concatBytes(uidOut, v.batchNo, new Uint8Array([v.cwProd, v.yearProd]));

    if (this.session !== null) {
      if (!this.verifyCmdCtrAvailable()) {
        return this.failAuthSession(SW_INTEGRITY_ERROR);
      }
      if (cmd.data.length !== 8) {
        return this.failAuthSession(SW_LENGTH_ERROR);
      }
      if (
        !this.verifyIncomingMac(
          this.session,
          INS_GET_VERSION,
          new Uint8Array(0),
          new Uint8Array(0),
          cmd.data,
        )
      ) {
        return this.failAuthSession(SW_INTEGRITY_ERROR);
      }
      this.session.cmdCtr += 1;
      this.pendingGetVersion = {
        frameIndex: 1,
        frames: [frame1, frame2, frame3],
        authenticated: true,
        cmdCtrForResponse: this.session.cmdCtr,
        ti: this.session.ti.slice(),
        sesAuthMacKey: this.session.sesAuthMacKey.slice(),
      };
      return encodeResponse(frame1, SW_ADDITIONAL_FRAME);
    }

    if (cmd.data.length !== 0) {
      return encodeStatus(SW_LENGTH_ERROR);
    }
    this.pendingGetVersion = {
      frameIndex: 1,
      frames: [frame1, frame2, frame3],
      authenticated: false,
      cmdCtrForResponse: 0,
      ti: null,
      sesAuthMacKey: null,
    };
    return encodeResponse(frame1, SW_ADDITIONAL_FRAME);
  }

  private handleGetVersionContinuation(cmd: ApduCommand): Uint8Array {
    const pending = this.pendingGetVersion;
    if (!pending) return encodeStatus(SW_COMMAND_ABORTED);
    if (cmd.data.length !== 0) {
      this.pendingGetVersion = null;
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    if (pending.frameIndex === 1) {
      pending.frameIndex = 2;
      return encodeResponse(pending.frames[1], SW_ADDITIONAL_FRAME);
    }
    this.pendingGetVersion = null;
    if (pending.authenticated && pending.ti && pending.sesAuthMacKey) {
      const allData = concatBytes(pending.frames[0], pending.frames[1], pending.frames[2]);
      const mac = calcResponseMac(
        pending.sesAuthMacKey,
        0x00,
        pending.cmdCtrForResponse,
        pending.ti,
        allData,
      );
      return encodeResponse(concatBytes(pending.frames[2], mac), SW_OK);
    }
    return encodeResponse(pending.frames[2], SW_OK);
  }

  private handleAuthFirstPart1(cmd: ApduCommand): Uint8Array {
    if (cmd.data.length < 2) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    const keyNoByte = byteAt(cmd.data, 0);
    if ((keyNoByte & 0xc0) !== 0) {
      return this.failAuthSession(SW_PARAMETER_ERROR);
    }
    const keyNo = keyNoByte & 0x3f;
    // Datasheet section 9.1.5: longer messages are accepted as long as LenCap is correct.
    const lenCap = byteAt(cmd.data, 1);
    if (lenCap > 6 || cmd.data.length < 2 + lenCap) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    if (this.selectedLevel !== "app") {
      return this.failAuthSession(SW_PERMISSION_DENIED);
    }
    if (keyNo > MAX_APP_KEY) {
      return this.failAuthSession(SW_NO_SUCH_KEY);
    }
    // Table 27: PERMISSION_DENIED when EV2 authentication is not allowed by configuration
    // (the AES-to-LRP switch is permanent and LRP secure messaging is not modelled).
    if (this.config.lrpEnabled) {
      return this.failAuthSession(SW_PERMISSION_DENIED);
    }
    const lockStatus = this.authLockStatus(keyNo);
    if (lockStatus !== null) {
      return this.failAuthSession(lockStatus);
    }

    const pcdCap2 = new Uint8Array(6);
    if (lenCap > 0) {
      pcdCap2.set(cmd.data.subarray(2, 2 + lenCap), 0);
    }

    const key = this.keys[keyNo];
    if (!key) return this.failAuthSession(SW_NO_SUCH_KEY);

    const rndB = this.rng.bytes(16);
    const ti = this.rng.bytes(4);
    const encRndB = aesCbcEncrypt(key, ZERO_IV, rndB);

    this.session = null;
    this.pendingAuth = { kind: "first", keyNo, rndB, pcdCap2, ti };
    return encodeResponse(encRndB, SW_ADDITIONAL_FRAME);
  }

  private handleAuthNonFirstPart1(cmd: ApduCommand): Uint8Array {
    if (cmd.data.length !== 1) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    const keyNoByte = byteAt(cmd.data, 0);
    if ((keyNoByte & 0xc0) !== 0) {
      return this.failAuthSession(SW_PARAMETER_ERROR);
    }
    const keyNo = keyNoByte & 0x3f;
    if (this.selectedLevel !== "app" || this.session === null) {
      return this.failAuthSession(SW_PERMISSION_DENIED);
    }
    if (keyNo > MAX_APP_KEY) {
      return this.failAuthSession(SW_NO_SUCH_KEY);
    }
    const lockStatus = this.authLockStatus(keyNo);
    if (lockStatus !== null) {
      return this.failAuthSession(lockStatus);
    }

    const key = this.keys[keyNo];
    if (!key) return this.failAuthSession(SW_NO_SUCH_KEY);

    const rndB = this.rng.bytes(16);
    const encRndB = aesCbcEncrypt(key, ZERO_IV, rndB);
    this.pendingAuth = {
      kind: "nonFirst",
      keyNo,
      rndB,
      pcdCap2: new Uint8Array(6),
      ti: this.session.ti.slice(),
    };
    return encodeResponse(encRndB, SW_ADDITIONAL_FRAME);
  }

  private handleAuthPart2(cmd: ApduCommand): Uint8Array {
    const pending = this.pendingAuth;
    this.pendingAuth = null;
    if (!pending) return this.failAuthSession(SW_COMMAND_ABORTED);

    if (cmd.data.length !== 32) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    const key = this.keys[pending.keyNo];
    if (!key) return this.failAuthSession(SW_NO_SUCH_KEY);

    const decrypted = aesCbcDecrypt(key, ZERO_IV, cmd.data);
    const rndA = decrypted.subarray(0, 16);
    const rndBPrimeRecv = decrypted.subarray(16, 32);
    const rndBPrimeExpected = rotLeft1(pending.rndB);

    if (!bytesEqual(rndBPrimeRecv, rndBPrimeExpected)) {
      this.recordAuthFailure(pending.keyNo);
      return this.failAuthSession(SW_AUTHENTICATION_ERROR);
    }
    this.recordAuthSuccess(pending.keyNo);

    const rndAPrime = rotLeft1(rndA);
    const { sesAuthEncKey, sesAuthMacKey } = deriveEv2SessionKeys(key, rndA, pending.rndB);

    if (pending.kind === "first") {
      const respPlain = concatBytes(pending.ti, rndAPrime, this.config.pdCap2, pending.pcdCap2);
      const respEnc = aesCbcEncrypt(key, ZERO_IV, respPlain);
      this.session = {
        keyNo: pending.keyNo,
        ti: pending.ti.slice(),
        cmdCtr: 0,
        sesAuthEncKey,
        sesAuthMacKey,
      };
      return encodeResponse(respEnc, SW_OK);
    }

    const prevCmdCtr = this.session ? this.session.cmdCtr : 0;
    const respEnc = aesCbcEncrypt(key, ZERO_IV, rndAPrime);
    this.session = {
      keyNo: pending.keyNo,
      ti: pending.ti.slice(),
      cmdCtr: prevCmdCtr,
      sesAuthEncKey,
      sesAuthMacKey,
    };
    return encodeResponse(respEnc, SW_OK);
  }

  private handleGetKeyVersion(cmd: ApduCommand): Uint8Array {
    if (this.session !== null) {
      if (!this.verifyCmdCtrAvailable()) return this.failAuthSession(SW_INTEGRITY_ERROR);
      if (cmd.data.length !== 9) return this.failAuthSession(SW_LENGTH_ERROR);
      const header = cmd.data.subarray(0, 1);
      const mac = cmd.data.subarray(1, 9);
      if (!this.verifyIncomingMac(this.session, INS_GET_KEY_VERSION, header, new Uint8Array(0), mac)) {
        return this.failAuthSession(SW_INTEGRITY_ERROR);
      }
      const keyNoByte = byteAt(header, 0);
      if ((keyNoByte & 0xf0) !== 0) return this.failAuthSession(SW_PARAMETER_ERROR);
      if (keyNoByte > MAX_APP_KEY) return this.failAuthSession(SW_NO_SUCH_KEY);
      const ver = this.keyVersions[keyNoByte] ?? 0;
      this.session.cmdCtr += 1;
      return this.buildMacResponse(this.session, new Uint8Array([ver]));
    }

    if (cmd.data.length !== 1) return encodeStatus(SW_LENGTH_ERROR);
    const keyNoByte = byteAt(cmd.data, 0);
    if ((keyNoByte & 0xf0) !== 0) return encodeStatus(SW_PARAMETER_ERROR);
    if (keyNoByte > MAX_APP_KEY) return encodeStatus(SW_NO_SUCH_KEY);
    const ver = this.keyVersions[keyNoByte] ?? 0;
    return encodeResponse(new Uint8Array([ver]), SW_OK);
  }

  private handleChangeKey(cmd: ApduCommand): Uint8Array {
    if (this.selectedLevel !== "app") {
      return this.failAuthSession(SW_PERMISSION_DENIED);
    }
    if (this.session === null || this.session.keyNo !== 0) {
      return this.failAuthSession(SW_AUTHENTICATION_ERROR);
    }
    if (!this.verifyCmdCtrAvailable()) {
      return this.failAuthSession(SW_INTEGRITY_ERROR);
    }
    if (cmd.data.length < 1 + 16 + 8) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }

    const header = cmd.data.subarray(0, 1);
    const keyNoByte = byteAt(header, 0);
    if ((keyNoByte & 0xc0) !== 0) {
      return this.failAuthSession(SW_PARAMETER_ERROR);
    }
    const keyNo = keyNoByte & 0x3f;
    if (keyNo > MAX_APP_KEY) {
      return this.failAuthSession(SW_NO_SUCH_KEY);
    }

    const encData = cmd.data.subarray(1, cmd.data.length - 8);
    const recvMac = cmd.data.subarray(cmd.data.length - 8);
    if (encData.length !== 32) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    if (!this.verifyIncomingMac(this.session, INS_CHANGE_KEY, header, encData, recvMac)) {
      return this.failAuthSession(SW_INTEGRITY_ERROR);
    }

    const iv = calcCommandIv(this.session.sesAuthEncKey, this.session.ti, this.session.cmdCtr);
    const padded = aesCbcDecrypt(this.session.sesAuthEncKey, iv, encData);
    const plain = isoUnpad(padded);
    if (!plain) {
      return this.failAuthSession(SW_INTEGRITY_ERROR);
    }

    if (keyNo === 0) {
      if (plain.length !== 17) {
        return this.failAuthSession(SW_LENGTH_ERROR);
      }
      const newKey = plain.subarray(0, 16).slice();
      const newVer = byteAt(plain, 16);
      this.keys[0] = newKey;
      this.keyVersions[0] = newVer;
      // Table 64: no response data. AN12196 Table 27 answers a master-key change without a MAC:
      // the session that was built on the old master key is over.
      this.resetKeyFailCounters(0);
      this.session = null;
      return encodeStatus(SW_OK);
    }

    if (plain.length !== 21) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    const oldKey = this.keys[keyNo];
    if (!oldKey) return this.failAuthSession(SW_NO_SUCH_KEY);
    const xored = plain.subarray(0, 16);
    const newVer = byteAt(plain, 16);
    const recvCrc = plain.subarray(17, 21);
    const newKey = xorBytes(xored, oldKey);
    const expectedCrc = jamCrc32Le(newKey);
    if (!bytesEqual(recvCrc, expectedCrc)) {
      return this.failAuthSession(SW_INTEGRITY_ERROR);
    }

    this.keys[keyNo] = newKey;
    this.keyVersions[keyNo] = newVer;
    // AN12196 section 7.4: changing a key resets its failed-authentication counters.
    this.resetKeyFailCounters(keyNo);
    this.session.cmdCtr += 1;
    return this.buildMacResponse(this.session, new Uint8Array(0));
  }

  private handleGetFileSettings(cmd: ApduCommand): Uint8Array {
    if (this.selectedLevel !== "app") {
      return this.failAuthSession(SW_PERMISSION_DENIED);
    }
    if (this.session !== null) {
      if (!this.verifyCmdCtrAvailable()) return this.failAuthSession(SW_INTEGRITY_ERROR);
      if (cmd.data.length !== 9) return this.failAuthSession(SW_LENGTH_ERROR);
      const header = cmd.data.subarray(0, 1);
      const mac = cmd.data.subarray(1, 9);
      if (!this.verifyIncomingMac(this.session, INS_GET_FILE_SETTINGS, header, new Uint8Array(0), mac)) {
        return this.failAuthSession(SW_INTEGRITY_ERROR);
      }
      const fileNoByte = byteAt(header, 0);
      if ((fileNoByte & 0xe0) !== 0) return this.failAuthSession(SW_PARAMETER_ERROR);
      const file = this.getFileByNo(fileNoByte & 0x1f);
      if (!file) return this.failAuthSession(SW_FILE_NOT_FOUND);
      this.session.cmdCtr += 1;
      return this.buildMacResponse(this.session, encodeFileSettings(file));
    }

    if (cmd.data.length !== 1) return encodeStatus(SW_LENGTH_ERROR);
    const fileNoByte = byteAt(cmd.data, 0);
    if ((fileNoByte & 0xe0) !== 0) return encodeStatus(SW_PARAMETER_ERROR);
    const file = this.getFileByNo(fileNoByte & 0x1f);
    if (!file) return encodeStatus(SW_FILE_NOT_FOUND);
    return encodeResponse(encodeFileSettings(file), SW_OK);
  }

  private handleChangeFileSettings(cmd: ApduCommand): Uint8Array {
    if (this.selectedLevel !== "app") {
      return this.failAuthSession(SW_PERMISSION_DENIED);
    }
    if (cmd.data.length < 4) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    const header = cmd.data.subarray(0, 1);
    const fileNoByte = byteAt(header, 0);
    if ((fileNoByte & 0xe0) !== 0) {
      return this.failAuthSession(SW_PARAMETER_ERROR);
    }
    const file = this.getFileByNo(fileNoByte & 0x1f);
    if (!file) {
      return this.failAuthSession(SW_FILE_NOT_FOUND);
    }

    const session = this.session;
    let settingsPlain: Uint8Array;

    if (session !== null) {
      // Table 22 fixes this command to CommMode.Full, and section 8.2.3.5 applies the command's
      // mode whenever there is an active authentication, whatever right grants the change.
      if (!this.verifyCmdCtrAvailable()) {
        return this.failAuthSession(SW_INTEGRITY_ERROR);
      }
      if (cmd.data.length < 1 + 16 + 8) {
        return this.failAuthSession(SW_LENGTH_ERROR);
      }
      const encData = cmd.data.subarray(1, cmd.data.length - 8);
      const recvMac = cmd.data.subarray(cmd.data.length - 8);
      if (encData.length % 16 !== 0) {
        return this.failAuthSession(SW_LENGTH_ERROR);
      }
      if (!this.verifyIncomingMac(session, INS_CHANGE_FILE_SETTINGS, header, encData, recvMac)) {
        return this.failAuthSession(SW_INTEGRITY_ERROR);
      }
      const iv = calcCommandIv(session.sesAuthEncKey, session.ti, session.cmdCtr);
      const unpadded = isoUnpad(aesCbcDecrypt(session.sesAuthEncKey, iv, encData));
      if (!unpadded) {
        return this.failAuthSession(SW_INTEGRITY_ERROR);
      }
      settingsPlain = unpadded;
      if (file.accessRights.change === ACCESS_NEVER) {
        return this.failAuthSession(SW_PERMISSION_DENIED);
      }
      if (file.accessRights.change !== ACCESS_FREE && session.keyNo !== file.accessRights.change) {
        return this.failAuthSession(SW_AUTHENTICATION_ERROR);
      }
    } else {
      const changeRight = file.accessRights.change;
      if (changeRight === ACCESS_NEVER) {
        return encodeStatus(SW_PERMISSION_DENIED);
      }
      if (changeRight !== ACCESS_FREE) {
        return encodeStatus(SW_AUTHENTICATION_ERROR);
      }
      settingsPlain = cmd.data.subarray(1);
    }

    const decoded = decodeAndValidateChangeFileSettings(settingsPlain, file);
    if (!decoded.ok) {
      return this.failAuthSession(decoded.sw);
    }

    file.commMode = decoded.commMode;
    file.accessRights = decoded.accessRights;
    file.sdm = decoded.sdm;
    // Datasheet section 9.3.4: the SDMReadCtr is reset when SDM is enabled with ChangeFileSettings.
    // Read as: every successful ChangeFileSettings that leaves SDM enabled restarts the counter.
    if (decoded.sdm.enabled) {
      file.sdmReadCtr = 0;
    }
    this.sdmReadSnapshot = null;

    if (session !== null) {
      session.cmdCtr += 1;
      return this.buildMacResponse(session, new Uint8Array(0));
    }
    return encodeStatus(SW_OK);
  }

  private handleGetFileCounters(cmd: ApduCommand): Uint8Array {
    if (this.selectedLevel !== "app") {
      return this.failAuthSession(SW_PERMISSION_DENIED);
    }
    if (cmd.data.length < 1) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    const header = cmd.data.subarray(0, 1);
    const fileNoByte = byteAt(header, 0);
    if ((fileNoByte & 0xe0) !== 0) {
      return this.failAuthSession(SW_PARAMETER_ERROR);
    }
    const file = this.getFileByNo(fileNoByte & 0x1f);
    if (!file) {
      return this.failAuthSession(SW_FILE_NOT_FOUND);
    }
    if (!file.sdm.enabled || file.sdm.accessRights.ctrRet === ACCESS_NEVER) {
      return this.failAuthSession(SW_PERMISSION_DENIED);
    }

    const ctrRight = file.sdm.accessRights.ctrRet;
    // Table 76: 3 bytes, the SDMReadCtr encoded LSB first.
    const ctrBytes = writeU24Le(file.sdmReadCtr);
    const session = this.session;

    if (session === null) {
      if (ctrRight !== ACCESS_FREE) {
        return encodeStatus(SW_AUTHENTICATION_ERROR);
      }
      if (cmd.data.length !== 1) return encodeStatus(SW_LENGTH_ERROR);
      return encodeResponse(ctrBytes, SW_OK);
    }

    // Table 22 fixes this command to CommMode.Full; applied whenever there is an authentication.
    if (!this.verifyCmdCtrAvailable()) {
      return this.failAuthSession(SW_INTEGRITY_ERROR);
    }
    if (cmd.data.length !== 9) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    const recvMac = cmd.data.subarray(1, 9);
    if (!this.verifyIncomingMac(session, INS_GET_FILE_COUNTERS, header, new Uint8Array(0), recvMac)) {
      return this.failAuthSession(SW_INTEGRITY_ERROR);
    }
    if (ctrRight !== ACCESS_FREE && session.keyNo !== ctrRight) {
      return this.failAuthSession(SW_AUTHENTICATION_ERROR);
    }
    session.cmdCtr += 1;
    return this.buildFullResponse(session, ctrBytes);
  }

  private commModeRank(mode: CommMode): number {
    if (mode === "mac") return 1;
    if (mode === "full") return 2;
    return 0;
  }

  /**
   * Table 9 and section 8.2.3.3: an access right is granted if at least one of its conditions is
   * satisfied. `viaKey` tells whether the session key satisfies it; otherwise it is free access.
   */
  private resolveFileAccess(
    rightA: number,
    rightB: number,
  ): { ok: true; viaKey: boolean } | { ok: false; sw: number } {
    if (this.session === null) {
      if (rightA === ACCESS_FREE || rightB === ACCESS_FREE) {
        return { ok: true, viaKey: false };
      }
      if (rightA === ACCESS_NEVER && rightB === ACCESS_NEVER) {
        return { ok: false, sw: SW_PERMISSION_DENIED };
      }
      return { ok: false, sw: SW_AUTHENTICATION_ERROR };
    }

    if (rightA === this.session.keyNo || rightB === this.session.keyNo) {
      return { ok: true, viaKey: true };
    }
    if (rightA === ACCESS_FREE || rightB === ACCESS_FREE) {
      return { ok: true, viaKey: false };
    }
    if (rightA === ACCESS_NEVER && rightB === ACCESS_NEVER) {
      return { ok: false, sw: SW_PERMISSION_DENIED };
    }
    return { ok: false, sw: SW_AUTHENTICATION_ERROR };
  }

  /**
   * Section 8.2.3.5: the file's communication mode is the minimum when the access right is granted
   * by the session key; when only the free access conditions are satisfied, Plain has to be applied.
   * The three request shapes are told apart by length (Plain: reference; MAC: reference + MACt;
   * Full: reference + cryptogram + MACt), so a PCD may use a stronger mode than the file's. That
   * upgrade is what the reference boltcard programmer relies on: it reads the Plain-mode NDEF file
   * with a MAC-protected ReadData (scripts/pcscd-bridge.py `_read_data`).
   */
  private fileRequestMode(
    file: FileState,
    viaKey: boolean,
    isSecured: boolean,
  ): CommMode | null {
    if (!isSecured) {
      return !viaKey || file.commMode === "plain" ? "plain" : null;
    }
    if (this.session === null || !viaKey) return null;
    return file.commMode === "full" ? "full" : "mac";
  }

  private handleReadData(cmd: ApduCommand): Uint8Array {
    if (this.selectedLevel !== "app") {
      return this.failAuthSession(SW_PERMISSION_DENIED);
    }
    if (cmd.data.length < 7) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    const header = cmd.data.subarray(0, 7);
    const fileNoByte = byteAt(header, 0);
    if ((fileNoByte & 0xe0) !== 0) {
      return this.failAuthSession(SW_PARAMETER_ERROR);
    }
    const file = this.getFileByNo(fileNoByte & 0x1f);
    if (!file) {
      return this.failAuthSession(SW_FILE_NOT_FOUND);
    }
    const session = this.session;
    if (session !== null && !this.verifyCmdCtrAvailable()) {
      return this.failAuthSession(SW_INTEGRITY_ERROR);
    }

    const offset = readU24Le(header, 1);
    const rawLen = readU24Le(header, 4);

    if (session === null) {
      if (cmd.data.length !== 7) {
        return encodeStatus(SW_LENGTH_ERROR);
      }
      const access = this.resolveFileAccess(file.accessRights.read, file.accessRights.readWrite);
      const sdmAllowsRead = file.sdm.enabled && file.sdm.accessRights.fileRead <= MAX_APP_KEY;
      if (!access.ok && !sdmAllowsRead) {
        return encodeStatus(access.sw);
      }
      if (offset >= file.size) {
        return encodeStatus(SW_BOUNDARY_ERROR);
      }
      const reqLen = rawLen === 0 ? file.size - offset : rawLen;
      if (offset + reqLen > file.size) {
        return encodeStatus(SW_BOUNDARY_ERROR);
      }
      const view = this.getUnauthenticatedFileView(file, "readData");
      if (!view.ok) {
        return encodeStatus(view.sw);
      }
      return encodeResponse(view.data.subarray(offset, offset + reqLen), SW_OK);
    }

    // The 7-byte reference is always transmitted in plain; a secured request appends the MACt.
    const isSecured = cmd.data.length === 15;
    if (!isSecured && cmd.data.length !== 7) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    const access = this.resolveFileAccess(file.accessRights.read, file.accessRights.readWrite);
    if (!access.ok) {
      return this.failAuthSession(access.sw);
    }
    const mode = this.fileRequestMode(file, access.viaKey, isSecured);
    if (!mode) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    // A Plain request does not take part in secure messaging: its errors leave the session alone
    // (section 9.1.8); an error in a MAC or Full request ends it (sections 9.1.9 and 9.1.10).
    const fail = (sw: number): Uint8Array =>
      mode === "plain" ? encodeStatus(sw) : this.failAuthSession(sw);

    if (isSecured) {
      const recvMac = cmd.data.subarray(7, 15);
      if (!this.verifyIncomingMac(session, INS_READ_DATA, header, new Uint8Array(0), recvMac)) {
        return this.failAuthSession(SW_INTEGRITY_ERROR);
      }
    }
    if (offset >= file.size) {
      return fail(SW_BOUNDARY_ERROR);
    }
    const reqLen = rawLen === 0 ? file.size - offset : rawLen;
    if (offset + reqLen > file.size) {
      return fail(SW_BOUNDARY_ERROR);
    }

    const slice = file.data.subarray(offset, offset + reqLen);
    session.cmdCtr += 1;
    if (mode === "plain") {
      return encodeResponse(slice, SW_OK);
    }
    if (mode === "mac") {
      return this.buildMacResponse(session, slice);
    }
    return this.buildFullResponse(session, slice);
  }

  private handleWriteData(cmd: ApduCommand): Uint8Array {
    if (this.selectedLevel !== "app") {
      return this.failAuthSession(SW_PERMISSION_DENIED);
    }
    if (cmd.data.length < 8) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    const header = cmd.data.subarray(0, 7);
    const fileNoByte = byteAt(header, 0);
    if ((fileNoByte & 0xe0) !== 0) {
      return this.failAuthSession(SW_PARAMETER_ERROR);
    }
    const file = this.getFileByNo(fileNoByte & 0x1f);
    if (!file) {
      return this.failAuthSession(SW_FILE_NOT_FOUND);
    }
    const session = this.session;
    if (session !== null && !this.verifyCmdCtrAvailable()) {
      return this.failAuthSession(SW_INTEGRITY_ERROR);
    }

    const offset = readU24Le(header, 1);
    const writeLen = readU24Le(header, 4);

    const access = this.resolveFileAccess(file.accessRights.write, file.accessRights.readWrite);
    if (!access.ok) {
      return this.failAuthSession(access.sw);
    }

    // CmdHeader is always plain (Figure 9), so Length tells the three shapes apart.
    const plainLen = 7 + writeLen;
    const macLen = plainLen + 8;
    const fullLen = 7 + 16 * Math.ceil((writeLen + 1) / 16) + 8;
    let mode: CommMode | null;
    if (cmd.data.length === plainLen) {
      mode = this.fileRequestMode(file, access.viaKey, false);
    } else if (session !== null && cmd.data.length === macLen) {
      mode = access.viaKey && file.commMode !== "full" ? "mac" : null;
    } else if (session !== null && cmd.data.length === fullLen) {
      mode = access.viaKey ? "full" : null;
    } else {
      mode = null;
    }
    if (!mode || writeLen === 0) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    const fail = (sw: number): Uint8Array =>
      mode === "plain" ? encodeStatus(sw) : this.failAuthSession(sw);

    let plainWriteData: Uint8Array;
    if (mode === "plain" || session === null) {
      plainWriteData = cmd.data.subarray(7);
    } else if (mode === "mac") {
      plainWriteData = cmd.data.subarray(7, plainLen);
      const recvMac = cmd.data.subarray(plainLen, macLen);
      if (!this.verifyIncomingMac(session, INS_WRITE_DATA, header, plainWriteData, recvMac)) {
        return this.failAuthSession(SW_INTEGRITY_ERROR);
      }
    } else {
      const encData = cmd.data.subarray(7, fullLen - 8);
      const recvMac = cmd.data.subarray(fullLen - 8, fullLen);
      if (!this.verifyIncomingMac(session, INS_WRITE_DATA, header, encData, recvMac)) {
        return this.failAuthSession(SW_INTEGRITY_ERROR);
      }
      const iv = calcCommandIv(session.sesAuthEncKey, session.ti, session.cmdCtr);
      const unpadded = isoUnpad(aesCbcDecrypt(session.sesAuthEncKey, iv, encData));
      if (!unpadded) {
        return this.failAuthSession(SW_INTEGRITY_ERROR);
      }
      plainWriteData = unpadded;
    }
    if (plainWriteData.length !== writeLen) {
      return fail(SW_LENGTH_ERROR);
    }
    if (offset + writeLen > file.size) {
      return fail(SW_BOUNDARY_ERROR);
    }

    file.data.set(plainWriteData, offset);
    this.sdmReadSnapshot = null;

    if (session !== null) {
      session.cmdCtr += 1;
      if (mode === "plain") {
        return encodeStatus(SW_OK);
      }
      return this.buildMacResponse(session, new Uint8Array(0));
    }
    return encodeStatus(SW_OK);
  }

  private handleSetConfiguration(cmd: ApduCommand): Uint8Array {
    if (this.selectedLevel !== "app") {
      return this.failAuthSession(SW_PERMISSION_DENIED);
    }
    if (this.session === null || this.session.keyNo !== 0) {
      return this.failAuthSession(SW_AUTHENTICATION_ERROR);
    }
    if (!this.verifyCmdCtrAvailable()) {
      return this.failAuthSession(SW_INTEGRITY_ERROR);
    }
    if (cmd.data.length < 1 + 16 + 8) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }

    const header = cmd.data.subarray(0, 1);
    const option = byteAt(header, 0);
    const encData = cmd.data.subarray(1, cmd.data.length - 8);
    const recvMac = cmd.data.subarray(cmd.data.length - 8);
    if (encData.length % 16 !== 0) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    if (!this.verifyIncomingMac(this.session, INS_SET_CONFIGURATION, header, encData, recvMac)) {
      return this.failAuthSession(SW_INTEGRITY_ERROR);
    }

    const iv = calcCommandIv(this.session.sesAuthEncKey, this.session.ti, this.session.cmdCtr);
    const plain = isoUnpad(aesCbcDecrypt(this.session.sesAuthEncKey, iv, encData));
    if (!plain) {
      return this.failAuthSession(SW_INTEGRITY_ERROR);
    }

    switch (option) {
      case 0x00: {
        if (plain.length !== 1) return this.failAuthSession(SW_LENGTH_ERROR);
        const val = byteAt(plain, 0);
        if ((val & 0xfd) !== 0) return this.failAuthSession(SW_PARAMETER_ERROR);
        if ((val & 0x02) !== 0) this.config.useRid = true;
        break;
      }
      case 0x04: {
        if (plain.length !== 2) return this.failAuthSession(SW_LENGTH_ERROR);
        const b0 = byteAt(plain, 0);
        const b1 = byteAt(plain, 1);
        if ((b0 & 0xfb) !== 0 || b1 !== 0) return this.failAuthSession(SW_PARAMETER_ERROR);
        if ((b0 & 0x04) !== 0) this.config.disableChainedWrite = true;
        break;
      }
      case 0x05: {
        if (plain.length !== 10) return this.failAuthSession(SW_LENGTH_ERROR);
        const pdCap2_1 = byteAt(plain, 4);
        if ((pdCap2_1 & 0xfd) !== 0) return this.failAuthSession(SW_PARAMETER_ERROR);
        if ((pdCap2_1 & 0x02) !== 0) {
          this.config.lrpEnabled = true;
          this.config.pdCap2[0] = (byteAt(this.config.pdCap2, 0) | 0x02) & 0xff;
          this.files[1].sdm = createDisabledSdm();
        }
        this.config.pdCap2[4] = byteAt(plain, 8);
        this.config.pdCap2[5] = byteAt(plain, 9);
        break;
      }
      case 0x0a: {
        if (plain.length !== 5) return this.failAuthSession(SW_LENGTH_ERROR);
        const failOpt = byteAt(plain, 0);
        if ((failOpt & 0xfe) !== 0) return this.failAuthSession(SW_PARAMETER_ERROR);
        const enabled = (failOpt & 0x01) !== 0;
        const limit = readU16Le(plain, 1);
        const decr = readU16Le(plain, 3);
        if (enabled && limit === 0) return this.failAuthSession(SW_PARAMETER_ERROR);
        this.config.failedAuthCtrEnabled = enabled;
        if (enabled) {
          this.config.totFailCtrLimit = limit;
          this.config.totFailCtrDecr = decr;
        }
        break;
      }
      case 0x0b: {
        if (plain.length !== 1) return this.failAuthSession(SW_LENGTH_ERROR);
        const hwOpt = byteAt(plain, 0);
        if ((hwOpt & 0xfe) !== 0) return this.failAuthSession(SW_PARAMETER_ERROR);
        this.config.strongBackModulation = (hwOpt & 0x01) !== 0;
        break;
      }
      default:
        return this.failAuthSession(SW_PARAMETER_ERROR);
    }

    this.session.cmdCtr += 1;
    return this.buildMacResponse(this.session, new Uint8Array(0));
  }

  private handleGetCardUid(cmd: ApduCommand): Uint8Array {
    if (this.session === null) {
      return encodeStatus(SW_AUTHENTICATION_ERROR);
    }
    if (!this.verifyCmdCtrAvailable()) {
      return this.failAuthSession(SW_INTEGRITY_ERROR);
    }
    if (cmd.data.length !== 8) {
      return this.failAuthSession(SW_LENGTH_ERROR);
    }
    if (
      !this.verifyIncomingMac(
        this.session,
        INS_GET_CARD_UID,
        new Uint8Array(0),
        new Uint8Array(0),
        cmd.data,
      )
    ) {
      return this.failAuthSession(SW_INTEGRITY_ERROR);
    }
    this.session.cmdCtr += 1;
    return this.buildFullResponse(this.session, this.uid.slice());
  }

  private handleReadSig(cmd: ApduCommand): Uint8Array {
    if (this.session !== null) {
      if (!this.verifyCmdCtrAvailable()) return this.failAuthSession(SW_INTEGRITY_ERROR);
      if (cmd.data.length !== 9) return this.failAuthSession(SW_LENGTH_ERROR);
      const header = cmd.data.subarray(0, 1);
      const recvMac = cmd.data.subarray(1, 9);
      if (byteAt(header, 0) !== 0x00) return this.failAuthSession(SW_PARAMETER_ERROR);
      if (!this.verifyIncomingMac(this.session, INS_READ_SIG, header, new Uint8Array(0), recvMac)) {
        return this.failAuthSession(SW_INTEGRITY_ERROR);
      }
      this.session.cmdCtr += 1;
      return this.buildFullResponse(this.session, this.originalitySig.slice());
    }

    if (cmd.data.length !== 1) return encodeStatus(SW_LENGTH_ERROR);
    if (byteAt(cmd.data, 0) !== 0x00) return encodeStatus(SW_PARAMETER_ERROR);
    if (this.config.useRid) return encodeStatus(SW_COMMAND_NOT_FOUND);
    return encodeResponse(this.originalitySig.slice(), SW_OK);
  }
}

export { encodeAccessRights, encodeSdmAccessRights, encodeSdmOptions };
