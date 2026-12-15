"""Fake-based tests of the run-directory evidence writer: what is masked, what instruments may add."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from .evidence import LOGCAT_WINDOW_KEEP_LINES, EvidenceRun, redact_obj, redact_report, redact_text

CARD_P = "00112233445566778899aabbccddeeff"
CARD_C = "0011223344556677"


def test_card_tap_parameters_are_masked_while_names_hosts_and_loopback_stay() -> None:
    text = f"GET /login?p={CARD_P}&c={CARD_C} from 127.0.0.1 at 02:11:22:33:44:55"

    assert redact_text(text) == "GET /login?p=<REDACTED_CARD_DATA>&c=<REDACTED_CARD_DATA> from 127.0.0.1 at <REDACTED_MAC>"


@pytest.mark.parametrize(
    "text",
    [
        "p=short",
        f"c={CARD_C}x",
        f"xp={CARD_P}",
        "p=00112233445566778899aabbccddeeg0",
        "amount=00112233445566778899aabbccddeeff",
    ],
)
def test_values_that_are_not_card_tap_parameters_are_left_alone(text: str) -> None:
    assert redact_text(text) == text


def test_verdicts_samples_and_summary_all_mask_card_data(tmp_path: Path) -> None:
    evidence = EvidenceRun(tmp_path / "run", redact_tokens=("SYNTHPHONE01",))

    evidence.record_verdict({"reason": f"page read https://example.com/?p={CARD_P}&c={CARD_C}"})
    evidence.record_sample({"ndef": f"p={CARD_P}", "serial": "SYNTHPHONE01"})
    evidence.write_summary({"notes": {"card_presentation": f"presenting: p={CARD_P}&c={CARD_C}"}})
    evidence.write_worker_log(f"[wrangler:info] POST /login p={CARD_P}\n")

    written = "".join(p.read_text(encoding="utf-8") for p in (evidence.verdicts_path, evidence.samples_path, evidence.summary_path, evidence.worker_log_path))
    assert CARD_P not in written
    assert CARD_C not in written
    assert "SYNTHPHONE01" not in written
    assert "p=<REDACTED_CARD_DATA>" in written
    assert redact_obj({"a": [f"c={CARD_C}"]}) == {"a": ["c=<REDACTED_CARD_DATA>"]}


def test_trace_path_and_redact_tokens_learned_during_the_run(tmp_path: Path) -> None:
    evidence = EvidenceRun(tmp_path / "run")
    trace = evidence.trace_path("nucula-console")
    assert trace == tmp_path / "run" / "nucula-console.txt"
    assert evidence.trace_path("../../evil").name == "evil.txt"
    assert evidence.trace_path("a/b/c.txt") == tmp_path / "run" / "c.txt"
    assert evidence.redact_tokens == ()

    evidence.add_redact_token("SYNTHBOARD01")
    evidence.add_redact_token("SYNTHBOARD01")
    evidence.add_redact_token("  ")
    evidence.record_verdict({"port": "by-id/usb-_unit_SYNTHBOARD01-if00"})

    assert evidence.redact_tokens == ("SYNTHBOARD01",)
    written = evidence.verdicts_path.read_text(encoding="utf-8")
    assert "SYNTHBOARD01" not in written
    assert "<REDACTED_SERIAL>" in written
    assert json.loads(written)["port"].startswith("by-id/usb-_unit_<REDACTED_SERIAL>")


def test_a_report_from_the_page_is_masked_put_on_one_line_and_bounded() -> None:
    key_hex = "a1b2c3d4e5f60718293a4b5c6d7e8f90"  # invented for this test
    text = f"  tap {CARD_P} key {key_hex} at /?p={CARD_P}&c={CARD_C}\n\tfrom 203.0.113.7, phone SYNTHPHONE01  "

    out = redact_report(text, extra_tokens=("SYNTHPHONE01",))

    assert out == "tap <hex redacted> key <hex redacted> at /?p=<REDACTED_CARD_DATA>&c=<REDACTED_CARD_DATA> from <REDACTED_IP>, phone <REDACTED_SERIAL>"
    assert CARD_P not in out and key_hex not in out and "\n" not in out
    # what is not card data stays: the page's own words, a short word of hex letters, a loopback address
    assert redact_report("NDEF URL extraction failed: url (prefixes: lnurlw://) at 127.0.0.1:8890, facade, deadbeef") == (
        "NDEF URL extraction failed: url (prefixes: lnurlw://) at 127.0.0.1:8890, facade, deadbeef"
    )


def test_a_long_report_is_cut_with_a_mark() -> None:
    out = redact_report("x" * 400 + " y", limit=300)

    assert out == "x" * 300 + " ..."
    assert redact_report("x" * 300) == "x" * 300


def test_the_log_window_text_is_masked_bounded_and_says_when_it_is_cut(tmp_path: Path) -> None:
    """Issue #189. The lines of a log window are kept with their timestamps and masked like every other capture; the
    first `LOGCAT_WINDOW_KEEP_LINES` at most, and a last line that says when the rest was not kept. Every value in
    the line is synthetic: a test address, a locally administered MAC, the serial of the fake phone, a made-up
    identifier, a run of hex that counts bytes, and the card parameters used above."""
    evidence = EvidenceRun(tmp_path / "run", redact_tokens=("SYNTHPHONE01",))
    line = (
        "1765610406.200 1000 999 I WifiService: client 02:11:22:33:44:55 connected to 198.51.100.7 "
        "(SYNTHPHONE01) uid=04AABBCCDDEE80 token=000102030405060708090A0B0C0D0E0F "
        f"url=https://example.com/?p={CARD_P}&c={CARD_C} at 127.0.0.1:8895"
    )
    keep = LOGCAT_WINDOW_KEEP_LINES
    filler = [f"17656104{10 + i // 1000}.{i % 1000:03d} 1000 999 I ActivityManager: line {i}" for i in range(keep + 9)]

    assert evidence.write_logcat_window([line, *filler]) == {
        "file": "logcat-window.txt",
        "lines": keep + 10,
        "kept": keep,
        "cut": True,
    }
    text = evidence.logcat_window_path.read_text(encoding="utf-8")
    written = text.splitlines()
    assert len(written) == keep + 1
    assert written[0] == (
        "1765610406.200 1000 999 I WifiService: client <REDACTED_MAC> connected to <REDACTED_IP> "
        "(<REDACTED_SERIAL>) uid=<hex redacted> token=<hex redacted> "
        "url=https://example.com/?p=<REDACTED_CARD_DATA>&c=<REDACTED_CARD_DATA> at 127.0.0.1:8895"
    )
    assert written[1] == filler[0] and written[keep - 1] == filler[keep - 2]
    assert written[-1] == f"... logcat window cut: the first {keep} of {keep + 10} lines kept, the last 10 not"
    assert all(line == filler[i] for i, line in enumerate(written[1:keep])), "nothing reordered, nothing added"
    for raw in ("02:11:22:33:44:55", "198.51.100.7", "SYNTHPHONE01", "04AABBCCDDEE80", "000102030405060708090A0B0C0D0F", CARD_P, CARD_C):
        assert raw not in text, raw

    # a window that fits is kept whole, without the line that says it was cut
    small = EvidenceRun(tmp_path / "small")
    assert small.write_logcat_window([line]) == {"file": "logcat-window.txt", "lines": 1, "kept": 1, "cut": False}
    assert small.logcat_window_path.read_text(encoding="utf-8").count("\n") == 1
    assert "logcat window cut" not in small.logcat_window_path.read_text(encoding="utf-8")

    # nothing read: an empty file, so that the artifact is always there
    empty = EvidenceRun(tmp_path / "empty")
    assert empty.write_logcat_window([]) == {"file": "logcat-window.txt", "lines": 0, "kept": 0, "cut": False}
    assert empty.logcat_window_path.read_text(encoding="utf-8") == ""

    # the file of the lines about NFC is masked the same way
    evidence.write_logcat(["1765610406.300 1000 1001 D NfcService: TAG Result(or ERROR): 10, PROT uid=04AABBCCDDEE80"])
    assert evidence.logcat_path.read_text(encoding="utf-8") == (
        "1765610406.300 1000 1001 D NfcService: TAG Result(or ERROR): 10, PROT uid=<hex redacted>\n"
    )

