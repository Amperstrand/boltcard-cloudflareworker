"""Standalone read-only ACR1252 raw-answer capture tool for HIL bench triage.

Shippable as a single file over SSH (`ssh <bench-host> python3 - < tests/hil/acr_capture.py`)
or imported by tests. Uses only the Python 3.12 standard library; `smartcard` (pyscard) is
imported lazily only when opening a physical reader.

Every APDU passes `guard_read_only()` before `transmit()` is called. Authentication,
transparent-session state changes (`FF C2`), reader configuration writes (`FF 00 51`,
`E0 00`), and card memory writes (`00 D6`, `FF D6`, `90 C4`, `90 8D`, `90 5F`) are refused.

Public output (`--out` or stdout) masks the card UID and omits bearer fields (`p`, `c`,
raw NDEF/page bytes). Sensitive raw answers and parsed `p`/`c` are written only when
`--identifiers-out <path>` is passed, to a newly created 0600 file outside any git tree.
"""

from __future__ import annotations

import argparse
import fcntl
import getpass
import json
import os
import re
import socket
import stat
import subprocess
import sys
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlsplit

DEFAULT_BENCH_LOCK_PATH = Path("/tmp/amperstrand-bench.lock")
DEFAULT_ACR_PLACE = "ref-acr1252-small"
DEFAULT_LG_USERNAME = "boltcard-hil"
READER_NAME_PARTS = ("ACR1252", "PICC")
IDENTIFIERS_FILE_MODE = 0o600

_ACQUIRED_RE = re.compile(r"^\s*acquired:\s*(.+?)\s*$", re.M)

_URI_PREFIXES: Mapping[int, str] = {
    0x00: "",
    0x01: "http://www.",
    0x02: "https://www.",
    0x03: "http://",
    0x04: "https://",
}

APDU_GET_UID = (0xFF, 0xCA, 0x00, 0x00, 0x00)
APDU_GET_ATS = (0xFF, 0xCA, 0x01, 0x00, 0x00)
APDU_ACS_GET_FIRMWARE = (0xFF, 0x00, 0x48, 0x00, 0x00)
APDU_ACS_GET_PICC_PARAM = (0xFF, 0x00, 0x50, 0x00, 0x00)
APDU_NTAG424_GET_VERSION = (0x90, 0x60, 0x00, 0x00, 0x00)
APDU_NTAG424_MORE_DATA = (0x90, 0xAF, 0x00, 0x00, 0x00)
APDU_SELECT_NDEF_APP = (0x00, 0xA4, 0x04, 0x00, 0x07, 0xD2, 0x76, 0x00, 0x00, 0x85, 0x01, 0x01, 0x00)
APDU_SELECT_NDEF_APP_NO_LE = (0x00, 0xA4, 0x04, 0x00, 0x07, 0xD2, 0x76, 0x00, 0x00, 0x85, 0x01, 0x01)
APDU_SELECT_CC_0C = (0x00, 0xA4, 0x00, 0x0C, 0x02, 0xE1, 0x03)
APDU_SELECT_CC_00 = (0x00, 0xA4, 0x00, 0x00, 0x02, 0xE1, 0x03, 0x00)
APDU_SELECT_NDEF_0C = (0x00, 0xA4, 0x00, 0x0C, 0x02, 0xE1, 0x04)
APDU_SELECT_NDEF_00 = (0x00, 0xA4, 0x00, 0x00, 0x02, 0xE1, 0x04, 0x00)
APDU_ACS_DIRECT_D442_READ_P3 = (0xFF, 0x00, 0x00, 0x00, 0x04, 0xD4, 0x42, 0x30, 0x03)
APDU_ACS_DIRECT_D442_FAST_READ = (0xFF, 0x00, 0x00, 0x00, 0x05, 0xD4, 0x42, 0x3A, 0x04, 0x0F)
APDU_ACS_DIRECT_D440_READ_P3 = (0xFF, 0x00, 0x00, 0x00, 0x05, 0xD4, 0x40, 0x01, 0x30, 0x03)

EXACT_READ_ONLY_APDUS: frozenset[tuple[int, ...]] = frozenset(
    {
        APDU_GET_UID,
        APDU_GET_ATS,
        APDU_ACS_GET_FIRMWARE,
        APDU_ACS_GET_PICC_PARAM,
        APDU_NTAG424_GET_VERSION,
        APDU_NTAG424_MORE_DATA,
        APDU_SELECT_NDEF_APP,
        APDU_SELECT_NDEF_APP_NO_LE,
        APDU_SELECT_CC_0C,
        APDU_SELECT_CC_00,
        APDU_SELECT_NDEF_0C,
        APDU_SELECT_NDEF_00,
        APDU_ACS_DIRECT_D442_READ_P3,
        APDU_ACS_DIRECT_D442_FAST_READ,
        APDU_ACS_DIRECT_D440_READ_P3,
    }
)


