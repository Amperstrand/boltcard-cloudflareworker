"""Three-verdict evaluation and session runner for the phone-as-reader NFC hold test.

Verdicts and their statuses:

- ``reader_hold``  pass / fail   - the page's NFC reader stayed held for the whole window.
- ``tap_to_origin`` pass / fail / inconclusive - the page read the tag and the local Worker
  logged the card request. ``inconclusive`` means no tap was observed anywhere. It is ``fail``
  when the cause is known: the card was not presented (its stored address is one the login page
  refuses), or the page itself reported that it refused the tag's address.
- ``tag_leak``     pass / fail / inconclusive - Android logged no tag dispatch to any app.
  Any dispatch line is a leak from the page's point of view: to another app, or to Chrome
  as an intent (which only happens when the page's reader is not holding the tag). The
  verdict passes only on a log that was read and holds lines about NFC, in a window that is
  known to start at this tap (bounded by the mark, or cleared and read whole); a log that
  could not be read, or that says nothing about NFC, witnessed nothing and leaves it
  ``inconclusive``, never ``pass`` (issue #189). A window that was read and says nothing
  about NFC has the phone's NFC logging flags read and named in the reason.
"""

from __future__ import annotations

import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .bench import RESERVED_HOST_PORTS
from .card_source import CardSource
from .card_source_acr import PAGE_REFUSAL_MARKER, CardAddressRefusedError
from .evidence import EvidenceRun, redact_log_line, redact_report, redact_text
from .phone import (
    CHROME_PACKAGE,
    CdpError,
    LogcatClear,
    LogcatMark,
    NfcLoggingFlags,
    NfcLogcatReport,
    PageState,
    Phone,
    PhoneError,
    parse_nfc_logcat,
)
from .site import LocalWorkerSite, SiteError, WorkerRequest, extract_log_delta, find_card_requests, find_client_messages

START_BUTTON_PATTERN = r"Start NFC"
PERMISSION_ALLOW_PATTERN = r"^(Allow\b.*|While using (?:the )?(?:app|site).*)$"
UNREAD_LOGCAT_REPORT = NfcLogcatReport(raw_lines=(), dispatch_events=(), reader_mode_lines=(), read_error="Android's log was not read")
"""The report of a log window that was never read: it witnessed nothing."""
REFUSED_ADDRESS_REPORT_LIMIT = 1000
"""How much of the cause of a refused card address reaches a verdict. The cause, the address given by the
fingerprints of its query values, and the fix are 386 to 438 characters for the template's address, longer
than a report's usual bound of 300, which would cut the fix off. An address with a path of about 700
characters still fits whole; beyond that the sentence is cut with a mark, like every report."""


@dataclass(frozen=True)
class HoldSample:
    """One look at the phone: which app is in front, what the page says, and what the NFC service says.

    `nfc_reader_mode` is the second witness: `True`/`False` when `dumpsys nfc` prints
    `mEnableReader: true|false`, `None` when it prints nothing of the kind. A page that says it
    holds the reader while the NFC service says reader mode is off is not held.
    """

    elapsed_s: float
    foreground_app: str
    page: PageState | None
    error: str = ""
    nfc_reader_mode: bool | None = None

    def is_held(self, browser_package: str = CHROME_PACKAGE) -> bool:
        return (
            not self.error
            and self.foreground_app == browser_package
            and self.page is not None
            and self.page.is_reader_held()
            and self.nfc_reader_mode is not False
        )

    def to_dict(self, browser_package: str = CHROME_PACKAGE) -> dict[str, Any]:
        return {
            "elapsed_s": round(self.elapsed_s, 3),
            "foreground_app": self.foreground_app,
            "held": self.is_held(browser_package),
            "error": self.error,
            "page": self.page.to_dict() if self.page is not None else None,
            "nfc_reader_mode": self.nfc_reader_mode,
        }


@dataclass(frozen=True)
class VerdictRecord:
    verdict: str
    status: str
    reason: str
    evidence: dict[str, Any]
    ts: str

    @property
    def passed(self) -> bool:
        return self.status == "pass"

    def to_dict(self) -> dict[str, Any]:
        return {
            "ts": self.ts,
            "verdict": self.verdict,
            "passed": self.passed,
            "status": self.status,
            "reason": self.reason,
            "evidence": self.evidence,
        }


