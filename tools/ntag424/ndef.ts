import { byteAt, concatBytes } from "./crypto.js";

const URI_PREFIXES: ReadonlyArray<{ prefix: string; code: number }> = [
  { prefix: "http://www.", code: 0x01 },
  { prefix: "https://www.", code: 0x02 },
  { prefix: "http://", code: 0x03 },
  { prefix: "https://", code: 0x04 },
];

export function buildNdefUriFile(url: string): Uint8Array {
  let prefixCode = 0x00;
  let body = url;
  for (const entry of URI_PREFIXES) {
    if (url.startsWith(entry.prefix)) {
      prefixCode = entry.code;
      body = url.slice(entry.prefix.length);
      break;
    }
  }
  const bodyBytes = new TextEncoder().encode(body);
  const payloadLen = 1 + bodyBytes.length;
  if (payloadLen > 255) {
    throw new Error(`NDEF URI payload too long for short record: ${payloadLen}`);
  }
  const record = concatBytes(
    new Uint8Array([0xd1, 0x01, payloadLen, 0x55, prefixCode]),
    bodyBytes,
  );
  const nlen = new Uint8Array([(record.length >>> 8) & 0xff, record.length & 0xff]);
  return concatBytes(nlen, record);
}

export function extractNdefUriFromFile(ndefFileBytes: Uint8Array): string | null {
  if (ndefFileBytes.length < 2) return null;
  const nlen = (byteAt(ndefFileBytes, 0) << 8) | byteAt(ndefFileBytes, 1);
  if (nlen === 0 || 2 + nlen > ndefFileBytes.length) return null;
  const msg = ndefFileBytes.subarray(2, 2 + nlen);
  if (msg.length < 5) return null;
  const header = byteAt(msg, 0);
  const isShortRecord = (header & 0x10) !== 0;
  const tnf = header & 0x07;
  if (!isShortRecord || tnf !== 0x01) return null;
  const typeLen = byteAt(msg, 1);
  const payloadLen = byteAt(msg, 2);
  if (typeLen !== 1 || 3 + typeLen + payloadLen > msg.length) return null;
  if (byteAt(msg, 3) !== 0x55) return null;
  const prefixCode = byteAt(msg, 4);
  const body = new TextDecoder().decode(msg.subarray(5, 4 + payloadLen));
  const found = URI_PREFIXES.find((entry) => entry.code === prefixCode);
  return (found ? found.prefix : "") + body;
}

export function buildBoltcardUrlTemplate(urlBase: string): string {
  const normalized = urlBase.endsWith("/") ? urlBase : `${urlBase}/`;
  return `${normalized}?p=${"0".repeat(32)}&c=${"0".repeat(16)}`;
}

/**
 * Byte offset in the NDEF file where the URI body begins: NLEN (2) + flags/typeLen/payloadLen (3)
 * + type 'U' (1) + URI identifier code (1) = 7.
 *
 * Standard Bolt Card programmers (`bolt-card-programmer` `app/class/NTag424.tsx`,
 * `bolt-nfc-android-app` `src/class/Ntag424.js` / `BoltCardWrapper.java`, `bolty-rs`
 * `standardize_url_template`, and `tools/vpcsc/sun.py`) configure an empty MAC input window
 * (`SDMMACInputOffset === SDMMACOffset`, NXP AN12196 §4.4.4.2.1 Table 5).
 *
 * Offset 7 is the non-empty URI-body MAC window written by `scripts/pcscd-bridge.py`
 * (`_compute_sdm_offsets`) and accepted on step-1 requests by the Worker's fallback
 * (`buildMacWindowData` in `boltCardHelper.ts`).
 */
export const BOLT_CARD_URI_BODY_MAC_INPUT_OFFSET = 7;
export const BOLT_CARD_MAC_INPUT_OFFSET = BOLT_CARD_URI_BODY_MAC_INPUT_OFFSET;
export const AN_EXAMPLE_MAC_INPUT_OFFSET = 0x43;

export function computeBoltcardSdmOffsets(
  urlTemplate: string,
  macInputOffset: "empty" | number = "empty",
): {
  ndefBytes: Uint8Array;
  piccDataOffset: number;
  macInputOffset: number;
  macOffset: number;
} {
  const ndefBytes = buildNdefUriFile(urlTemplate);
  const ascii = new TextDecoder().decode(ndefBytes.subarray(7));
  const pMatch = /[?&]p=([0*]{32})/.exec(ascii);
  const cMatch = /[?&]c=([0*]{16})/.exec(ascii);
  if (!pMatch || !cMatch || pMatch.index === undefined || cMatch.index === undefined) {
    throw new Error(`URL template missing 32-char p= or 16-char c= placeholder: ${urlTemplate}`);
  }
  const piccDataOffset = 7 + pMatch.index + 3;
  const macOffset = 7 + cMatch.index + 3;
  const resolvedMacInputOffset = macInputOffset === "empty" ? macOffset : macInputOffset;
  if (resolvedMacInputOffset < 0 || resolvedMacInputOffset > macOffset) {
    throw new Error(`macInputOffset ${resolvedMacInputOffset} is outside [0, ${macOffset}]`);
  }
  return { ndefBytes, piccDataOffset, macInputOffset: resolvedMacInputOffset, macOffset };
}
