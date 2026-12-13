"""Fake-based tests of the read-only card reader: slot by name, identifier, stored message, the allow-list.

Nothing here touches a reader, the bench or the network: a fake ssh runs this module's real
remote program against a fake pyscard stack that records every APDU it is given.
"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from typing import Any

import pytest

from . import fakes
from .bench import DEFAULT_ACR_PLACE, LabgridClient, PlaceBusyError
from .card_source_acr import (
    AcrCardReader,
    AcrReadError,
    AcrUnavailableError,
    CardReadError,
    MAX_MESSAGE_BYTES,
    ReaderAmbiguousError,
    ReaderNotFoundError,
    NoCardError,
    RefusedApduError,
    describe_url,
    guard_read_only,
    mask_identifier,
    parse_ndef_uri,
    remote_acr_script,
)
from .conftest import REPO_ROOT

SELECT_APPLICATION = [0x00, 0xA4, 0x04, 0x00, 0x07, 0xD2, 0x76, 0x00, 0x00, 0x85, 0x01, 0x01, 0x00]
SELECT_CC = [0x00, 0xA4, 0x00, 0x00, 0x02, 0xE1, 0x03, 0x00]
SELECT_NDEF = [0x00, 0xA4, 0x00, 0x00, 0x02, 0xE1, 0x04, 0x00]
GET_VERSION = [0x90, 0x60, 0x00, 0x00, 0x00]
MORE_DATA = [0x90, 0xAF, 0x00, 0x00, 0x00]
CARD_P = "00112233445566778899aabbccddeeff"
CARD_C = "0011223344556677"


def _reader(tmp_path: Path, **card: Any) -> tuple[AcrCardReader, Path]:
    by_id = tmp_path / "by-id"
    fixture = fakes.write_fake_bench(tmp_path, by_id_dir=by_id, card=card or None)
    ssh = fakes.write_fake_ssh_bench(
        tmp_path / "ssh", fixture=fixture, log_path=tmp_path / "ssh-calls.jsonl", scripts=[remote_acr_script()]
    )
    reader = AcrCardReader(host="bench.invalid", ssh_bin=str(ssh), python_bin="python3")
    return reader, tmp_path / "fake_bench_state.json"


def _apdus(state_path: Path) -> list[list[int]]:
    if not state_path.exists():
        return []
    return json.loads(state_path.read_text(encoding="utf-8"))["card_apdus"]


def _read_binary(offset: int, length: int) -> list[int]:
    return [0x00, 0xB0, (offset >> 8) & 0xFF, offset & 0xFF, length]


def test_read_sends_only_the_read_commands_in_the_proven_order(tmp_path: Path) -> None:
    reader, state_path = _reader(tmp_path)

    read = reader.read(message=True)

    assert read.uid_hex == fakes.FAKE_CARD_UID
    assert read.message_hex == fakes.DEFAULT_FAKE_CARD["message_hex"]
    assert _apdus(state_path) == [
        GET_VERSION,
        MORE_DATA,
        MORE_DATA,
        SELECT_APPLICATION,
        SELECT_CC,
        SELECT_NDEF,
        _read_binary(0, 2),
        _read_binary(2, 16),
        _read_binary(18, 16),
        _read_binary(34, 16),
        _read_binary(50, 16),
        _read_binary(66, 14),
    ]


def test_identifier_is_masked_and_the_address_carries_fingerprints_not_values(tmp_path: Path) -> None:
    reader, _ = _reader(tmp_path)

    read = reader.read(message=True)

    assert read.masked_uid == "04aa..80"
    assert mask_identifier("04AABBCCDDEE80") == "04AA..80"
    assert read.message_bytes == 78
    assert parse_ndef_uri(bytes.fromhex(read.message_hex)) == f"https://{fakes.FAKE_BENCH_CARD_BODY}"
    assert fakes.FAKE_CARD_UID not in read.report
    assert CARD_P not in read.report
    assert CARD_C not in read.report
    assert "p(len=32, sha256=" in read.report
    assert "c(len=16, sha256=" in read.report
    assert describe_url("https://h.example/login") == "https://h.example/login"


def test_parser_decodes_what_the_pcscd_bridge_encodes() -> None:
    """Three parties agree on the bytes: the bridge's encoder, the test helper, the parser."""
    spec = importlib.util.spec_from_file_location("pcscd_bridge", REPO_ROOT / "scripts" / "pcscd-bridge.py")
    assert spec is not None and spec.loader is not None
    bridge = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bridge)
    bench_body = fakes.FAKE_BENCH_CARD_BODY
    for url, code, body in (
        (b"https://www.example.com", 0x02, "example.com"),
        (b"https://example.com", 0x04, "example.com"),
        (b"http://example.com/a?b=c", 0x03, "example.com/a?b=c"),
        (f"https://{bench_body}".encode("ascii"), 0x04, bench_body),
    ):
        record = bridge._build_ndef_url_record(url)[2:]
        assert fakes.uri_record_hex(body, code=code) == record.hex()
        assert parse_ndef_uri(record) == url.decode("ascii")
    assert parse_ndef_uri(b"") is None
    assert parse_ndef_uri(b"\xd1\x01") is None


def test_card_that_is_not_type_4_is_reported_not_worked_around(tmp_path: Path) -> None:
    reader, state_path = _reader(tmp_path, t4t=False)

    with pytest.raises(CardReadError, match=r"did not select its NDEF application \(SW 6A82\)"):
        reader.read(message=True)

    assert _apdus(state_path) == [GET_VERSION, MORE_DATA, MORE_DATA, SELECT_APPLICATION]