@dataclass(frozen=True)
class HarnessConfig:
    hold_seconds: float = 60.0
    sample_interval_s: float = 5.0
    start_timeout_s: float = 10.0
    start_poll_interval_s: float = 0.5
    tap_timeout_s: float = 45.0
    tap_poll_interval_s: float = 1.0
    cdp_port: int = 9222
    page_path: str = "/login"
    start_button_pattern: str = START_BUTTON_PATTERN
    permission_allow_pattern: str = PERMISSION_ALLOW_PATTERN
    manual_nfc_tap_xy: tuple[int, int] | None = None
    permission_wait_s: float = 1.5
    settle_after_open_s: float = 2.0
    screenshot_settle_s: float = 0.3
    browser_package: str = CHROME_PACKAGE

    def validate(self) -> None:
        """Reject settings that would make the session hang or collide with another service."""
        positive = {
            "hold_seconds": self.hold_seconds,
            "sample_interval_s": self.sample_interval_s,
            "start_timeout_s": self.start_timeout_s,
            "start_poll_interval_s": self.start_poll_interval_s,
            "tap_timeout_s": self.tap_timeout_s,
            "tap_poll_interval_s": self.tap_poll_interval_s,
        }
        for name, value in positive.items():
            if not isinstance(value, (int, float)) or isinstance(value, bool) or value <= 0:
                raise ValueError(f"{name} must be a positive number of seconds, got {value!r}")
        if self.permission_wait_s < 0 or self.settle_after_open_s < 0:
            raise ValueError("permission_wait_s and settle_after_open_s must not be negative")
        if (
            isinstance(self.screenshot_settle_s, bool)
            or not isinstance(self.screenshot_settle_s, (int, float))
            or not 0 <= self.screenshot_settle_s <= 5.0
        ):
            raise ValueError(f"screenshot_settle_s must be 0 to 5 seconds, got {self.screenshot_settle_s!r}")
        if (
            isinstance(self.cdp_port, bool)
            or not isinstance(self.cdp_port, int)
            or self.cdp_port < 1
            or self.cdp_port > 65535
            or self.cdp_port in RESERVED_HOST_PORTS
        ):
            raise ValueError(f"cdp_port must be a free, unreserved TCP port, got {self.cdp_port!r}")
        if not self.page_path.startswith("/"):
            raise ValueError(f"page_path must start with '/', got {self.page_path!r}")
        if self.manual_nfc_tap_xy is not None:
            x, y = self.manual_nfc_tap_xy
            if not all(isinstance(v, int) and not isinstance(v, bool) and v >= 0 for v in (x, y)):
                raise ValueError(f"manual_nfc_tap_xy must be non-negative integer (x, y), got {self.manual_nfc_tap_xy!r}")


@dataclass(frozen=True)
class HarnessRunResult:
    run_dir: Path
    samples: tuple[HoldSample, ...]
    verdict_reader_hold: VerdictRecord
    verdict_tap_to_origin: VerdictRecord
    verdict_tag_leak: VerdictRecord
    screenshots: tuple[Path, ...]
    logcat_path: Path
    worker_log_path: Path
    summary_path: Path


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_tap_coordinates(raw: str) -> tuple[int, int] | None:
    """Parse an ``X,Y`` screen coordinate option; empty input means "not given"."""
    text = (raw or "").strip()
    if not text:
        return None
    parts = text.split(",")
    if len(parts) != 2:
        raise ValueError(f"expected X,Y coordinates, got {raw!r}")
    try:
        x, y = int(parts[0].strip()), int(parts[1].strip())
    except ValueError as exc:
        raise ValueError(f"expected integer X,Y coordinates, got {raw!r}") from exc
    if x < 0 or y < 0:
        raise ValueError(f"tap coordinates must be non-negative, got {raw!r}")
    return (x, y)


def evaluate_reader_hold(
    samples: Sequence[HoldSample],
    *,
    browser_package: str = CHROME_PACKAGE,
    target_duration_s: float = 0.0,
) -> VerdictRecord:
    total = len(samples)
    held_count = sum(1 for sample in samples if sample.is_held(browser_package))
    first_failure: dict[str, Any] | None = None
    for sample in samples:
        if not sample.is_held(browser_package):
            first_failure = sample.to_dict(browser_package)
            break

    passed = total >= 1 and held_count == total
    if passed:
        reason = f"reader stayed held across all {total} sample(s) over {target_duration_s:.1f}s"
    elif total == 0:
        reason = "no reader-hold samples were recorded"
    else:
        reason = f"reader hold dropped ({held_count}/{total} samples held)"

    return VerdictRecord(
        verdict="reader_hold",
        status="pass" if passed else "fail",
        reason=reason,
        evidence={
            "samples_total": total,
            "samples_held": held_count,
            "target_duration_s": target_duration_s,
            "first_failure": first_failure,
        },
        ts=_utc_now(),
    )


