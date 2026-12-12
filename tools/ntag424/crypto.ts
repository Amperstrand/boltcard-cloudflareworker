import { cbc, ecb } from "@noble/ciphers/aes.js";
import { bytesToHex, computeAesCmac, hexToBytes } from "@ntag424/crypto";
import type { RandomSource } from "./types.js";

export { bytesToHex, hexToBytes };

export const ZERO_IV = new Uint8Array(16);
export const FACTORY_KEY = new Uint8Array(16);

export const defaultRandomSource: RandomSource = {
  bytes(length: number): Uint8Array {
    const out = new Uint8Array(length);
    crypto.getRandomValues(out);
    return out;
  },
};

export function createDeterministicRandom(seedBytes: Uint8Array[]): RandomSource {
  let index = 0;
  return {
    bytes(length: number): Uint8Array {
      const next = seedBytes[index];
      if (!next) {
        throw new Error(`Deterministic RNG exhausted at draw ${index}`);
      }
      index += 1;
      if (next.length !== length) {
        throw new Error(`Deterministic RNG draw ${index - 1}: expected ${length} bytes, got ${next.length}`);
      }
      return next.slice();
    },
  };
}

export function byteAt(buf: Uint8Array, index: number): number {
  const value = buf[index];
  if (value === undefined) {
    throw new RangeError(`Index ${index} out of bounds for length ${buf.length}`);
  }
  return value;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) {
    total += part.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= byteAt(a, i) ^ byteAt(b, i);
  }
  return diff === 0;
}

export function xorBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length !== b.length) {
    throw new Error(`xorBytes length mismatch: ${a.length} vs ${b.length}`);
  }
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) {
    out[i] = byteAt(a, i) ^ byteAt(b, i);
  }
  return out;
}

export function rotLeft1(input: Uint8Array): Uint8Array {
  if (input.length === 0) return new Uint8Array(0);
  const out = new Uint8Array(input.length);
  out.set(input.subarray(1), 0);
  out[input.length - 1] = byteAt(input, 0);
  return out;
}

export function rotRight1(input: Uint8Array): Uint8Array {
  if (input.length === 0) return new Uint8Array(0);
  const out = new Uint8Array(input.length);
  out[0] = byteAt(input, input.length - 1);
  out.set(input.subarray(0, input.length - 1), 1);
  return out;
}

export function writeU16Le(value: number): Uint8Array {
  return new Uint8Array([value & 0xff, (value >>> 8) & 0xff]);
}

export function readU16Le(buf: Uint8Array, offset: number): number {
  return byteAt(buf, offset) | (byteAt(buf, offset + 1) << 8);
}

export function writeU24Le(value: number): Uint8Array {
  return new Uint8Array([value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff]);
}

export function readU24Le(buf: Uint8Array, offset: number): number {
  return byteAt(buf, offset) | (byteAt(buf, offset + 1) << 8) | (byteAt(buf, offset + 2) << 16);
}

