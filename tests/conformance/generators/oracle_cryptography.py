#!/usr/bin/env python3
"""Independent SUN / deterministic-derivation oracle built ONLY on the Python
`cryptography` package (AES-ECB from the OpenSSL backend, AES-CMAC from
`cryptography.hazmat.primitives.cmac.CMAC`).

It shares no code with the TypeScript stack (@ntag424/crypto / @noble/ciphers /
aes-js), with boltcard-rig/sun.py (pycryptodome) or with the Go reference.
It is one producer of tests/conformance/fixtures/cross-language.json and the
reference used to materialise the negative cases.

CLI: reads one JSON job document on stdin, writes one JSON result document on
stdout. See regenerate.py for the job shape.
"""
import json
import struct
import sys

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
from cryptography.hazmat.primitives.cmac import CMAC

SV1_HEADER = bytes.fromhex("c33c00010080")
SV2_HEADER = bytes.fromhex("3cc300010080")
TAG_CARD_KEY = bytes.fromhex("2d003f75")
TAG_K = {
    "k0": bytes.fromhex("2d003f76"),
    "k1": bytes.fromhex("2d003f77"),
    "k2": bytes.fromhex("2d003f78"),
    "k3": bytes.fromhex("2d003f79"),
    "k4": bytes.fromhex("2d003f7a"),
}
TAG_ID = bytes.fromhex("2d003f7b")
PICC_TAG_UID = 0xC7
PICC_TAG_NO_UID = 0x40


def cmac(key: bytes, message: bytes) -> bytes:
    c = CMAC(algorithms.AES(key))
    c.update(message)
    return c.finalize()


def aes_ecb_encrypt(key: bytes, block: bytes) -> bytes:
    enc = Cipher(algorithms.AES(key), modes.ECB()).encryptor()
    return enc.update(block) + enc.finalize()


def aes_ecb_decrypt(key: bytes, block: bytes) -> bytes:
    dec = Cipher(algorithms.AES(key), modes.ECB()).decryptor()
    return dec.update(block) + dec.finalize()


def le3(counter: int) -> bytes:
    return bytes([counter & 0xFF, (counter >> 8) & 0xFF, (counter >> 16) & 0xFF])


def derive(uid_hex: str, issuer_hex: str, version: int) -> dict:
    """boltcard/boltcard docs/DETERMINISTIC.md 'Keys generation'."""
    uid = bytes.fromhex(uid_hex)
    issuer = bytes.fromhex(issuer_hex)
    card_key = cmac(issuer, TAG_CARD_KEY + uid + struct.pack("<I", version))
    out = {name: cmac(card_key, tag).hex() for name, tag in TAG_K.items()}
    out["k1"] = cmac(issuer, TAG_K["k1"]).hex()  # keyed by IssuerKey, not CardKey
    out["card_key"] = card_key.hex()
    out["card_id"] = cmac(issuer, TAG_ID + uid).hex()
    return out


def build_sv2(uid: bytes, counter: int) -> bytes:
    return SV2_HEADER + uid + le3(counter)


def sun_mac(k2: bytes, sv2: bytes, window: bytes = b"") -> dict:
    ks = cmac(k2, sv2)
    cm = cmac(ks, window)
    return {"sv2": sv2.hex(), "ks": ks.hex(), "cm": cm.hex(), "c": cm[1::2].hex()}


def picc_block(uid, counter: int) -> bytes:
    block = bytearray(16)
    if uid is None:
        block[0] = PICC_TAG_NO_UID
        block[1:4] = le3(counter)
    else:
        block[0] = PICC_TAG_UID
        block[1:8] = uid
        block[8:11] = le3(counter)
    return bytes(block)


def tap(uid_hex, counter: int, k1_hex: str, k2_hex: str, window: bytes = b"") -> dict:
    """p, and for the 0xC7 layout the SUN intermediates. The UID-less (0x40) SV2
    layout is defined by bolty-rs only - there is no published vector for it -
    so this oracle encrypts its PICC block and produces no c for it."""
    uid = None if uid_hex is None else bytes.fromhex(uid_hex)
    p = aes_ecb_encrypt(bytes.fromhex(k1_hex), picc_block(uid, counter))
    if uid is None:
        return {"p": p.hex(), "c": None}
    mac = sun_mac(bytes.fromhex(k2_hex), build_sv2(uid, counter), window)
    mac["p"] = p.hex()
    return mac


def verify(k1_hex: str, k2_hex: str, p_hex: str, c_hex: str, window: bytes = b"") -> dict:
    """Decrypt + SUN verify with NO extra policy guards: tag check, then MAC."""
    try:
        block = aes_ecb_decrypt(bytes.fromhex(k1_hex), bytes.fromhex(p_hex))
    except ValueError:
        return {"ok": False, "stage": "decrypt"}
    if len(block) != 16 or block[0] not in (PICC_TAG_UID, PICC_TAG_NO_UID):
        return {"ok": False, "stage": "decrypt"}
    if block[0] != PICC_TAG_UID:
        return {"ok": None, "unsupported": True, "stage": "decrypt", "uid": None, "ctr": None}
    uid, ctr = block[1:8], block[8:11]
    uid_hex = uid.hex()
    try:
        c = bytes.fromhex(c_hex)
    except ValueError:
        return {"ok": False, "stage": "cmac", "uid": uid_hex}
    if len(c) != 8:
        return {"ok": False, "stage": "cmac", "uid": uid_hex}
    sv2 = build_sv2(uid, int.from_bytes(ctr, "little"))
    cm = cmac(cmac(bytes.fromhex(k2_hex), sv2), window)
    # MACt = the odd-index bytes (1, 3, .., 15) of the full CMAC
    return {"ok": cm[1::2] == c, "stage": "cmac", "uid": uid_hex, "ctr": int.from_bytes(ctr, "little")}


def run_jobs(jobs: dict) -> dict:
    out = {"cmac": {}, "subkeys": {}, "derive": {}, "taps": {}, "verify": {}}
    for job in jobs.get("cmac", []):
        out["cmac"][job["id"]] = cmac(bytes.fromhex(job["key"]), bytes.fromhex(job.get("message", ""))).hex()
    for job in jobs.get("subkeys", []):
        key = bytes.fromhex(job["key"])

        def dbl(b: bytes) -> bytes:
            # RFC 4493 §2.3: left shift one bit, XOR Rb (0x87) when the MSB was set
            i = int.from_bytes(b, "big")
            i = (i << 1) & ((1 << 128) - 1)
            return (i ^ 0x87).to_bytes(16, "big") if b[0] & 0x80 else i.to_bytes(16, "big")

        L = aes_ecb_encrypt(key, bytes(16))
        s1 = dbl(L)
        out["subkeys"][job["id"]] = {"L": L.hex(), "k1": s1.hex(), "k2": dbl(s1).hex()}
    for job in jobs.get("derive", []):
        out["derive"][job["id"]] = derive(job["uid"], job["issuer_key"], job["version"])
    for job in jobs.get("taps", []):
        uid = job.get("uid")
        window = bytes.fromhex(job["window_hex"]) if job.get("window_hex") else (
            job["window_text"].encode() if job.get("window_text") else b"")
        out["taps"][job["id"]] = tap(uid, job["counter"], job["k1"], job["k2"], window)
    for job in jobs.get("verify", []):
        window = bytes.fromhex(job["window_hex"]) if job.get("window_hex") else b""
        out["verify"][job["id"]] = verify(job["k1"], job["k2"], job["p"], job["c"], window)
    return out


if __name__ == "__main__":
    json.dump(run_jobs(json.load(sys.stdin)), sys.stdout)
    sys.stdout.write("\n")
