"""Hardware-in-the-loop phone-as-reader Web NFC hold, tap-to-origin, and tag-leak verdicts.

Skipped unless pytest is run with ``--hil``. One bench session serves all three verdicts;
the evidence of the run (verdicts.jsonl, samples.jsonl, logcat-nfc.txt, logcat-window.txt,
worker-requests.log, screenshots, summary.json) is written to the run directory printed on
failure.
"""

from __future__ import annotations

import pytest

from .bench import BenchLease
from .card_source import CardSource
from .conftest import resolved_hil_options
from .evidence import EvidenceRun
from .phone import Phone
from .site import LocalWorkerSite
from .verdicts import HarnessConfig, HarnessRunResult, parse_tap_coordinates, run_phone_reader_hold_session

pytestmark = pytest.mark.hil


@pytest.fixture(scope="module")
def phone_reader_run(
    request: pytest.FixtureRequest,
    hil_bench_lease: BenchLease,
    hil_phone: Phone,
    hil_site: LocalWorkerSite,
    hil_card_source: CardSource,
    hil_evidence_run: EvidenceRun,
) -> HarnessRunResult:
    """Run one phone-as-reader observation and record all three verdicts as JSONL."""
    local_adb = bool(request.config.getoption("--local-adb"))
    sample_interval = float(request.config.getoption("--sample-interval"))
    config = HarnessConfig(
        hold_seconds=float(request.config.getoption("--hold-seconds")),
        sample_interval_s=sample_interval,
        start_timeout_s=float(request.config.getoption("--start-timeout")),
        tap_timeout_s=float(request.config.getoption("--tap-timeout")),
        tap_poll_interval_s=min(1.0, max(0.05, sample_interval)),
        cdp_port=int(request.config.getoption("--cdp-port")),
        manual_nfc_tap_xy=parse_tap_coordinates(str(request.config.getoption("--manual-nfc-tap") or "")),
        settle_after_open_s=0.0 if local_adb else 2.0,
        permission_wait_s=0.0 if local_adb else 1.5,
    )
    return run_phone_reader_hold_session(
        phone=hil_phone,
        site=hil_site,
        card_source=hil_card_source,
        evidence=hil_evidence_run,
        config=config,
        places=hil_bench_lease.places,
        options=resolved_hil_options(request.config),
    )


def test_reader_is_held(phone_reader_run: HarnessRunResult) -> None:
    """Verdict (a): Web NFC reader stays held across the sampled hold window."""
    verdict = phone_reader_run.verdict_reader_hold
    assert verdict.status == "pass", f"{verdict.reason} (evidence: {phone_reader_run.run_dir})"


def test_tap_reaches_origin(phone_reader_run: HarnessRunResult) -> None:
    """Verdict (b): card tap is read by the page and sent to the local Worker origin."""
    verdict = phone_reader_run.verdict_tap_to_origin
    assert verdict.status == "pass", f"{verdict.reason} (evidence: {phone_reader_run.run_dir})"


def test_no_tag_dispatch_leak(phone_reader_run: HarnessRunResult) -> None:
    """Verdict (c): Android logged no tag dispatch to any app during the tap."""
    verdict = phone_reader_run.verdict_tag_leak
    assert verdict.status == "pass", f"{verdict.reason} (evidence: {phone_reader_run.run_dir})"
