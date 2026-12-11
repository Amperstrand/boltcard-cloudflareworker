#!/usr/bin/env python3
"""boltcard-rig SUN emulator — NTAG424 DNA Secure Unique NFC message generator/verifier.

Implements the exact algorithms consumed by:
  - Amperstrand/boltcard-cloudflareworker  (boltCardHelper.ts + @ntag424/crypto: decryptP/verifyCmac)
  - Amperstrand/bolty-rs                   (crates/bolty-core/src/picc.rs: picc_decrypt_p / picc_verify_c)
  - boltcard.org DETERMINISTIC.md          (key derivation scheme)

Self-test vectors pinned against:
  - boltcard.org DETERMINISTIC.md (issuer 0000..01, UID 04a39493cc8680, v1 -> K1)
  - NXP AN12196 §4.4.4.2.1 Table 5 (UID 04DE5F1EACC040, ctr 0x3D, key 0^16 -> MAC 94EED9EE65337086)
"""

import struct

try:
    from Crypto.Cipher import AES
    from Crypto.Hash import CMAC
except ImportError:
    from Cryptodome.Cipher import AES
    from Cryptodome.Hash import CMAC

# Deterministic derivation domain-separation tags (boltcard.org DETERMINISTIC.md)
TAG_CARD_KEY = bytes.fromhex("2d003f75")
TAG_K0 = bytes.fromhex("2d003f76")
TAG_K1 = bytes.fromhex("2d003f77")
TAG_K2 = bytes.fromhex("2d003f78")
TAG_K3 = bytes.fromhex("2d003f79")
TAG_K4 = bytes.fromhex("2d003f7a")
TAG_ID = bytes.fromhex("2d003f7b")

SV2_HEADER = bytes.fromhex("3cc300010080")
PICC_FORMAT_BOLTCARD = 0xC7  # UID mirror + counter mirror, 7-byte UID


def _cmac(key: bytes, data: bytes) -> bytes:
    c = CMAC.new(key, ciphermod=AES)
    c.update(data)
    return c.digest()


def _aes_ecb_single(key: bytes, block: bytes, encrypt: bool) -> bytes:
    cipher = AES.new(key, AES.MODE_ECB)
    return cipher.encrypt(block) if encrypt else cipher.decrypt(block)


def _le3(counter: int) -> bytes:
    return bytes([counter & 0xFF, (counter >> 8) & 0xFF, (counter >> 16) & 0xFF])


def derive_keys(uid_hex: str, issuer_key_hex: str, version: int = 1) -> dict:
    """Boltcard.org DETERMINISTIC.md key derivation (matches worker keygenerator.ts
    via @ntag424/crypto keys.js, bolty-rs derivation.rs, pcscd-bridge.py)."""
    uid = bytes.fromhex(uid_hex)
    issuer = bytes.fromhex(issuer_key_hex)
    card_key = _cmac(issuer, TAG_CARD_KEY + uid + struct.pack("<I", version))
    return {
        "k0": _cmac(card_key, TAG_K0).hex(),
        "k1": _cmac(issuer, TAG_K1).hex(),  # issuer-global (no UID)
        "k2": _cmac(card_key, TAG_K2).hex(),
        "k3": _cmac(card_key, TAG_K3).hex(),
        "k4": _cmac(card_key, TAG_K4).hex(),
        "card_key": card_key.hex(),
        "card_id": _cmac(issuer, TAG_ID + uid).hex(),
    }


def build_sv2(uid: bytes, counter: int) -> bytes:
    """AN12196 §4.3 Table 2 SV2: 3CC3 0001 0080 || UID(7) || SDMReadCtr(3 LE)."""
    return SV2_HEADER + uid + _le3(counter)


def make_p(k1: bytes, uid: bytes, counter: int) -> str:
    """NTAG424 SDM encrypted PICC data (p=): AES-CBC(IV=0) single block ==
    ECB block encrypt over C7 || UID || ctr_le3 || pad(5 zero bytes)."""
    pt = bytes([PICC_FORMAT_BOLTCARD]) + uid + _le3(counter) + b"\x00" * 5
    assert len(pt) == 16
    return _aes_ecb_single(k1, pt, encrypt=True).hex().upper()


def make_c(k2: bytes, uid: bytes, counter: int, window: bytes = b"") -> str:
    """NTAG424 SDM MAC (c=): ks = CMAC(K2, SV2); cm = CMAC(ks, window);
    c = odd-indexed bytes (1,3,..,15) of cm, hex (16 chars).

    window=b"" (empty) is the boltcard convention (SDMMACInputOffset == SDMMACOffset),
    matching bolty-rs picc_verify_c and the worker's primary verification path.
    """
    ks = _cmac(k2, build_sv2(uid, counter))
    cm = _cmac(ks, window)
    ct = bytes(cm[i] for i in range(1, 16, 2))
    return ct.hex().upper()


def decrypt_p(k1: bytes, p_hex: str) -> tuple:
    """Mirror of worker decryptP / bolty picc_decrypt_p. Returns (uid_bytes, counter)."""
    pt = _aes_ecb_single(k1, bytes.fromhex(p_hex), encrypt=False)
    if pt[0] != PICC_FORMAT_BOLTCARD:
        raise ValueError(f"bad PICCDataTag {pt[0]:#04x} (expected C7)")
    uid = pt[1:8]
    counter = pt[8] | (pt[9] << 8) | (pt[10] << 16)
    return uid, counter


