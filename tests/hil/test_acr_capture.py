"""Fake-driven tests for tests/hil/acr_capture.py (no hardware, no network)."""

from __future__ import annotations

import fcntl
import json
import os
import stat
import struct
import subprocess
import sys
import types
from pathlib import Path
from typing import Any

import pytest

from . import fakes
from .acr_capture import (
    APDU_GET_UID,
    APDU_NTAG424_GET_VERSION,
    APDU_NTAG424_MORE_DATA,
    APDU_SELECT_CC_0C,
    APDU_SELECT_NDEF_0C,
    APDU_SELECT_NDEF_APP,
    CANDIDATE_FORMS,
    DEFAULT_ACR_PLACE,
    AcrCaptureError,
    BenchBusyError,
    CandidateForm,
    CoordinatorError,
    ReaderAmbiguousError,
    ReaderNotFoundError,
    RefusedApduError,
    acquire_acr_bench,
    capture_answers,
    find_contactless_reader,
    guard_read_only,
    main,
    write_identifiers_file,
)
from .card_keys import build_synthetic_tap, classify_tap
from .conftest import REPO_ROOT

SYNTHETIC_UID = "04b10000000001"
SYNTHETIC_ATR_NTAG424 = bytes.fromhex("3b8180018080")
SYNTHETIC_ATR_TYPE2 = bytes.fromhex("3b8f8001804f0ca0000003060300030000000068")


def _build_type4_ndef_uri(url: str) -> bytes:
    prefix_code = 0x00
    body = url.encode("ascii")
    for pfx, code in ((b"https://", 0x04), (b"http://", 0x03)):
        if body.startswith(pfx):
            prefix_code = code
            body = body[len(pfx) :]
            break
    payload = bytes([prefix_code]) + body
    record = bytes([0xD1, 0x01, len(payload), 0x55]) + payload
    return struct.pack(">H", len(record)) + record


def _make_isodep_ntag424_responder(uid_hex: str, ndef_file: bytes) -> Any:
    uid_bytes = bytes.fromhex(uid_hex)
    state = {"selected_file": None, "ver_step": 0}

    def transmit(apdu: list[int]) -> tuple[list[int], int, int]:
        cmd = tuple(apdu)
        if cmd == APDU_GET_UID:
            return list(uid_bytes), 0x90, 0x00
        if cmd == (0xFF, 0xCA, 0x01, 0x00, 0x00):
            return [0x75, 0x77, 0x81, 0x02, 0x80], 0x90, 0x00
        if cmd == (0xFF, 0x00, 0x48, 0x00, 0x00):
            return list(b"ACR1252U_V115"), 0x90, 0x00
        if cmd == (0xFF, 0x00, 0x50, 0x00, 0x00):
            return [0x8F], 0x90, 0x00
        if cmd == APDU_NTAG424_GET_VERSION:
            state["ver_step"] = 1
            return [0x04, 0x04, 0x02, 0x01, 0x00, 0x11, 0x03], 0x91, 0xAF
        if cmd == APDU_NTAG424_MORE_DATA:
            if state["ver_step"] == 1:
                state["ver_step"] = 2
                return [0x04, 0x04, 0x02, 0x01, 0x02, 0x11, 0x03], 0x91, 0xAF
            if state["ver_step"] == 2:
                state["ver_step"] = 0
                return list(uid_bytes + bytes.fromhex("a1b2c3d4e50126")), 0x91, 0x00
            return [], 0x91, 0xCA
        if cmd == APDU_SELECT_NDEF_APP:
            state["selected_file"] = "app"
            return [], 0x90, 0x00
        if cmd == APDU_SELECT_CC_0C:
            state["selected_file"] = "cc"
            return [], 0x90, 0x00
        if cmd == APDU_SELECT_NDEF_0C:
            state["selected_file"] = "ndef"
            return [], 0x90, 0x00
        if len(cmd) == 5 and cmd[0] == 0x00 and cmd[1] == 0xB0:
            offset = (cmd[2] << 8) | cmd[3]
            le = cmd[4]
            if state["selected_file"] == "cc":
                cc = bytes.fromhex("001720010000ff0406e10401000000")
                return list(cc[offset : offset + le]), 0x90, 0x00
            if state["selected_file"] == "ndef":
                return list(ndef_file[offset : offset + le]), 0x90, 0x00
            return [], 0x69, 0x86
        if cmd[0] == 0xFF and cmd[1] == 0xB0:
            return [], 0x6A, 0x81
        if cmd[:4] == (0xFF, 0x00, 0x00, 0x00):
            return [], 0x63, 0x00
        return [], 0x6D, 0x00

    return transmit


