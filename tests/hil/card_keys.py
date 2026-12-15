"""Stdlib-only NTAG 424 DNA default-key derivation and offline SUN verification.

Implements the boltcard.org deterministic key derivation scheme (AES-CMAC over
domain-separation tags 2d003f75..2d003f7b, matching keygenerator.ts / @ntag424/crypto
and bolty-rs derivation.rs) and NXP AN12196 SUN PICC decryption / MAC verification
using only the Python 3.12 standard library.

Derived key material is written only to a newly created 0600 file outside any git
working tree and is never printed to stdout or stderr.
"""

from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import os
import stat
import struct
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

PUBLIC_DEFAULT_ISSUER_KEY = "00000000000000000000000000000001"
FACTORY_BLANK_KEY = "00000000000000000000000000000000"
SYNTHETIC_UID_PREFIX = "04b1"
PROTECTED_FILE_MODE = 0o600

TAG_CARD_KEY = bytes.fromhex("2d003f75")
TAG_K0 = bytes.fromhex("2d003f76")
TAG_K1 = bytes.fromhex("2d003f77")
TAG_K2 = bytes.fromhex("2d003f78")
TAG_K3 = bytes.fromhex("2d003f79")
TAG_K4 = bytes.fromhex("2d003f7a")
TAG_CARD_ID = bytes.fromhex("2d003f7b")

SV2_HEADER = bytes.fromhex("3cc300010080")
PICC_DATA_TAG = 0xC7

_SBOX = (
    0x63, 0x7C, 0x77, 0x7B, 0xF2, 0x6B, 0x6F, 0xC5, 0x30, 0x01, 0x67, 0x2B, 0xFE, 0xD7, 0xAB, 0x76,
    0xCA, 0x82, 0xC9, 0x7D, 0xFA, 0x59, 0x47, 0xF0, 0xAD, 0xD4, 0xA2, 0xAF, 0x9C, 0xA4, 0x72, 0xC0,
    0xB7, 0xFD, 0x93, 0x26, 0x36, 0x3F, 0xF7, 0xCC, 0x34, 0xA5, 0xE5, 0xF1, 0x71, 0xD8, 0x31, 0x15,
    0x04, 0xC7, 0x23, 0xC3, 0x18, 0x96, 0x05, 0x9A, 0x07, 0x12, 0x80, 0xE2, 0xEB, 0x27, 0xB2, 0x75,
    0x09, 0x83, 0x2C, 0x1A, 0x1B, 0x6E, 0x5A, 0xA0, 0x52, 0x3B, 0xD6, 0xB3, 0x29, 0xE3, 0x2F, 0x84,
    0x53, 0xD1, 0x00, 0xED, 0x20, 0xFC, 0xB1, 0x5B, 0x6A, 0xCB, 0xBE, 0x39, 0x4A, 0x4C, 0x58, 0xCF,
    0xD0, 0xEF, 0xAA, 0xFB, 0x43, 0x4D, 0x33, 0x85, 0x45, 0xF9, 0x02, 0x7F, 0x50, 0x3C, 0x9F, 0xA8,
    0x51, 0xA3, 0x40, 0x8F, 0x92, 0x9D, 0x38, 0xF5, 0xBC, 0xB6, 0xDA, 0x21, 0x10, 0xFF, 0xF3, 0xD2,
    0xCD, 0x0C, 0x13, 0xEC, 0x5F, 0x97, 0x44, 0x17, 0xC4, 0xA7, 0x7E, 0x3D, 0x64, 0x5D, 0x19, 0x73,
    0x60, 0x81, 0x4F, 0xDC, 0x22, 0x2A, 0x90, 0x88, 0x46, 0xEE, 0xB8, 0x14, 0xDE, 0x5E, 0x0B, 0xDB,
    0xE0, 0x32, 0x3A, 0x0A, 0x49, 0x06, 0x24, 0x5C, 0xC2, 0xD3, 0xAC, 0x62, 0x91, 0x95, 0xE4, 0x79,
    0xE7, 0xC8, 0x37, 0x6D, 0x8D, 0xD5, 0x4E, 0xA9, 0x6C, 0x56, 0xF4, 0xEA, 0x65, 0x7A, 0xAE, 0x08,
    0xBA, 0x78, 0x25, 0x2E, 0x1C, 0xA6, 0xB4, 0xC6, 0xE8, 0xDD, 0x74, 0x1F, 0x4B, 0xBD, 0x8B, 0x8A,
    0x70, 0x3E, 0xB5, 0x66, 0x48, 0x03, 0xF6, 0x0E, 0x61, 0x35, 0x57, 0xB9, 0x86, 0xC1, 0x1D, 0x9E,
    0xE1, 0xF8, 0x98, 0x11, 0x69, 0xD9, 0x8E, 0x94, 0x9B, 0x1E, 0x87, 0xE9, 0xCE, 0x55, 0x28, 0xDF,
    0x8C, 0xA1, 0x89, 0x0D, 0xBF, 0xE6, 0x42, 0x68, 0x41, 0x99, 0x2D, 0x0F, 0xB0, 0x54, 0xBB, 0x16,
)