def evaluate_tap_to_origin(
    page_after_tap: PageState | None,
    new_card_requests: Sequence[WorkerRequest],
    *,
    expected_origin: str,
    client_messages: Sequence[str] = (),
    not_presented: str = "",
    worker_log_read_error: str = "",
) -> VerdictRecord:
    """``client_messages`` are what the page reported to the Worker during the tap window, masked; ``not_presented``
    is why the card source did not present the card; ``worker_log_read_error`` is why the local Worker's request log
    could not be read before or during the tap window. No request is then counted as new: without the log as it stood
    before the tap, an older request cannot be told from the tap's."""
    page_saw_tag = bool(page_after_tap is not None and page_after_tap.saw_tag_read())
    worker_saw_card = len(new_card_requests) >= 1
    page_refused_tag = any(PAGE_REFUSAL_MARKER in message for message in client_messages)
    quoted = False

    if not_presented:
        status = "fail"
        reason = f"the card was not presented, so no tap could arrive: {not_presented}"
    elif worker_log_read_error:
        status = "inconclusive"
        reason = (
            f"the local Worker's ({expected_origin}) request log was not read {worker_log_read_error}, "
            "so a card request of the tap cannot be told from the ones older than the tap"
        )
    elif page_saw_tag and worker_saw_card:
        first_req = new_card_requests[0]
        status = "pass"
        reason = (
            f"page read tag and sent card request {first_req.method} {redact_text(first_req.path)} "
            f"(HTTP {first_req.status}) to {expected_origin}"
        )
    elif page_saw_tag:
        status = "fail"
        reason = f"page reported a tag read, but the local Worker ({expected_origin}) logged no card request"
    elif worker_saw_card:
        status = "fail"
        reason = (
            f"local Worker ({expected_origin}) logged a card request, but the page state shows no tag read "
            "(the request did not come from the page's reader)"
        )
    elif page_refused_tag:
        status = "fail"
        quoted = True
        reason = (
            "the page read the tag and refused its address, so no tap reached the local Worker "
            f'({expected_origin}); it reported: "{client_messages[-1]}"'
        )
    else:
        status = "inconclusive"
        reason = f"neither the page nor the local Worker ({expected_origin}) observed a card tap"
    if status != "pass" and client_messages and not quoted:
        reason += f'; the page reported: "{client_messages[-1]}"'

    return VerdictRecord(
        verdict="tap_to_origin",
        status=status,
        reason=reason,
        evidence={
            "expected_origin": expected_origin,
            "page_saw_tag": page_saw_tag,
            "worker_saw_card": worker_saw_card,
            "page_refused_tag": page_refused_tag,
            "worker_log_read_ok": not worker_log_read_error,
            "worker_log_read_error": worker_log_read_error,
            "page_client_messages": list(client_messages),
            "not_presented": not_presented,
            "ndef_raw": page_after_tap.ndef_raw if page_after_tap else "",
            "visible_views": list(page_after_tap.visible_views) if page_after_tap else [],
            "worker_card_requests": [req.to_dict() for req in new_card_requests],
        },
        ts=_utc_now(),
    )


@dataclass(frozen=True)
class LogWindow:
    """How the window of Android's log of one run was taken, and what the phone answered on the way.

    A window is bounded by the mark (`-T <mark>`), or, when the mark read gave no timestamp, it is the whole
    buffer: after a clear that is the window of the run as well; without one it is the whole log, whose lines
    may be older than the tap. `mark_read` and `clear_output` are the phone's own answers, masked, one line
    each: a run's record says why its window is what it is (issue #189).
    """

    mark: LogcatMark
    mark_read: str
    clear: LogcatClear
    clear_output: str
    cleared_at: str

    @property
    def bounded_by_mark(self) -> bool:
        return self.mark.timestamp > 0.0

    @property
    def sound(self) -> bool:
        """Whether the window is known to start at this run: bounded by the mark, or cleared and read whole."""
        return self.bounded_by_mark or self.clear.cleared

    @property
    def bound(self) -> str:
        return "mark" if self.bounded_by_mark else "whole buffer"

    def where(self) -> str:
        """Where the window's lines are, for a verdict to say."""
        if self.bounded_by_mark:
            return "after the mark"
        return "since the log was cleared" if self.clear.cleared else "in the whole log buffer"

    def unbounded_cause(self) -> str:
        """Why the window cannot be bounded to the tap, in the phone's own words."""
        silent = "the phone said nothing"
        return (
            f"the log was not cleared: {self.clear_output or silent}; "
            f"the mark read gave no timestamp: {self.mark_read or silent}"
        )


LEAK_WITNESS_KEYS = (
    "logcat_read_ok",
    "logcat_read_error",
    "logcat_window_lines",
    "logcat_nfc_lines",
    "logcat_mark",
    "no_dispatch_witness",
    "logcat_read_bound",
    "logcat_cleared",
    "logcat_cleared_at",
    "logcat_clear_output",
    "logcat_mark_read_ok",
    "logcat_mark_read",
)
"""What the leak verdict's evidence says about the log window it rested on. `summary.json` repeats exactly these
under `notes.tag_leak_witness`."""


def _unwitnessed_cause(logcat: NfcLogcatReport, window: LogWindow | None) -> str:
    """Why Android's log cannot stand witness that no tag was dispatched to any app."""
    if not logcat.read_ok:
        return f"it could not be read ({logcat.read_error})"
    where = window.where() if window is not None else "after the mark"
    if logcat.window_lines == 0:
        return f"nothing was logged {where}"
    return f"its {logcat.window_lines} line(s) {where} are not about NFC"