def _labgrid_show_acr() -> str:
    return (
        f"Place '{DEFAULT_ACR_PLACE}':\n"
        "  acquired: None\n"
        "  Matching resource 'USBDevice' (fake-small/ref-acr1252-small/USBDevice/USBDevice):\n"
        "    {'avail': True, 'cls': 'USBDevice', 'params': {'match': 'ID_MODEL_ID=223b'}}\n"
    )


def test_guard_read_only_allows_candidates_and_refuses_mutating_or_auth_apdus() -> None:
    for form in CANDIDATE_FORMS:
        assert guard_read_only(form.apdu) == form.apdu

    assert guard_read_only([0x00, 0xB0, 0x00, 0x3B, 0x20]) == (0x00, 0xB0, 0x00, 0x3B, 0x20)
    assert guard_read_only([0xFF, 0xB0, 0x00, 0x0C, 0x04]) == (0xFF, 0xB0, 0x00, 0x0C, 0x04)

    forbidden = [
        [],
        [0x90, 0x71, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00],
        [0x90, 0x77, 0x00, 0x00, 0x01, 0x00, 0x00],
        [0x90, 0xAA, 0x00, 0x00, 0x01, 0x00, 0x00],
        [0x90, 0xAE, 0x00, 0x00, 0x01, 0x00, 0x00],
        [0x90, 0xAD, 0x00, 0x00, 0x01, 0x00, 0x00],
        [0x90, 0xC4, 0x00, 0x00, 0x01, 0x00, 0x00],
        [0x90, 0x5F, 0x00, 0x00, 0x01, 0x02, 0x00],
        [0x90, 0x5C, 0x00, 0x00, 0x01, 0x00, 0x00],
        [0x90, 0x8D, 0x00, 0x00, 0x08, 0x02, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0xAA],
        [0x00, 0xD6, 0x00, 0x00, 0x04, 0x01, 0x02, 0x03, 0x04],
        [0xFF, 0xD6, 0x00, 0x04, 0x04, 0x01, 0x02, 0x03, 0x04],
        [0xFF, 0xC2, 0x00, 0x00, 0x02, 0x81, 0x00],
        [0xFF, 0xC2, 0x00, 0x00, 0x02, 0x82, 0x00],
        [0xFF, 0xC2, 0x00, 0x01, 0x04, 0x95, 0x02, 0x30, 0x03],
        [0xFF, 0x00, 0x51, 0x7F, 0x00],
        [0xE0, 0x00, 0x00, 0x23, 0x00],
        [0xFF, 0x00, 0x00, 0x00, 0x08, 0xD4, 0x42, 0xA2, 0x04, 0x01, 0x02, 0x03, 0x04],
        [0xFF, 0xB0, 0x00, 0x04, 0x20],
        [0x00, 0xB0, 0x00, 0x00, 0x100],
    ]
    for bad in forbidden:
        with pytest.raises(RefusedApduError):
            guard_read_only(bad)