@pytest.mark.parametrize(
    "apdu",
    [
        [0xFF, 0xCA, 0x00, 0x00, 0x00],
        [0xFF, 0xB0, 0x04, 0x01],
        [0xFF, 0x00, 0x00, 0x00, 0x02, 0xD4, 0x42, 0x30, 0x00],
        SELECT_APPLICATION + [0x00],
        [0x00, 0xA4, 0x04, 0x00, 0x07, 0xD2, 0x76, 0x00, 0x00, 0x85, 0x01, 0x01, 0x22],
        [0x00, 0xA4, 0x00, 0x00, 0x02, 0xE1, 0x03, 0x01],
        [0x00, 0x82, 0x00, 0x00, 0x06, 1, 2, 3, 4, 5, 6, 0x00],
        [0x00, 0x82, 0x30, 0x00, 0x06, 1, 2, 3, 4, 5, 6, 0x00],
        [0x00, 0xD6, 0x00, 0x00, 0x04, 1, 2, 3, 4, 0x00],
        [0x00, 0xA4, 0x04, 0x00, 0x07, 0xD2, 0x76, 0x00, 0x00, 0x85, 0x01, 0x01],
        _read_binary(0, 17),
        [0x90, 0xAF, 0x00, 0x00, 0x01],
        [0x90, 0x60, 0x00, 0x00, 0x01],
        [],
    ],
)
def test_allow_list_refuses_every_other_apdu_including_the_two_rejected_by_hand(apdu: list[int]) -> None:
    with pytest.raises(RefusedApduError):
        guard_read_only(apdu)


def test_allow_list_accepts_exactly_the_read_commands() -> None:
    for apdu in (SELECT_APPLICATION, SELECT_CC, SELECT_NDEF, GET_VERSION, MORE_DATA, _read_binary(2, 1), _read_binary(66, 16)):
        assert guard_read_only(apdu) is None


def test_no_card_on_the_field_is_reported_and_nothing_is_sent(tmp_path: Path) -> None:
    reader, state_path = _reader(tmp_path, present=False)

    with pytest.raises(NoCardError, match="no card on the ACR1252"):
        reader.read()

    assert _apdus(state_path) == []


def test_missing_pyscard_on_the_bench_host_is_reported(tmp_path: Path) -> None:
    reader, state_path = _reader(tmp_path, pyscard=False)

    with pytest.raises(AcrUnavailableError, match="pyscard is not installed"):
        reader.read()

    assert _apdus(state_path) == []


def test_two_contactless_readers_are_ambiguous_not_guessed(tmp_path: Path) -> None:
    reader, state_path = _reader(
        tmp_path,
        readers=["ACS ACR1252 1S CL Reader PICC 00", "ACS ACR1252 1S CL Reader PICC 01"],
    )

    with pytest.raises(ReaderAmbiguousError, match="two contactless readers match"):
        reader.read()

    assert _apdus(state_path) == []


def test_reader_place_held_by_another_lane_stops_the_read_before_ssh(tmp_path: Path) -> None:
    reader, state_path = _reader(tmp_path)
    labgrid = fakes.write_fake_labgrid(
        tmp_path / "labgrid",
        state_path=tmp_path / "lg-state.json",
        log_path=tmp_path / "lg-calls.jsonl",
        show_map={DEFAULT_ACR_PLACE: f"Place '{DEFAULT_ACR_PLACE}':\n  acquired: None\n"},
        holders={DEFAULT_ACR_PLACE: ["bolty-lane", "bench-x"]},
    )
    reader.labgrid_client = LabgridClient(binary=str(labgrid), env={"LG_USERNAME": "boltcard-hil"})

    with pytest.raises(PlaceBusyError) as exc_info:
        reader.read()

    assert exc_info.value.holder == "bolty-lane@bench-x"
    assert not (tmp_path / "ssh-calls.jsonl").exists()
    assert _apdus(state_path) == []


def test_identifiers_file_is_optional_protected_and_outside_the_checkout(tmp_path: Path) -> None:
    reader, _ = _reader(tmp_path)
    assert reader.read().uid_hex == fakes.FAKE_CARD_UID

    outside = tmp_path / "outside-the-checkout" / "card-identifiers.txt"
    reader.identifiers_file = outside
    reader.read()
    assert outside.stat().st_mode & 0o777 == 0o600
    lines = outside.read_text(encoding="utf-8").splitlines()
    assert len(lines) == 1 and lines[0].endswith(f"{fakes.FAKE_CARD_UID}  04aa..80")

    inside = REPO_ROOT / "tests" / "hil" / "synthetic-identifiers.txt"
    reader.identifiers_file = inside
    with pytest.raises(AcrReadError, match="outside the checkout"):
        reader.read()
    assert not inside.exists()


@pytest.mark.parametrize(
    ("card", "message"),
    [
        ({"nlen": False, "message_hex": "0000"}, "is empty"),
        ({"message_hex": "ab" * (MAX_MESSAGE_BYTES + 1)}, "longer than"),
    ],
)
def test_stored_message_that_is_empty_or_too_long_is_an_error(tmp_path: Path, card: dict[str, Any], message: str) -> None:
    reader, _ = _reader(tmp_path, **card)

    with pytest.raises(AcrReadError, match=message):
        reader.read(message=True)


def test_fake_ssh_refuses_a_remote_program_that_differs_by_one_byte(tmp_path: Path) -> None:
    reader, _ = _reader(tmp_path)
    honest = fakes.write_fake_ssh_bench(
        tmp_path / "ssh-other",
        fixture=tmp_path / "hil_fake_bench.py",
        log_path=tmp_path / "ssh-calls.jsonl",
        scripts=[remote_acr_script().replace("READ BINARY", "READ MEMORY")],
    )
    reader.ssh_bin = str(honest)

    with pytest.raises(AcrReadError, match=r"ssh exit 98"):
        reader.read()