def evaluate_tag_leak(
    logcat: NfcLogcatReport,
    page_after_tap: PageState | None,
    new_card_requests: Sequence[WorkerRequest],
    *,
    foreground_after_tap: str,
    browser_package: str = CHROME_PACKAGE,
    not_presented: str = "",
    client_messages: Sequence[str] = (),
    window: LogWindow | None = None,
    nfc_logging_flags: NfcLoggingFlags | None = None,
) -> VerdictRecord:
    """`window` is how the log window was taken, and `nfc_logging_flags` what the phone answered about its NFC
    logging when the window was silent; without either the log is judged as it was read."""
    external = logcat.external_dispatches(browser_package)
    to_browser = [ev for ev in logcat.dispatch_events if ev.target_package == browser_package]
    unresolved = [ev for ev in logcat.dispatch_events if not ev.target_package]
    tap_observed = bool(
        (page_after_tap is not None and page_after_tap.saw_tag_read()) or new_card_requests
    )
    left_browser = bool(foreground_after_tap) and foreground_after_tap != browser_package
    # A window that is neither bounded by the mark nor preceded by a clear is the whole log: a line in it may be older than the tap
    unbounded = "" if window is None or window.sound else f"the window cannot be bounded to the tap ({window.unbounded_cause()})"

    if external:
        targets = sorted({ev.target_package or "unknown" for ev in external})
        status = "fail"
        reason = f"tag leaked to another app ({', '.join(targets)}) through Android tag dispatch"
        if unbounded:
            reason += f"; {unbounded}, so this line may be older than the tap"
    elif to_browser or unresolved:
        status = "fail"
        reason = (
            "Android dispatched the tag as an intent instead of the page's reader holding it "
            f"({len(to_browser) + len(unresolved)} dispatch event(s) targeting {browser_package} or an "
            "unresolved component)"
        )
        if unbounded:
            reason += f"; {unbounded}, so this line may be older than the tap"
    elif left_browser:
        status = "fail"
        reason = f"foreground left {browser_package} for {foreground_after_tap} during the tap window"
    elif not_presented:
        # nothing was presented, so there is no tap whose dispatch could be judged: a page state that says
        # otherwise is not the harness's tap
        status = "inconclusive"
        reason = f"not judged, no tag was presented: {not_presented}"
    elif tap_observed and logcat.is_witness() and (window is None or window.sound):
        status = "pass"
        reason = "page read the tag and Android logged no tag dispatch to any app"
    elif tap_observed:
        # A dispatch the log never wrote down cannot be ruled out: an empty or unread log is no witness, and
        # neither is a log whose lines about NFC may be older than the tap
        status = "inconclusive"
        reason = "a tap was observed, but Android's log cannot witness that no tag was dispatched to any app: "
        if logcat.is_witness():
            # reached only with a window that is not sound: the pass above took every sound one
            reason += f"{unbounded}: what it holds about NFC {window.where() if window is not None else ''} may be older than the tap"
        else:
            reason += _unwitnessed_cause(logcat, window)
            if unbounded:
                reason += f"; and {unbounded}"
            if nfc_logging_flags is not None:
                # What decides whether the NFC service logs anything, read under the lease: the cause is then in the
                # evidence of the run, and the status stays what the log made it (issue #189)
                reason += f"; the phone's NFC logging flags as read under the lease: {nfc_logging_flags.summary()}"
    else:
        status = "inconclusive"
        reason = "no tap was observed by the page, the Worker, or Android; the leak check has nothing to judge"
        if client_messages:
            reason += f'; the page reported: "{client_messages[-1]}"'

    return VerdictRecord(
        verdict="tag_leak",
        status=status,
        reason=reason,
        evidence={
            "dispatch_events": [ev.to_dict() for ev in logcat.dispatch_events],
            "external_targets": sorted({ev.target_package or "unknown" for ev in external}),
            "tap_observed": tap_observed,
            "foreground_after_tap": foreground_after_tap,
            "left_browser": left_browser,
            "not_presented": not_presented,
            "page_client_messages": list(client_messages),
            "logcat_read_ok": logcat.read_ok,
            "logcat_read_error": logcat.read_error,
            "logcat_window_lines": logcat.window_lines,
            "logcat_nfc_lines": len(logcat.raw_lines),
            # the witness that produced "no dispatch": the Android log, and only on a pass
            "no_dispatch_witness": "android logcat" if status == "pass" else "",
            # how the window was taken (issue #189); None, or empty, when it is not known
            "logcat_mark": window.mark.timestamp if window is not None else None,
            "logcat_read_bound": window.bound if window is not None else None,
            "logcat_cleared": window.clear.cleared if window is not None else None,
            "logcat_cleared_at": window.cleared_at if window is not None else "",
            "logcat_clear_output": window.clear_output if window is not None else "",
            "logcat_mark_read_ok": window.mark.returncode == 0 if window is not None else None,
            "logcat_mark_read": window.mark_read if window is not None else "",
            # the phone's NFC logging flags, read when the window held no line about NFC; None when they were not read
            "nfc_logging_flags": nfc_logging_flags.to_dict() if nfc_logging_flags is not None else None,
        },
        ts=_utc_now(),
    )


def _capture_sample(
    phone: Phone,
    *,
    cdp_port: int,
    url_prefix: str,
    elapsed_s: float,
) -> HoldSample:
    fg = ""
    page: PageState | None = None
    reader_mode: bool | None = None
    err = ""
    try:
        fg = phone.foreground_app()
    except PhoneError as exc:
        err = str(exc)
    try:
        page = phone.read_page_state(cdp_port, url_prefix=url_prefix)
    except (PhoneError, CdpError) as exc:
        err = err or str(exc)
    try:
        reader_mode = phone.nfc_reader_mode()
    except PhoneError as exc:
        err = err or str(exc)
    return HoldSample(elapsed_s=elapsed_s, foreground_app=fg, page=page, error=err, nfc_reader_mode=reader_mode)