def test_capture_isodep_ntag424_masks_public_report_and_verifies_offline(tmp_path: Path) -> None:
    p_hex, c_hex = build_synthetic_tap(SYNTHETIC_UID, 17, version=1)
    ndef_file = _build_type4_ndef_uri(f"http://127.0.0.1:8890/?p={p_hex}&c={c_hex}")
    transmit = _make_isodep_ntag424_responder(SYNTHETIC_UID, ndef_file)

    public_report, sensitive = capture_answers(
        transmit,
        atr_bytes=SYNTHETIC_ATR_NTAG424,
        reader_name="ACS ACR1252 Dual Reader [ACR1252 Dual Reader PICC] 00 00",
    )

    assert public_report["atr_hint"] == "iso14443_4_type_a_likely_ntag424"
    assert public_report["masked_uid"] == "04b1..01"
    assert public_report["ntag424_hw_version_hex"] == "04040201001103"
    assert public_report["ntag424_sw_version_hex"] == "04040201021103"
    assert public_report["summary"]["iso_dep_ndef_selected"] is True
    assert public_report["summary"]["type2_pcsc_read_ok"] is False
    assert public_report["summary"]["ndef_source"] == "iso_dep"
    assert public_report["summary"]["ndef"] == {
        "scheme": "http",
        "host": "127.0.0.1:8890",
        "path": "/",
        "param_names": ["c", "p"],
        "has_p": True,
        "has_c": True,
        "p_len": 32,
        "c_len": 16,
    }

    by_name = {a["name"]: a for a in public_report["answers"]}
    assert by_name["ntag424_get_version_frame3"]["redacted"] is True
    assert by_name["ntag424_get_version_frame3"]["data_hex"] is None
    assert by_name["t2t_pcsc_read_page4_16"]["sw"] == "6a81"
    assert by_name["acs_direct_d442_read_p3"]["sw"] == "6300"

    public_blob = json.dumps(public_report).lower()
    assert SYNTHETIC_UID not in public_blob
    assert p_hex.lower() not in public_blob
    assert c_hex.lower() not in public_blob

    ident_path = tmp_path / "acr-identifiers.json"
    write_identifiers_file(ident_path, sensitive)
    assert stat.S_IMODE(ident_path.stat().st_mode) == 0o600

    loaded = json.loads(ident_path.read_text(encoding="utf-8"))
    assert loaded["uid"] == SYNTHETIC_UID
    assert loaded["p"] == p_hex
    assert loaded["c"] == c_hex

    verdict = classify_tap(loaded["p"], loaded["c"])
    assert verdict.matched is True
    assert verdict.verdict == "default_burn"
    assert verdict.counter == 17
    assert verdict.masked_uid == "04b1..01"


def test_capture_type2_tag_profile_records_page_reads_and_isodep_rejections() -> None:
    uid_bytes = bytes.fromhex(SYNTHETIC_UID)
    short_uri = bytes([0xD1, 0x01, 0x0A, 0x55, 0x03]) + b"127.0.0.1"
    t2t_pages4_7 = bytes([0x03, len(short_uri)]) + short_uri + bytes([0xFE])

    def transmit(apdu: list[int]) -> tuple[list[int], int, int]:
        cmd = tuple(apdu)
        if cmd == APDU_GET_UID:
            return list(uid_bytes), 0x90, 0x00
        if cmd == (0xFF, 0xB0, 0x00, 0x03, 0x04):
            return [0xE1, 0x10, 0x12, 0x00], 0x90, 0x00
        if cmd == (0xFF, 0xB0, 0x00, 0x04, 0x10):
            return list(t2t_pages4_7.ljust(16, b"\x00")), 0x90, 0x00
        if cmd == (0xFF, 0xB0, 0x00, 0x04, 0x04):
            return list(t2t_pages4_7[:4]), 0x90, 0x00
        return [], 0x6A, 0x81

    public_report, sensitive = capture_answers(
        transmit,
        atr_bytes=SYNTHETIC_ATR_TYPE2,
        reader_name="ACS ACR1252 Dual Reader [ACR1252 Dual Reader PICC] 00 00",
    )
    assert public_report["atr_hint"] == "pcsc_storage_card_type2_ultralight"
    assert public_report["summary"]["iso_dep_ndef_selected"] is False
    assert public_report["summary"]["type2_pcsc_read_ok"] is True
    assert public_report["summary"]["ndef_source"] == "type2_pcsc"
    assert sensitive["ndef_parsed"]["url"] == "http://127.0.0.1"