_INV_SBOX = (
    0x52, 0x09, 0x6A, 0xD5, 0x30, 0x36, 0xA5, 0x38, 0xBF, 0x40, 0xA3, 0x9E, 0x81, 0xF3, 0xD7, 0xFB,
    0x7C, 0xE3, 0x39, 0x82, 0x9B, 0x2F, 0xFF, 0x87, 0x34, 0x8E, 0x43, 0x44, 0xC4, 0xDE, 0xE9, 0xCB,
    0x54, 0x7B, 0x94, 0x32, 0xA6, 0xC2, 0x23, 0x3D, 0xEE, 0x4C, 0x95, 0x0B, 0x42, 0xFA, 0xC3, 0x4E,
    0x08, 0x2E, 0xA1, 0x66, 0x28, 0xD9, 0x24, 0xB2, 0x76, 0x5B, 0xA2, 0x49, 0x6D, 0x8B, 0xD1, 0x25,
    0x72, 0xF8, 0xF6, 0x64, 0x86, 0x68, 0x98, 0x16, 0xD4, 0xA4, 0x5C, 0xCC, 0x5D, 0x65, 0xB6, 0x92,
    0x6C, 0x70, 0x48, 0x50, 0xFD, 0xED, 0xB9, 0xDA, 0x5E, 0x15, 0x46, 0x57, 0xA7, 0x8D, 0x9D, 0x84,
    0x90, 0xD8, 0xAB, 0x00, 0x8C, 0xBC, 0xD3, 0x0A, 0xF7, 0xE4, 0x58, 0x05, 0xB8, 0xB3, 0x45, 0x06,
    0xD0, 0x2C, 0x1E, 0x8F, 0xCA, 0x3F, 0x0F, 0x02, 0xC1, 0xAF, 0xBD, 0x03, 0x01, 0x13, 0x8A, 0x6B,
    0x3A, 0x91, 0x11, 0x41, 0x4F, 0x67, 0xDC, 0xEA, 0x97, 0xF2, 0xCF, 0xCE, 0xF0, 0xB4, 0xE6, 0x73,
    0x96, 0xAC, 0x74, 0x22, 0xE7, 0xAD, 0x35, 0x85, 0xE2, 0xF9, 0x37, 0xE8, 0x1C, 0x75, 0xDF, 0x6E,
    0x47, 0xF1, 0x1A, 0x71, 0x1D, 0x29, 0xC5, 0x89, 0x6F, 0xB7, 0x62, 0x0E, 0xAA, 0x18, 0xBE, 0x1B,
    0xFC, 0x56, 0x3E, 0x4B, 0xC6, 0xD2, 0x79, 0x20, 0x9A, 0xDB, 0xC0, 0xFE, 0x78, 0xCD, 0x5A, 0xF4,
    0x1F, 0xDD, 0xA8, 0x33, 0x88, 0x07, 0xC7, 0x31, 0xB1, 0x12, 0x10, 0x59, 0x27, 0x80, 0xEC, 0x5F,
    0x60, 0x51, 0x7F, 0xA9, 0x19, 0xB5, 0x4A, 0x0D, 0x2D, 0xE5, 0x7A, 0x9F, 0x93, 0xC9, 0x9C, 0xEF,
    0xA0, 0xE0, 0x3B, 0x4D, 0xAE, 0x2A, 0xF5, 0xB0, 0xC8, 0xEB, 0xBB, 0x3C, 0x83, 0x53, 0x99, 0x61,
    0x17, 0x2B, 0x04, 0x7E, 0xBA, 0x77, 0xD6, 0x26, 0xE1, 0x69, 0x14, 0x63, 0x55, 0x21, 0x0C, 0x7D,
)

_RCON = (0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1B, 0x36)


class CardKeyError(ValueError):
    """Raised on invalid card identifiers, keys, files, or safety refusals."""


def _xtime(value: int) -> int:
    return ((value << 1) ^ 0x1B) & 0xFF if value & 0x80 else (value << 1) & 0xFF


def _gf_mul(a: int, b: int) -> int:
    acc = 0
    for _ in range(8):
        if b & 1:
            acc ^= a
        a = _xtime(a)
        b >>= 1
    return acc