export function writeU24Be(value: number): Uint8Array {
  return new Uint8Array([(value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

export function aesEcbEncrypt(key: Uint8Array, data: Uint8Array): Uint8Array {
  return ecb(key, { disablePadding: true }).encrypt(data);
}

export function aesEcbDecrypt(key: Uint8Array, data: Uint8Array): Uint8Array {
  return ecb(key, { disablePadding: true }).decrypt(data);
}

export function aesCbcEncrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  return cbc(key, iv, { disablePadding: true }).encrypt(data);
}

export function aesCbcDecrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
  return cbc(key, iv, { disablePadding: true }).decrypt(data);
}

export function aesCmac(key: Uint8Array, message: Uint8Array): Uint8Array {
  return computeAesCmac(message, key);
}

export function truncateMac(fullMac: Uint8Array): Uint8Array {
  if (fullMac.length !== 16) {
    throw new Error(`Expected 16-byte MAC, got ${fullMac.length}`);
  }
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    out[i] = byteAt(fullMac, i * 2 + 1);
  }
  return out;
}

export function isoPad(data: Uint8Array): Uint8Array {
  const remainder = (data.length + 1) % 16;
  const zeroCount = remainder === 0 ? 0 : 16 - remainder;
  const out = new Uint8Array(data.length + 1 + zeroCount);
  out.set(data, 0);
  out[data.length] = 0x80;
  return out;
}

export function isoUnpad(padded: Uint8Array): Uint8Array | null {
  if (padded.length === 0 || padded.length % 16 !== 0) return null;
  for (let i = padded.length - 1; i >= 0; i--) {
    const b = byteAt(padded, i);
    if (b === 0x00) continue;
    if (b === 0x80) {
      if (padded.length - i > 16) return null;
      return padded.slice(0, i);
    }
    return null;
  }
  return null;
}

export function deriveEv2SessionKeys(
  authKey: Uint8Array,
  rndA: Uint8Array,
  rndB: Uint8Array,
): { sesAuthEncKey: Uint8Array; sesAuthMacKey: Uint8Array } {
  const context = concatBytes(
    rndA.subarray(0, 2),
    xorBytes(rndA.subarray(2, 8), rndB.subarray(0, 6)),
    rndB.subarray(6, 16),
    rndA.subarray(8, 16),
  );
  const sv1 = concatBytes(new Uint8Array([0xa5, 0x5a, 0x00, 0x01, 0x00, 0x80]), context);
  const sv2 = concatBytes(new Uint8Array([0x5a, 0xa5, 0x00, 0x01, 0x00, 0x80]), context);
  return {
    sesAuthEncKey: aesCmac(authKey, sv1),
    sesAuthMacKey: aesCmac(authKey, sv2),
  };
}

export function calcCommandIv(sesAuthEncKey: Uint8Array, ti: Uint8Array, cmdCtr: number): Uint8Array {
  const input = new Uint8Array(16);
  input[0] = 0xa5;
  input[1] = 0x5a;
  input.set(ti, 2);
  input.set(writeU16Le(cmdCtr), 6);
  return aesEcbEncrypt(sesAuthEncKey, input);
}

export function calcResponseIv(sesAuthEncKey: Uint8Array, ti: Uint8Array, cmdCtr: number): Uint8Array {
  const input = new Uint8Array(16);
  input[0] = 0x5a;
  input[1] = 0xa5;
  input.set(ti, 2);
  input.set(writeU16Le(cmdCtr), 6);
  return aesEcbEncrypt(sesAuthEncKey, input);
}

export function calcCommandMac(
  sesAuthMacKey: Uint8Array,
  cmd: number,
  cmdCtr: number,
  ti: Uint8Array,
  header: Uint8Array,
  data: Uint8Array,
): Uint8Array {
  const input = concatBytes(new Uint8Array([cmd]), writeU16Le(cmdCtr), ti, header, data);
  return truncateMac(aesCmac(sesAuthMacKey, input));
}

export function calcResponseMac(
  sesAuthMacKey: Uint8Array,
  rc: number,
  cmdCtr: number,
  ti: Uint8Array,
  data: Uint8Array,
): Uint8Array {
  const input = concatBytes(new Uint8Array([rc]), writeU16Le(cmdCtr), ti, data);
  return truncateMac(aesCmac(sesAuthMacKey, input));
}

export function deriveSdmSessionKeys(
  sdmFileReadKey: Uint8Array,
  uid: Uint8Array,
  sdmReadCtrLe: Uint8Array,
  includeUid: boolean,
  includeCtr: boolean,
): { sesSdmEncKey: Uint8Array; sesSdmMacKey: Uint8Array } {
  const sv1Parts: Uint8Array[] = [
    new Uint8Array([0xc3, 0x3c, 0x00, 0x01, 0x00, 0x80]),
    uid,
    sdmReadCtrLe,
  ];
  const sv1Raw = concatBytes(...sv1Parts);
  const sv1PadLen = (16 - (sv1Raw.length % 16)) % 16;
  const sv1 = sv1PadLen > 0 ? concatBytes(sv1Raw, new Uint8Array(sv1PadLen)) : sv1Raw;

  const sv2Parts: Uint8Array[] = [new Uint8Array([0x3c, 0xc3, 0x00, 0x01, 0x00, 0x80])];
  if (includeUid) sv2Parts.push(uid);
  if (includeCtr) sv2Parts.push(sdmReadCtrLe);
  const sv2Raw = concatBytes(...sv2Parts);
  const sv2PadLen = (16 - (sv2Raw.length % 16)) % 16;
  const sv2 = sv2PadLen > 0 ? concatBytes(sv2Raw, new Uint8Array(sv2PadLen)) : sv2Raw;

  return {
    sesSdmEncKey: aesCmac(sdmFileReadKey, sv1),
    sesSdmMacKey: aesCmac(sdmFileReadKey, sv2),
  };
}

export function jamCrc32Le(data: Uint8Array): Uint8Array {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= byteAt(data, i);
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 1) !== 0) {
        crc = (crc >>> 1) ^ 0xedb88320;
      } else {
        crc >>>= 1;
      }
    }
  }
  crc >>>= 0;
  return new Uint8Array([crc & 0xff, (crc >>> 8) & 0xff, (crc >>> 16) & 0xff, (crc >>> 24) & 0xff]);
}

export function encodeUpperHexAscii(bytes: Uint8Array): Uint8Array {
  const hex = bytesToHex(bytes).toUpperCase();
  const out = new Uint8Array(hex.length);
  for (let i = 0; i < hex.length; i++) {
    out[i] = hex.charCodeAt(i);
  }
  return out;
}