@dataclass(frozen=True)
class CandidateForm:
    name: str
    family: str
    apdu: tuple[int, ...]
    note: str
    contains_bearer_data: bool
    source_basis: str


CANDIDATE_FORMS: tuple[CandidateForm, ...] = (
    CandidateForm(
        name="pcsc_get_uid",
        family="pcsc_meta",
        apdu=APDU_GET_UID,
        note="PC/SC Get Data UID (FF CA 00 00 00)",
        contains_bearer_data=True,
        source_basis="known_from_code",
    ),
    CandidateForm(
        name="pcsc_get_ats",
        family="pcsc_meta",
        apdu=APDU_GET_ATS,
        note="PC/SC Get Data ATS (FF CA 01 00 00)",
        contains_bearer_data=False,
        source_basis="known_from_code",
    ),
    CandidateForm(
        name="acs_get_firmware",
        family="acs_direct",
        apdu=APDU_ACS_GET_FIRMWARE,
        note="ACS ACR1252 Get Firmware Version (FF 00 48 00 00)",
        contains_bearer_data=False,
        source_basis="secondary_docs_likely",
    ),
    CandidateForm(
        name="acs_get_picc_param",
        family="acs_direct",
        apdu=APDU_ACS_GET_PICC_PARAM,
        note="ACS ACR1252 Get PICC Operating Parameter (FF 00 50 00 00)",
        contains_bearer_data=False,
        source_basis="secondary_docs_likely",
    ),
    CandidateForm(
        name="ntag424_get_version",
        family="ntag424_info",
        apdu=APDU_NTAG424_GET_VERSION,
        note="NTAG 424 DNA GetVersion frame 1 (90 60 00 00 00)",
        contains_bearer_data=False,
        source_basis="known_from_code",
    ),
    CandidateForm(
        name="isodep_select_ndef_app",
        family="iso_dep",
        apdu=APDU_SELECT_NDEF_APP,
        note="ISO 7816-4 SELECT NDEF Tag Application AID D2760000850101",
        contains_bearer_data=False,
        source_basis="known_from_code",
    ),
    CandidateForm(
        name="isodep_select_cc_0c",
        family="iso_dep",
        apdu=APDU_SELECT_CC_0C,
        note="ISO-DEP SELECT CC file E103 (P2=0C, golden_acr1252.json form)",
        contains_bearer_data=False,
        source_basis="known_from_code",
    ),
    CandidateForm(
        name="isodep_read_cc_15",
        family="iso_dep",
        apdu=(0x00, 0xB0, 0x00, 0x00, 0x0F),
        note="ISO-DEP READ BINARY 15 bytes from offset 0",
        contains_bearer_data=True,
        source_basis="known_from_code",
    ),
    CandidateForm(
        name="isodep_select_ndef_0c",
        family="iso_dep",
        apdu=APDU_SELECT_NDEF_0C,
        note="ISO-DEP SELECT NDEF file E104 (P2=0C, golden_acr1252.json form)",
        contains_bearer_data=False,
        source_basis="known_from_code",
    ),
    CandidateForm(
        name="isodep_read_ndef_len",
        family="iso_dep",
        apdu=(0x00, 0xB0, 0x00, 0x00, 0x02),
        note="ISO-DEP READ BINARY 2-byte NDEF length header (NLEN)",
        contains_bearer_data=False,
        source_basis="known_from_code",
    ),
    CandidateForm(
        name="isodep_read_ndef_head_16",
        family="iso_dep",
        apdu=(0x00, 0xB0, 0x00, 0x02, 0x10),
        note="ISO-DEP READ BINARY first 16 bytes of NDEF body",
        contains_bearer_data=True,
        source_basis="known_from_code",
    ),
    CandidateForm(
        name="t2t_pcsc_read_page0_16",
        family="type2_pcsc",
        apdu=(0xFF, 0xB0, 0x00, 0x00, 0x10),
        note="PC/SC Read Binary Blocks pages 0..3 (16 bytes)",
        contains_bearer_data=True,
        source_basis="secondary_docs_likely",
    ),
    CandidateForm(
        name="t2t_pcsc_read_page3_4",
        family="type2_pcsc",
        apdu=(0xFF, 0xB0, 0x00, 0x03, 0x04),
        note="PC/SC Read Binary Blocks page 3 CC (4 bytes)",
        contains_bearer_data=False,
        source_basis="secondary_docs_likely",
    ),
    CandidateForm(
        name="t2t_pcsc_read_page4_16",
        family="type2_pcsc",
        apdu=(0xFF, 0xB0, 0x00, 0x04, 0x10),
        note="PC/SC Read Binary Blocks pages 4..7 (16 bytes)",
        contains_bearer_data=True,
        source_basis="secondary_docs_likely",
    ),
    CandidateForm(
        name="t2t_pcsc_read_page4_4",
        family="type2_pcsc",
        apdu=(0xFF, 0xB0, 0x00, 0x04, 0x04),
        note="PC/SC Read Binary Blocks page 4 (4 bytes)",
        contains_bearer_data=True,
        source_basis="secondary_docs_likely",
    ),
    CandidateForm(
        name="acs_direct_d442_read_p3",
        family="acs_direct",
        apdu=APDU_ACS_DIRECT_D442_READ_P3,
        note="ACS Direct Transmit PN532 InCommunicateThru T2T READ page 3 (hand-probe form; returns pages 3..6)",
        contains_bearer_data=True,
        source_basis="known_from_code",
    ),
    CandidateForm(
        name="acs_direct_d442_fast_read",
        family="acs_direct",
        apdu=APDU_ACS_DIRECT_D442_FAST_READ,
        note="ACS Direct Transmit PN532 InCommunicateThru T2T FAST_READ 4..15 (hand-probe form)",
        contains_bearer_data=True,
        source_basis="known_from_code",
    ),
    CandidateForm(
        name="acs_direct_d440_read_p3",
        family="acs_direct",
        apdu=APDU_ACS_DIRECT_D440_READ_P3,
        note="ACS Direct Transmit PN532 InDataExchange T2T READ page 3 (returns pages 3..6)",
        contains_bearer_data=True,
        source_basis="secondary_docs_likely",
    ),
)