def _expand_aes128_key(key: bytes) -> list[bytes]:
    if len(key) != 16:
        raise CardKeyError(f"AES-128 key must be 16 bytes, got {len(key)}")
    words = [list(key[i : i + 4]) for i in range(0, 16, 4)]
    for idx in range(4, 44):
        temp = list(words[idx - 1])
        if idx % 4 == 0:
            temp = [_SBOX[b] for b in (temp[1], temp[2], temp[3], temp[0])]
            temp[0] ^= _RCON[(idx // 4) - 1]
        prev = words[idx - 4]
        words.append([prev[j] ^ temp[j] for j in range(4)])
    return [bytes(b for w in words[r * 4 : (r + 1) * 4] for b in w) for r in range(11)]


def _add_round_key(state: list[int], round_key: bytes) -> None:
    for i in range(16):
        state[i] ^= round_key[i]


def _shift_rows(s: list[int]) -> None:
    s[1], s[5], s[9], s[13] = s[5], s[9], s[13], s[1]
    s[2], s[6], s[10], s[14] = s[10], s[14], s[2], s[6]
    s[3], s[7], s[11], s[15] = s[15], s[3], s[7], s[11]


def _inv_shift_rows(s: list[int]) -> None:
    s[1], s[5], s[9], s[13] = s[13], s[1], s[5], s[9]
    s[2], s[6], s[10], s[14] = s[10], s[14], s[2], s[6]
    s[3], s[7], s[11], s[15] = s[7], s[11], s[15], s[3]


def _mix_columns(s: list[int]) -> None:
    for c in range(0, 16, 4):
        a0, a1, a2, a3 = s[c], s[c + 1], s[c + 2], s[c + 3]
        t = a0 ^ a1 ^ a2 ^ a3
        s[c] = a0 ^ t ^ _xtime(a0 ^ a1)
        s[c + 1] = a1 ^ t ^ _xtime(a1 ^ a2)
        s[c + 2] = a2 ^ t ^ _xtime(a2 ^ a3)
        s[c + 3] = a3 ^ t ^ _xtime(a3 ^ a0)


def _inv_mix_columns(s: list[int]) -> None:
    for c in range(0, 16, 4):
        a0, a1, a2, a3 = s[c], s[c + 1], s[c + 2], s[c + 3]
        s[c] = _gf_mul(a0, 14) ^ _gf_mul(a1, 11) ^ _gf_mul(a2, 13) ^ _gf_mul(a3, 9)
        s[c + 1] = _gf_mul(a0, 9) ^ _gf_mul(a1, 14) ^ _gf_mul(a2, 11) ^ _gf_mul(a3, 13)
        s[c + 2] = _gf_mul(a0, 13) ^ _gf_mul(a1, 9) ^ _gf_mul(a2, 14) ^ _gf_mul(a3, 11)
        s[c + 3] = _gf_mul(a0, 11) ^ _gf_mul(a1, 13) ^ _gf_mul(a2, 9) ^ _gf_mul(a3, 14)


def aes128_encrypt_block(key: bytes, block: bytes) -> bytes:
    """Encrypt one 16-byte block with AES-128 (FIPS 197)."""
    if len(block) != 16:
        raise CardKeyError(f"AES-128 block must be 16 bytes, got {len(block)}")
    rkeys = _expand_aes128_key(key)
    state = list(block)
    _add_round_key(state, rkeys[0])
    for r in range(1, 10):
        state = [_SBOX[b] for b in state]
        _shift_rows(state)
        _mix_columns(state)
        _add_round_key(state, rkeys[r])
    state = [_SBOX[b] for b in state]
    _shift_rows(state)
    _add_round_key(state, rkeys[10])
    return bytes(state)


def aes128_decrypt_block(key: bytes, block: bytes) -> bytes:
    """Decrypt one 16-byte block with AES-128 (FIPS 197)."""
    if len(block) != 16:
        raise CardKeyError(f"AES-128 block must be 16 bytes, got {len(block)}")
    rkeys = _expand_aes128_key(key)
    state = list(block)
    _add_round_key(state, rkeys[10])
    for r in range(9, 0, -1):
        _inv_shift_rows(state)
        state = [_INV_SBOX[b] for b in state]
        _add_round_key(state, rkeys[r])
        _inv_mix_columns(state)
    _inv_shift_rows(state)
    state = [_INV_SBOX[b] for b in state]
    _add_round_key(state, rkeys[0])
    return bytes(state)


def _left_shift_one_bit(block: bytes) -> bytes:
    out = bytearray(16)
    carry = 0
    for i in range(15, -1, -1):
        b = block[i]
        out[i] = ((b << 1) | carry) & 0xFF
        carry = 1 if (b & 0x80) else 0
    return bytes(out)


def _xor16(a: bytes, b: bytes) -> bytes:
    return bytes(x ^ y for x, y in zip(a, b))


def _cmac_subkeys(key: bytes) -> tuple[bytes, bytes]:
    l_block = aes128_encrypt_block(key, b"\x00" * 16)
    rb = bytes(15) + b"\x87"
    k1 = _left_shift_one_bit(l_block)
    if l_block[0] & 0x80:
        k1 = _xor16(k1, rb)
    k2 = _left_shift_one_bit(k1)
    if k1[0] & 0x80:
        k2 = _xor16(k2, rb)
    return k1, k2


def aes_cmac(key: bytes, message: bytes) -> bytes:
    """Compute 16-byte AES-128-CMAC per RFC 4493."""
    sub_k1, sub_k2 = _cmac_subkeys(key)
    if len(message) == 0:
        blocks = 1
        complete = False
    else:
        blocks = (len(message) + 15) // 16
        complete = (len(message) % 16) == 0
    last_start = (blocks - 1) * 16
    if complete:
        m_last = _xor16(message[last_start : last_start + 16], sub_k1)
    else:
        tail = message[last_start:]
        padded = tail + b"\x80" + b"\x00" * (15 - len(tail))
        m_last = _xor16(padded, sub_k2)
    x = b"\x00" * 16
    for idx in range(blocks - 1):
        chunk = message[idx * 16 : (idx + 1) * 16]
        x = aes128_encrypt_block(key, _xor16(x, chunk))
    return aes128_encrypt_block(key, _xor16(x, m_last))


def normalize_hex(value: str, expected_bytes: int, label: str) -> str:
    cleaned = "".join(ch for ch in value.strip() if ch not in ":- ")
    if len(cleaned) != expected_bytes * 2:
        raise CardKeyError(f"invalid {label}: expected {expected_bytes * 2} hex chars, got {len(cleaned)}")
    try:
        bytes.fromhex(cleaned)
    except ValueError as exc:
        raise CardKeyError(f"invalid {label}: non-hex characters") from exc
    return cleaned.lower()


def normalize_uid(uid_hex: str) -> str:
    return normalize_hex(uid_hex, 7, "UID")


def normalize_key(key_hex: str, label: str = "key") -> str:
    return normalize_hex(key_hex, 16, label)


def mask_uid(uid_hex: str) -> str:
    clean = normalize_uid(uid_hex)
    return f"{clean[:4]}..{clean[-2:]}"


def fingerprint_hex(hex_value: str) -> str:
    return hashlib.sha256(hex_value.strip().lower().encode("ascii")).hexdigest()[:16]


@dataclass(frozen=True)
class DerivedCardKeys:
    """NTAG 424 DNA key set for one card UID and version; repr never leaks key bytes."""

    uid: str
    issuer_key: str
    version: int
    card_key: str
    k0: str
    k1: str
    k2: str
    k3: str
    k4: str
    card_id: str

    def __repr__(self) -> str:
        return (
            f"DerivedCardKeys(masked_uid={mask_uid(self.uid)!r}, version={self.version}, "
            f"issuer_fp={fingerprint_hex(self.issuer_key)!r}, keys=<REDACTED>)"
        )

    def to_protected_record(self, *, label: str = "boltcard-default") -> dict[str, object]:
        return {
            "schema": "boltcard-k1-derived-keys-v1",
            "label": label,
            "uid": self.uid,
            "masked_uid": mask_uid(self.uid),
            "version": self.version,
            "issuer_fingerprint": fingerprint_hex(self.issuer_key),
            "is_public_default_issuer": hmac.compare_digest(self.issuer_key, PUBLIC_DEFAULT_ISSUER_KEY),
            "keys": {
                "card_key": self.card_key,
                "k0": self.k0,
                "k1": self.k1,
                "k2": self.k2,
                "k3": self.k3,
                "k4": self.k4,
                "card_id": self.card_id,
            },
        }


def derive_keys(
    uid_hex: str,
    issuer_key_hex: str = PUBLIC_DEFAULT_ISSUER_KEY,
    version: int = 1,
) -> DerivedCardKeys:
    """Derive K0..K4, CardKey, and CardID per boltcard.org deterministic scheme."""
    if not isinstance(version, int) or isinstance(version, bool) or not (0 <= version <= 0xFFFFFFFF):
        raise CardKeyError(f"version must be a uint32 integer, got {version!r}")
    uid_clean = normalize_uid(uid_hex)
    issuer_clean = normalize_key(issuer_key_hex, "issuer key")
    uid = bytes.fromhex(uid_clean)
    issuer = bytes.fromhex(issuer_clean)
    card_key = aes_cmac(issuer, TAG_CARD_KEY + uid + struct.pack("<I", version))
    return DerivedCardKeys(
        uid=uid_clean,
        issuer_key=issuer_clean,
        version=version,
        card_key=card_key.hex(),
        k0=aes_cmac(card_key, TAG_K0).hex(),
        k1=aes_cmac(issuer, TAG_K1).hex(),
        k2=aes_cmac(card_key, TAG_K2).hex(),
        k3=aes_cmac(card_key, TAG_K3).hex(),
        k4=aes_cmac(card_key, TAG_K4).hex(),
        card_id=aes_cmac(issuer, TAG_CARD_ID + uid).hex(),
    )


def derive_issuer_k1(issuer_key_hex: str = PUBLIC_DEFAULT_ISSUER_KEY) -> str:
    """Derive the issuer-wide K1 (independent of card UID and version)."""
    issuer = bytes.fromhex(normalize_key(issuer_key_hex, "issuer key"))
    return aes_cmac(issuer, TAG_K1).hex()


@dataclass(frozen=True)
class PiccData:
    decrypted_hex: str
    uid: str
    counter_bytes: str
    counter: int


def build_sv2(uid: bytes, counter_bytes: bytes) -> bytes:
    if len(uid) != 7:
        raise CardKeyError(f"UID must be 7 bytes, got {len(uid)}")
    if len(counter_bytes) != 3:
        raise CardKeyError(f"counter_bytes must be 3 bytes, got {len(counter_bytes)}")
    return SV2_HEADER + uid + counter_bytes


def decrypt_picc(k1_hex: str, p_hex: str) -> PiccData:
    """Decrypt NTAG 424 SUN PICCData (p=) with K1 and check the 0xC7 tag."""
    k1 = bytes.fromhex(normalize_key(k1_hex, "K1"))
    p_bytes = bytes.fromhex(normalize_hex(p_hex, 16, "p"))
    plain = aes128_decrypt_block(k1, p_bytes)
    if plain[0] != PICC_DATA_TAG:
        raise CardKeyError(f"invalid PICCDataTag 0x{plain[0]:02x} (expected 0xc7)")
    uid = plain[1:8]
    ctr = plain[8:11]
    return PiccData(
        decrypted_hex=plain.hex(),
        uid=uid.hex(),
        counter_bytes=ctr.hex(),
        counter=int.from_bytes(ctr, "little"),
    )


def compute_sun_mac(
    k2_hex: str,
    uid_hex: str,
    counter_bytes_hex: str,
    mac_input: bytes = b"",
) -> tuple[str, str, str]:
    """Compute (derived_mac_key, full_cmac, truncated_8_byte_mac) per AN12196 Table 4."""
    k2 = bytes.fromhex(normalize_key(k2_hex, "K2"))
    uid = bytes.fromhex(normalize_uid(uid_hex))
    ctr = bytes.fromhex(normalize_hex(counter_bytes_hex, 3, "counter_bytes"))
    sv2 = build_sv2(uid, ctr)
    ks = aes_cmac(k2, sv2)
    full = aes_cmac(ks, mac_input)
    truncated = bytes(full[i] for i in range(1, 16, 2))
    return ks.hex(), full.hex(), truncated.hex()


@dataclass(frozen=True)
class SdmVerifyResult:
    valid: bool
    reason: str
    uid: str | None = None
    counter: int | None = None
    counter_bytes: str | None = None
    decrypted_p: str | None = None
    sv2: str | None = None
    derived_mac_key: str | None = None
    full_cmac: str | None = None


def verify_sdm(
    k1_hex: str,
    k2_hex: str,
    p_hex: str,
    c_hex: str,
    mac_input: bytes = b"",
) -> SdmVerifyResult:
    """Decrypt p with K1 and verify truncated SUN MAC c with K2."""
    c_clean = normalize_hex(c_hex, 8, "c")
    try:
        picc = decrypt_picc(k1_hex, p_hex)
    except CardKeyError as exc:
        return SdmVerifyResult(valid=False, reason=str(exc))
    sv2 = build_sv2(bytes.fromhex(picc.uid), bytes.fromhex(picc.counter_bytes)).hex()
    ks, full, truncated = compute_sun_mac(k2_hex, picc.uid, picc.counter_bytes, mac_input=mac_input)
    if not hmac.compare_digest(truncated, c_clean):
        return SdmVerifyResult(
            valid=False,
            reason="SUN MAC mismatch",
            uid=picc.uid,
            counter=picc.counter,
            counter_bytes=picc.counter_bytes,
            decrypted_p=picc.decrypted_hex,
            sv2=sv2,
            derived_mac_key=ks,
            full_cmac=full,
        )
    return SdmVerifyResult(
        valid=True,
        reason="ok",
        uid=picc.uid,
        counter=picc.counter,
        counter_bytes=picc.counter_bytes,
        decrypted_p=picc.decrypted_hex,
        sv2=sv2,
        derived_mac_key=ks,
        full_cmac=full,
    )


def build_synthetic_tap(
    uid_hex: str,
    counter: int,
    *,
    issuer_key_hex: str = PUBLIC_DEFAULT_ISSUER_KEY,
    version: int = 1,
    mac_input: bytes = b"",
) -> tuple[str, str]:
    """Mint a (p, c) tap pair for synthetic 04b1.. test UIDs only."""
    uid_clean = normalize_uid(uid_hex)
    if not uid_clean.startswith(SYNTHETIC_UID_PREFIX):
        raise CardKeyError(
            f"refusing to mint synthetic tap for non-synthetic UID (must start with {SYNTHETIC_UID_PREFIX})"
        )
    if not isinstance(counter, int) or isinstance(counter, bool) or not (0 <= counter <= 0xFFFFFF):
        raise CardKeyError(f"counter must be in 0..0xffffff, got {counter!r}")
    derived = derive_keys(uid_clean, issuer_key_hex=issuer_key_hex, version=version)
    ctr_bytes = counter.to_bytes(3, "little")
    plain = bytes([PICC_DATA_TAG]) + bytes.fromhex(uid_clean) + ctr_bytes + b"\x00" * 5
    p_hex = aes128_encrypt_block(bytes.fromhex(derived.k1), plain).hex().upper()
    _, _, c_hex = compute_sun_mac(derived.k2, uid_clean, ctr_bytes.hex(), mac_input=mac_input)
    return p_hex, c_hex.upper()


@dataclass(frozen=True)
class TapClassification:
    matched: bool
    verdict: str
    matched_label: str | None
    masked_uid: str | None
    counter: int | None
    version: int | None

    def to_public_dict(self) -> dict[str, object]:
        return {
            "matched": self.matched,
            "verdict": self.verdict,
            "matched_label": self.matched_label,
            "masked_uid": self.masked_uid,
            "counter": self.counter,
            "version": self.version,
        }


def _load_protected_keys_file(path: Path) -> tuple[str, str, str, int | None]:
    raw = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise CardKeyError("keys file must contain a JSON object")
    keys = raw.get("keys", raw)
    if not isinstance(keys, dict) or "k1" not in keys or "k2" not in keys:
        raise CardKeyError("keys file must contain keys.k1 and keys.k2")
    k1 = normalize_key(str(keys["k1"]), "keys.k1")
    k2 = normalize_key(str(keys["k2"]), "keys.k2")
    label = str(raw.get("label") or "keys-file")
    version_val = raw.get("version")
    version = int(version_val) if isinstance(version_val, int) and not isinstance(version_val, bool) else None
    return k1, k2, label, version


def classify_tap(
    p_hex: str,
    c_hex: str,
    *,
    keys_file: Path | None = None,
    candidate_versions: Sequence[int] = (1, 0, 2),
    issuer_key_hex: str = PUBLIC_DEFAULT_ISSUER_KEY,
    mac_input: bytes = b"",
) -> TapClassification:
    """Verify a captured (p, c) pair offline without authenticating to the card."""
    p_clean = normalize_hex(p_hex, 16, "p")
    c_clean = normalize_hex(c_hex, 8, "c")

    if keys_file is not None:
        k1, k2, label, version = _load_protected_keys_file(keys_file)
        res = verify_sdm(k1, k2, p_clean, c_clean, mac_input=mac_input)
        if res.valid and res.uid is not None:
            return TapClassification(
                matched=True,
                verdict="keys_file",
                matched_label=label,
                masked_uid=mask_uid(res.uid),
                counter=res.counter,
                version=version,
            )

    default_k1 = derive_issuer_k1(issuer_key_hex)
    try:
        picc = decrypt_picc(default_k1, p_clean)
    except CardKeyError:
        picc = None
    if picc is not None:
        for ver in candidate_versions:
            derived = derive_keys(picc.uid, issuer_key_hex=issuer_key_hex, version=ver)
            res = verify_sdm(derived.k1, derived.k2, p_clean, c_clean, mac_input=mac_input)
            if res.valid and res.uid is not None:
                is_default = hmac.compare_digest(
                    normalize_key(issuer_key_hex, "issuer key"), PUBLIC_DEFAULT_ISSUER_KEY
                )
                return TapClassification(
                    matched=True,
                    verdict="default_burn" if is_default else "derived_issuer",
                    matched_label="public-default-issuer" if is_default else "custom-issuer",
                    masked_uid=mask_uid(res.uid),
                    counter=res.counter,
                    version=ver,
                )

    blank_res = verify_sdm(FACTORY_BLANK_KEY, FACTORY_BLANK_KEY, p_clean, c_clean, mac_input=mac_input)
    if blank_res.valid and blank_res.uid is not None:
        return TapClassification(
            matched=True,
            verdict="factory_blank",
            matched_label="all-zero-factory",
            masked_uid=mask_uid(blank_res.uid),
            counter=blank_res.counter,
            version=0,
        )

    return TapClassification(
        matched=False,
        verdict="no_match",
        matched_label=None,
        masked_uid=None,
        counter=None,
        version=None,
    )


def _is_inside_git_checkout(path: Path) -> bool:
    resolved = path.resolve(strict=False)
    for parent in (resolved, *resolved.parents):
        if (parent / ".git").exists():
            return True
    return False


def write_protected_file(
    path: Path,
    payload: dict[str, object],
    *,
    refuse_git_checkout: bool = True,
) -> Path:
    """Atomically write JSON to a new 0600 file; refuses overwrite and git checkouts."""
    target = Path(path)
    if refuse_git_checkout and _is_inside_git_checkout(target):
        raise CardKeyError("refusing to write protected key material inside a git working tree")
    target.parent.mkdir(parents=True, exist_ok=True)
    data = (json.dumps(payload, indent=2, sort_keys=True) + "\n").encode("utf-8")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(str(target), flags, PROTECTED_FILE_MODE)
    except FileExistsError as exc:
        raise CardKeyError(f"refusing to overwrite existing protected file: {target}") from exc
    try:
        os.fchmod(fd, PROTECTED_FILE_MODE)
        os.write(fd, data)
        os.fsync(fd)
        actual_mode = stat.S_IMODE(os.fstat(fd).st_mode)
        if actual_mode != PROTECTED_FILE_MODE:
            raise CardKeyError(f"protected file mode mismatch: expected 0600, got {oct(actual_mode)}")
    finally:
        os.close(fd)
    return target


def write_derived_keys_file(
    uid_hex: str,
    out_path: Path,
    *,
    issuer_key_hex: str = PUBLIC_DEFAULT_ISSUER_KEY,
    version: int = 1,
    label: str = "boltcard-default",
    refuse_git_checkout: bool = True,
) -> dict[str, object]:
    """Derive keys for uid_hex, write them to a new 0600 file, and return redacted metadata."""
    derived = derive_keys(uid_hex, issuer_key_hex=issuer_key_hex, version=version)
    written = write_protected_file(
        out_path,
        derived.to_protected_record(label=label),
        refuse_git_checkout=refuse_git_checkout,
    )
    return {
        "status": "written",
        "out": str(written),
        "mode": f"{PROTECTED_FILE_MODE:04o}",
        "masked_uid": mask_uid(derived.uid),
        "version": derived.version,
        "issuer_fingerprint": fingerprint_hex(derived.issuer_key),
        "is_public_default_issuer": hmac.compare_digest(derived.issuer_key, PUBLIC_DEFAULT_ISSUER_KEY),
    }


def _read_issuer_key_file(path: Path) -> str:
    mode = stat.S_IMODE(path.stat().st_mode)
    if mode & 0o077:
        raise CardKeyError(f"issuer key file must not be group/world readable (mode {oct(mode)})")
    text = path.read_text(encoding="utf-8").strip()
    if text.startswith("{"):
        data = json.loads(text)
        if not isinstance(data, dict) or "issuer_key" not in data:
            raise CardKeyError("JSON issuer key file must contain 'issuer_key'")
        text = str(data["issuer_key"])
    return normalize_key(text, "issuer key")


def _extract_pc_from_identifiers_file(path: Path) -> tuple[str, str]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise CardKeyError("identifiers file must contain a JSON object")
    p_val = data.get("p")
    c_val = data.get("c")
    if not p_val or not c_val:
        parsed = data.get("ndef_parsed")
        if isinstance(parsed, dict):
            p_val = p_val or parsed.get("p")
            c_val = c_val or parsed.get("c")
    if not p_val or not c_val:
        raise CardKeyError("identifiers file does not contain p and c values")
    return str(p_val), str(c_val)


def _parse_versions(spec: str) -> tuple[int, ...]:
    items = [part.strip() for part in spec.split(",") if part.strip()]
    if not items:
        raise CardKeyError("at least one candidate version is required")
    versions: list[int] = []
    for position, item in enumerate(items, start=1):
        try:
            ver = int(item, 10)
        except ValueError:
            raise CardKeyError(f"malformed --versions value: item {position} is not a decimal integer") from None
        if not (0 <= ver <= 0xFFFFFFFF):
            raise CardKeyError(f"version out of uint32 range: {ver}")
        versions.append(ver)
    return tuple(versions)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python3 -m tests.hil.card_keys",
        description="Derive default NTAG 424 keys to a protected 0600 file and verify captured SUN taps offline.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_derive = sub.add_parser("derive", help="Derive keys for a 7-byte UID and write only to a new 0600 file.")
    p_derive.add_argument("--uid", required=True, help="7-byte card UID as 14 hex characters.")
    p_derive.add_argument("--out", required=True, type=Path, help="Output path (must not exist; outside git checkout).")
    p_derive.add_argument("--version", type=int, default=1, help="Key version (default: 1).")
    p_derive.add_argument("--label", default="boltcard-default", help="Human label stored in the key file.")
    p_derive.add_argument(
        "--issuer-key-file",
        type=Path,
        default=None,
        help="Optional 0600 file containing a custom 16-byte issuer key hex (default: public dev issuer ...01).",
    )

    p_verify = sub.add_parser("verify", help="Verify a captured (p, c) tap offline without touching the card.")
    p_verify.add_argument("--p", default=None, help="Encrypted PICCData hex (32 chars).")
    p_verify.add_argument("--c", default=None, help="Truncated SUN CMAC hex (16 chars).")
    p_verify.add_argument(
        "--identifiers-file",
        type=Path,
        default=None,
        help="Protected identifiers JSON file written by acr_capture.py.",
    )
    p_verify.add_argument("--keys-file", type=Path, default=None, help="Protected keys JSON file written by derive.")
    p_verify.add_argument("--versions", default="1,0,2", help="Comma-separated candidate versions (default: 1,0,2).")
    p_verify.add_argument(
        "--issuer-key-file",
        type=Path,
        default=None,
        help="Optional 0600 issuer key file to test instead of the public default issuer.",
    )

    p_tap = sub.add_parser("synthetic-tap", help="Mint a (p, c) tap for synthetic 04b1.. test UIDs only.")
    p_tap.add_argument("--uid", required=True, help="Synthetic 7-byte UID starting with 04b1.")
    p_tap.add_argument("--counter", required=True, type=int, help="Read counter (0..16777215).")
    p_tap.add_argument("--version", type=int, default=1, help="Key version (default: 1).")

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    try:
        if args.command == "derive":
            issuer_hex = (
                _read_issuer_key_file(args.issuer_key_file)
                if args.issuer_key_file is not None
                else PUBLIC_DEFAULT_ISSUER_KEY
            )
            summary = write_derived_keys_file(
                args.uid,
                args.out,
                issuer_key_hex=issuer_hex,
                version=args.version,
                label=args.label,
            )
            print(json.dumps(summary, sort_keys=True))
            return 0

        if args.command == "verify":
            if args.identifiers_file is not None:
                p_hex, c_hex = _extract_pc_from_identifiers_file(args.identifiers_file)
            elif args.p and args.c:
                p_hex, c_hex = args.p, args.c
            else:
                raise CardKeyError("pass either --identifiers-file or both --p and --c")
            issuer_hex = (
                _read_issuer_key_file(args.issuer_key_file)
                if args.issuer_key_file is not None
                else PUBLIC_DEFAULT_ISSUER_KEY
            )
            result = classify_tap(
                p_hex,
                c_hex,
                keys_file=args.keys_file,
                candidate_versions=_parse_versions(args.versions),
                issuer_key_hex=issuer_hex,
            )
            print(json.dumps(result.to_public_dict(), sort_keys=True))
            return 0 if result.matched else 2

        if args.command == "synthetic-tap":
            p_hex, c_hex = build_synthetic_tap(args.uid, args.counter, version=args.version)
            print(
                json.dumps(
                    {
                        "uid": normalize_uid(args.uid),
                        "counter": args.counter,
                        "version": args.version,
                        "p": p_hex,
                        "c": c_hex,
                    },
                    sort_keys=True,
                )
            )
            return 0
    except (CardKeyError, OSError, json.JSONDecodeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    return 1


if __name__ == "__main__":
    sys.exit(main())