def _uncover_page(phone: Phone, *, cdp_port: int, url_prefix: str, sample: HoldSample, browser_package: str) -> int:
    """Close the tab in front of the page; how many were closed (0 when nothing points at a covering tab).

    Only when Chrome is the foreground app and the page is hidden or does not answer: then what
    covers it is another tab of the same window. An app in front of Chrome is not a tab and is
    never touched; the sample that saw it stands as it is.
    """
    if sample.foreground_app != browser_package:
        return 0
    if sample.page is not None and sample.page.visibility == "visible":
        return 0
    try:
        return phone.close_covering_tabs(cdp_port, url_prefix=url_prefix)
    except (PhoneError, CdpError):
        return 0


def _page_holds_reader(phone: Phone, *, cdp_port: int, url_prefix: str) -> bool:
    """Whether the page already holds the reader when the harness first looks at it."""
    try:
        page = phone.read_page_state(cdp_port, url_prefix=url_prefix)
    except (PhoneError, CdpError):
        return False
    return page.hold_state == "held"


def _reader_mode_text(sample: HoldSample) -> str:
    return "not reported" if sample.nfc_reader_mode is None else ("on" if sample.nfc_reader_mode else "off")


CARD_DATA_LOOKS = 3
"""The looks one capture takes at the page for card data, at most: one before the settle, and one more after
every settle for as long as the page shows new data of the kind."""


def _capture_hiding_card_data(
    phone: Phone,
    evidence: EvidenceRun,
    filename: str,
    taken: list[Path],
    *,
    cdp_port: int,
    url_prefix: str,
    settle_s: float,
    sleep_fn: Callable[[float], None],
    shots: list[dict[str, Any]],
) -> None:
    """Capture the screen with what the page shows of the card hidden, or write no image and say why.

    The login page shows a card's keys, identifier and tap parameters after a tap, and a screenshot
    keeps pixels. Before every capture the page is asked to hide everything of the kind
    (`CARD_DATA_SCAN_EXPR`). It renders them after the Worker's answer, which the harness does not
    wait for, so the page is looked at again after the settle, and once more when card data appeared
    meanwhile. An image is written only when the page was read at every look, is the visible tab,
    nothing of the kind remains shown and nothing new of it appeared at the last look. Anything
    else is recorded in `shots`, one entry per capture, with the reason. The looks are made while the
    capture is prepared: they do not see a page that renders card data after the last of them. What
    lands in the page's own containers of it (`CARD_DATA_CONTAINERS` in `phone.py`) is hidden from the
    first look on, whatever its content; a render anywhere else after the last look is still captured.
    """
    entry: dict[str, Any] = {"name": filename}
    try:
        scan = phone.scan_card_data(cdp_port, url_prefix=url_prefix)
    except (PhoneError, CdpError) as exc:
        entry.update(
            written=False,
            reason=f"the page could not be read before the capture: {redact_report(str(exc), extra_tokens=evidence.redact_tokens)}",
        )
        shots.append(entry)
        return
    hidden_at = [scan.hidden]
    grew = True
    try:
        for look in range(1, CARD_DATA_LOOKS + 1):
            if scan.visibility != "visible":
                entry.update(
                    written=False,
                    reason="the page is not the visible tab, and the harness does not know what is in front of it",
                )
                break
            if scan.remaining:
                entry.update(written=False, reason=f"{scan.remaining} element(s) with card data could not be hidden")
                break
            if look > 1 and not grew:
                path = phone.screenshot(evidence.screenshot_path(filename))
                taken.append(path)
                entry.update(written=True, card_data_hidden=scan.hidden, card_data_scans=look)
                break
            if look == CARD_DATA_LOOKS:
                counts = ", ".join(str(count) for count in hidden_at[:-1]) + f" and {hidden_at[-1]}"
                entry.update(
                    written=False,
                    reason=f"the page kept showing new card data at every look before the capture "
                    f"({counts} element(s) hidden): no image is written",
                )
                break
            sleep_fn(settle_s)
            try:
                again = phone.scan_card_data(cdp_port, url_prefix=url_prefix)
            except (PhoneError, CdpError) as exc:
                entry.update(
                    written=False,
                    reason=f"the page could not be read again before the capture: {redact_report(str(exc), extra_tokens=evidence.redact_tokens)}",
                )
                break
            grew = again.hidden > scan.hidden
            scan = again
            hidden_at.append(scan.hidden)
    except PhoneError as exc:
        entry.update(written=False, reason=f"the screen could not be captured: {redact_report(str(exc))}")
    finally:
        try:
            phone.restore_card_data(cdp_port, url_prefix=url_prefix)
        except (PhoneError, CdpError):
            entry["restored"] = False
    shots.append(entry)


