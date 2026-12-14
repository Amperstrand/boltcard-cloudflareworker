"""Fake-based tests of the read-only card reader: slot by name, identifier, stored message, the allow-list.

Nothing here touches a reader, the bench or the network: a fake ssh runs this module's real
remote program against a fake pyscard stack that records every APDU it is given.
"""

from __future__ import annotations

import importlib.util
import json
import re
from pathlib import Path
from typing import Any

import pytest

from . import fakes
from .bench import DEFAULT_ACR_PLACE, LabgridClient, PlaceBusyError
from .card_source_acr import (
    ACCEPTED_TAP_SCHEMES,
    ACCEPTED_TAP_SCHEMES_TEXT,
    URI_PREFIXES,
    AcrCardReader,
    AcrReadError,
    AcrUnavailableError,
    CardAddressRefusedError,
    CardReadError,
    MAX_MESSAGE_BYTES,
    ReaderAmbiguousError,
    ReaderNotFoundError,
    NoCardError,
    PAGE_REFUSAL_MARKER,
    RefusedApduError,
    TAP_ADDRESS_FIX,
    check_tap_address,
    describe_url,
    guard_read_only,
    mask_identifier,
    page_tap_addresses,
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
# Synthetic, invented for these tests: no real card carries this address or these values.
PLAIN_HTTP_BODY = "plain.example/login?p=" + CARD_P + "&c=" + CARD_C
HTTPS_BODY = "secure.example/login?p=" + CARD_P + "&c=" + CARD_C
PLAIN_HTTP = PLAIN_HTTP_BODY.encode("ascii")
HTTPS = HTTPS_BODY.encode("ascii")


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


def _record(tnf: int, type_name: bytes, payload: bytes, *, last: bool = True, ident: bytes = b"") -> bytes:
    """One NDEF record by hand: short by its size, or long; the last of a message unless told otherwise."""
    header = (tnf & 0x07) | (0x40 if last else 0) | (0x08 if ident else 0)
    if len(payload) <= 255:
        return bytes([header | 0x10, len(type_name), len(payload)] + ([len(ident)] if ident else [])) + type_name + ident + payload
    return bytes([header, len(type_name)]) + len(payload).to_bytes(4, "big") + bytes([len(ident)] if ident else []) + type_name + ident + payload


def _text(language: str, text: str) -> bytes:
    """A text record as NFC Forum writes it: a status byte whose low six bits are the language length, the language, the text."""
    assert 1 <= len(language) <= 63
    return _record(1, b"T", bytes([len(language)]) + language.encode("ascii") + text.encode("utf-8"))


def _uri(body: bytes, code: int = 0x04, *, last: bool = True) -> bytes:
    """A URI record in either form the page's decoder meets: short or long, as its size makes it."""
    return _record(1, b"U", bytes([code]) + body, last=last)


def _absolute(url: bytes, *, last: bool = True, ident: bytes = b"") -> bytes:
    """An absolute-URL record: the whole address in its payload."""
    return _record(3, b"absolute-url", url, last=last, ident=ident)


def _message(*records: bytes) -> bytes:
    """Records as one message: every record but the last loses the message-end flag a single record carries."""
    return b"".join(record if index == len(records) - 1 else bytes([record[0] & ~0x40]) + record[1:] for index, record in enumerate(records))


HTTPS_ADDRESS = "https://" + HTTPS_BODY
PLAIN_HTTP_ADDRESS = "http://" + PLAIN_HTTP_BODY


@pytest.mark.parametrize(
    ("body", "code", "address"),
    [
        (HTTPS, 0x04, HTTPS_ADDRESS),
        (HTTPS, 0x02, "https://www." + HTTPS_BODY),
        (b"HTTPS://" + HTTPS, 0x00, "HTTPS://" + HTTPS_BODY),
        (b"lnurlw://withdraw.example/ln", 0x00, "lnurlw://withdraw.example/ln"),
        (b"lnurlp://pay.example/ln", 0x00, "lnurlp://pay.example/ln"),
        (b"https://", 0x00, "https://"),  # the page takes the scheme alone; what follows is the page's own error
        # forms the pcscd bridge never writes: a long record, a record identifier, a leading byte-order mark
        (b"a" * 300 + b".example/x", 0x04, "https://" + "a" * 300 + ".example/x"),
        (b"\xef\xbb\xbf" + HTTPS, 0x04, HTTPS_ADDRESS),
    ],
)
def test_tap_address_the_login_page_accepts_is_returned(body: bytes, code: int, address: str) -> None:
    assert check_tap_address(_uri(body, code)) == address
    assert check_tap_address(_record(1, b"U", bytes([code]) + body, ident=b"record-1")) == address


@pytest.mark.parametrize(
    ("body", "code", "cause"),
    [
        (PLAIN_HTTP, 0x03, "a plain-http address"),
        (PLAIN_HTTP_ADDRESS.encode("ascii"), 0x00, "a plain-http address"),
        (b"www." + PLAIN_HTTP, 0x01, "a plain-http address"),
        (b"HTTP://" + PLAIN_HTTP.upper(), 0x00, "a plain-http address"),
        (b"urn:nfc:ext:bench", 0x23, "an address the login page does not accept"),
        (b"bench.invalid/file", 0x0D, "an address the login page does not accept"),
        (b"https:/secure.example", 0x00, "an address the login page does not accept"),
        (b"secure.example", 0x00, "an address the login page does not accept"),
    ],
)
def test_tap_address_the_login_page_refuses_stops_with_cause_and_fix(body: bytes, code: int, cause: str) -> None:
    with pytest.raises(CardAddressRefusedError) as exc_info:
        check_tap_address(_uri(body, code))

    exc = exc_info.value
    assert isinstance(exc, AcrReadError)
    assert exc.reason == "card_address_refused"
    sentence = str(exc)
    assert f"the card's stored message carries {cause} (" in sentence
    assert "which the login page refuses: it accepts https://, lnurlw:// and lnurlp:// only" in sentence
    assert f"reports '{PAGE_REFUSAL_MARKER}' and sends no tap" in sentence
    assert sentence.endswith(TAP_ADDRESS_FIX)
    # nothing of the card beyond its scheme: no tap value
    for value in (CARD_P, CARD_C):
        assert value not in sentence and value not in exc.address


def test_a_refused_address_is_described_by_fingerprints_never_quoted() -> None:
    with pytest.raises(CardAddressRefusedError) as exc_info:
        check_tap_address(_uri(PLAIN_HTTP, 0x03))

    described = exc_info.value.address
    assert described == "http://plain.example/login" + describe_url(f"?p={CARD_P}&c={CARD_C}")
    assert "p(len=32, sha256=" in described and "c(len=16, sha256=" in described
    assert f"({described})" in str(exc_info.value)


@pytest.mark.parametrize(
    ("message", "records"),
    [
        (b"", "none that could be read"),
        (b"\xd1\x01", "none that could be read"),  # cut short
        (bytes([0xD1, 0x01, 0x00, 0x55]), "U (empty)"),  # a URI record without a payload
        (_record(2, b"text/plain", b"just text"), "text/plain"),
        (bytes([0xD0, 0x00, 0x00]), "no type (empty)"),  # the empty record
        (_record(1, b"\xff\xfe", b"x"), "unnamed"),  # a type name that is not a name
        (_record(1, b"Sp", b"https://smartposter.example"), "Sp"),  # a Smart Poster is no URI record
    ],
)
def test_a_message_without_an_address_the_page_could_read_is_refused(message: bytes, records: str) -> None:
    with pytest.raises(CardAddressRefusedError) as exc_info:
        check_tap_address(message)

    sentence = str(exc_info.value)
    assert "the card's stored message carries no address the login page could read" in sentence
    assert f"(records: {records}); " in sentence
    assert sentence.endswith(TAP_ADDRESS_FIX)
    assert exc_info.value.address == ""


def test_a_text_record_without_an_address_is_refused_without_quoting_the_text() -> None:
    with pytest.raises(CardAddressRefusedError) as exc_info:
        check_tap_address(_message(_text("en", "a name and a note, no address")))

    sentence = str(exc_info.value)
    assert "the card's stored message carries a text record without an address the login page accepts" in sentence
    assert "a name and a note" not in sentence  # the card's own text is not repeated
    assert exc_info.value.address == ""


@pytest.mark.parametrize(
    ("message", "address"),
    [
        (_message(_uri(PLAIN_HTTP, 0x03, last=False), _uri(HTTPS)), HTTPS_ADDRESS),
        (_message(_text("en", "no address in this text"), _uri(HTTPS)), HTTPS_ADDRESS),
        (_message(_text("en", PLAIN_HTTP_ADDRESS), _uri(HTTPS)), HTTPS_ADDRESS),
        (_message(_record(2, b"text/plain", b"ignored", last=False), _uri(HTTPS)), HTTPS_ADDRESS),
        (_message(_uri(HTTPS, last=False), _uri(PLAIN_HTTP, 0x03)), HTTPS_ADDRESS),  # the first accepted one
        (_text("en", HTTPS_ADDRESS), HTTPS_ADDRESS),
        (_message(_absolute(PLAIN_HTTP_ADDRESS.encode("ascii"), last=False), _absolute(HTTPS_ADDRESS.encode("ascii"))), HTTPS_ADDRESS),
        (_absolute(PLAIN_HTTP_ADDRESS.encode("ascii"), ident=HTTPS_ADDRESS.encode("ascii")), HTTPS_ADDRESS),
        (_text("en-gb", "https://" + "x" * 300 + ".example"), "https://" + "x" * 300 + ".example"),  # a long text record
    ],
)
def test_the_address_is_sought_through_every_record_as_the_page_does(message: bytes, address: str) -> None:
    assert check_tap_address(message) == address
    assert address in page_tap_addresses(message)


def test_a_message_whose_later_records_are_refused_names_the_first_address() -> None:
    message = _message(_uri(PLAIN_HTTP, 0x03, last=False), _text("en", PLAIN_HTTP_ADDRESS))

    with pytest.raises(CardAddressRefusedError) as exc_info:
        check_tap_address(message)

    assert "carries a plain-http address (http://plain.example/login?p(len=32, sha256=" in str(exc_info.value)


def test_the_page_decodes_with_this_table_and_accepts_these_schemes() -> None:
    """Both constants are the page's own, read from its source: a change there fails here."""
    page = (REPO_ROOT / "static" / "js" / "nfc.js").read_text(encoding="utf-8")
    table = re.search(r"var uriPrefixes = \[(.*?)\];", page)
    assert table is not None
    assert URI_PREFIXES == tuple(re.findall(r"'([^']*)'", table.group(1)))
    schemes = re.search(r"var acceptedPrefixes = prefixes \|\| \[(.*?)\];", page)
    assert schemes is not None
    assert sorted(ACCEPTED_TAP_SCHEMES) == sorted(re.findall(r"'([^']*)'", schemes.group(1)))
    # the login page hands its own list in, and the sentence the verdict looks for is the page's
    login = (REPO_ROOT / "static" / "js" / "login.js").read_text(encoding="utf-8")
    assert "prefixes: ['lnurlw://', 'lnurlp://', 'https://']," in login
    assert f"'{PAGE_REFUSAL_MARKER}: ' + summary" in page
    assert "'nfc.js:extractNdefUrl'" in page
