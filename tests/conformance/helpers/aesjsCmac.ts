/**
 * AES-CMAC (RFC 4493, Figure 2.2 + 2.3) on the aes-js AES core.
 *
 * Second, code-independent CMAC for the conformance suite: @ntag424/crypto is
 * built on @noble/ciphers, this one on aes-js. It is pinned to the published
 * RFC 4493 section 4 vectors before any result computed with it is trusted.
 */
import aesjs from "aes-js";

function xor(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i]! ^ b[i]!;
  return out;
}

function doubleSubkey(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(16);
  let carry = 0;
  for (let i = 15; i >= 0; i--) {
    const v = b[i]!;
    out[i] = ((v << 1) & 0xff) | carry;
    carry = v >> 7;
  }
  if (carry) out[15] = out[15]! ^ 0x87;
  return out;
}

export function aesjsCmac(message: Uint8Array, key: Uint8Array): Uint8Array {
  const aes = new aesjs.ModeOfOperation.ecb(key);
  // aes-js types its block as Uint8Array<ArrayBuffer>; copy so any Uint8Array source is accepted.
  const enc = (block: Uint8Array): Uint8Array => {
    const copy = new Uint8Array(new ArrayBuffer(16));
    copy.set(block);
    return new Uint8Array(aes.encrypt(copy));
  };
  const k1 = doubleSubkey(enc(new Uint8Array(16)));
  const k2 = doubleSubkey(k1);
  const n = Math.max(1, Math.ceil(message.length / 16));
  const complete = message.length > 0 && message.length % 16 === 0;
  let x: Uint8Array = new Uint8Array(16);
  for (let i = 0; i < n - 1; i++) x = enc(xor(x, message.subarray(i * 16, i * 16 + 16)));
  const tail = message.subarray((n - 1) * 16);
  const last = new Uint8Array(16);
  last.set(tail);
  if (!complete) last[tail.length] = 0x80;
  return enc(xor(x, xor(last, complete ? k1 : k2)));
}