class AcrCaptureError(RuntimeError):
    """Base error for ACR1252 capture failures."""


class RefusedApduError(AcrCaptureError):
    """Raised when an APDU is outside the strict read-only allow-list."""


class ReaderNotFoundError(AcrCaptureError):
    """Raised when no ACR1252 PICC reader is present."""


class ReaderAmbiguousError(AcrCaptureError):
    """Raised when multiple ACR1252 PICC readers match."""


class BenchBusyError(AcrCaptureError):
    """Raised when the bench flock or labgrid place is held by another session."""


class CoordinatorError(AcrCaptureError):
    """Raised when labgrid-client fails or cannot verify ownership."""


class CardLibraryError(AcrCaptureError):
    """Raised when the card library fails while the reader session is opened."""


CARD_LIBRARY_ERROR_LIMIT = 200


def guard_read_only(apdu: Sequence[int]) -> tuple[int, ...]:
    """Ensure an APDU is strictly read-only before it can reach the reader."""
    if not apdu:
        raise RefusedApduError("refusing empty APDU")
    cleaned: list[int] = []
    for byte in apdu:
        if not isinstance(byte, int) or isinstance(byte, bool) or not (0 <= byte <= 0xFF):
            raise RefusedApduError(f"refusing non-byte APDU element: {byte!r}")
        cleaned.append(byte)
    cmd = tuple(cleaned)

    if cmd in EXACT_READ_ONLY_APDUS:
        return cmd
    if len(cmd) == 5 and cmd[0] == 0x00 and cmd[1] == 0xB0:
        return cmd
    if len(cmd) == 5 and cmd[0] == 0xFF and cmd[1] == 0xB0 and cmd[2] == 0x00 and 1 <= cmd[4] <= 0x10:
        return cmd

    head = " ".join(f"{b:02X}" for b in cmd[:4])
    raise RefusedApduError(f"refusing APDU outside read-only allow-list: {head} (len={len(cmd)})")


def _safe_transmit(
    transmit_fn: Callable[[list[int]], tuple[list[int], int, int]],
    apdu: Sequence[int],
) -> tuple[bytes, int, int]:
    checked = guard_read_only(apdu)
    data, sw1, sw2 = transmit_fn(list(checked))
    return bytes(data), int(sw1), int(sw2)


def mask_uid(uid_hex: str) -> str:
    clean = uid_hex.strip().lower()
    if len(clean) < 6:
        return "<masked>"
    return f"{clean[:4]}..{clean[-2:]}"