def test_reader_selection_fails_closed() -> None:
    with pytest.raises(ReaderNotFoundError):
        find_contactless_reader([])
    with pytest.raises(ReaderNotFoundError):
        find_contactless_reader(["ACS ACR1252 Dual Reader [ACR1252 Dual Reader SAM] 00 01"])
    with pytest.raises(ReaderAmbiguousError):
        find_contactless_reader(
            [
                "ACS ACR1252 Dual Reader [ACR1252 Dual Reader PICC] 00 00",
                "ACS ACR1252 Dual Reader [ACR1252 Dual Reader PICC] 01 00",
            ]
        )
    chosen = find_contactless_reader(
        [
            "ACS ACR1252 Dual Reader [ACR1252 Dual Reader SAM] 00 01",
            "ACS ACR1252 Dual Reader [ACR1252 Dual Reader PICC] 00 00",
        ]
    )
    assert "PICC" in str(chosen)


def test_bench_coordination_acquires_lock_first_and_releases_place_on_error(tmp_path: Path) -> None:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    lg_state = tmp_path / "lg-state.json"
    lg_log = tmp_path / "lg-calls.jsonl"
    lg_bin = fakes.write_fake_labgrid(
        bin_dir / "labgrid-client",
        state_path=lg_state,
        log_path=lg_log,
        show_map={DEFAULT_ACR_PLACE: _labgrid_show_acr()},
    )
    lock_path = tmp_path / "bench.lock"

    with pytest.raises(RuntimeError, match="boom"):
        with acquire_acr_bench(
            place=DEFAULT_ACR_PLACE,
            lock_path=lock_path,
            labgrid_bin=str(lg_bin),
            lg_username="k1-test",
        ) as held:
            assert held == DEFAULT_ACR_PLACE
            state_during = json.loads(lg_state.read_text(encoding="utf-8"))
            assert DEFAULT_ACR_PLACE in state_during["holders"]
            raise RuntimeError("boom")

    state_after = json.loads(lg_state.read_text(encoding="utf-8"))
    assert state_after["holders"] == {}
    calls = [entry["args"] for entry in fakes.read_jsonl(lg_log)]
    assert ["-p", DEFAULT_ACR_PLACE, "acquire"] in calls
    assert ["-p", DEFAULT_ACR_PLACE, "release"] in calls

    lg_log.unlink()
    held_fd = os.open(str(lock_path), os.O_RDWR | os.O_CREAT, 0o666)
    try:
        fcntl.flock(held_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        with pytest.raises(BenchBusyError, match="bench lock"):
            with acquire_acr_bench(
                place=DEFAULT_ACR_PLACE,
                lock_path=lock_path,
                labgrid_bin=str(lg_bin),
                lg_username="k1-test",
            ):
                pytest.fail("must not enter body when flock is busy")
        assert fakes.read_jsonl(lg_log) == []
    finally:
        fcntl.flock(held_fd, fcntl.LOCK_UN)
        os.close(held_fd)

    lg_state.write_text(json.dumps({"holders": {DEFAULT_ACR_PLACE: ["other-lane", "bench-host"]}}), encoding="utf-8")
    with pytest.raises(BenchBusyError, match="held by"):
        with acquire_acr_bench(
            place=DEFAULT_ACR_PLACE,
            lock_path=lock_path,
            labgrid_bin=str(lg_bin),
            lg_username="k1-test",
        ):
            pytest.fail("must not enter body when labgrid place is busy")


def test_identifiers_out_enforces_0600_refuses_overwrite_and_git_tree(tmp_path: Path) -> None:
    out = tmp_path / "ids.json"
    old_umask = os.umask(0o000)
    try:
        write_identifiers_file(out, {"uid": SYNTHETIC_UID})
    finally:
        os.umask(old_umask)
    assert stat.S_IMODE(out.stat().st_mode) == 0o600

    with pytest.raises(AcrCaptureError, match="overwrite"):
        write_identifiers_file(out, {"uid": SYNTHETIC_UID})

    in_repo = REPO_ROOT / "tests" / "hil" / ".should-never-be-created-acr-ids.json"
    with pytest.raises(AcrCaptureError, match="git"):
        write_identifiers_file(in_repo, {"uid": SYNTHETIC_UID})
    assert not in_repo.exists()


def test_standalone_stdin_execution_with_fake_smartcard_and_guarded_env(tmp_path: Path) -> None:
    p_hex, c_hex = build_synthetic_tap(SYNTHETIC_UID, 9, version=1)
    ndef_file = _build_type4_ndef_uri(f"http://127.0.0.1:8890/?p={p_hex}&c={c_hex}")

    pkg_dir = tmp_path / "pylibs" / "smartcard"
    pkg_dir.mkdir(parents=True)
    (pkg_dir / "__init__.py").write_text("", encoding="utf-8")
    (pkg_dir / "System.py").write_text(
        f"""
from __future__ import annotations

UID = bytes.fromhex({SYNTHETIC_UID!r})
ATR = list(bytes.fromhex("3b8180018080"))
NDEF = bytes.fromhex({ndef_file.hex()!r})


class _Conn:
    def __init__(self) -> None:
        self.sel = None

    def connect(self) -> None:
        return None

    def disconnect(self) -> None:
        return None

    def getATR(self) -> list[int]:
        return list(ATR)

    def transmit(self, apdu: list[int]) -> tuple[list[int], int, int]:
        cmd = tuple(apdu)
        if cmd == (0xFF, 0xCA, 0x00, 0x00, 0x00):
            return list(UID), 0x90, 0x00
        if cmd == (0x00, 0xA4, 0x04, 0x00, 0x07, 0xD2, 0x76, 0x00, 0x00, 0x85, 0x01, 0x01, 0x00):
            self.sel = "app"
            return [], 0x90, 0x00
        if cmd == (0x00, 0xA4, 0x00, 0x0C, 0x02, 0xE1, 0x04):
            self.sel = "ndef"
            return [], 0x90, 0x00
        if len(cmd) == 5 and cmd[0] == 0x00 and cmd[1] == 0xB0 and self.sel == "ndef":
            off = (cmd[2] << 8) | cmd[3]
            return list(NDEF[off : off + cmd[4]]), 0x90, 0x00
        return [], 0x6A, 0x81


class _Reader:
    def __str__(self) -> str:
        return "ACS ACR1252 Dual Reader [ACR1252 Dual Reader PICC] 00 00"

    def createConnection(self) -> _Conn:
        return _Conn()


def readers() -> list[_Reader]:
    return [_Reader()]
""",
        encoding="utf-8",
    )

    fake_bin = tmp_path / "fake-bin"
    fake_bin.mkdir()
    guard_dir = tmp_path / "guard-bin"
    guard_log = tmp_path / "guard.jsonl"
    fakes.write_guard_dir(guard_dir, guard_log)

    lg_state = tmp_path / "lg-state.json"
    lg_log = tmp_path / "lg-log.jsonl"
    lg_bin = fakes.write_fake_labgrid(
        fake_bin / "labgrid-client",
        state_path=lg_state,
        log_path=lg_log,
        show_map={DEFAULT_ACR_PLACE: _labgrid_show_acr()},
    )

    ident_path = tmp_path / "out-identifiers.json"
    lock_path = tmp_path / "bench.lock"
    script_text = (REPO_ROOT / "tests" / "hil" / "acr_capture.py").read_text(encoding="utf-8")
    env = fakes.guarded_env(
        [fake_bin, guard_dir],
        PYTHONPATH=str(tmp_path / "pylibs"),
    )

    proc = subprocess.run(
        [
            sys.executable,
            "-",
            "--acquire-place",
            "--place",
            DEFAULT_ACR_PLACE,
            "--bench-lock",
            str(lock_path),
            "--labgrid-bin",
            str(lg_bin),
            "--lg-username",
            "k1-standalone",
            "--identifiers-out",
            str(ident_path),
        ],
        input=script_text,
        cwd=str(tmp_path),
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )

    assert proc.returncode == 0, f"stderr={proc.stderr}"
    assert fakes.read_jsonl(guard_log) == []
    assert json.loads(lg_state.read_text(encoding="utf-8"))["holders"] == {}

    public_report = json.loads(proc.stdout)
    assert public_report["masked_uid"] == "04b1..01"
    assert public_report["summary"]["ndef_source"] == "iso_dep"
    assert SYNTHETIC_UID not in proc.stdout.lower()
    assert p_hex.lower() not in proc.stdout.lower()
    assert c_hex.lower() not in proc.stdout.lower()

    assert stat.S_IMODE(ident_path.stat().st_mode) == 0o600
    saved = json.loads(ident_path.read_text(encoding="utf-8"))
    assert saved["uid"] == SYNTHETIC_UID
    assert saved["p"] == p_hex
    assert saved["c"] == c_hex


_PICC_READER_NAME = "ACS ACR1252 Dual Reader [ACR1252 Dual Reader PICC] 00 00"


class _SmartcardException(Exception):
    """Base class of the fake card library, as pyscard's is: derived from Exception alone."""


class _NoCardException(_SmartcardException):
    """No card is on the reader when the connection is opened."""


class _ListReadersException(_SmartcardException):
    """The readers cannot be listed."""


class _CardConnectionException(_SmartcardException):
    """An open connection fails."""


def _install_fake_smartcard(
    monkeypatch: pytest.MonkeyPatch, *, fail_at: str, error: type[Exception], text: str
) -> list[str]:
    """Put a fake pyscard in sys.modules whose reader session fails at `fail_at`; returns what was called."""
    calls: list[str] = []

    class Connection:
        def connect(self) -> None:
            calls.append("connect")
            if fail_at == "connect":
                raise error(text)

        def getATR(self) -> list[int]:
            calls.append("getATR")
            if fail_at == "getATR":
                raise error(text)
            return list(SYNTHETIC_ATR_NTAG424)

        def disconnect(self) -> None:
            calls.append("disconnect")

        def transmit(self, apdu: list[int]) -> tuple[list[int], int, int]:
            calls.append("transmit")
            return [], 0x6A, 0x81

    class Reader:
        def __str__(self) -> str:
            return _PICC_READER_NAME

        def createConnection(self) -> Connection:
            return Connection()

    def readers() -> list[Reader]:
        calls.append("readers")
        if fail_at == "readers":
            raise error(text)
        return [Reader()]

    system = types.ModuleType("smartcard.System")
    system.readers = readers
    package = types.ModuleType("smartcard")
    package.__path__ = []
    monkeypatch.setitem(sys.modules, "smartcard", package)
    monkeypatch.setitem(sys.modules, "smartcard.System", system)
    return calls


@pytest.mark.parametrize(
    ("fail_at", "library_error", "cause"),
    [
        ("connect", _NoCardException, "No smart card inserted. (0x8010000C)"),
        ("readers", _ListReadersException, "Cannot find a smart card reader. (0x8010002E)"),
        ("getATR", _CardConnectionException, "Card was removed. (0x80100069)"),
    ],
)
def test_a_card_library_failure_ends_in_one_clean_error_line(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
    fail_at: str,
    library_error: type[Exception],
    cause: str,
) -> None:
    identifiers = tmp_path / "identifiers.json"
    calls = _install_fake_smartcard(
        monkeypatch, fail_at=fail_at, error=library_error, text=f"Unable to connect:\n    {cause}\n"
    )

    rc = main(["--identifiers-out", str(identifiers)])

    captured = capsys.readouterr()
    assert rc == 1
    assert captured.out == ""
    assert not identifiers.exists()
    assert "transmit" not in calls
    assert captured.err.startswith("error:")
    assert captured.err.endswith("\n") and captured.err.count("\n") == 1
    assert "Traceback" not in captured.err
    assert f"({library_error.__name__})" in captured.err
    assert cause in captured.err
    if fail_at == "getATR":
        assert "disconnect" in calls


def test_standalone_handoff_with_no_card_ends_in_one_clean_error_line(tmp_path: Path) -> None:
    pkg_dir = tmp_path / "pylibs" / "smartcard"
    pkg_dir.mkdir(parents=True)
    (pkg_dir / "__init__.py").write_text("", encoding="utf-8")
    (pkg_dir / "System.py").write_text(
        """
from __future__ import annotations


class SmartcardException(Exception):
    pass


class NoCardException(SmartcardException):
    pass


class CardConnectionException(SmartcardException):
    pass


class Connection:
    def connect(self) -> None:
        raise NoCardException("Unable to connect: No smart card inserted. (0x8010000C)")

    def disconnect(self) -> None:
        pass

    def getATR(self) -> list[int]:
        raise CardConnectionException("Card not connected")

    def transmit(self, apdu: list[int]) -> tuple[list[int], int, int]:
        raise CardConnectionException("Card not connected")


class Reader:
    def __str__(self) -> str:
        return "ACS ACR1252 Dual Reader [ACR1252 Dual Reader PICC] 00 00"

    def createConnection(self) -> Connection:
        return Connection()


def readers() -> list[Reader]:
    return [Reader()]
""",
        encoding="utf-8",
    )
    guard_dir = tmp_path / "guard-bin"
    fakes.write_guard_dir(guard_dir, tmp_path / "guard.jsonl")
    script_text = (REPO_ROOT / "tests" / "hil" / "acr_capture.py").read_text(encoding="utf-8")

    proc = subprocess.run(
        [sys.executable, "-"],
        input=script_text,
        cwd=str(tmp_path),
        env=fakes.guarded_env([guard_dir], PYTHONPATH=str(tmp_path / "pylibs")),
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )

    assert proc.returncode == 1
    assert proc.stdout == ""
    assert proc.stderr == (
        "error: connecting to the reader failed (NoCardException): "
        "Unable to connect: No smart card inserted. (0x8010000C)\n"
    )


def test_capture_answers_blocks_forbidden_form_before_transmit() -> None:
    sent: list[list[int]] = []

    def transmit(apdu: list[int]) -> tuple[list[int], int, int]:
        sent.append(list(apdu))
        return [], 0x90, 0x00

    bad_form = CandidateForm(
        name="bad_auth",
        family="ntag424_info",
        apdu=(0x90, 0x71, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00),
        note="forbidden auth attempt",
        contains_bearer_data=False,
        source_basis="known_from_code",
    )
    with pytest.raises(RefusedApduError):
        capture_answers(transmit, forms=(bad_form,))
    assert sent == []


def test_network_guard_blocks_unfaked_labgrid_in_acr_capture(tmp_path: Path) -> None:
    guard_dir = tmp_path / "guard-only"
    guard_log = tmp_path / "guard.jsonl"
    fakes.write_guard_dir(guard_dir, guard_log)
    env = fakes.guarded_env([guard_dir])

    with pytest.raises(CoordinatorError, match="network guard"):
        with acquire_acr_bench(
            place=DEFAULT_ACR_PLACE,
            lock_path=tmp_path / "bench.lock",
            labgrid_bin="labgrid-client",
            lg_username="k1-guard-check",
            env=env,
        ):
            pytest.fail("guarded labgrid-client must not succeed")

    blocked = fakes.read_jsonl(guard_log)
    assert len(blocked) == 1
    assert blocked[0]["binary"] == "labgrid-client"

