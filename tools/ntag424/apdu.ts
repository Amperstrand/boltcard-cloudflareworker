import { byteAt } from "./crypto.js";
import type { ApduCommand, ApduResponse } from "./types.js";

export function parseApdu(raw: Uint8Array): ApduCommand | null {
  if (raw.length < 4) return null;
  const cla = byteAt(raw, 0);
  const ins = byteAt(raw, 1);
  const p1 = byteAt(raw, 2);
  const p2 = byteAt(raw, 3);

  if (raw.length === 4) {
    return { cla, ins, p1, p2, data: new Uint8Array(0), hasLe: false, le: 0 };
  }

  if (raw.length === 5) {
    const leByte = byteAt(raw, 4);
    return {
      cla,
      ins,
      p1,
      p2,
      data: new Uint8Array(0),
      hasLe: true,
      le: leByte === 0 ? 256 : leByte,
    };
  }

  const lc = byteAt(raw, 4);
  if (raw.length === 5 + lc) {
    return {
      cla,
      ins,
      p1,
      p2,
      data: raw.subarray(5, 5 + lc),
      hasLe: false,
      le: 0,
    };
  }

  if (raw.length === 6 + lc) {
    const leByte = byteAt(raw, 5 + lc);
    return {
      cla,
      ins,
      p1,
      p2,
      data: raw.subarray(5, 5 + lc),
      hasLe: true,
      le: leByte === 0 ? 256 : leByte,
    };
  }

  return null;
}

export function encodeResponse(data: Uint8Array, sw: number): Uint8Array {
  const out = new Uint8Array(data.length + 2);
  out.set(data, 0);
  out[data.length] = (sw >>> 8) & 0xff;
  out[data.length + 1] = sw & 0xff;
  return out;
}

export function encodeStatus(sw: number): Uint8Array {
  return new Uint8Array([(sw >>> 8) & 0xff, sw & 0xff]);
}

export function splitResponse(raw: Uint8Array): ApduResponse {
  if (raw.length < 2) {
    throw new Error(`Malformed R-APDU: length ${raw.length} < 2`);
  }
  const sw1 = byteAt(raw, raw.length - 2);
  const sw2 = byteAt(raw, raw.length - 1);
  return {
    data: raw.subarray(0, raw.length - 2),
    sw1,
    sw2,
    sw: (sw1 << 8) | sw2,
    raw,
  };
}
