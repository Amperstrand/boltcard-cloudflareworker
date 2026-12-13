"""Fake-based tests of the run-directory evidence writer: what is masked, what instruments may add."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from .evidence import EvidenceRun, redact_obj, redact_text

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