def verify_c(k2: bytes, uid: bytes, counter: int, c_hex: str, window: bytes = b"") -> bool:
    return make_c(k2, uid, counter, window).lower() == c_hex.lower()


def build_ndef_uri(url: str) -> bytes:
    """NFC Forum Type-4 NDEF URI record image (what the emulator's 'card' serves).
    Layout: NLEN(2 BE) || D1 01 len 55 <prefix> || URI body — offsets matter for SDM."""
    prefixes = [(b"https://", 0x04), (b"http://", 0x03)]
    raw = url.encode()
    code, body = 0x00, raw
    for pfx, c in prefixes:
        if raw.startswith(pfx):
            code, body = c, raw[len(pfx):]
            break
    payload = bytes([code]) + body
    record = bytes([0xD1, 0x01, len(payload), 0x55]) + payload
    return struct.pack(">H", len(record)) + record


def parse_ndef_uri(data: bytes) -> str:
    """Minimal Type-4 NDEF URI parse (reader leg of the round-trip)."""
    nlen = struct.unpack(">H", data[:2])[0]
    msg = data[2:2 + nlen]
    if msg[0] != 0xD1 or msg[3] != 0x55:
        raise ValueError("not a well-formed URI NDEF record")
    plen = msg[2]
    payload = msg[4:4 + plen]
    prefixes = {0x00: "", 0x03: "http://", 0x04: "https://"}
    return prefixes.get(payload[0], "") + payload[1:].decode()


class EmulatedCard:
    """Software NTAG424 DNA bolt-card emulator.

    Holds the card identity (UID + issuer-derived keys, exactly the worker's
    deterministic fallback), the SUN read counter (increments on every tap,
    like the NTAG424 SDMReadCtr), and answers a 'read' with the same NDEF
    URI a provisioned physical card would present.
    """

    def __init__(self, uid_hex: str, issuer_key_hex: str, url_base: str,
                 version: int = 1, counter: int = 1):
        self.uid_hex = uid_hex.upper()
        self.uid = bytes.fromhex(uid_hex)
        self.issuer_key_hex = issuer_key_hex
        self.url_base = url_base.rstrip("/") + "/"
        self.version = version
        self.counter = counter
        self.keys = derive_keys(uid_hex, issuer_key_hex, version)
        self.k1 = bytes.fromhex(self.keys["k1"])
        self.k2 = bytes.fromhex(self.keys["k2"])

    def tap(self) -> dict:
        """One card read: returns the URL + NDEF image + p/c + counter (like a
        bolty reader tap: NDEF read -> p/c extraction)."""
        p = make_p(self.k1, self.uid, self.counter)
        c = make_c(self.k2, self.uid, self.counter)  # empty MAC window (boltcard convention)
        url = f"{self.url_base}?p={p}&c={c}"
        ndef_image = build_ndef_uri(url)
        tap_data = {
            "uid": self.uid_hex,
            "counter": self.counter,
            "p": p,
            "c": c,
            "url": url,
            "ndef": ndef_image.hex(),
        }
        self.counter += 1  # SDMReadCtr increments per read of the SDM-enabled file
        return tap_data


def _selftest() -> None:
    # 1) DETERMINISTIC.md vector: issuer 0000..01, UID 04a39493cc8680, v1 -> K1
    keys = derive_keys("04a39493cc8680", "00000000000000000000000000000001", 1)
    assert keys["k1"] == "55da174c9608993dc27bb3f30a4a7314", keys["k1"]

    # 2) AN12196 §4.4.4.2.1 Table 5: UID 04DE5F1EACC040, ctr 0x3D, K2 = 0^16
    uid = bytes.fromhex("04DE5F1EACC040")
    assert build_sv2(uid, 0x3D).hex().upper() == "3CC30001008004DE5F1EACC0403D0000"
    assert make_c(bytes(16), uid, 0x3D) == "94EED9EE65337086"

    # 3) round-trip through the reader-leg mirror (decrypt+verify)
    k1 = bytes.fromhex(keys["k1"])
    k2 = bytes.fromhex(keys["k2"])
    p = make_p(k1, uid, 42)
    c = make_c(k2, uid, 42)
    uid2, ctr2 = decrypt_p(k1, p)
    assert uid2 == uid and ctr2 == 42
    assert verify_c(k2, uid2, ctr2, c)
    assert not verify_c(k2, uid2, ctr2, "00" + c[2:])  # tamper must fail

    # 4) NDEF image round-trip
    ndef = build_ndef_uri("https://example.com/?p=" + "A" * 32 + "&c=" + "B" * 16)
    assert parse_ndef_uri(ndef) == "https://example.com/?p=" + "A" * 32 + "&c=" + "B" * 16

    print("sun.py selftest: ALL PASS (DETERMINISTIC.md K1 vector, AN12196 Table 5, round-trip, NDEF)")


if __name__ == "__main__":
    _selftest()