def run_phone_reader_hold_session(
    *,
    phone: Phone,
    site: LocalWorkerSite,
    card_source: CardSource,
    evidence: EvidenceRun,
    config: HarnessConfig,
    places: Sequence[str] = (),
    options: Mapping[str, Any] | None = None,
    sleep_fn: Callable[[float], None] = time.sleep,
    monotonic_fn: Callable[[], float] = time.monotonic,
) -> HarnessRunResult:
    """Execute the full phone-as-reader hold, tap, and leak-check session and record evidence.

    `options` are the harness's options as the run resolved them; they go into the summary, so
    that the run can be repeated exactly.
    """
    config.validate()
    screenshots: list[Path] = []
    shots: list[dict[str, Any]] = []  # one entry per capture, written or not
    samples: list[HoldSample] = []
    notes: dict[str, Any] = {}

    screen = phone.require_unlocked()
    phone.setup_cdp_forward(config.cdp_port)
    try:
        page_url = f"{site.base_url}{config.page_path}"
        # The browser is prepared before the page is opened. One login tab is left per run; a
        # hidden one stops answering after a while, and the reader used to pick exactly that tab.
        notes["stale_tabs_closed"] = phone.close_stale_tabs(config.cdp_port, url_prefix=site.base_url)
        # The NFC permission belongs to the address. With it still a prompt the page never arms
        # by itself, so it is granted here; a refused grant stops the run before anything is opened.
        grant = phone.grant_nfc_permission(config.cdp_port, origin=site.base_url)
        notes["nfc_permission_grant"] = (
            f"{', '.join(grant['granted'])} granted for the site's address before the page was opened"
        )
        phone.open_url(page_url)
        if config.settle_after_open_s > 0:
            sleep_fn(config.settle_after_open_s)
        if phone.foreground_app() != config.browser_package:
            phone.bring_chrome_to_front()
            if config.settle_after_open_s > 0:
                sleep_fn(config.settle_after_open_s)
        _capture_hiding_card_data(
            phone,
            evidence,
            "00-initial.png",
            screenshots,
            cdp_port=config.cdp_port,
            url_prefix=site.base_url,
            settle_s=config.screenshot_settle_s,
            sleep_fn=sleep_fn,
            shots=shots,
        )

        # With the permission granted the page arms itself on load, and the button then shows the
        # opposite action ("Hold off"): it is never tapped while the hold is already on.
        start_xy = None
        if _page_holds_reader(phone, cdp_port=config.cdp_port, url_prefix=site.base_url):
            notes["start_tap"] = "none (the page already holds the reader)"
        elif (start_xy := phone.find_ui_element_center(config.start_button_pattern)) is not None:
            notes["start_tap"] = "page start button"
            phone.tap(start_xy[0], start_xy[1])
        elif config.manual_nfc_tap_xy is not None:
            notes["start_tap"] = f"manual coordinates {config.manual_nfc_tap_xy[0]},{config.manual_nfc_tap_xy[1]}"
            phone.tap(config.manual_nfc_tap_xy[0], config.manual_nfc_tap_xy[1])
        else:
            notes["start_tap"] = "none (start button not found and no manual coordinates given)"
        if config.permission_wait_s > 0:
            sleep_fn(config.permission_wait_s)

        allow_xy = phone.find_ui_element_center(config.permission_allow_pattern)
        if allow_xy is not None:
            notes["permission_prompt"] = "Allow button tapped"
            phone.tap(allow_xy[0], allow_xy[1])
            if config.permission_wait_s > 0:
                sleep_fn(config.permission_wait_s)
        else:
            notes["permission_prompt"] = "no Allow prompt found (permission already decided)"
        _capture_hiding_card_data(
            phone,
            evidence,
            "01-after-permission.png",
            screenshots,
            cdp_port=config.cdp_port,
            url_prefix=site.base_url,
            settle_s=config.screenshot_settle_s,
            sleep_fn=sleep_fn,
            shots=shots,
        )

        def record(sample: HoldSample, *, phase: str) -> None:
            """Write one sample to evidence; a page hidden behind Chrome gets its covering tab closed."""
            entry = {**sample.to_dict(config.browser_package), "phase": phase}
            if not sample.is_held(config.browser_package):
                closed = _uncover_page(
                    phone,
                    cdp_port=config.cdp_port,
                    url_prefix=site.base_url,
                    sample=sample,
                    browser_package=config.browser_package,
                )
                if closed:
                    covering["closed"] += closed
                    entry["covering_tabs_closed"] = closed
            evidence.record_sample(entry)

        covering: dict[str, int] = {"closed": 0}
        first = _capture_sample(phone, cdp_port=config.cdp_port, url_prefix=site.base_url, elapsed_s=0.0)
        start_deadline = monotonic_fn() + config.start_timeout_s
        while not first.is_held(config.browser_package) and monotonic_fn() < start_deadline:
            record(first, phase="await-hold")
            sleep_fn(config.start_poll_interval_s)
            first = _capture_sample(phone, cdp_port=config.cdp_port, url_prefix=site.base_url, elapsed_s=0.0)

        hold_start = monotonic_fn()
        samples.append(first)
        evidence.record_sample({**first.to_dict(config.browser_package), "phase": "hold"})

        while True:
            remaining = config.hold_seconds - (monotonic_fn() - hold_start)
            if remaining <= 0:
                break
            sleep_fn(min(config.sample_interval_s, remaining))
            sample = _capture_sample(
                phone,
                cdp_port=config.cdp_port,
                url_prefix=site.base_url,
                elapsed_s=monotonic_fn() - hold_start,
            )
            samples.append(sample)
            record(sample, phase="hold")

        _capture_hiding_card_data(
            phone,
            evidence,
            "02-hold-end.png",
            screenshots,
            cdp_port=config.cdp_port,
            url_prefix=site.base_url,
            settle_s=config.screenshot_settle_s,
            sleep_fn=sleep_fn,
            shots=shots,
        )
        verdict_hold = evaluate_reader_hold(
            samples,
            browser_package=config.browser_package,
            target_duration_s=config.hold_seconds,
        )
        evidence.record_verdict(verdict_hold.to_dict())
        notes["covering_tabs_closed"] = covering["closed"]
        notes["nfc_service_reader_mode"] = _reader_mode_text(samples[-1])

        # A hidden page holds no reader and the system dispatches a tag lying in the field, so
        # the page is waited for before anything is presented. The hold verdict above stands.
        live = samples[-1]
        live_deadline = monotonic_fn() + config.start_timeout_s
        while not live.is_held(config.browser_package) and monotonic_fn() < live_deadline:
            sleep_fn(config.tap_poll_interval_s)
            live = _capture_sample(
                phone, cdp_port=config.cdp_port, url_prefix=site.base_url, elapsed_s=monotonic_fn() - hold_start
            )
            record(live, phase="before-presentation")
        notes["page_before_presentation"] = (
            f"held, reader mode {_reader_mode_text(live)}"
            if live.is_held(config.browser_package)
            else "NOT held: the card is presented anyway, and a tag is then dispatched by the system, not by the page"
        )
        notes["covering_tabs_closed"] = covering["closed"]

        worker_log_error = ""
        try:
            before_worker_log = site.read_request_log()
        except SiteError as exc:
            # Without the log as it stood before the tap, no request in it can be told new: the log is left out.
            before_worker_log = ""
            worker_log_error = f"before the tap ({redact_report(str(exc), extra_tokens=evidence.redact_tokens)})"
        # The window of Android's log starts here, under the lease the harness holds for the whole session. The
        # log is cleared first, so that the window is what the phone logs from here on, and never a tail of the
        # buffer (issue #189). A clear the phone refuses does not stop the run: the summary says so, and the
        # window is then bounded by the mark alone.
        logcat_cleared_at = _utc_now()
        try:
            logcat_clear = phone.clear_logcat()
        except PhoneError as exc:
            logcat_clear = LogcatClear(cleared=False, output=str(exc), returncode=-1)
        logcat_mark = phone.logcat_mark()
        # What bounds the window and what the phone answered to the clear and to the mark read, masked: the record
        # of a run then says why its window is what it is.
        logcat_window = LogWindow(
            mark=logcat_mark,
            mark_read=redact_report(logcat_mark.read, extra_tokens=evidence.redact_tokens),
            clear=logcat_clear,
            clear_output=redact_report(logcat_clear.output, extra_tokens=evidence.redact_tokens),
            cleared_at=logcat_cleared_at,
        )
        not_presented = ""
        try:
            presentation = card_source.present_card(timeout_s=config.tap_timeout_s)
            notes["card_presentation"] = presentation.detail
        except CardAddressRefusedError as exc:
            # Nothing was presented, so no tap can arrive: the run is not left to end "no tap observed".
            # The cause carries the address's origin and path, so it is masked like text from elsewhere.
            not_presented = redact_report(str(exc), extra_tokens=evidence.redact_tokens, limit=REFUSED_ADDRESS_REPORT_LIMIT)
            notes["card_presentation"] = f"NOT presented: {not_presented}"

        tap_start = monotonic_fn()
        after_worker_log = before_worker_log
        new_card_reqs: list[WorkerRequest] = []
        page_after_tap: PageState | None = None
        fg_after_tap = ""
        logcat_text = ""
        logcat_report = UNREAD_LOGCAT_REPORT

        while True:
            if not worker_log_error:
                try:
                    after_worker_log = site.read_request_log()
                except SiteError as exc:
                    after_worker_log = before_worker_log
                    worker_log_error = (
                        f"during the tap window ({redact_report(str(exc), extra_tokens=evidence.redact_tokens)})"
                    )
            # nothing of a log that could not be read is counted as new
            tap_window_log = "" if worker_log_error else extract_log_delta(before_worker_log, after_worker_log)
            new_card_reqs = find_card_requests(tap_window_log)
            try:
                fg_after_tap = phone.foreground_app()
            except PhoneError:
                fg_after_tap = ""
            try:
                page_after_tap = phone.read_page_state(config.cdp_port, url_prefix=site.base_url)
            except (PhoneError, CdpError):
                page_after_tap = None
            try:
                logcat_text = phone.read_logcat_since(logcat_mark.timestamp)
                logcat_read_error = ""
            except PhoneError as exc:
                # a log that could not be read witnessed nothing; that is not the same as one without a dispatch
                logcat_text = ""
                logcat_read_error = redact_report(str(exc), extra_tokens=evidence.redact_tokens)
            logcat_report = parse_nfc_logcat(logcat_text, read_error=logcat_read_error)

            page_saw_tag = bool(page_after_tap and page_after_tap.saw_tag_read())
            left_browser = bool(fg_after_tap) and fg_after_tap != config.browser_package
            if not_presented or (page_saw_tag and new_card_reqs) or logcat_report.has_any_tag_dispatch() or left_browser:
                break
            if (monotonic_fn() - tap_start) >= config.tap_timeout_s:
                break
            sleep_fn(config.tap_poll_interval_s)

        _capture_hiding_card_data(
            phone,
            evidence,
            "03-after-tap.png",
            screenshots,
            cdp_port=config.cdp_port,
            url_prefix=site.base_url,
            settle_s=config.screenshot_settle_s,
            sleep_fn=sleep_fn,
            shots=shots,
        )
        logcat_path = evidence.write_logcat(logcat_report.raw_lines)
        # The window's own text, masked and bounded: a question about a run then never needs a new run to answer it.
        logcat_window_text = evidence.write_logcat_window(logcat_text.splitlines())
        # A window that was read and holds no line about NFC: read what decides whether the phone's NFC service logs
        # anything, that the verdict names it (issue #189). Reads under the lease, and nothing written.
        nfc_logging_flags: NfcLoggingFlags | None = None
        if logcat_report.read_ok and not logcat_report.raw_lines:
            try:
                nfc_logging_flags = phone.nfc_logging_flags()
            except PhoneError as exc:
                nfc_logging_flags = NfcLoggingFlags.unread(
                    f"adb shell dumpsys nfc, getprop and settings get, logcat -g: {exc}"
                )
            nfc_logging_flags = nfc_logging_flags.redacted(
                lambda line: redact_log_line(line, extra_tokens=evidence.redact_tokens)
            )
        worker_log_path = evidence.write_worker_log(after_worker_log)
        # What the page reported during the tap window; a refusal it logs there is the cause of a missing tap.
        client_messages = [
            redact_report(message, extra_tokens=evidence.redact_tokens)
            for message in find_client_messages(extract_log_delta(before_worker_log, after_worker_log))
        ]

        trace_name = trace_path.name if (trace_path := getattr(card_source, "trace_path", None)) else ""

        verdict_tap = evaluate_tap_to_origin(
            page_after_tap,
            new_card_reqs,
            expected_origin=site.base_url,
            client_messages=client_messages,
            not_presented=not_presented,
            worker_log_read_error=worker_log_error,
        )
        verdict_leak = evaluate_tag_leak(
            logcat_report,
            page_after_tap,
            new_card_reqs,
            foreground_after_tap=fg_after_tap,
            browser_package=config.browser_package,
            not_presented=not_presented,
            client_messages=client_messages,
            window=logcat_window,
            nfc_logging_flags=nfc_logging_flags,
        )
        evidence.record_verdict(verdict_tap.to_dict())
        evidence.record_verdict(verdict_leak.to_dict())
        # What the leak verdict rested on: whether Android's log was read, what its window held, how the window
        # was taken, and which witness produced "no dispatch" (the Android log, and only on a pass).
        # one entry per capture: written with how many elements were hidden, or not written and why
        notes["screenshots"] = shots
        notes["worker_log_read_error"] = worker_log_error
        notes["tag_leak_witness"] = {key: verdict_leak.evidence[key] for key in LEAK_WITNESS_KEYS}
        # the phone's NFC logging flags when the window was silent, null when they were not read
        notes["nfc_logging_flags"] = verdict_leak.evidence["nfc_logging_flags"]
        # what the kept text of the window is: how many lines the window had, how many were kept, whether it was cut
        notes["logcat_window_text"] = logcat_window_text

        summary_path = evidence.write_summary(
            {
                "recorded_at": _utc_now(),
                "places": list(places),
                "card_source": card_source.name,
                "worker_origin": site.base_url,
                "page_url": page_url,
                # the harness's options as this run resolved them: what a repeat of the run needs
                "options": dict(options or {}),
                # set when the run stopped before the card was presented: the reason code of what stopped it
                "run_stopped": "card_address_refused" if not_presented else "",
                "screen_initial": {
                    "wakefulness": screen.wakefulness,
                    "unlocked": screen.unlocked,
                    "nfc_enabled": screen.nfc_enabled,
                },
                "config": {
                    "hold_seconds": config.hold_seconds,
                    "sample_interval_s": config.sample_interval_s,
                    "tap_timeout_s": config.tap_timeout_s,
                    "cdp_port": config.cdp_port,
                },
                "notes": notes,
                "verdicts": {
                    "reader_hold": verdict_hold.status,
                    "tap_to_origin": verdict_tap.status,
                    "tag_leak": verdict_leak.status,
                },
                "artifacts": {
                    "verdicts_jsonl": evidence.verdicts_path.name,
                    "samples_jsonl": evidence.samples_path.name,
                    "logcat": logcat_path.name,
                    "logcat_window": evidence.logcat_window_path.name,
                    "worker_log": worker_log_path.name,
                    "screenshots": [p.name for p in screenshots],
                    "card_source_trace": trace_name,
                },
            }
        )

        return HarnessRunResult(
            run_dir=evidence.run_dir,
            samples=tuple(samples),
            verdict_reader_hold=verdict_hold,
            verdict_tap_to_origin=verdict_tap,
            verdict_tag_leak=verdict_leak,
            screenshots=tuple(screenshots),
            logcat_path=logcat_path,
            worker_log_path=worker_log_path,
            summary_path=summary_path,
        )
    finally:
        phone.remove_cdp_forward(config.cdp_port)