def classify_atr(atr_hex: str) -> str:
    clean = atr_hex.strip().lower()
    if clean == "3b8180018080":
        return "iso14443_4_type_a_likely_ntag424"
    if clean.startswith("3b8f8001804f0ca000000306030003"):
        return "pcsc_storage_card_type2_ultralight"
    if clean.startswith("3b8f8001804f0ca000000306"):
        return "pcsc_storage_card"
    if clean.startswith("3b8"):
        return "iso14443_4_or_pcsc_contactless"
    return "unknown"


def _extract_ndef_payload(raw: bytes) -> bytes | None:
    if len(raw) >= 4:
        nlen = int.from_bytes(raw[:2], "big")
        if 0 < nlen <= len(raw) - 2:
            candidate = raw[2 : 2 + nlen]
            if candidate and (candidate[0] & 0x07) == 0x01:
                return candidate
    if raw and (raw[0] & 0x07) == 0x01:
        return raw
    idx = 0
    while idx < len(raw):
        tag = raw[idx]
        if tag == 0x00:
            idx += 1
            continue
        if tag == 0xFE:
            break
        if idx + 1 >= len(raw):
            break
        length = raw[idx + 1]
        offset = idx + 2
        if length == 0xFF and idx + 3 < len(raw):
            length = int.from_bytes(raw[idx + 2 : idx + 4], "big")
            offset = idx + 4
        if tag == 0x03:
            return raw[offset : offset + length]
        idx = offset + length
    return None


def parse_ndef_uri(raw: bytes) -> dict[str, Any] | None:
    """Parse an NFC Forum URI record from Type-4 NDEF file bytes or Type-2 TLV bytes."""
    ndef = _extract_ndef_payload(raw)
    if not ndef or len(ndef) < 5:
        return None
    header = ndef[0]
    sr = bool(header & 0x10)
    il = bool(header & 0x08)
    tnf = header & 0x07
    if tnf != 0x01:
        return None
    type_len = ndef[1]
    pos = 2
    if sr:
        if pos >= len(ndef):
            return None
        payload_len = ndef[pos]
        pos += 1
    else:
        if pos + 4 > len(ndef):
            return None
        payload_len = int.from_bytes(ndef[pos : pos + 4], "big")
        pos += 4
    id_len = 0
    if il:
        if pos >= len(ndef):
            return None
        id_len = ndef[pos]
        pos += 1
    if pos + type_len + id_len + payload_len > len(ndef):
        return None
    rec_type = ndef[pos : pos + type_len]
    pos += type_len + id_len
    if rec_type != b"U" or payload_len < 1:
        return None
    payload = ndef[pos : pos + payload_len]
    prefix = _URI_PREFIXES.get(payload[0], "")
    body = payload[1:].decode("utf-8", errors="replace")
    url = prefix + body
    parts = urlsplit(url)
    params = parse_qs(parts.query, keep_blank_values=True)
    p_val = params.get("p", [None])[0]
    c_val = params.get("c", [None])[0]
    return {
        "url": url,
        "scheme": parts.scheme,
        "host": parts.netloc,
        "path": parts.path,
        "param_names": sorted(params.keys()),
        "p": p_val,
        "c": c_val,
        "p_len": len(p_val) if isinstance(p_val, str) else 0,
        "c_len": len(c_val) if isinstance(c_val, str) else 0,
    }


def _public_ndef_summary(parsed: dict[str, Any] | None) -> dict[str, Any] | None:
    if parsed is None:
        return None
    return {
        "scheme": parsed["scheme"],
        "host": parsed["host"],
        "path": parsed["path"],
        "param_names": parsed["param_names"],
        "has_p": bool(parsed.get("p")),
        "has_c": bool(parsed.get("c")),
        "p_len": parsed["p_len"],
        "c_len": parsed["c_len"],
    }


def _read_full_isodep_ndef(
    transmit_fn: Callable[[list[int]], tuple[list[int], int, int]],
    nlen: int,
) -> tuple[bytes, list[dict[str, Any]]]:
    total = min(nlen + 2, 512)
    buf = bytearray()
    steps: list[dict[str, Any]] = []
    offset = 0
    while offset < total:
        chunk_len = min(0x3B, total - offset)
        apdu = (0x00, 0xB0, (offset >> 8) & 0xFF, offset & 0xFF, chunk_len)
        data, sw1, sw2 = _safe_transmit(transmit_fn, apdu)
        steps.append(
            {
                "offset": offset,
                "requested": chunk_len,
                "sw": f"{sw1:02x}{sw2:02x}",
                "data_len": len(data),
            }
        )
        if (sw1, sw2) != (0x90, 0x00) or not data:
            break
        buf.extend(data)
        offset += len(data)
    return bytes(buf), steps


def capture_answers(
    transmit_fn: Callable[[list[int]], tuple[list[int], int, int]],
    *,
    atr_bytes: Sequence[int] = (),
    reader_name: str = "fake-acr1252",
    forms: Sequence[CandidateForm] = CANDIDATE_FORMS,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Run every read-only candidate APDU and return (public_report, sensitive_identifiers)."""
    atr_hex = bytes(atr_bytes).hex()
    public_answers: list[dict[str, Any]] = []
    sensitive_answers: list[dict[str, Any]] = []

    raw_uid_hex: str | None = None
    ntag424_hw_hex: str | None = None
    ntag424_sw_hex: str | None = None
    isodep_nlen: int | None = None
    isodep_ndef_raw: bytes | None = None
    isodep_ndef_steps: list[dict[str, Any]] = []
    t2t_ndef_raw: bytes | None = None

    for form in forms:
        apdu_hex = bytes(form.apdu).hex()
        try:
            data, sw1, sw2 = _safe_transmit(transmit_fn, form.apdu)
        except RefusedApduError:
            raise
        except Exception as exc:
            entry = {
                "name": form.name,
                "family": form.family,
                "apdu": apdu_hex,
                "source_basis": form.source_basis,
                "ok": False,
                "sw": None,
                "data_len": 0,
                "data_hex": None,
                "error": f"{type(exc).__name__}: {exc}",
            }
            public_answers.append(entry)
            sensitive_answers.append(dict(entry))
            continue

        sw_hex = f"{sw1:02x}{sw2:02x}"
        ok = (sw1, sw2) in ((0x90, 0x00), (0x91, 0x00), (0x91, 0xAF))
        data_hex = data.hex()

        if form.name == "pcsc_get_uid" and (sw1, sw2) == (0x90, 0x00) and len(data) in (4, 7, 10):
            raw_uid_hex = data_hex
        elif form.name == "isodep_read_ndef_len" and (sw1, sw2) == (0x90, 0x00) and len(data) == 2:
            nlen_val = int.from_bytes(data, "big")
            if 0 < nlen_val <= 510:
                isodep_nlen = nlen_val
        elif form.name == "t2t_pcsc_read_page4_16" and (sw1, sw2) == (0x90, 0x00) and data:
            t2t_ndef_raw = data

        pub_entry: dict[str, Any] = {
            "name": form.name,
            "family": form.family,
            "apdu": apdu_hex,
            "source_basis": form.source_basis,
            "ok": ok,
            "sw": sw_hex,
            "data_len": len(data),
            "data_hex": None if form.contains_bearer_data else data_hex,
            "redacted": form.contains_bearer_data and bool(data),
            "error": None,
        }
        if form.name == "pcsc_get_uid" and raw_uid_hex is not None:
            pub_entry["masked_uid"] = mask_uid(raw_uid_hex)
        if form.name == "acs_get_firmware" and (sw1, sw2) == (0x90, 0x00) and data:
            pub_entry["ascii"] = data.decode("ascii", errors="replace")

        sens_entry = dict(pub_entry)
        sens_entry["data_hex"] = data_hex
        sens_entry["redacted"] = False

        public_answers.append(pub_entry)
        sensitive_answers.append(sens_entry)

        if form.name == "ntag424_get_version" and (sw1, sw2) == (0x91, 0xAF):
            ntag424_hw_hex = data_hex
            for frame_idx, is_bearer in ((2, False), (3, True)):
                try:
                    fdata, fsw1, fsw2 = _safe_transmit(transmit_fn, APDU_NTAG424_MORE_DATA)
                except Exception as exc:
                    err_entry = {
                        "name": f"ntag424_get_version_frame{frame_idx}",
                        "family": "ntag424_info",
                        "apdu": bytes(APDU_NTAG424_MORE_DATA).hex(),
                        "source_basis": "known_from_code",
                        "ok": False,
                        "sw": None,
                        "data_len": 0,
                        "data_hex": None,
                        "redacted": False,
                        "error": f"{type(exc).__name__}: {exc}",
                    }
                    public_answers.append(err_entry)
                    sensitive_answers.append(dict(err_entry))
                    break
                fsw_hex = f"{fsw1:02x}{fsw2:02x}"
                fhex = fdata.hex()
                if frame_idx == 2:
                    ntag424_sw_hex = fhex
                fpub = {
                    "name": f"ntag424_get_version_frame{frame_idx}",
                    "family": "ntag424_info",
                    "apdu": bytes(APDU_NTAG424_MORE_DATA).hex(),
                    "source_basis": "known_from_code",
                    "ok": (fsw1, fsw2) in ((0x91, 0xAF), (0x91, 0x00), (0x90, 0x00)),
                    "sw": fsw_hex,
                    "data_len": len(fdata),
                    "data_hex": None if is_bearer else fhex,
                    "redacted": is_bearer and bool(fdata),
                    "error": None,
                }
                fsens = dict(fpub)
                fsens["data_hex"] = fhex
                fsens["redacted"] = False
                public_answers.append(fpub)
                sensitive_answers.append(fsens)
                if (fsw1, fsw2) != (0x91, 0xAF):
                    break

        if form.name == "isodep_read_ndef_len" and isodep_nlen is not None:
            try:
                isodep_ndef_raw, isodep_ndef_steps = _read_full_isodep_ndef(transmit_fn, isodep_nlen)
            except Exception as exc:
                isodep_ndef_steps.append({"error": f"{type(exc).__name__}: {exc}"})

    parsed_isodep = parse_ndef_uri(isodep_ndef_raw) if isodep_ndef_raw else None
    parsed_t2t = parse_ndef_uri(t2t_ndef_raw) if t2t_ndef_raw else None
    chosen_ndef = parsed_isodep or parsed_t2t

    isodep_worked = any(
        a["family"] == "iso_dep" and a["name"].startswith("isodep_select_ndef") and a["ok"]
        for a in public_answers
    )
    t2t_worked = any(a["family"] == "type2_pcsc" and a["ok"] for a in public_answers)

    public_report: dict[str, Any] = {
        "schema": "boltcard-k1-acr-capture-public-v1",
        "captured_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "reader_name": reader_name,
        "atr_hex": atr_hex,
        "atr_hint": classify_atr(atr_hex),
        "masked_uid": mask_uid(raw_uid_hex) if raw_uid_hex else None,
        "ntag424_hw_version_hex": ntag424_hw_hex,
        "ntag424_sw_version_hex": ntag424_sw_hex,
        "summary": {
            "iso_dep_ndef_selected": isodep_worked,
            "iso_dep_ndef_len": isodep_nlen,
            "iso_dep_ndef_chunks": isodep_ndef_steps,
            "type2_pcsc_read_ok": t2t_worked,
            "ndef_source": "iso_dep" if parsed_isodep else ("type2_pcsc" if parsed_t2t else None),
            "ndef": _public_ndef_summary(chosen_ndef),
        },
        "answers": public_answers,
    }

    sensitive_record: dict[str, Any] = {
        "schema": "boltcard-k1-acr-capture-identifiers-v1",
        "captured_at": public_report["captured_at"],
        "reader_name": reader_name,
        "atr_hex": atr_hex,
        "uid": raw_uid_hex,
        "masked_uid": mask_uid(raw_uid_hex) if raw_uid_hex else None,
        "p": chosen_ndef.get("p") if chosen_ndef else None,
        "c": chosen_ndef.get("c") if chosen_ndef else None,
        "ndef_parsed": chosen_ndef,
        "isodep_ndef_raw_hex": isodep_ndef_raw.hex() if isodep_ndef_raw else None,
        "answers": sensitive_answers,
    }
    return public_report, sensitive_record


def find_contactless_reader(readers: Sequence[Any]) -> Any:
    """Pick the single ACR1252 PICC contactless reader; fail closed if missing or ambiguous."""
    matches = [r for r in readers if all(part in str(r) for part in READER_NAME_PARTS)]
    if not matches:
        raise ReaderNotFoundError(f"no reader matching {READER_NAME_PARTS!r} among {[str(r) for r in readers]}")
    if len(matches) > 1:
        raise ReaderAmbiguousError(f"multiple readers match {READER_NAME_PARTS!r}: {[str(r) for r in matches]}")
    return matches[0]


@contextmanager
def card_library_errors(stage: str) -> Iterator[None]:
    """Turn a failure of the card library into one line, at the calls that open the reader session.

    The library's own classes (card not present, no readers, connection failure) derive from
    `Exception` alone, so they are caught here and leave as the tool's own error, in one line
    that names the cause. Nothing of a card passes through these calls: the answers are read
    afterwards and a failed answer is recorded per answer.
    """
    try:
        yield
    except (AcrCaptureError, OSError):
        raise
    except Exception as exc:
        detail = " ".join(str(exc).split())[:CARD_LIBRARY_ERROR_LIMIT] or "no detail from the card library"
        raise CardLibraryError(f"{stage} failed ({type(exc).__name__}): {detail}") from exc


def capture_from_pyscard() -> tuple[dict[str, Any], dict[str, Any]]:
    """Open the ACR1252 PICC reader via pyscard and run the read-only capture."""
    try:
        from smartcard.System import readers as list_readers
    except ImportError as exc:
        raise AcrCaptureError(f"pyscard (smartcard) is not installed: {exc}") from exc

    with card_library_errors("listing the readers"):
        readers = list(list_readers())
    reader = find_contactless_reader(readers)
    with card_library_errors("connecting to the reader"):
        conn = reader.createConnection()
        conn.connect()
    try:
        with card_library_errors("reading the ATR"):
            atr = list(conn.getATR())
        return capture_answers(conn.transmit, atr_bytes=atr, reader_name=str(reader))
    finally:
        try:
            conn.disconnect()
        except Exception:
            pass


def _is_inside_git_checkout(path: Path) -> bool:
    resolved = path.resolve(strict=False)
    for parent in (resolved, *resolved.parents):
        if (parent / ".git").exists():
            return True
    return False


def write_identifiers_file(
    path: Path,
    payload: Mapping[str, Any],
    *,
    refuse_git_checkout: bool = True,
) -> Path:
    """Atomically write sensitive identifiers to a new 0600 file; refuses overwrite and git trees."""
    target = Path(path)
    if refuse_git_checkout and _is_inside_git_checkout(target):
        raise AcrCaptureError("refusing to write protected identifiers inside a git working tree")
    target.parent.mkdir(parents=True, exist_ok=True)
    data = (json.dumps(dict(payload), indent=2, sort_keys=True) + "\n").encode("utf-8")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    try:
        fd = os.open(str(target), flags, IDENTIFIERS_FILE_MODE)
    except FileExistsError as exc:
        raise AcrCaptureError(f"refusing to overwrite existing identifiers file: {target}") from exc
    try:
        os.fchmod(fd, IDENTIFIERS_FILE_MODE)
        os.write(fd, data)
        os.fsync(fd)
        actual = stat.S_IMODE(os.fstat(fd).st_mode)
        if actual != IDENTIFIERS_FILE_MODE:
            raise AcrCaptureError(f"identifiers file mode mismatch: expected 0600, got {oct(actual)}")
    finally:
        os.close(fd)
    return target


def _parse_place_acquired(show_stdout: str) -> str | None:
    match = _ACQUIRED_RE.search(show_stdout)
    if not match:
        return None
    val = match.group(1).strip()
    return None if val in ("", "None") else val


def _run_labgrid(
    labgrid_bin: str,
    args: Sequence[str],
    *,
    env: Mapping[str, str] | None = None,
    timeout_s: float = 30.0,
) -> subprocess.CompletedProcess[str]:
    run_env = os.environ.copy()
    if env:
        run_env.update(env)
    try:
        return subprocess.run(
            [labgrid_bin, *args],
            capture_output=True,
            text=True,
            timeout=timeout_s,
            check=False,
            env=run_env,
        )
    except OSError as exc:
        raise CoordinatorError(f"failed to invoke {labgrid_bin}: {exc}") from exc
    except subprocess.TimeoutExpired as exc:
        raise CoordinatorError(f"{labgrid_bin} {' '.join(args)} timed out after {timeout_s}s") from exc


@contextmanager
def bench_flock(
    lock_path: Path = DEFAULT_BENCH_LOCK_PATH,
    *,
    holder_label: str = "boltcard-k1-acr-capture",
    lg_username: str = DEFAULT_LG_USERNAME,
) -> Iterator[Path]:
    """Acquire the non-blocking bench flock (handles sticky /tmp under protected_regular=2)."""
    path = Path(lock_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    writable = True
    try:
        fd = os.open(str(path), os.O_RDWR | os.O_CREAT, 0o666)
    except PermissionError:
        fd = os.open(str(path), os.O_RDONLY)
        writable = False
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        raise BenchBusyError(f"bench lock {path} is held by another session") from None
    except Exception:
        os.close(fd)
        raise

    try:
        if writable:
            record = {
                "pid": os.getpid(),
                "user": getpass.getuser(),
                "host": socket.gethostname(),
                "lg_username": lg_username,
                "label": holder_label,
                "acquired_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            }
            os.lseek(fd, 0, os.SEEK_SET)
            os.ftruncate(fd, 0)
            os.write(fd, (json.dumps(record, sort_keys=True) + "\n").encode("utf-8"))
        yield path
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


@contextmanager
def acquire_acr_bench(
    *,
    place: str = DEFAULT_ACR_PLACE,
    lock_path: Path = DEFAULT_BENCH_LOCK_PATH,
    labgrid_bin: str = "labgrid-client",
    lg_username: str | None = None,
    env: Mapping[str, str] | None = None,
) -> Iterator[str]:
    """Acquire bench flock first, then labgrid ACR place; unwind strictly in reverse."""
    user = lg_username or os.environ.get("LG_USERNAME") or os.environ.get("HIL_LG_USERNAME") or DEFAULT_LG_USERNAME
    lg_env = dict(env or {})
    lg_env["LG_USERNAME"] = user

    with bench_flock(lock_path, lg_username=user):
        show_before = _run_labgrid(labgrid_bin, ("-p", place, "show"), env=lg_env)
        if show_before.returncode != 0:
            detail = (show_before.stderr or show_before.stdout).strip()[:200]
            raise CoordinatorError(f"labgrid show '{place}' failed: {detail}")
        existing_owner = _parse_place_acquired(show_before.stdout)
        if existing_owner:
            raise BenchBusyError(f"labgrid place '{place}' is held by {existing_owner}")

        acq = _run_labgrid(labgrid_bin, ("-p", place, "acquire"), env=lg_env)
        if acq.returncode != 0:
            detail = (acq.stderr or acq.stdout).strip()[:200]
            raise BenchBusyError(f"labgrid acquire '{place}' failed: {detail}")

        try:
            show_after = _run_labgrid(labgrid_bin, ("-p", place, "show"), env=lg_env)
            if show_after.returncode != 0:
                raise CoordinatorError(f"labgrid show after acquire failed for '{place}'")
            owner = _parse_place_acquired(show_after.stdout)
            if not owner or user not in owner:
                raise BenchBusyError(f"labgrid place '{place}' is owned by {owner or 'unknown'}, expected {user}")
            yield place
        finally:
            try:
                _run_labgrid(labgrid_bin, ("-p", place, "release"), env=lg_env)
            except CoordinatorError:
                pass


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python3 -m tests.hil.acr_capture",
        description="Read-only ACR1252 raw-answer capture across ISO-DEP and Type-2 candidate forms.",
    )
    parser.add_argument("--out", type=Path, default=None, help="Optional path for the masked public JSON report.")
    parser.add_argument(
        "--identifiers-out",
        type=Path,
        default=None,
        help="Optional path for sensitive raw answers / UID / p / c (new 0600 file outside git tree).",
    )
    parser.add_argument(
        "--acquire-place",
        action="store_true",
        default=False,
        help="Acquire bench flock and labgrid ACR place before opening the reader (always releases).",
    )
    parser.add_argument("--place", default=DEFAULT_ACR_PLACE, help=f"Labgrid place (default: {DEFAULT_ACR_PLACE}).")
    parser.add_argument(
        "--bench-lock",
        type=Path,
        default=DEFAULT_BENCH_LOCK_PATH,
        help=f"Bench flock path (default: {DEFAULT_BENCH_LOCK_PATH}).",
    )
    parser.add_argument("--labgrid-bin", default="labgrid-client", help="Path to labgrid-client binary.")
    parser.add_argument("--lg-username", default=None, help="Labgrid username for acquisition verification.")
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    try:
        if args.acquire_place:
            with acquire_acr_bench(
                place=args.place,
                lock_path=args.bench_lock,
                labgrid_bin=args.labgrid_bin,
                lg_username=args.lg_username,
            ):
                public_report, sensitive_record = capture_from_pyscard()
        else:
            public_report, sensitive_record = capture_from_pyscard()

        if args.identifiers_out is not None:
            written = write_identifiers_file(args.identifiers_out, sensitive_record)
            public_report["identifiers_out"] = str(written)
            public_report["identifiers_mode"] = f"{IDENTIFIERS_FILE_MODE:04o}"

        rendered = json.dumps(public_report, indent=2, sort_keys=True) + "\n"
        if args.out is not None:
            args.out.parent.mkdir(parents=True, exist_ok=True)
            args.out.write_text(rendered, encoding="utf-8")
        else:
            sys.stdout.write(rendered)
        return 0
    except (AcrCaptureError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
