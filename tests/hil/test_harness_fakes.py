"""End-to-end fake tests: verdict semantics, evidence artifacts, redaction, and conftest wiring.

Two layers. In-process scenarios drive `run_phone_reader_hold_session` through scripted
transports and a fake clock. Subprocess scenarios run the real `test_phone_reader_hold.py`
module under pytest with fake `labgrid-client`, `adb` and `node` executables, a PATH that
holds only decoys for the real tools, and loopback-only fake Worker and DevTools servers.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
import textwrap
import time
from pathlib import Path
from typing import Any

import pytest

from . import conftest
from . import fakes
from . import test_nucula_fakes as nucula_bench
from .bench import DEFAULT_ACR_PLACE, LabgridClient
from .card_source_acr import (
    GET_VERSION,
    MORE_DATA,
    SELECT_APPLICATION,
    SELECT_CC,
    SELECT_NDEF,
    TAP_ADDRESS_FIX,
    CardAddressRefusedError,
    check_tap_address,
)
from .card_source_nucula import NuculaCardSource, remote_console_script
from .card_source import CardSource, OperatorCardSource, PresentationResult
from .card_source_acr import remote_acr_script
from .card_source_nucula import NuculaCardSource, remote_console_script
from .evidence import LOGCAT_WINDOW_KEEP_LINES, EvidenceRun, redact_text
from .fakes import (
    FAKE_BOARD_PLACE,
    FakeCdpServer,
    FakeTab,
    StatusServer,
    guarded_env,
    labgrid_show_board,
    labgrid_show_camera,
    labgrid_show_phone,
    page_reply,
    read_jsonl,
    write_fake_adb,
    write_fake_bench,
    write_fake_labgrid,
    write_fake_node,
    write_fake_ssh_bench,
    write_guard_dir,
)
from .phone import (
    CHROME_PACKAGE,
    CdpError,
    PNG_MAGIC,
    CommandResult,
    LogcatClear,
    LogcatMark,
    NFC_LOGGING_PROPERTIES,
    NFC_SERVICE_LOGGING_COMMAND,
    NfcLoggingFlags,
    NfcLogcatReport,
    is_card_data_restore,
    PageState,
    Phone,
    ScriptedPhoneTransport,
    nfc_logging_flags_command,
    parse_nfc_logcat,
    parse_nfc_logging_flags,
    parse_page_state,
)
from .site import PINNED_WORKER_PORT, LocalWorkerSite, SiteCommandRunner, WorkerRequest
from .verdicts import (
    LEAK_WITNESS_KEYS,
    HarnessConfig,
    HarnessRunResult,
    HoldSample,
    LogWindow,
    evaluate_tag_leak,
    evaluate_tap_to_origin,
    run_phone_reader_hold_session,
)

ORIGIN = "http://127.0.0.1:8895"
FAKE_SERIAL = "SYNTHSERIAL99"
PHONE_PLACE = "phone-s20"
CAMERA_PLACE = "f469-specter-film"

OLD_DISPATCH_LINE = (
    "1765610399.950 1000 1002 I ActivityTaskManager: START u0 {act=android.nfc.action.NDEF_DISCOVERED "
    "dat=https://example.org/old cmp=com.example.wallet/.MainActivity (has extras)}"
)
PRE_TAP_LOGCAT = [
    "1765610399.900 1000 1001 I NfcService: disableReaderMode",
    OLD_DISPATCH_LINE,
    "1765610400.000 1000 1001 I NfcService: enableReaderMode flags=0x8f",
]
QUIET_LOG_LINE = "1765610406.100 1000 999 I ActivityManager: Top process state change to TOP"
LOG_READ_FAILURE = "logcat: Unable to open log device! Permission denied"
POST_TAP_LOGCAT = {
    "happy": ["1765610406.000 1000 1001 I NfcService: disableReaderMode"],
    "hold_dropped": ["1765610406.000 1000 1001 I NfcService: disableReaderMode"],
    "leak_external": [
        "1765610406.001 1000 1002 D NfcDispatcher: dispatchTag peer=192.0.2.10 serial=SYNTHSERIAL99",
        "1765610406.010 1000 1002 I ActivityTaskManager: START u0 {act=android.nfc.action.NDEF_DISCOVERED "
        "dat=https://example.com/?p=AA&c=BB flg=0x10000000 cmp=com.example.wallet/.MainActivity (has extras)}",
    ],
    "os_dispatch": [
        "1765610406.010 1000 1002 I ActivityTaskManager: START u0 {act=android.nfc.action.NDEF_DISCOVERED "
        "dat=http://127.0.0.1:8895/?p=AABB&c=CCDD flg=0x10000000 "
        "cmp=ComponentInfo{com.android.chrome/org.chromium.chrome.browser.ChromeTabbedActivity} (has extras)}",
    ],
    "covered": ["1765610406.000 1000 1001 I NfcService: disableReaderMode"],
    # the phone refuses to clear its log: the buffer keeps its older lines, and the mark still bounds the window
    "refused_clear": ["1765610406.000 1000 1001 I NfcService: disableReaderMode"],
    "page_refused": [],
    "old_report": [],
    "no_tap": [],
    # hardware run 7: the tap arrived, and Android's log after the mark said nothing about NFC
    "quiet_log": [QUIET_LOG_LINE],
    "empty_log": [],
    # the log the phone would have held; the read of it fails
    "failed_log": ["1765610406.000 1000 1001 I NfcService: disableReaderMode"],
    "log_before_unreadable": ["1765610406.000 1000 1001 I NfcService: disableReaderMode"],
    "log_after_unreadable": ["1765610406.000 1000 1001 I NfcService: disableReaderMode"],
}
PAGE_REFUSAL = "NDEF URL extraction failed: url (prefixes: lnurlw://,lnurlp://,https://)"

# What the fake phone answers about its NFC logging (issue #189). All of it is synthetic: a made-up record of the
# service, properties that are empty but three about the build and one switch left on, and one buffer size line.
FAKE_NFC_LOGGING: dict[str, Any] = {
    "service": ["mLoggingEnabled=false", "debug flags: 0x0", "verbose logging: off"],
    "properties": {
        "ro.debuggable": "0",
        "ro.build.type": "user",
        "ro.build.version.release": "13",
        "persist.nfc.verbose": "1",
    },
    "settings": {"global.verbose_logging": "null", "secure.verbose_logging": "null"},
    "buffers": ["main: ring buffer is 256 KiB (250 KiB consumed), max entry is 4096 B, max payload is 4068 B"],
}


def _fake_flag_values() -> str:
    """The phone's answer to the read of the named properties and settings, in the form the harness parses."""
    lines = [f"prop {name}=[{FAKE_NFC_LOGGING['properties'].get(name, '')}]" for name in NFC_LOGGING_PROPERTIES]
    lines += [f"setting {name}=[{value}]" for name, value in FAKE_NFC_LOGGING["settings"].items()]
    return "\n".join(lines) + "\n"


def _fake_flag_record() -> dict[str, Any]:
    """The same answers as the record the harness keeps of them."""
    return {
        "service_lines": list(FAKE_NFC_LOGGING["service"]),
        "properties": {name: FAKE_NFC_LOGGING["properties"].get(name, "<unset>") for name in NFC_LOGGING_PROPERTIES},
        "settings": {name: "<unset>" for name in FAKE_NFC_LOGGING["settings"]},
        "buffer_lines": list(FAKE_NFC_LOGGING["buffers"]),
        "errors": [],
    }


# The same answers as the verdict names them, on one line.
FAKE_NFC_LOGGING_SUMMARY = (
    "dumpsys nfc: mLoggingEnabled=false, debug flags: 0x0, verbose logging: off; "
    "properties: log.tag.Nfc=<unset>, log.tag.NfcService=<unset>, log.tag.NfcDispatcher=<unset>, "
    "persist.log.tag.Nfc=<unset>, persist.nfc.debug=<unset>, persist.nfc.verbose=1, "
    "persist.sys.nfc.verbose_logging=<unset>, ro.debuggable=0, ro.build.type=user, ro.build.version.release=13; "
    "settings: global.verbose_logging=<unset>, secure.verbose_logging=<unset>; "
    "buffers: main: ring buffer is 256 KiB (250 KiB consumed), max entry is 4096 B, max payload is 4068 B"
)


def _client_error_log(message: str) -> str:
    """The Worker's log of one report of the login page (handlers/clientErrorHandler.ts): a coloured WARNING
    line and one JSON object whose clientStack runs over lines. The shape is that of the run-4 log; values are invented."""
    return (
        "\x1b[90m2026-12-14T17:18:42.123Z\x1b[0m \x1b[33mWARNING\x1b[0m: {\n"
        '  "level": "warn",\n  "message": "client-error",\n'
        f'  "clientMessage": "{message}",\n'
        '  "clientStack": "reportClientError@https://127.0.0.1:8895/static/js/client-error.js:1:1\n'
        "extractNdefUrl@https://127.0.0.1:8895/static/js/nfc.js:79:9\nasync*\",\n"
        '  "clientSource": "nfc.js:extractNdefUrl",\n  "clientUrl": "/login"\n}\n'
        "[wrangler:info] POST /api/client-error 204 No Content (2ms)\n"
    )


PAGE_REFUSAL_LOG = _client_error_log(PAGE_REFUSAL)
# what the Worker's log holds before the tap window begins, per scenario
PRE_TAP_WORKER_LOG = {
    "old_report": PAGE_REFUSAL_LOG,  # a refusal logged earlier (a tag tapped by hand, say) is not this run's tap
    # a card request older than this run's tap: it may not be counted as the tap's when the log could not be read
    "log_before_unreadable": "[wrangler:info] POST /login 200 OK (8ms)\n",
}
POST_TAP_WORKER_LOG = {
    "happy": "[wrangler:info] POST /login 200 OK (11ms)\n",
    "hold_dropped": "[wrangler:info] POST /login 200 OK (11ms)\n",
    "covered": "[wrangler:info] POST /login 200 OK (11ms)\n",
    "refused_clear": "[wrangler:info] POST /login 200 OK (11ms)\n",
    "os_dispatch": "[wrangler:info] GET /?p=AABB&c=CCDD 200 OK (9ms)\n",
    "page_refused": PAGE_REFUSAL_LOG,
    "old_report": "",
    "leak_external": "",
    "no_tap": "",
    "quiet_log": "[wrangler:info] POST /login 200 OK (11ms)\n",
    "empty_log": "[wrangler:info] POST /login 200 OK (11ms)\n",
    "failed_log": "[wrangler:info] POST /login 200 OK (11ms)\n",
    "log_before_unreadable": "[wrangler:info] POST /login 200 OK (12ms)\n",
    "log_after_unreadable": "[wrangler:info] POST /login 200 OK (12ms)\n",
}
EXPECTED_STATUSES = {
    "happy": ("pass", "pass", "pass"),
    "hold_dropped": ("fail", "pass", "fail"),
    "leak_external": ("pass", "inconclusive", "fail"),
    "os_dispatch": ("pass", "fail", "fail"),
    "covered": ("fail", "pass", "pass"),
    # the clear is refused: the run goes on and the mark alone bounds a sound window
    "refused_clear": ("pass", "pass", "pass"),
    "page_refused": ("pass", "fail", "inconclusive"),
    "old_report": ("pass", "inconclusive", "inconclusive"),
    "no_tap": ("pass", "inconclusive", "inconclusive"),
    # the tap arrived, but Android's log witnessed nothing about NFC: the leak verdict does not pass
    "quiet_log": ("pass", "pass", "inconclusive"),
    "empty_log": ("pass", "pass", "inconclusive"),
    "failed_log": ("pass", "pass", "inconclusive"),
    # the Worker's request log could not be read: no card request in it is counted as the tap's
    "log_before_unreadable": ("pass", "inconclusive", "pass"),
    "log_after_unreadable": ("pass", "inconclusive", "pass"),
}
# scenarios whose page shows the harness's tap (the reader read the tag)
TAP_SEEN_BY_PAGE = {
    "happy",
    "hold_dropped",
    "covered",
    "refused_clear",
    "quiet_log",
    "empty_log",
    "failed_log",
    "log_before_unreadable",
    "log_after_unreadable",
}
# which reads of the Worker's request log (counted from 1) the dev script fails to answer, per scenario
UNANSWERED_LOG_READS = {
    "log_before_unreadable": lambda n: n == 1,
    "log_after_unreadable": lambda n: n >= 2,
}
# scenarios whose page arms itself on load (permission granted before the page was opened)
SELF_ARMED = {"covered"}


class _Clock:
    def __init__(self) -> None:
        self.now = 1000.0

    def monotonic(self) -> float:
        return self.now

    def sleep(self, seconds: float) -> None:
        self.now += seconds


class _InMemorySiteRunner(SiteCommandRunner):
    """`fails` names the reads of the Worker's request log (counted from 1) that the dev script does not answer."""

    def __init__(self, log_provider: Any, fails: Any = None) -> None:
        self._log_provider = log_provider
        self._fails = fails
        self.commands: list[list[str]] = []
        self.log_reads = 0

    def run(
        self,
        cmd: Any,
        *,
        cwd: str | None = None,
        env: Any = None,
        timeout: float = 90.0,
    ) -> CommandResult:
        del cwd, env, timeout
        parts = [str(part) for part in cmd]
        self.commands.append(parts)
        sub = parts[2] if len(parts) > 2 else ""
        if sub == "start":
            return CommandResult(0, "dev: starting\nWORKER_URL=http://127.0.0.1:8895\n", "")
        if sub == "logs":
            self.log_reads += 1
            if self._fails is not None and self._fails(self.log_reads):
                return CommandResult(1, "", "dev: cannot read the log file: permission denied\n")
            return CommandResult(0, self._log_provider(), "")
        if sub == "stop":
            return CommandResult(0, "dev: stopped\n", "")
        return CommandResult(1, "", f"unexpected subcommand {sub}")

    def check_status(self, port: int, *, timeout: float = 5.0) -> tuple[int, dict[str, Any] | None]:
        del port, timeout
        return (200, {"status": "ok"})


def _page_reply(**kwargs: Any) -> dict[str, Any]:
    return page_reply(origin=ORIGIN, **kwargs)


def _run_scenario(
    tmp_path: Path,
    *,
    scenario: str,
    permission_prompt: bool = False,
    config: HarnessConfig | None = None,
    card_source: CardSource | None = None,
    evidence: EvidenceRun | None = None,
    cdp_op_handler: Any = None,
    order: list[str] | None = None,
    card_data_handler: Any = None,
    screenshot_is_png: bool = True,
    options: dict[str, Any] | None = None,
    logcat_replies: dict[str, CommandResult] | None = None,
    flags_replies: dict[str, CommandResult] | None = None,
) -> tuple[HarnessRunResult, list[dict[str, Any]], EvidenceRun, dict[str, Any]]:
    """`order` receives what the session did to the browser, in order (forward, close_tabs, grant, open).

    `logcat_replies` is what the phone answers to the clear of the log (`clear`), to the mark read (`mark`) and to
    the read of the window (`window`) instead of its usual answers. `flags_replies` is what it answers to the
    three reads of its NFC logging flags (`service`, `properties`, `sizes`).
    """
    flags = flags_replies or {}
    clock = _Clock()
    state: dict[str, Any] = {
        "tapped": False,
        "cdp_calls": 0,
        "worker_log": "[wrangler:info] GET /login 200 OK\n" + PRE_TAP_WORKER_LOG.get(scenario, ""),
        "taps": [],
        "adb_calls": [],
        "order": order if order is not None else [],
        # the captures in order: what the page was asked before each, the capture, what was asked after
        "captures": [],
    }
    replies = logcat_replies or {}

    def adb_handler(_serial: str, args: tuple[str, ...], _binary: bool) -> CommandResult:
        state["adb_calls"].append(args)
        if args[:1] == ("forward",):
            state["order"].append("unforward" if "--remove" in args else "forward")
        if args[:2] == ("shell", "am") and "start" in args:
            state["order"].append("open")
        if args[:2] == ("exec-out", "screencap"):
            state["captures"].append("capture")
            return CommandResult(0, PNG_MAGIC + b"IMG", "") if screenshot_is_png else CommandResult(0, b"NOTAPNG", "")
        if args[:1] != ("shell",):
            return CommandResult(0, "", "")
        joined = " ".join(args[1:])
        if joined.startswith("input tap "):
            state["taps"].append(tuple(args[2:]))
            return CommandResult(0, "", "")
        if "dumpsys power" in joined:
            return CommandResult(0, "mWakefulness=Awake\nmStayOn=false\nisKeyguardShowing=false\n", "")
        if "settings get secure nfc_on" in joined:
            return CommandResult(0, "1\n", "")
        # the reads of the NFC logging flags (issue #189): synthetic answers unless the scenario gives its own
        if "dumpsys nfc" in joined and "mEnableReader" not in joined:
            reply = flags.get("service")
            return reply if reply is not None else CommandResult(0, "\n".join(FAKE_NFC_LOGGING["service"]) + "\n", "")
        if "getprop $k" in joined:
            reply = flags.get("properties")
            return reply if reply is not None else CommandResult(0, _fake_flag_values(), "")
        if args[:3] == ("shell", "logcat", "-g"):
            reply = flags.get("sizes")
            return reply if reply is not None else CommandResult(0, "\n".join(FAKE_NFC_LOGGING["buffers"]) + "\n", "")
        if "dumpsys nfc" in joined:
            # the page hidden means no reader-mode client: the NFC service reports reader mode off
            # (the NFC service is asked after the page, so the hidden page was call 2 and this sees 3)
            covered = scenario == "covered" and state["cdp_calls"] == 3
            return CommandResult(0, f"mState=On\nmEnableReader: {'false' if covered else 'true'}\n", "")
        if "getprop" in joined:
            return CommandResult(0, FAKE_SERIAL + "\n", "")
        if "dumpsys activity activities" in joined:
            if scenario == "leak_external" and state["tapped"]:
                component = "com.example.wallet/.MainActivity"
            elif scenario == "hold_dropped" and state["cdp_calls"] >= 2:
                component = "com.example.launcher/.Home"
            else:
                component = f"{CHROME_PACKAGE}/org.chromium.chrome.browser.ChromeTabbedActivity"
            return CommandResult(0, f"topResumedActivity=ActivityRecord{{abc u0 {component} t42}}\n", "")
        if "uiautomator dump" in joined:
            decoys = '<node text="Tap" bounds="[10,10][60,60]" /><node text="NFC: Hold" bounds="[700,10][900,90]" />'
            nodes = decoys + '<node text="Start NFC Scan" bounds="[100,200][300,260]" />'
            if permission_prompt:
                nodes += '<node text="Block" bounds="[100,1200][300,1300]" /><node text="Allow" bounds="[600,1200][800,1300]" />'
            xml = f"<hierarchy>{nodes}</hierarchy>"
            if scenario == "no_tap":
                return CommandResult(0, xml + "\nUI hierchary dumped to: /dev/tty\n", "")
            return CommandResult(0, "UI hierchary dumped to: /dev/tty\n<?xml version='1.0' ?>\n" + xml + "\n", "")
        if args[:3] == ("shell", "logcat", "-c"):
            # the harness clears the log once, before the mark: what was logged before is gone when the phone accepted
            reply = replies.get("clear")
            if reply is None and scenario == "refused_clear":
                reply = CommandResult(1, "", "logcat: Unable to clear the log device! Permission denied\n")
            state["log_cleared"] = reply is None or reply.returncode == 0
            return reply or CommandResult(0, "", "")
        if "logcat" in joined:
            if "-t" in args:
                reply = replies.get("mark")
                if reply is not None:
                    return reply
                return CommandResult(0, PRE_TAP_LOGCAT[-1] + "\n", "")
            reply = replies.get("window")
            if reply is not None:
                return reply
            if scenario == "failed_log":
                return CommandResult(1, "", LOG_READ_FAILURE + "\n")
            # one buffer for every read, bounded or whole: nothing from before the clear once it came, then the
            # mark's line, then the tap's lines; the harness's own filter cuts what is not after the mark
            held = ([] if state.get("log_cleared") else list(PRE_TAP_LOGCAT[:-1])) + [PRE_TAP_LOGCAT[-1]]
            lines = held + (POST_TAP_LOGCAT[scenario] if state["tapped"] else [])
            return CommandResult(0, "\n".join(lines) + "\n", "")
        return CommandResult(0, "", "")

    def cdp_handler(_port: int, _expr: str, _prefix: str | None) -> dict[str, Any]:
        call_num = state["cdp_calls"]
        state["cdp_calls"] += 1
        if scenario == "hold_dropped" and call_num == 2:
            return _page_reply(hold_state="lost", visibility="hidden")
        if scenario == "covered" and call_num == 2:
            return _page_reply(hold_state="released", visibility="hidden", scan_status="Starting NFC...")
        if state["tapped"] and scenario in TAP_SEEN_BY_PAGE:
            return _page_reply(
                ndef_raw="https://example.com/?p=0011223344556677&c=8899AABB",
                scan_status="Card detected! Verifying...",
                views=("public-view",),
            )
        # until the start button (and the Allow prompt, when there is one) was answered, the page shows the prompt
        if scenario not in SELF_ARMED and not armed():
            return _page_reply(hold_state="idle", nfc_permission="prompt", scan_status="Starting NFC...")
        return _page_reply()

    def armed() -> bool:
        """The start button was tapped, and the Allow prompt answered when there is one."""
        return bool(state["taps"]) and (not permission_prompt or len(state["taps"]) >= 2)

    def cdp_op_handler_in(_port: int, operation: str, params: dict[str, Any]) -> dict[str, Any]:
        state["order"].append(operation)
        if cdp_op_handler is not None:
            return cdp_op_handler(operation, params)
        return {"closed": 1, "stale": 1, "probed": 2} if operation == "close_covering_tabs" else {"closed": 0, "stale": 0}

    def on_prompt(_msg: str) -> None:
        state["tapped"] = True
        state["worker_log"] += POST_TAP_WORKER_LOG[scenario]

    def card_data_in(port: int, expression: str, prefix: str | None) -> dict[str, Any]:
        state["captures"].append("restore" if is_card_data_restore(expression) else "scan")
        if card_data_handler is not None:
            return card_data_handler(port, expression, prefix)
        return ScriptedPhoneTransport._default_card_data_reply(expression)

    phone = Phone(FAKE_SERIAL, ScriptedPhoneTransport(adb_handler, cdp_handler, cdp_op_handler_in, card_data_in))
    site = LocalWorkerSite(
        repo_root=tmp_path,
        port=8895,
        phone=phone,
        runner=_InMemorySiteRunner(lambda: state["worker_log"], UNANSWERED_LOG_READS.get(scenario)),
    )
    source = card_source if card_source is not None else OperatorCardSource(on_prompt=on_prompt)
    if card_source is not None and hasattr(source, "on_present"):
        source.on_present = on_prompt
    evidence = evidence if evidence is not None else EvidenceRun(tmp_path / f"ev-{scenario}", redact_tokens=(FAKE_SERIAL,))
    session_config = config or HarnessConfig(
        hold_seconds=10.0,
        sample_interval_s=5.0,
        tap_timeout_s=3.0,
        tap_poll_interval_s=1.0,
        cdp_port=9222,
        permission_wait_s=0.0,
        settle_after_open_s=0.0,
    )

    with site, source:
        result = run_phone_reader_hold_session(
            phone=phone,
            site=site,
            card_source=source,
            evidence=evidence,
            config=session_config,
            places=(PHONE_PLACE, CAMERA_PLACE),
            options=options,
            sleep_fn=clock.sleep,
            monotonic_fn=clock.monotonic,
        )

    verdicts = read_jsonl(evidence.verdicts_path)
    return result, verdicts, evidence, state


@pytest.mark.parametrize("scenario", sorted(EXPECTED_STATUSES))
def test_scenario_produces_the_expected_three_verdicts(tmp_path: Path, scenario: str) -> None:
    result, verdicts, evidence, state = _run_scenario(tmp_path, scenario=scenario)

    statuses = (
        result.verdict_reader_hold.status,
        result.verdict_tap_to_origin.status,
        result.verdict_tag_leak.status,
    )
    assert statuses == EXPECTED_STATUSES[scenario]
    assert [v["verdict"] for v in verdicts] == ["reader_hold", "tap_to_origin", "tag_leak"]
    assert tuple(v["status"] for v in verdicts) == EXPECTED_STATUSES[scenario]
    assert all(v["passed"] == (v["status"] == "pass") for v in verdicts)
    for verdict in verdicts:
        assert verdict["reason"], verdict

    # a page that armed itself (its permission was granted before it was opened) is never tapped again
    assert state["taps"] == ([] if scenario in SELF_ARMED else [("tap", "200", "230")])
    # the browser is prepared (stale tabs closed, permission granted) before the page is opened
    assert state["order"] == ["forward", "close_tabs", "grant", "open"] + (
        ["close_covering_tabs"] if scenario in SELF_ARMED else []
    ) + ["unforward"]
    # the log is cleared once, with the default buffers, and the mark is taken right after (issue #189)
    logcat_calls = [c for c in state["adb_calls"] if c[:2] == ("shell", "logcat")]
    assert logcat_calls[0] == ("shell", "logcat", "-c")
    assert logcat_calls[1] == ("shell", "logcat", "-d", "-v", "epoch", "-t", "1")
    assert sum("-c" in c for c in logcat_calls) == 1
    assert not any("-b" in c for c in logcat_calls)
    assert not any("input" in c and "text" in c for c in state["adb_calls"])
    assert any("uiautomator" in c and c[-1] == "/dev/tty" for c in state["adb_calls"])

    summary = json.loads(evidence.summary_path.read_text(encoding="utf-8"))
    assert summary["verdicts"] == {
        "reader_hold": EXPECTED_STATUSES[scenario][0],
        "tap_to_origin": EXPECTED_STATUSES[scenario][1],
        "tag_leak": EXPECTED_STATUSES[scenario][2],
    }
    assert summary["worker_origin"] == ORIGIN
    assert summary["places"] == [PHONE_PLACE, CAMERA_PLACE]
    assert summary["card_source"] == "operator"
    assert summary["notes"]["stale_tabs_closed"] == 0
    assert summary["notes"]["nfc_permission_grant"] == "nfc granted for the site's address before the page was opened"
    assert FAKE_SERIAL not in json.dumps(summary)


def test_happy_path_artifacts_and_samples(tmp_path: Path) -> None:
    result, _, evidence, _ = _run_scenario(tmp_path, scenario="happy")

    assert [round(sample.elapsed_s, 3) for sample in result.samples] == [0.0, 5.0, 10.0]
    assert all(sample.is_held() for sample in result.samples)
    samples = read_jsonl(evidence.samples_path)
    assert [s["phase"] for s in samples] == ["hold", "hold", "hold"]
    assert all(s["held"] is True for s in samples)
    assert len(result.screenshots) == 4
    assert [p.name for p in result.screenshots] == [
        "00-initial.png",
        "01-after-permission.png",
        "02-hold-end.png",
        "03-after-tap.png",
    ]
    assert all(p.read_bytes().startswith(PNG_MAGIC) for p in result.screenshots)
    assert "POST /login 200 OK" in evidence.worker_log_path.read_text(encoding="utf-8")
    logcat_text = evidence.logcat_path.read_text(encoding="utf-8")
    assert "disableReaderMode" in logcat_text
    assert "1765610399.900" not in logcat_text
    assert "example.org/old" not in logcat_text, "a dispatch logged before the mark must not count"


def test_permission_prompt_is_answered_with_allow_and_never_block(tmp_path: Path) -> None:
    _, _, _, state = _run_scenario(tmp_path, scenario="happy", permission_prompt=True)
    assert state["taps"] == [("tap", "200", "230"), ("tap", "700", "1250")]


def test_hold_drop_is_reported_with_the_first_failing_sample(tmp_path: Path) -> None:
    result, verdicts, _, _ = _run_scenario(tmp_path, scenario="hold_dropped")
    failure = verdicts[0]["evidence"]["first_failure"]
    assert failure["elapsed_s"] == 5.0
    assert failure["foreground_app"] == "com.example.launcher"
    assert failure["page"]["hold_state"] == "lost"
    assert verdicts[0]["evidence"]["samples_held"] == 1
    assert result.verdict_tag_leak.reason.startswith("foreground left")


def test_leak_evidence_names_the_leaking_app_and_is_redacted(tmp_path: Path) -> None:
    result, _, evidence, _ = _run_scenario(tmp_path, scenario="leak_external")
    leak = result.verdict_tag_leak
    assert leak.evidence["external_targets"] == ["com.example.wallet"]
    assert leak.evidence["dispatch_events"][0]["target_component"] == "com.example.wallet/.MainActivity"
    assert result.verdict_tap_to_origin.status == "inconclusive"

    logcat_text = evidence.logcat_path.read_text(encoding="utf-8")
    assert FAKE_SERIAL not in logcat_text
    assert "192.0.2.10" not in logcat_text
    assert "<REDACTED_SERIAL>" in logcat_text
    assert "<REDACTED_IP>" in logcat_text
    assert "com.example.wallet" in logcat_text

    text_files = [p for p in evidence.run_dir.rglob("*") if p.is_file() and p.suffix != ".png"]
    everything = "".join(p.read_text(encoding="utf-8") for p in text_files)
    # verdicts, samples, the lines about NFC, the window's text, the Worker's log, the summary
    assert len(text_files) == 6
    assert FAKE_SERIAL not in everything
    assert "192.0.2.10" not in everything
    # the window's own text (issue #189) holds the same line, masked the same way
    assert "<REDACTED_SERIAL>" in evidence.logcat_window_path.read_text(encoding="utf-8")


def test_os_dispatch_to_chrome_as_intent_fails_both_tap_and_leak_verdicts(tmp_path: Path) -> None:
    result, _, _, _ = _run_scenario(tmp_path, scenario="os_dispatch")
    assert result.verdict_tap_to_origin.status == "fail"
    assert "did not come from the page's reader" in result.verdict_tap_to_origin.reason
    assert result.verdict_tag_leak.status == "fail"
    assert "dispatched the tag as an intent" in result.verdict_tag_leak.reason
    assert result.verdict_tag_leak.evidence["external_targets"] == []


def test_no_tap_is_inconclusive_not_a_pass(tmp_path: Path) -> None:
    result, _, _, _ = _run_scenario(tmp_path, scenario="no_tap")
    assert result.verdict_tap_to_origin.status == "inconclusive"
    assert result.verdict_tag_leak.status == "inconclusive"
    assert result.verdict_tag_leak.passed is False


def test_a_log_that_witnessed_nothing_leaves_the_leak_verdict_unjudged_through_the_session(tmp_path: Path) -> None:
    """Finding 1. The tap arrived (the page and the Worker saw it); Android's log said nothing about NFC."""
    lead = "a tap was observed, but Android's log cannot witness that no tag was dispatched to any app: "
    named = "; the phone's NFC logging flags as read under the lease: " + FAKE_NFC_LOGGING_SUMMARY
    for scenario, cause, flags_read in (
        ("quiet_log", "its 1 line(s) after the mark are not about NFC", True),
        ("empty_log", "nothing was logged after the mark", True),
        ("failed_log", "it could not be read (adb ['shell', 'logcat', '-d', '-v'] failed (rc=1): " + LOG_READ_FAILURE + ")", False),
    ):
        result, verdicts, evidence, _ = _run_scenario(tmp_path / scenario, scenario=scenario)

        assert result.verdict_tap_to_origin.status == "pass", scenario
        leak = result.verdict_tag_leak
        assert leak.status == "inconclusive" and leak.passed is False, scenario
        # a window that was read and says nothing names the phone's NFC logging flags; an unread one does not
        assert leak.reason == lead + cause + (named if flags_read else ""), scenario
        assert (leak.evidence["nfc_logging_flags"] is not None) is flags_read, scenario
        assert leak.evidence["no_dispatch_witness"] == "", scenario
        summary = json.loads(evidence.summary_path.read_text(encoding="utf-8"))
        assert summary["verdicts"]["tag_leak"] == "inconclusive", scenario
        assert (summary["notes"]["nfc_logging_flags"] is not None) is flags_read, scenario
        assert verdicts[2]["status"] == "inconclusive", scenario


def test_an_unread_worker_log_counts_no_card_request_as_the_tap(tmp_path: Path) -> None:
    """Finding 1. A card request older than the run sits in the Worker's log; the read of it fails."""
    detail = "the Worker's request log could not be read (exit 1): dev: cannot read the log file: permission denied"

    # the log could not be read before the tap: nothing in it can be told new, and nothing is written as the tap's
    result, verdicts, evidence, _ = _run_scenario(tmp_path / "before", scenario="log_before_unreadable")
    assert result.verdict_tap_to_origin.status == "inconclusive"
    assert result.verdict_tap_to_origin.evidence["worker_saw_card"] is False
    assert verdicts[1]["evidence"]["worker_card_requests"] == []
    assert result.verdict_tap_to_origin.reason == (
        f"the local Worker's ({ORIGIN}) request log was not read before the tap ({detail}), "
        "so a card request of the tap cannot be told from the ones older than the tap"
    )
    assert evidence.worker_log_path.read_text(encoding="utf-8") == ""
    # the page and a sound Android log still witness the tap
    assert result.verdict_tag_leak.status == "pass"

    # the log was read before the tap and could not be read again during the tap window
    result, verdicts, evidence, _ = _run_scenario(tmp_path / "during", scenario="log_after_unreadable")
    assert result.verdict_tap_to_origin.status == "inconclusive"
    assert verdicts[1]["evidence"]["worker_card_requests"] == []
    assert "was not read during the tap window (" in result.verdict_tap_to_origin.reason
    assert "POST /login" not in evidence.worker_log_path.read_text(encoding="utf-8")
    assert result.verdict_tag_leak.status == "pass"


def test_the_summary_says_what_the_leak_verdict_rested_on(tmp_path: Path) -> None:
    """Finding 1. Run 7's summary said "pass" and not that the log it rested on held no line about NFC."""
    def summary(scenario: str) -> dict[str, Any]:
        _, _, evidence, _ = _run_scenario(tmp_path / scenario, scenario=scenario)
        return json.loads(evidence.summary_path.read_text(encoding="utf-8"))

    happy = summary("happy")["notes"]
    assert happy["worker_log_read_error"] == ""
    assert _without_clear_stamps(happy["tag_leak_witness"]) == {
        "logcat_read_ok": True,
        "logcat_read_error": "",
        "logcat_window_lines": 1,
        "logcat_nfc_lines": 1,
        "logcat_mark": 1765610400.0,
        "no_dispatch_witness": "android logcat",
        "logcat_read_bound": "mark",
        "logcat_cleared": True,
        "logcat_clear_output": "",
        "logcat_mark_read_ok": True,
        "logcat_mark_read": "1765610400.000 1000 1001 I NfcService: enableReaderMode flags=0x8f",
    }

    quiet = summary("quiet_log")
    assert quiet["verdicts"]["tag_leak"] == "inconclusive"
    assert _without_clear_stamps(quiet["notes"]["tag_leak_witness"]) == {
        "logcat_read_ok": True,
        "logcat_read_error": "",
        "logcat_window_lines": 1,
        "logcat_nfc_lines": 0,
        "logcat_mark": 1765610400.0,
        "no_dispatch_witness": "",
        "logcat_read_bound": "mark",
        "logcat_cleared": True,
        "logcat_clear_output": "",
        "logcat_mark_read_ok": True,
        "logcat_mark_read": "1765610400.000 1000 1001 I NfcService: enableReaderMode flags=0x8f",
    }

    failed = summary("failed_log")["notes"]["tag_leak_witness"]
    assert failed["logcat_read_ok"] is False
    assert failed["logcat_read_error"].endswith(LOG_READ_FAILURE)
    assert failed["no_dispatch_witness"] == ""
    assert failed["logcat_cleared"] is True and failed["logcat_read_bound"] == "mark"

    assert "before the tap (" in summary("log_before_unreadable")["notes"]["worker_log_read_error"]
    assert "during the tap window (" in summary("log_after_unreadable")["notes"]["worker_log_read_error"]


def _without_clear_stamps(witness: dict[str, Any]) -> dict[str, Any]:
    """The leak verdict's witness without `logcat_cleared_at`, which is the clock of the run and is checked apart."""
    return {key: value for key, value in witness.items() if key != "logcat_cleared_at"}


STAMP = r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z"


def test_the_log_is_cleared_once_before_the_mark_and_the_summary_records_it(tmp_path: Path) -> None:
    """Issue #189. Every hardware run kept a window of the same 526 lines: the mark was 0.0 each time, and the
    "window" was a tail of the log. The log is now cleared under the lease before the mark is taken."""
    _, verdicts, evidence, state = _run_scenario(tmp_path, scenario="happy")

    logcat_calls = [c for c in state["adb_calls"] if c[:2] == ("shell", "logcat")]
    # once, the default buffers only (no -b), and nothing between the clear and the mark read
    assert logcat_calls[0] == ("shell", "logcat", "-c")
    assert logcat_calls[1] == ("shell", "logcat", "-d", "-v", "epoch", "-t", "1")
    assert sum("-c" in c for c in logcat_calls) == 1
    # the window is read since the mark that was taken after the clear
    assert ("shell", "logcat", "-d", "-v", "epoch", "-T", "1765610400.000") in logcat_calls

    witness = json.loads(evidence.summary_path.read_text(encoding="utf-8"))["notes"]["tag_leak_witness"]
    assert witness["logcat_cleared"] is True
    assert re.fullmatch(STAMP, witness["logcat_cleared_at"])
    # the clear is stamped before the first verdict of the run was recorded
    assert witness["logcat_cleared_at"] <= verdicts[0]["ts"]
    assert witness["logcat_mark"] == 1765610400.0


def test_a_refused_clear_does_not_stop_the_run_and_the_summary_says_so(tmp_path: Path) -> None:
    """Issue #189. A phone that refuses the clear is recorded as not cleared; the mark alone then bounds the window."""
    result, _, evidence, _ = _run_scenario(tmp_path, scenario="refused_clear")

    assert (result.verdict_reader_hold.status, result.verdict_tap_to_origin.status, result.verdict_tag_leak.status) == (
        "pass",
        "pass",
        "pass",
    )
    witness = json.loads(evidence.summary_path.read_text(encoding="utf-8"))["notes"]["tag_leak_witness"]
    assert witness["logcat_cleared"] is False
    assert re.fullmatch(STAMP, witness["logcat_cleared_at"])
    assert witness["logcat_mark"] == 1765610400.0
    # nothing from before the mark is in the kept lines, clear or no clear
    assert "example.org/old" not in evidence.logcat_path.read_text(encoding="utf-8")


def test_a_window_without_a_mark_is_read_whole_and_the_record_says_what_the_phone_answered(tmp_path: Path) -> None:
    """Issue #189. The mark read of every hardware run gave no timestamp, and no record kept what it had answered.
    The fake phone answers it with a buffer's heading: the window is then the whole buffer, which is the window of
    the run because the log was cleared first, and the record says both."""
    _, verdicts, evidence, state = _run_scenario(
        tmp_path,
        scenario="happy",
        logcat_replies={"mark": CommandResult(0, "--------- beginning of main\n", "")},
    )

    logcat_calls = [c for c in state["adb_calls"] if c[:2] == ("shell", "logcat")]
    assert logcat_calls[:2] == [("shell", "logcat", "-c"), ("shell", "logcat", "-d", "-v", "epoch", "-t", "1")]
    assert ("shell", "logcat", "-d", "-v", "epoch") in logcat_calls, "the whole buffer, bounded by nothing"
    assert not any("-T" in c or "-t" in c for c in logcat_calls[2:])

    witness = json.loads(evidence.summary_path.read_text(encoding="utf-8"))["notes"]["tag_leak_witness"]
    assert witness["logcat_mark"] == 0.0
    assert witness["logcat_read_bound"] == "whole buffer"
    assert witness["logcat_mark_read"] == "--------- beginning of main"
    assert witness["logcat_mark_read_ok"] is True
    assert witness["logcat_cleared"] is True and witness["logcat_clear_output"] == ""
    # the cleared buffer holds the mark's line and the tap's: two lines about NFC, no dispatch, a sound window
    assert (witness["logcat_window_lines"], witness["logcat_nfc_lines"]) == (2, 2)
    assert witness["no_dispatch_witness"] == "android logcat"
    assert verdicts[2]["status"] == "pass"
    # the verdict's evidence holds the same fields as the summary
    assert {key: verdicts[2]["evidence"][key] for key in LEAK_WITNESS_KEYS} == witness


def test_the_mark_read_and_the_clear_keep_the_phones_own_answer_masked(tmp_path: Path) -> None:
    """Issue #189. What the phone answered to the clear and to the mark read is in the evidence, on one line each,
    masked like every other capture. The values are synthetic: a serial, two test addresses, and a run of hex that
    counts bytes."""
    serial, logged, refused = FAKE_SERIAL, "192.0.2.10", "203.0.113.7"
    counted = "000102030405060708090A0B0C0D0E0F"
    _, _, evidence, _ = _run_scenario(
        tmp_path,
        scenario="happy",
        logcat_replies={
            "clear": CommandResult(1, "", f"logcat: clear refused for {serial} at {refused} token={counted}\n"),
            "mark": CommandResult(
                0,
                f"1765610400.000 1000 1001 I NfcService: enableReaderMode flags=0x8f from {logged} serial={serial}\n",
                "",
            ),
        },
    )

    witness = json.loads(evidence.summary_path.read_text(encoding="utf-8"))["notes"]["tag_leak_witness"]
    assert witness["logcat_cleared"] is False
    assert witness["logcat_clear_output"] == (
        "logcat: clear refused for <REDACTED_SERIAL> at <REDACTED_IP> token=<hex redacted>"
    )
    assert witness["logcat_mark_read"] == (
        "1765610400.000 1000 1001 I NfcService: enableReaderMode flags=0x8f from <REDACTED_IP> serial=<REDACTED_SERIAL>"
    )
    assert witness["logcat_mark"] == 1765610400.0, "the mark is the time of the first line of the answer"
    assert witness["logcat_mark_read_ok"] is True
    assert witness["logcat_read_bound"] == "mark"
    text_files = [p for p in evidence.run_dir.rglob("*") if p.is_file() and p.suffix != ".png"]
    everything = "".join(p.read_text(encoding="utf-8") for p in text_files)
    for raw in (serial, logged, refused, counted):
        assert raw not in everything, raw
    assert witness["logcat_mark_read"] in evidence.verdicts_path.read_text(encoding="utf-8")


# A line of Android's log with an address, a MAC, a serial, a long identifier, a token and the tap's address in it.
# Every value is synthetic: a test address, a locally administered MAC, a made-up serial, a run of hex that counts
# bytes, and the card parameters the evidence tests have always used.
WINDOW_SENSITIVE_LINE = (
    "1765610406.200 1000 999 I WifiService: client 02:11:22:33:44:55 connected to 198.51.100.7 "
    f"({FAKE_SERIAL}) uid=04AABBCCDDEE80 token=000102030405060708090A0B0C0D0E0F "
    "url=https://example.com/?p=00112233445566778899aabbccddeeff&c=0011223344556677"
)
WINDOW_SENSITIVE_MASKED = (
    "1765610406.200 1000 999 I WifiService: client <REDACTED_MAC> connected to <REDACTED_IP> "
    "(<REDACTED_SERIAL>) uid=<hex redacted> token=<hex redacted> "
    "url=https://example.com/?p=<REDACTED_CARD_DATA>&c=<REDACTED_CARD_DATA>"
)


def _filler_lines(count: int) -> list[str]:
    """`count` log lines about nothing in particular, each with its own time after the mark."""
    return [
        f"17656104{10 + i // 1000}.{i % 1000:03d} 1000 999 I ActivityManager: line {i}" for i in range(count)
    ]


def test_the_windows_text_is_kept_masked_and_bounded(tmp_path: Path) -> None:
    """Issue #189. The runs 8 to 11 kept the counts of their window and not its text, so no question about their
    lines can be answered now. The window's lines are kept with the run, masked, bounded in size, and the summary
    says when the text was cut."""
    keep = LOGCAT_WINDOW_KEEP_LINES
    window = [
        POST_TAP_LOGCAT["happy"][0],
        WINDOW_SENSITIVE_LINE,
        *_filler_lines(keep + 7),
        "1765610415.999 1000 999 I ActivityManager: the last line of the window",
    ]
    assert len(window) == keep + 10
    _, verdicts, evidence, _ = _run_scenario(
        tmp_path, scenario="happy", logcat_replies={"window": CommandResult(0, "\n".join(window) + "\n", "")}
    )

    assert verdicts[2]["status"] == "pass"
    text = evidence.logcat_window_path.read_text(encoding="utf-8")
    kept = text.splitlines()
    assert len(kept) == keep + 1, "the first lines of the window, and one line that says the rest was not kept"
    assert kept[0] == "1765610406.000 1000 1001 I NfcService: disableReaderMode", "timestamps stay"
    assert kept[1] == WINDOW_SENSITIVE_MASKED
    assert kept[2].startswith("1765610410.000 1000 999 I ActivityManager: line 0")
    assert kept[-1] == f"... logcat window cut: the first {keep} of {keep + 10} lines kept, the last 10 not"
    assert "the last line of the window" not in text
    for raw in (
        "02:11:22:33:44:55",
        "198.51.100.7",
        FAKE_SERIAL,
        "04AABBCCDDEE80",
        "000102030405060708090A0B0C0D0E0F",
        "00112233445566778899aabbccddeeff",
        "0011223344556677",
    ):
        assert raw not in text, raw

    summary = json.loads(evidence.summary_path.read_text(encoding="utf-8"))
    assert summary["notes"]["logcat_window_text"] == {"file": "logcat-window.txt", "lines": keep + 10, "kept": keep, "cut": True}
    assert summary["artifacts"]["logcat_window"] == "logcat-window.txt"
    # the witness counts the whole window, not the text that was kept
    assert summary["notes"]["tag_leak_witness"]["logcat_window_lines"] == keep + 10
    assert summary["notes"]["tag_leak_witness"]["logcat_nfc_lines"] == 1


def test_an_empty_or_unread_window_writes_an_empty_text_and_the_summary_says_which(tmp_path: Path) -> None:
    """Issue #189. The file of the window's text always exists; the summary tells a window that held nothing from one
    that could not be read."""
    empty = _run_scenario(tmp_path, scenario="empty_log")
    assert empty[2].logcat_window_path.read_text(encoding="utf-8") == ""
    empty_notes = json.loads(empty[2].summary_path.read_text(encoding="utf-8"))["notes"]
    assert empty_notes["logcat_window_text"] == {"file": "logcat-window.txt", "lines": 0, "kept": 0, "cut": False}
    assert empty_notes["tag_leak_witness"]["logcat_read_ok"] is True

    unread = _run_scenario(tmp_path, scenario="failed_log")
    assert unread[2].logcat_window_path.read_text(encoding="utf-8") == ""
    unread_notes = json.loads(unread[2].summary_path.read_text(encoding="utf-8"))["notes"]
    assert unread_notes["logcat_window_text"] == {"file": "logcat-window.txt", "lines": 0, "kept": 0, "cut": False}
    assert unread_notes["tag_leak_witness"]["logcat_read_ok"] is False


def test_a_silent_window_names_the_phones_nfc_logging_flags_and_writes_nothing(tmp_path: Path) -> None:
    """Issue #189. A window that was read and says nothing about NFC cannot show that nothing was dispatched, and
    the runs 8 to 11 cannot say whether the phone was logging its NFC service at all. The verdict then names what
    decides that, read under the lease, and stays `inconclusive`. Every answer of the fake phone is synthetic."""
    _, verdicts, evidence, state = _run_scenario(tmp_path, scenario="quiet_log")

    assert verdicts[2]["status"] == "inconclusive" and verdicts[2]["passed"] is False
    assert verdicts[2]["reason"] == (
        "a tap was observed, but Android's log cannot witness that no tag was dispatched to any app: "
        "its 1 line(s) after the mark are not about NFC; "
        "the phone's NFC logging flags as read under the lease: " + FAKE_NFC_LOGGING_SUMMARY
    )
    assert verdicts[2]["evidence"]["nfc_logging_flags"] == _fake_flag_record()
    summary = json.loads(evidence.summary_path.read_text(encoding="utf-8"))
    assert summary["notes"]["nfc_logging_flags"] == _fake_flag_record()

    calls = [" ".join(c) for c in state["adb_calls"]]
    # three reads, once each: the service's own record, the named properties and settings, the buffer sizes
    reads = [c for c in calls if "mLog" in c or "getprop $k" in c or "logcat -g" in c]
    assert reads == ["shell " + NFC_SERVICE_LOGGING_COMMAND, "shell " + nfc_logging_flags_command(), "shell logcat -g"]
    # and nothing written by the step: the clear stays the one write to the log of the run, and it came before
    assert sum("logcat -c" in c for c in calls) == 1
    first_read = calls.index(reads[0])
    written = ("setprop", "settings put", "settings delete", "reboot", "pm clear", "logcat -c")
    assert not any(word in call for call in calls[first_read:] for word in written)


def test_flags_that_could_not_be_read_are_said_so_and_the_verdict_goes_on(tmp_path: Path) -> None:
    """Issue #189. A refused read of the flags is in the reason and in the evidence, masked; nothing is invented."""
    _, verdicts, evidence, _ = _run_scenario(
        tmp_path,
        scenario="quiet_log",
        flags_replies={
            "service": CommandResult(1, "", "dumpsys: Permission denied (SYNTHSERIAL99)\n"),
            "sizes": CommandResult(2, "", "logcat: Unable to open log device!\n"),
        },
    )

    assert verdicts[2]["status"] == "inconclusive"
    assert verdicts[2]["reason"] == (
        "a tap was observed, but Android's log cannot witness that no tag was dispatched to any app: "
        "its 1 line(s) after the mark are not about NFC; "
        "the phone's NFC logging flags as read under the lease: dumpsys nfc: no line about logging; "
        "properties: log.tag.Nfc=<unset>, log.tag.NfcService=<unset>, log.tag.NfcDispatcher=<unset>, "
        "persist.log.tag.Nfc=<unset>, persist.nfc.debug=<unset>, persist.nfc.verbose=1, "
        "persist.sys.nfc.verbose_logging=<unset>, ro.debuggable=0, ro.build.type=user, ro.build.version.release=13; "
        "settings: global.verbose_logging=<unset>, secure.verbose_logging=<unset>; buffers: not reported; "
        "not read: dumpsys nfc (exit 1): dumpsys: Permission denied (<REDACTED_SERIAL>); "
        "logcat -g (exit 2): logcat: Unable to open log device!"
    )
    record = verdicts[2]["evidence"]["nfc_logging_flags"]
    assert record["service_lines"] == [] and record["buffer_lines"] == []
    assert record["errors"] == [
        "dumpsys nfc (exit 1): dumpsys: Permission denied (<REDACTED_SERIAL>)",
        "logcat -g (exit 2): logcat: Unable to open log device!",
    ]
    assert "SYNTHSERIAL99" not in evidence.verdicts_path.read_text(encoding="utf-8")
    assert "SYNTHSERIAL99" not in evidence.summary_path.read_text(encoding="utf-8")


SCREENSHOT_NAMES = ["00-initial.png", "01-after-permission.png", "02-hold-end.png", "03-after-tap.png"]


def _card_data(*, hidden: int = 0, remaining: int = 0, visibility: str = "visible", fails: bool = False) -> Any:
    """A page's answers to the harness's card-data scan; `fails` is a page that cannot be asked."""

    def handler(_port: int, expression: str, _prefix: str | None) -> dict[str, Any]:
        if fails:
            raise CdpError("no live page tab under http://127.0.0.1:8895 (probed 2)")
        if is_card_data_restore(expression):
            value: dict[str, Any] = {"restored": True}
        else:
            value = {"visibility": visibility, "hidden": hidden, "remaining": remaining}
        return {"url": "", "value": json.dumps(value)}

    return handler


def _shots(evidence: EvidenceRun) -> list[dict[str, Any]]:
    return json.loads(evidence.summary_path.read_text(encoding="utf-8"))["notes"]["screenshots"]


def _look(*, hidden: int = 0, remaining: int = 0, visibility: str = "visible", fails: bool = False) -> dict[str, Any]:
    """What a page answers to one look of a capture; `fails` is a page that cannot be asked at that look."""
    return {"visibility": visibility, "hidden": hidden, "remaining": remaining, "fails": fails}


def _card_data_by_look(answer_of_look: Any) -> Any:
    """A page whose answer to the harness's card-data scan depends on the look.

    `answer_of_look(look)` is the answer to the look of a capture, counted from 1; a capture's looks start
    after the restore that ended the last one.
    """

    def handler(_port: int, expression: str, _prefix: str | None) -> dict[str, Any]:
        if is_card_data_restore(expression):
            looks[:] = [0]
            return {"url": "", "value": json.dumps({"restored": True})}
        looks[0] += 1
        answer = answer_of_look(looks[0])
        if answer.get("fails"):
            raise CdpError("no live page tab under http://127.0.0.1:8895 (probed 2)")
        return {"url": "", "value": json.dumps(answer)}

    looks = [0]
    return handler


def test_every_capture_hides_what_the_page_shows_of_the_card_first(tmp_path: Path) -> None:
    """Finding 2. The login page shows a card's keys after a tap; a screenshot keeps pixels."""
    result, _, evidence, state = _run_scenario(tmp_path, scenario="happy", card_data_handler=_card_data(hidden=3))

    assert [p.name for p in result.screenshots] == SCREENSHOT_NAMES
    assert _shots(evidence) == [
        {"name": name, "written": True, "card_data_hidden": 3, "card_data_scans": 2} for name in SCREENSHOT_NAMES
    ]
    # each capture: the page is asked to hide, the harness settles, the page is asked again, the screen is
    # captured, and the page is asked to show again
    assert state["captures"] == ["scan", "scan", "capture", "restore"] * 4
    assert state["taps"] == [("tap", "200", "230")]


def test_no_image_is_written_while_card_data_is_still_shown(tmp_path: Path) -> None:
    """Finding 2: what could not be hidden is not captured, and the summary says so."""
    result, verdicts, evidence, state = _run_scenario(tmp_path, scenario="happy", card_data_handler=_card_data(hidden=2, remaining=1))

    assert result.screenshots == ()
    assert not list(evidence.run_dir.rglob("*.png"))
    assert _shots(evidence) == [
        {"name": name, "written": False, "reason": "1 element(s) with card data could not be hidden"}
        for name in SCREENSHOT_NAMES
    ]
    assert state["captures"] == ["scan", "restore"] * 4, "nothing is captured, and the page is still asked to show it again"
    assert [v["status"] for v in verdicts] == ["pass", "pass", "pass"], "the verdicts do not rest on the images"


def test_no_image_is_written_when_the_page_cannot_be_asked_or_is_not_in_front(tmp_path: Path) -> None:
    """Finding 2: without the page's answer the harness does not know what the screen shows."""
    _, _, evidence, state = _run_scenario(tmp_path / "unreadable", scenario="happy", card_data_handler=_card_data(fails=True))
    assert _shots(evidence) == [
        {
            "name": name,
            "written": False,
            "reason": "the page could not be read before the capture: no live page tab under http://127.0.0.1:8895 (probed 2)",
        }
        for name in SCREENSHOT_NAMES
    ]
    assert state["captures"] == ["scan"] * 4, "a page that could not be asked to hide is not asked to show again"

    _, _, evidence, state = _run_scenario(tmp_path / "hidden", scenario="happy", card_data_handler=_card_data(visibility="hidden"))
    assert _shots(evidence) == [
        {"name": name, "written": False, "reason": "the page is not the visible tab, and the harness does not know what is in front of it"}
        for name in SCREENSHOT_NAMES
    ]
    assert state["captures"] == ["scan", "restore"] * 4


def test_a_failed_capture_is_said_and_the_page_is_still_asked_to_show_again(tmp_path: Path) -> None:
    """Finding 2: a screen that cannot be captured is recorded, and the page is never left hidden."""
    result, _, evidence, state = _run_scenario(
        tmp_path, scenario="happy", card_data_handler=_card_data(hidden=1), screenshot_is_png=False
    )

    assert result.screenshots == ()
    assert _shots(evidence) == [
        {"name": name, "written": False, "reason": "the screen could not be captured: screencap did not return a PNG image (got 7 bytes)"}
        for name in SCREENSHOT_NAMES
    ]
    assert state["captures"] == ["scan", "scan", "capture", "restore"] * 4


def test_keys_the_page_renders_inside_the_settle_are_hidden_before_the_image_is_written(tmp_path: Path) -> None:
    """Second review finding 2. The page renders its keys after the Worker's answer, which the harness does not
    wait for: they can land between the first look and the capture, so the page is looked at again after the
    settle, and what it shows by then is hidden before a third look lets the capture through."""

    def page(look: int) -> dict[str, Any]:
        return _look(hidden=1) if look == 1 else _look(hidden=6)

    result, _, evidence, state = _run_scenario(tmp_path, scenario="happy", card_data_handler=_card_data_by_look(page))

    assert [p.name for p in result.screenshots] == SCREENSHOT_NAMES
    assert _shots(evidence) == [
        {"name": name, "written": True, "card_data_hidden": 6, "card_data_scans": 3} for name in SCREENSHOT_NAMES
    ]
    # looked at, settled, looked at again (new data, hidden), settled again, looked at once more, captured
    assert state["captures"] == ["scan", "scan", "scan", "capture", "restore"] * 4


def test_no_image_is_written_while_the_page_keeps_showing_new_card_data(tmp_path: Path) -> None:
    """Second review finding 2: a page that shows new card data at every look is not captured, and the summary
    says why; the verdicts do not rest on the images."""
    result, verdicts, evidence, state = _run_scenario(
        tmp_path, scenario="happy", card_data_handler=_card_data_by_look(lambda look: _look(hidden=5 * look - 4))
    )

    assert result.screenshots == ()
    assert not list(evidence.run_dir.rglob("*.png"))
    assert _shots(evidence) == [
        {
            "name": name,
            "written": False,
            "reason": "the page kept showing new card data at every look before the capture "
            "(1, 6 and 11 element(s) hidden): no image is written",
        }
        for name in SCREENSHOT_NAMES
    ]
    assert state["captures"] == ["scan", "scan", "scan", "restore"] * 4, "three looks, no capture, and the page is asked to show again"
    assert [v["status"] for v in verdicts] == ["pass", "pass", "pass"]


@pytest.mark.parametrize("second", [_look(hidden=5, remaining=1), _look(hidden=1, remaining=1)])
def test_card_data_that_appears_inside_the_settle_and_cannot_be_hidden_is_not_captured(tmp_path: Path, second: dict[str, Any]) -> None:
    """Second review finding 2: the second look is judged like the first, whether or not the count grew."""

    def page(look: int) -> dict[str, Any]:
        return _look(hidden=1) if look == 1 else second

    result, _, evidence, state = _run_scenario(tmp_path, scenario="happy", card_data_handler=_card_data_by_look(page))

    assert result.screenshots == ()
    assert _shots(evidence) == [
        {"name": name, "written": False, "reason": "1 element(s) with card data could not be hidden"} for name in SCREENSHOT_NAMES
    ]
    assert state["captures"] == ["scan", "scan", "restore"] * 4


def test_no_image_is_written_when_the_page_cannot_be_looked_at_again_after_the_settle(tmp_path: Path) -> None:
    """Second review finding 2: without the page's second answer the harness does not know what the screen shows."""
    result, _, evidence, state = _run_scenario(
        tmp_path, scenario="happy", card_data_handler=_card_data_by_look(lambda look: _look(hidden=1, fails=look == 2))
    )

    assert result.screenshots == ()
    assert _shots(evidence) == [
        {
            "name": name,
            "written": False,
            "reason": "the page could not be read again before the capture: no live page tab under http://127.0.0.1:8895 (probed 2)",
        }
        for name in SCREENSHOT_NAMES
    ]
    assert state["captures"] == ["scan", "scan", "restore"] * 4


@pytest.mark.parametrize(("gone_at", "captures"), [(2, ["scan", "scan", "restore"]), (3, ["scan", "scan", "scan", "restore"])])
def test_no_image_is_written_when_the_page_stopped_being_the_visible_tab_inside_the_settle(
    tmp_path: Path, gone_at: int, captures: list[str]
) -> None:
    """Second review finding 2: something else came in front after the first look, at the second look or at the third."""

    def page(look: int) -> dict[str, Any]:
        return _look(hidden=2 * look, visibility="hidden" if look == gone_at else "visible")

    result, _, evidence, state = _run_scenario(tmp_path, scenario="happy", card_data_handler=_card_data_by_look(page))

    assert result.screenshots == ()
    assert _shots(evidence) == [
        {"name": name, "written": False, "reason": "the page is not the visible tab, and the harness does not know what is in front of it"}
        for name in SCREENSHOT_NAMES
    ]
    assert state["captures"] == captures * 4


def test_screenshots_of_the_fake_stack_are_hidden_before_capture_through_the_real_module(tmp_path: Path) -> None:
    """Finding 2, through the real module and the real DevTools program: the page is looked at twice before each capture."""
    stack, status = _stack_with_status(tmp_path)
    ev_base = tmp_path / "evidence"

    page = FakeTab("1", f"{stack.worker_origin}/login", _fake_page_after_mark(stack), after_open=True, card_data_hidden=2)
    with FakeCdpServer("", tabs=[page], is_opened=lambda: _page_opened(stack)) as cdp:
        try:
            proc = _run_hil_module(
                stack,
                "--hil",
                "--worker-port=0",
                "--hold-seconds",
                "0.2",
                "--sample-interval",
                "0.1",
                "--tap-timeout",
                "5",
                "--cdp-port",
                str(cdp.port),
                f"--evidence-dir={ev_base}",
                "--bench-lock=" + str(tmp_path / "lock"),
                *_local_cli(stack),
            )
        finally:
            status.close()

    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "3 passed" in proc.stdout
    run_dir = next(iter(ev_base.glob("run-*")))
    assert len(list((run_dir / "screenshots").glob("*.png"))) == 4
    summary = json.loads((run_dir / "summary.json").read_text(encoding="utf-8"))
    assert summary["notes"]["screenshots"] == [
        {"name": name, "written": True, "card_data_hidden": 2, "card_data_scans": 2} for name in SCREENSHOT_NAMES
    ]
    tab = cdp.tabs[0]
    assert (tab.card_data_scans, tab.card_data_restores) == (8, 4), "two looks at the page for each of the four captures"


def test_a_card_that_is_not_presented_fails_the_tap_and_leaves_the_leak_unjudged() -> None:
    cause = "the card's stored message carries a plain-http address, which the login page refuses"

    tap = evaluate_tap_to_origin(None, [], expected_origin=ORIGIN, not_presented=cause)
    assert tap.status == "fail" and tap.passed is False
    assert tap.reason == f"the card was not presented, so no tap could arrive: {cause}"
    assert tap.evidence["not_presented"] == cause

    leak = evaluate_tag_leak(_logcat(), None, [], foreground_after_tap="", not_presented=cause)
    assert leak.status == "inconclusive" and leak.passed is False
    assert leak.reason == f"not judged, no tag was presented: {cause}"
    # a dispatch that Android logged anyway is a leak, whatever stopped the run
    # a dispatch that Android logged anyway is a leak, whatever stopped the run
    leaked = evaluate_tag_leak(_logcat(*POST_TAP_LOGCAT["leak_external"]), None, [], foreground_after_tap="", not_presented=cause)
    assert leaked.status == "fail"
    # a page state that claims a tag read is not the harness's tap when nothing was presented, even beside a sound log
    claimed = evaluate_tag_leak(_logcat(*POST_TAP_LOGCAT["happy"]), _page(saw_tag=True), [], foreground_after_tap="", not_presented=cause)
    assert claimed.status == "inconclusive" and claimed.passed is False
    assert claimed.reason == f"not judged, no tag was presented: {cause}"


def test_a_tag_whose_address_the_page_refused_is_a_failed_tap_that_quotes_the_page() -> None:
    tap = evaluate_tap_to_origin(None, [], expected_origin=ORIGIN, client_messages=[PAGE_REFUSAL])
    assert tap.status == "fail"
    assert tap.reason == (
        f"the page read the tag and refused its address, so no tap reached the local Worker ({ORIGIN}); "
        f'it reported: "{PAGE_REFUSAL}"'
    )
    assert tap.evidence["page_refused_tag"] is True
    assert tap.evidence["page_client_messages"] == [PAGE_REFUSAL]

    other = "TypeError: cannot read properties of undefined (reading 'serialNumber')"
    tap_other = evaluate_tap_to_origin(None, [], expected_origin=ORIGIN, client_messages=[other])
    assert tap_other.status == "inconclusive", "another report does not decide the verdict"
    assert tap_other.reason == f"neither the page nor the local Worker ({ORIGIN}) observed a card tap; the page reported: \"{other}\""
    assert tap_other.evidence["page_refused_tag"] is False

    # a tap that arrived is a pass; a report beside it is kept as evidence and does not colour the reason
    tap_pass = evaluate_tap_to_origin(_page(saw_tag=True), [_req("POST", "/login")], expected_origin=ORIGIN, client_messages=[other])
    assert tap_pass.status == "pass" and "reported" not in tap_pass.reason
    assert tap_pass.evidence["page_client_messages"] == [other]


def test_the_run_stops_when_the_cards_address_would_be_refused_and_names_the_cause(tmp_path: Path) -> None:
    cause = CardAddressRefusedError(
        "the card's stored message carries a plain-http address (http://plain.example/login?p(len=32, sha256=1a2b3c4d)"
        "&c(len=16, sha256=5e6f7a8b)), which the login page refuses; reburn the card with an https template",
        address="http://plain.example/login?p(len=32, sha256=1a2b3c4d)&c(len=16, sha256=5e6f7a8b)",
    )

    class NeverPresented(OperatorCardSource):
        def present_card(self, timeout_s: float = 45.0) -> PresentationResult:
            raise cause

    result, verdicts, evidence, state = _run_scenario(tmp_path, scenario="no_tap", card_source=NeverPresented())

    assert result.verdict_reader_hold.status == "pass", "the hold window is over before the card is looked at"
    assert result.verdict_tap_to_origin.status == "fail"
    assert result.verdict_tap_to_origin.reason == f"the card was not presented, so no tap could arrive: {cause}"
    assert result.verdict_tag_leak.status == "inconclusive"
    assert result.verdict_tag_leak.reason == f"not judged, no tag was presented: {cause}"
    assert [v["status"] for v in verdicts] == ["pass", "fail", "inconclusive"]
    summary = json.loads(evidence.summary_path.read_text(encoding="utf-8"))
    assert summary["verdicts"] == {"reader_hold": "pass", "tap_to_origin": "fail", "tag_leak": "inconclusive"}
    assert summary["run_stopped"] == "card_address_refused"
    assert summary["notes"]["card_presentation"] == f"NOT presented: {cause}"
    assert "reburn the card with an https template" in result.verdict_tap_to_origin.reason


def test_a_refused_cards_address_reaches_the_verdict_masked_and_whole(tmp_path: Path) -> None:
    """Second review note: the cause carries the address's origin and path, so it is masked like text from
    elsewhere (a run of hex in the path does not survive), and it is not cut before the fix."""
    hex_run = "ab" * 10
    address = f"http://plain.example/{hex_run}/login?p=00112233445566778899aabbccddeeff&c=0011223344556677"
    payload = b"\x03" + address.removeprefix("http://").encode("ascii")  # identifier code 3 is http://
    with pytest.raises(CardAddressRefusedError) as exc_info:
        check_tap_address(bytes([0xD1, 0x01, len(payload)]) + b"U" + payload)
    cause = exc_info.value
    assert str(cause).endswith(TAP_ADDRESS_FIX), "the real sentence, with its fix"
    assert len(str(cause)) > 300, "longer than a report's usual bound"

    class NeverPresented(OperatorCardSource):
        def present_card(self, timeout_s: float = 45.0) -> PresentationResult:
            raise cause

    result, _, evidence, _ = _run_scenario(tmp_path, scenario="no_tap", card_source=NeverPresented())

    reason = result.verdict_tap_to_origin.reason
    assert result.verdict_tap_to_origin.status == "fail"
    assert "plain.example/<hex redacted>/login?p(len=32, sha256=" in reason, "the origin and the shape of the path stay, the run of hex does not"
    assert reason.endswith(TAP_ADDRESS_FIX), "whole: the fix is not cut off"
    written = evidence.summary_path.read_text(encoding="utf-8") + (evidence.run_dir / "verdicts.jsonl").read_text(encoding="utf-8")
    for value in (hex_run, "00112233445566778899aabbccddeeff", "0011223344556677"):
        assert value not in written


def test_a_run_that_is_not_stopped_says_so_in_its_summary(tmp_path: Path) -> None:
    _, _, evidence, _ = _run_scenario(tmp_path, scenario="happy")

    assert json.loads(evidence.summary_path.read_text(encoding="utf-8"))["run_stopped"] == ""


def test_the_summary_keeps_the_options_the_run_resolved(tmp_path: Path) -> None:
    """Review small item: run 7's command line was not kept. A run's evidence now says how it was run."""
    options = {"--hold-seconds": 0.2, "--worker-port": 0, "--local-adb": True, "--board-serial": True}

    _, _, evidence, _ = _run_scenario(tmp_path, scenario="happy", options=options)
    bare = EvidenceRun(tmp_path / "ev-bare")
    _run_scenario(tmp_path, scenario="happy", evidence=bare)

    assert json.loads(evidence.summary_path.read_text(encoding="utf-8"))["options"] == options
    assert json.loads(bare.summary_path.read_text(encoding="utf-8"))["options"] == {}, "nothing is invented"


def test_a_tag_the_page_refused_ends_the_session_as_a_failed_tap_with_the_pages_report(tmp_path: Path) -> None:
    result, verdicts, evidence, _ = _run_scenario(tmp_path, scenario="page_refused")

    assert result.verdict_tap_to_origin.status == "fail"
    assert result.verdict_tap_to_origin.reason == (
        f"the page read the tag and refused its address, so no tap reached the local Worker ({ORIGIN}); "
        f'it reported: "{PAGE_REFUSAL}"'
    )
    assert result.verdict_tag_leak.status == "inconclusive"
    assert result.verdict_tag_leak.reason == (
        "no tap was observed by the page, the Worker, or Android; the leak check has nothing to judge; "
        f'the page reported: "{PAGE_REFUSAL}"'
    )
    assert verdicts[1]["evidence"]["page_client_messages"] == [PAGE_REFUSAL]
    # the report stays in the evidence whole, with the page's stack
    worker_log = evidence.worker_log_path.read_text(encoding="utf-8")
    assert "nfc.js:extractNdefUrl" in worker_log and PAGE_REFUSAL in worker_log


def test_a_report_from_before_the_tap_window_is_not_blamed_on_the_tap(tmp_path: Path) -> None:
    result, _, _, _ = _run_scenario(tmp_path, scenario="old_report")

    assert result.verdict_tap_to_origin.status == "inconclusive"
    assert result.verdict_tap_to_origin.reason == f"neither the page nor the local Worker ({ORIGIN}) observed a card tap"
    assert result.verdict_tap_to_origin.evidence["page_client_messages"] == []
    assert result.verdict_tag_leak.reason == (
        "no tap was observed by the page, the Worker, or Android; the leak check has nothing to judge"
    )


def test_reader_that_never_holds_fails_after_the_start_timeout(tmp_path: Path) -> None:
    clock = _Clock()
    cdp_calls = {"n": 0}

    def adb_handler(_serial: str, args: tuple[str, ...], _binary: bool) -> CommandResult:
        if args[:2] == ("exec-out", "screencap"):
            return CommandResult(0, PNG_MAGIC + b"IMG", "")
        if "dumpsys power" in " ".join(args):
            return CommandResult(0, "mWakefulness=Awake\nisKeyguardShowing=false\n", "")
        return CommandResult(0, "", "")

    def cdp_handler(_port: int, _expr: str, _prefix: str | None) -> dict[str, Any]:
        cdp_calls["n"] += 1
        return _page_reply(hold_state="idle", scan_status="")

    phone = Phone(FAKE_SERIAL, ScriptedPhoneTransport(adb_handler, cdp_handler))
    site = LocalWorkerSite(repo_root=tmp_path, port=8895, phone=phone, runner=_InMemorySiteRunner(lambda: ""))
    evidence = EvidenceRun(tmp_path / "ev-never-held")
    config = HarnessConfig(
        hold_seconds=2.0,
        sample_interval_s=1.0,
        start_timeout_s=2.0,
        start_poll_interval_s=0.5,
        tap_timeout_s=0.5,
        tap_poll_interval_s=0.5,
        permission_wait_s=0.0,
        settle_after_open_s=0.0,
    )
    result = run_phone_reader_hold_session(
        phone=phone,
        site=site,
        card_source=OperatorCardSource(on_prompt=lambda _msg: None),
        evidence=evidence,
        config=config,
        sleep_fn=clock.sleep,
        monotonic_fn=clock.monotonic,
    )
    assert result.verdict_reader_hold.status == "fail"
    assert "0/3 samples held" in result.verdict_reader_hold.reason
    phases = [s["phase"] for s in read_jsonl(evidence.samples_path)]
    assert phases.count("await-hold") == 4
    assert phases.count("hold") == 3
    # the extra three reads: one before the start button is looked for, two in the tap window
    assert cdp_calls["n"] == phases.count("await-hold") + phases.count("hold") + phases.count("before-presentation") + 3
    assert phases.count("before-presentation") > 0, "a page that does not hold the reader is waited for before the card is presented"


def test_stale_tabs_are_closed_and_the_permission_granted_before_the_page_is_opened(tmp_path: Path) -> None:
    order: list[str] = []
    seen: list[tuple[str, str]] = []

    def op_handler(operation: str, params: dict[str, Any]) -> dict[str, Any]:
        seen.append((operation, str(params.get("url_prefix") or params.get("origin"))))
        return {"closed": 2, "stale": 2} if operation == "close_tabs" else {"origin": ORIGIN, "granted": ["nfc"]}

    _, _, evidence, _ = _run_scenario(tmp_path, scenario="happy", cdp_op_handler=op_handler, order=order)

    assert order == ["forward", "close_tabs", "grant", "open", "unforward"]
    assert seen == [("close_tabs", ORIGIN), ("grant", ORIGIN)]
    notes = json.loads(evidence.summary_path.read_text(encoding="utf-8"))["notes"]
    assert notes["stale_tabs_closed"] == 2
    assert notes["nfc_permission_grant"] == "nfc granted for the site's address before the page was opened"


def test_a_refused_permission_grant_stops_the_run_before_the_page_is_opened(tmp_path: Path) -> None:
    """Defect 2: on an address where the permission is still a prompt the page can never arm itself."""
    order: list[str] = []

    def op_handler(operation: str, _params: dict[str, Any]) -> dict[str, Any]:
        if operation == "grant":
            raise CdpError("Browser.grantPermissions was refused: not allowed")
        return {"closed": 0, "stale": 0}

    with pytest.raises(CdpError, match="was refused: not allowed"):
        _run_scenario(tmp_path, scenario="happy", cdp_op_handler=op_handler, order=order)

    assert order == ["forward", "close_tabs", "grant", "unforward"], "nothing is opened once the grant is refused"
    assert not list(tmp_path.rglob("samples.jsonl"))


def test_a_page_on_a_fresh_address_holds_only_after_the_permission_is_granted(tmp_path: Path) -> None:
    """The permission belongs to the address: with it granted first, the page arms itself on load."""
    order: list[str] = []
    grants: list[dict[str, Any]] = []

    def op_handler(operation: str, params: dict[str, Any]) -> dict[str, Any]:
        if operation == "grant":
            grants.append(dict(params))
        return {"closed": 0, "stale": 0}

    result, _, evidence, state = _run_scenario(tmp_path, scenario="covered", cdp_op_handler=op_handler, order=order)

    assert [(g["origin"], g["permissions"]) for g in grants] == [(ORIGIN, ["nfc"])]
    assert order.index("grant") < order.index("open")
    assert result.verdict_reader_hold.status == "fail" and result.verdict_reader_hold.evidence["samples_held"] == 2
    assert state["taps"] == [], "a page that armed itself is not tapped"
    notes = json.loads(evidence.summary_path.read_text(encoding="utf-8"))["notes"]
    assert notes["start_tap"] == "none (the page already holds the reader)"


def test_a_covering_tab_is_closed_and_the_drop_is_still_reported(tmp_path: Path) -> None:
    """Defect 1: a tab in front of the page hides it, the reader drops, the page comes back."""
    closes: list[dict[str, Any]] = []

    def op_handler(operation: str, params: dict[str, Any]) -> dict[str, Any]:
        if operation == "close_covering_tabs":
            assert params["url_prefix"] == ORIGIN
            closes.append(dict(params))
            return {"closed": 1, "probed": 2}
        return {"closed": 0, "stale": 0}

    result, verdicts, evidence, _ = _run_scenario(tmp_path, scenario="covered", cdp_op_handler=op_handler)

    assert len(closes) == 1, "the covering tab is looked for once, when the page is hidden and Chrome is in front"
    failure = verdicts[0]["evidence"]["first_failure"]
    assert failure["elapsed_s"] == 5.0
    assert failure["foreground_app"] == CHROME_PACKAGE
    assert failure["page"]["visibility"] == "hidden"
    assert failure["page"]["hold_state"] == "released"
    samples = read_jsonl(evidence.samples_path)
    assert [s["held"] for s in samples] == [True, False, True], "the drop is reported, and so is the recovery"
    assert samples[1]["covering_tabs_closed"] == 1
    assert samples[1]["nfc_reader_mode"] is False
    assert samples[2]["nfc_reader_mode"] is True
    assert result.verdict_tap_to_origin.status == "pass"
    assert json.loads(evidence.summary_path.read_text(encoding="utf-8"))["notes"]["covering_tabs_closed"] == 1


def test_nothing_is_closed_when_the_page_is_hidden_behind_an_app(tmp_path: Path) -> None:
    """An app in front of Chrome is not a covering tab: it is reported, never closed."""
    order: list[str] = []
    _result, verdicts, _, _ = _run_scenario(tmp_path, scenario="hold_dropped", order=order)

    assert "close_covering_tabs" not in order
    assert verdicts[0]["evidence"]["first_failure"]["foreground_app"] == "com.example.launcher"


def test_sample_is_held_only_while_the_nfc_service_does_not_say_reader_mode_is_off(tmp_path: Path) -> None:
    page = parse_page_state(_page_reply())
    held = HoldSample(elapsed_s=0.0, foreground_app=CHROME_PACKAGE, page=page)

    assert HoldSample(elapsed_s=0.0, foreground_app=CHROME_PACKAGE, page=page, nfc_reader_mode=True).is_held()
    assert HoldSample(elapsed_s=0.0, foreground_app=CHROME_PACKAGE, page=page).is_held()
    assert not HoldSample(elapsed_s=0.0, foreground_app=CHROME_PACKAGE, page=page, nfc_reader_mode=False).is_held()
    assert "nfc_reader_mode" in held.to_dict()


def _page(*, saw_tag: bool) -> PageState:
    return parse_page_state(_page_reply(ndef_raw="x" if saw_tag else "", views=("public-view",) if saw_tag else ()))


def _logcat(*lines: str) -> NfcLogcatReport:
    return parse_nfc_logcat("\n".join(lines))


def _req(method: str, path: str) -> WorkerRequest:
    return WorkerRequest(method=method, path=path, status=200, raw_line=f"{method} {path} 200 OK")


def test_verdict_functions_status_table() -> None:
    empty = NfcLogcatReport(raw_lines=(), dispatch_events=(), reader_mode_lines=())
    no_tag = _page(saw_tag=False)
    tag = _page(saw_tag=True)
    post = _req("POST", "/login")
    to_wallet = "1.0 1 1 I ActivityTaskManager: START u0 {act=android.nfc.action.NDEF_DISCOVERED cmp=com.example.wallet/.Main}"
    to_chrome = (
        "1.0 1 1 I ActivityTaskManager: START u0 {act=android.nfc.action.TECH_DISCOVERED "
        f"cmp=ComponentInfo{{{CHROME_PACKAGE}/.Main}}"
    )

    def tap(page: PageState | None, reqs: list[WorkerRequest]) -> str:
        return evaluate_tap_to_origin(page, reqs, expected_origin=ORIGIN).status

    assert tap(tag, [post]) == "pass"
    assert tap(tag, []) == "fail"
    assert tap(no_tag, [post]) == "fail"
    assert tap(None, []) == "inconclusive"

    def leak(report: NfcLogcatReport, page: PageState | None, reqs: list[WorkerRequest], fg: str) -> str:
        return evaluate_tag_leak(report, page, reqs, foreground_after_tap=fg).status

    witness = _logcat(*POST_TAP_LOGCAT["happy"])  # a log that was read and holds a line about NFC
    assert leak(witness, tag, [post], CHROME_PACKAGE) == "pass"
    assert leak(witness, None, [post], CHROME_PACKAGE) == "pass", "the Worker's request alone observes the tap"
    # a log that says nothing about NFC witnessed nothing: the verdict is inconclusive, never pass
    assert leak(empty, tag, [post], CHROME_PACKAGE) == "inconclusive"
    assert leak(_logcat(QUIET_LOG_LINE), tag, [post], CHROME_PACKAGE) == "inconclusive"
    unread = NfcLogcatReport(raw_lines=(), dispatch_events=(), reader_mode_lines=(), read_error=LOG_READ_FAILURE)
    assert leak(unread, tag, [post], CHROME_PACKAGE) == "inconclusive"
    # a dispatch that Android logged is a leak whatever else the window holds
    assert leak(_logcat(to_wallet), no_tag, [], "com.example.wallet") == "fail"
    assert leak(_logcat(to_chrome), no_tag, [_req("GET", "/?p=A&c=B")], CHROME_PACKAGE) == "fail"
    assert leak(_logcat("1.0 1 1 I ActivityTaskManager: START u0 {act=android.nfc.action.TAG_DISCOVERED}"), tag, [post], "") == "fail"
    assert leak(empty, None, [], "com.example.launcher") == "fail"
    assert leak(empty, None, [], "") == "inconclusive"
    assert leak(empty, no_tag, [], CHROME_PACKAGE) == "inconclusive"

    background = evaluate_tag_leak(_logcat(to_wallet), tag, [post], foreground_after_tap=CHROME_PACKAGE)
    assert background.status == "fail"
    assert background.evidence["external_targets"] == ["com.example.wallet"]
    assert background.reason.startswith("tag leaked to another app (com.example.wallet)")


def test_leak_verdict_passes_only_on_a_log_that_witnessed_the_tap() -> None:
    """Finding 1. Hardware run 7 passed on an empty log: the page read the tag, and the log window held no NFC line."""
    tag = _page(saw_tag=True)
    post = _req("POST", "/login")
    unread = parse_nfc_logcat("", read_error="adb ['shell', 'logcat'] failed (rc=1): " + LOG_READ_FAILURE)

    sound = evaluate_tag_leak(_logcat(*POST_TAP_LOGCAT["happy"]), tag, [post], foreground_after_tap=CHROME_PACKAGE)
    assert sound.status == "pass"
    assert sound.reason == "page read the tag and Android logged no tag dispatch to any app"
    assert (sound.evidence["logcat_read_ok"], sound.evidence["logcat_window_lines"], sound.evidence["logcat_nfc_lines"]) == (
        True,
        1,
        1,
    )
    assert sound.evidence["no_dispatch_witness"] == "android logcat"

    hushed = evaluate_tag_leak(_logcat(QUIET_LOG_LINE), tag, [post], foreground_after_tap=CHROME_PACKAGE)
    assert hushed.status == "inconclusive" and hushed.passed is False
    assert hushed.reason == (
        "a tap was observed, but Android's log cannot witness that no tag was dispatched to any app: "
        "its 1 line(s) after the mark are not about NFC"
    )
    assert hushed.evidence["logcat_read_ok"] is True and hushed.evidence["logcat_nfc_lines"] == 0
    assert hushed.evidence["no_dispatch_witness"] == ""

    silent = evaluate_tag_leak(_logcat(), tag, [post], foreground_after_tap=CHROME_PACKAGE)
    assert silent.status == "inconclusive"
    assert silent.reason == (
        "a tap was observed, but Android's log cannot witness that no tag was dispatched to any app: "
        "nothing was logged after the mark"
    )
    assert silent.evidence["logcat_window_lines"] == 0

    failed = evaluate_tag_leak(unread, tag, [post], foreground_after_tap=CHROME_PACKAGE)
    assert failed.status == "inconclusive"
    assert failed.reason == (
        "a tap was observed, but Android's log cannot witness that no tag was dispatched to any app: "
        "it could not be read (adb ['shell', 'logcat'] failed (rc=1): " + LOG_READ_FAILURE + ")"
    )
    assert failed.evidence["logcat_read_ok"] is False and failed.evidence["no_dispatch_witness"] == ""

    # a log that was read, or not, and holds a dispatch line: that is a leak, never "nothing to judge"
    logged = evaluate_tag_leak(_logcat(*POST_TAP_LOGCAT["leak_external"]), tag, [post], foreground_after_tap=CHROME_PACKAGE)
    assert logged.status == "fail"
    assert logged.evidence["no_dispatch_witness"] == ""


def _window(*, mark: float, mark_read: str, cleared: bool, clear_output: str = "") -> LogWindow:
    return LogWindow(
        mark=LogcatMark(timestamp=mark, read=mark_read),
        mark_read=mark_read,
        clear=LogcatClear(cleared=cleared, output=clear_output, returncode=0 if cleared else 1),
        clear_output=clear_output,
        cleared_at="2026-12-15T00:00:00Z",
    )


def test_a_window_that_cannot_be_bounded_to_the_tap_is_no_witness() -> None:
    """Issue #189. A window is bounded by the mark, or whole after a clear. Whole without a clear it is the log as it
    stood, whose lines about NFC may be older than the tap: such a window passes nothing, and the verdict says why."""
    tag = _page(saw_tag=True)
    post = _req("POST", "/login")
    heading = "--------- beginning of main"
    cleared = _window(mark=0.0, mark_read=heading, cleared=True)
    refused = _window(mark=0.0, mark_read=heading, cleared=False, clear_output="logcat: Permission denied")
    cause = (
        "the window cannot be bounded to the tap (the log was not cleared: logcat: Permission denied; "
        f"the mark read gave no timestamp: {heading})"
    )
    lead = "a tap was observed, but Android's log cannot witness that no tag was dispatched to any app: "
    witness = _logcat(*POST_TAP_LOGCAT["happy"])
    quiet = _logcat(QUIET_LOG_LINE)

    def leak(report: NfcLogcatReport, window: LogWindow | None) -> Any:
        return evaluate_tag_leak(report, tag, [post], foreground_after_tap=CHROME_PACKAGE, window=window)

    # cleared and read whole: the window of the run as much as one bounded by the mark
    whole = leak(witness, cleared)
    assert whole.status == "pass"
    assert (
        whole.evidence["logcat_read_bound"],
        whole.evidence["logcat_cleared"],
        whole.evidence["logcat_mark_read"],
    ) == ("whole buffer", True, heading)
    assert leak(quiet, cleared).reason == lead + "its 1 line(s) since the log was cleared are not about NFC"
    assert leak(_logcat(), cleared).reason == lead + "nothing was logged since the log was cleared"

    # not cleared and no mark: the lines about NFC may be older than the tap, so the window is no witness
    older = leak(witness, refused)
    assert older.status == "inconclusive" and older.passed is False
    assert older.reason == lead + cause + ": what it holds about NFC in the whole log buffer may be older than the tap"
    assert older.evidence["no_dispatch_witness"] == "" and older.evidence["logcat_cleared"] is False
    hushed = leak(quiet, refused)
    assert hushed.status == "inconclusive"
    assert hushed.reason == lead + "its 1 line(s) in the whole log buffer are not about NFC; and " + cause

    # a dispatch line in such a window is a leak as ever, and the reason says the line may be older than the tap
    leaked = leak(_logcat(OLD_DISPATCH_LINE), refused)
    assert leaked.status == "fail"
    assert leaked.reason == "tag leaked to another app (com.example.wallet) through Android tag dispatch; " + cause + ", so this line may be older than the tap"

    # without a window the log is judged as it was read, as before
    assert leak(quiet, None).reason.endswith("its 1 line(s) after the mark are not about NFC")
    assert leak(witness, None).status == "pass"


def test_a_worker_log_that_could_not_be_read_leaves_the_tap_unjudged() -> None:
    """Finding 1. A failed read of the Worker's log gave an empty log, and every older card request counted as the tap's."""
    tag = _page(saw_tag=True)
    cause = "before the tap (the Worker's request log could not be read (exit 1): dev: cannot read the log file: permission denied)"

    verdict = evaluate_tap_to_origin(tag, [], expected_origin=ORIGIN, worker_log_read_error=cause)
    assert verdict.status == "inconclusive" and verdict.passed is False
    assert verdict.reason == (
        f"the local Worker's ({ORIGIN}) request log was not read {cause}, "
        "so a card request of the tap cannot be told from the ones older than the tap"
    )
    assert verdict.evidence["worker_log_read_ok"] is False
    assert verdict.evidence["worker_log_read_error"] == cause
    assert verdict.evidence["worker_card_requests"] == []

    # a card that was not presented is still a failed tap, whatever the log did
    stopped = evaluate_tap_to_origin(None, [], expected_origin=ORIGIN, not_presented="no card on the reader", worker_log_read_error=cause)
    assert stopped.status == "fail"

    # a log that was read leaves the field empty
    assert evaluate_tap_to_origin(tag, [_req("POST", "/login")], expected_origin=ORIGIN).evidence["worker_log_read_error"] == ""


def test_harness_config_rejects_values_that_hang_or_collide() -> None:
    HarnessConfig().validate()
    with pytest.raises(ValueError, match="hold_seconds"):
        HarnessConfig(hold_seconds=0).validate()
    with pytest.raises(ValueError, match="sample_interval_s"):
        HarnessConfig(sample_interval_s=-1).validate()
    with pytest.raises(ValueError, match="cdp_port"):
        HarnessConfig(cdp_port=8787).validate()
    with pytest.raises(ValueError, match="cdp_port"):
        HarnessConfig(cdp_port=0).validate()
    with pytest.raises(ValueError, match="manual_nfc_tap_xy"):
        HarnessConfig(manual_nfc_tap_xy=(-5, 10)).validate()
    with pytest.raises(ValueError, match="manual_nfc_tap_xy"):
        HarnessConfig(manual_nfc_tap_xy=(5.5, 10)).validate()
    with pytest.raises(ValueError, match="page_path"):
        HarnessConfig(page_path="login").validate()


def test_manual_start_coordinates_are_used_only_when_the_button_is_missing(tmp_path: Path) -> None:
    config = HarnessConfig(
        hold_seconds=5.0,
        sample_interval_s=5.0,
        tap_timeout_s=0.5,
        tap_poll_interval_s=0.5,
        permission_wait_s=0.0,
        settle_after_open_s=0.0,
        manual_nfc_tap_xy=(540, 1280),
    )
    _, _, evidence, state = _run_scenario(tmp_path, scenario="happy", config=config)
    assert state["taps"] == [("tap", "200", "230")]
    assert json.loads(evidence.summary_path.read_text(encoding="utf-8"))["notes"]["start_tap"] == "page start button"


def _repo_root() -> Path:
    return Path(__file__).resolve().parents[2]


class _FakeStack:
    """Fake labgrid-client, adb and node plus a decoy-only PATH directory.

    `board`/`card` configure the fake bench (board console and card reader) and add a fake
    `ssh` that runs the harness's real remote programs against it; `holders` are taken before the run.
    """

    def __init__(
        self,
        root: Path,
        *,
        auto_port: int,
        camera_holder: tuple[str, str] | None = None,
        reported_serial: str = "",
        board: dict[str, Any] | None = None,
        card: dict[str, Any] | None = None,
        holders: dict[str, list[str]] | None = None,
        busy_port: int = 0,
    ) -> None:
        self.root = root
        self.worker_origin = f"http://127.0.0.1:{auto_port}"
        root.mkdir(parents=True, exist_ok=True)
        self.bin_dir = root / "bin"
        self.bin_dir.mkdir(exist_ok=True)
        self.guard_dir = write_guard_dir(root / "guard", root / "guard-hits.jsonl")
        self.lg_state = root / "lg_state.json"
        self.serial = "SYNTHPHONE01"
        taken = dict(holders or {})
        if camera_holder:
            taken[CAMERA_PLACE] = list(camera_holder)
        self.labgrid = write_fake_labgrid(
            self.bin_dir / "fake-labgrid",
            state_path=self.lg_state,
            log_path=root / "labgrid_calls.jsonl",
            show_map={
                PHONE_PLACE: labgrid_show_phone(self.serial),
                CAMERA_PLACE: labgrid_show_camera(self.serial),
                FAKE_BOARD_PLACE: labgrid_show_board(),
                DEFAULT_ACR_PLACE: f"Place '{DEFAULT_ACR_PLACE}':\n  acquired: None\n",
            },
            holders=taken,
        )
        self.board = root / "board"
        self.board.mkdir()
        self.by_id_dir = self.board / "by-id"
        fixture = write_fake_bench(self.board, by_id_dir=self.by_id_dir, board=board, card=card)
        self.ssh = write_fake_ssh_bench(
            self.bin_dir / "fake-ssh",
            fixture=fixture,
            log_path=root / "ssh_calls.jsonl",
            scripts=[remote_console_script(), remote_acr_script()],
        )
        self.ssh_calls = root / "ssh_calls.jsonl"
        self.bench_state = self.board / "fake_bench_state.json"
        self.adb_log = root / "adb_calls.jsonl"
        self.adb = write_fake_adb(
            self.bin_dir / "fake-adb",
            state_path=root / "adb_state.json",
            log_path=self.adb_log,
            reported_serial=reported_serial,
        )
        self.worker_log = root / "worker.log"
        self.node_calls = root / "node_calls.jsonl"
        self.node = write_fake_node(
            self.bin_dir / "fake-node",
            calls_path=self.node_calls,
            worker_log_path=self.worker_log,
            auto_port=auto_port,
            busy_port=busy_port,
        )
        self.worker_log.write_text("[wrangler:info] GET /login 200 OK\n", encoding="utf-8")

    def holders(self) -> dict[str, list[str]]:
        return json.loads(self.lg_state.read_text(encoding="utf-8"))["holders"]

    def guard_hits(self) -> list[dict[str, Any]]:
        return read_jsonl(self.root / "guard-hits.jsonl")


def _run_hil_module(stack: _FakeStack, *extra_args: str, timeout: float = 180.0) -> subprocess.CompletedProcess[str]:
    cmd = [
        sys.executable,
        "-m",
        "pytest",
        "tests/hil/test_phone_reader_hold.py",
        "-v",
        "-rs",
        "-p",
        "no:cacheprovider",
        *extra_args,
    ]
    return subprocess.run(
        cmd,
        cwd=str(_repo_root()),
        env=guarded_env([stack.guard_dir]),
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def _local_cli(stack: _FakeStack) -> list[str]:
    """Path options in the glued form, which keeps pytest's rootdir on the checkout."""
    return [
        f"--labgrid-bin={stack.labgrid}",
        "--local-adb",
        f"--adb-bin={stack.adb}",
        "--local-site",
        f"--node-bin={stack.node}",
    ]


def _wait_for_file(path: Path, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while not path.exists() and time.monotonic() < deadline:
        time.sleep(0.05)
    assert path.exists(), f"{path} was not created in time"


def test_hardware_tests_skip_by_default_without_hil_flag(tmp_path: Path) -> None:
    stack = _FakeStack(tmp_path, auto_port=1)
    proc = _run_hil_module(stack)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "3 skipped" in proc.stdout
    assert "pass --hil to run" in proc.stdout
    assert stack.holders() == {}
    assert not stack.adb_log.exists()


class _OptionGroup:
    """Stands in for pytest's option group: notes the first spelling of every option declared on it."""

    def __init__(self) -> None:
        self.names: list[str] = []

    def addoption(self, *opts: str, **_attrs: Any) -> None:
        self.names.append(opts[0])


class _Options:
    """Stands in for the pytest config: answers `getoption` with what a run was given."""

    def __init__(self, given: dict[str, Any]) -> None:
        self.given = given

    def getoption(self, name: str) -> Any:
        return self.given[name]


def test_every_option_of_the_harness_is_kept_by_name_and_nothing_else_is() -> None:
    group = _OptionGroup()

    conftest._add_hil_options(group)

    assert tuple(group.names) == conftest.HIL_OPTION_NAMES
    assert set(conftest.PATH_OPTION_NAMES) <= set(conftest.HIL_OPTION_NAMES), "every path option is a harness option"


def test_the_resolved_options_name_each_option_and_a_serial_only_as_given() -> None:
    given = {name: f"value of {name}" for name in conftest.HIL_OPTION_NAMES}
    given["--board-serial"] = "SYNTH-SERIAL-0001"

    resolved = conftest.resolved_hil_options(_Options(given))

    assert list(resolved) == list(conftest.HIL_OPTION_NAMES)
    assert resolved["--evidence-dir"] == "value of --evidence-dir", "a path stays the path it is"
    assert resolved["--board-serial"] is True
    assert "SYNTH-SERIAL-0001" not in json.dumps(resolved)
    assert conftest.resolved_hil_options(_Options({**given, "--board-serial": ""}))["--board-serial"] is False


def test_busy_lock_skips_and_names_holder(tmp_path: Path) -> None:
    stack = _FakeStack(tmp_path, auto_port=1)
    lock_file = tmp_path / "busy.lock"
    ready_file = tmp_path / "ready"
    holder = subprocess.Popen(
        [
            sys.executable,
            "-c",
            (
                "import fcntl, json, os, time\n"
                "from pathlib import Path\n"
                f"fd = os.open({str(lock_file)!r}, os.O_RDWR | os.O_CREAT, 0o666)\n"
                "fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)\n"
                "os.ftruncate(fd, 0)\n"
                'os.write(fd, (json.dumps({"user": "other-lane", "host": "bench-x", "label": "overnight-soak"}) + "\\n").encode())\n'
                f"Path({str(ready_file)!r}).write_text('ok')\n"
                "time.sleep(60)\n"
            ),
        ]
    )
    try:
        _wait_for_file(ready_file)
        proc = _run_hil_module(stack, "--hil", f"--bench-lock={lock_file}", *_local_cli(stack))
    finally:
        holder.terminate()
        holder.wait(timeout=5)

    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "3 skipped" in proc.stdout
    assert "other-lane@bench-x" in proc.stdout
    assert "overnight-soak" in proc.stdout
    assert stack.holders() == {}
    assert stack.guard_hits() == []


def test_busy_camera_place_skips_names_holder_and_releases_phone_place(tmp_path: Path) -> None:
    stack = _FakeStack(tmp_path, auto_port=1, camera_holder=("specter-film", "ai-legion-small"))
    proc = _run_hil_module(
        stack,
        "--hil",
        "--bench-lock=" + str(tmp_path / "lock"),
        *_local_cli(stack),
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "3 skipped" in proc.stdout
    assert "specter-film@ai-legion-small" in proc.stdout
    assert stack.holders() == {CAMERA_PLACE: ["specter-film", "ai-legion-small"]}
    lg_calls = [entry["args"] for entry in read_jsonl(tmp_path / "labgrid_calls.jsonl")]
    assert ["-p", PHONE_PLACE, "acquire"] in lg_calls
    assert ["-p", PHONE_PLACE, "release"] in lg_calls
    assert ["-p", CAMERA_PLACE, "acquire"] not in lg_calls


def test_identity_mismatch_fails_closed_and_releases_places(tmp_path: Path) -> None:
    stack = _FakeStack(tmp_path, auto_port=1, reported_serial="WRONGSERIAL99")
    proc = _run_hil_module(
        stack,
        "--hil",
        "--bench-lock=" + str(tmp_path / "lock"),
        *_local_cli(stack),
    )
    assert proc.returncode != 0
    assert "identity probe failed closed" in proc.stdout
    assert "WRONGSERIAL99" not in proc.stdout
    assert "SYNTHPHONE01" not in proc.stdout
    assert "3 errors" in proc.stdout
    assert stack.holders() == {}
    adb_calls = read_jsonl(stack.adb_log)
    assert any("getprop" in call for call in adb_calls)


def _board_cli(stack: _FakeStack) -> list[str]:
    """The board as the card source, against the fake bench."""
    return [
        "--card-source",
        "nucula",
        f"--ssh-bin={stack.ssh}",
        f"--board-by-id-dir={stack.by_id_dir}",
        "--board-boot-seconds=0",
    ]


def test_nucula_card_source_without_a_board_stops_the_run_and_releases_places(tmp_path: Path) -> None:
    stack = _FakeStack(tmp_path, auto_port=1, board={"attached": False})
    with StatusServer() as status:
        proc = _run_hil_module(
            stack,
            "--hil",
            "--worker-port",
            str(status.port),
            "--bench-lock=" + str(tmp_path / "lock"),
            *_board_cli(stack),
            *_local_cli(stack),
        )
    assert proc.returncode != 0
    assert "3 errors" in proc.stdout
    assert "board stopped the run: no Nucula board is attached" in proc.stdout
    assert stack.holders() == {}
    node_subs = [entry["args"][1] for entry in read_jsonl(stack.node_calls)]
    assert node_subs == ["start", "stop"]
    assert stack.guard_hits() == []
    assert len(read_jsonl(stack.ssh_calls)) == 1, "the pre-flight ran once and sent no command"
    assert not stack.bench_state.exists(), "nothing was opened"


def test_end_to_end_hil_run_passes_with_full_fake_stack(tmp_path: Path) -> None:
    status = StatusServer()
    status.start()
    stack = _FakeStack(tmp_path, auto_port=status.port)
    ev_base = tmp_path / "evidence"
    worker_line = {"added": False}

    def cdp_value(_expression: str) -> str:
        marked = any("logcat" in call and "-t" in call for call in read_jsonl(stack.adb_log))
        if marked and not worker_line["added"]:
            worker_line["added"] = True
            with stack.worker_log.open("a", encoding="utf-8") as fh:
                fh.write("[wrangler:info] POST /login 200 OK (9ms)\n")
        if marked:
            return _page_reply(ndef_raw="https://example.com/?p=AABB&c=CCDD", scan_status="Card detected! Verifying...", views=("public-view",))["value"]
        return _page_reply()["value"]

    with _opened_page(stack, cdp_value) as cdp:
        try:
            proc = _run_hil_module(
                stack,
                "--hil",
                # 0 asks for the dev script's own choice. The default asks for the pinned port, which a test
                # here may neither bind nor find busy; test_the_worker_is_asked_for_the_pinned_port covers it.
                "--worker-port=0",
                "--hold-seconds",
                "0.2",
                "--sample-interval",
                "0.1",
                "--tap-timeout",
                "5",
                "--cdp-port",
                str(cdp.port),
                f"--evidence-dir={ev_base}",
                "--bench-lock=" + str(tmp_path / "lock"),
                *_local_cli(stack),
            )
        finally:
            status.close()

    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "3 passed" in proc.stdout
    assert stack.holders() == {}
    assert stack.guard_hits() == []

    run_dirs = list(ev_base.glob("run-*"))
    assert len(run_dirs) == 1
    verdicts = read_jsonl(run_dirs[0] / "verdicts.jsonl")
    assert [v["verdict"] for v in verdicts] == ["reader_hold", "tap_to_origin", "tag_leak"]
    assert [v["status"] for v in verdicts] == ["pass", "pass", "pass"], verdicts
    assert all(v["passed"] is True for v in verdicts)
    for name in ("samples.jsonl", "logcat-nfc.txt", "logcat-window.txt", "worker-requests.log", "summary.json"):
        assert (run_dirs[0] / name).exists(), name
    # the window's own text, through the real module (issue #189): what the fake phone logged after the mark
    assert (run_dirs[0] / "logcat-window.txt").read_text(encoding="utf-8").splitlines() == [
        "1765610406.100 1000 999 I ActivityManager: Top process state change to TOP",
        "1765610406.000 1000 1001 I NfcService: disableReaderMode",
    ]
    # the window says something about NFC: the phone's NFC logging flags are not read
    assert json.loads((run_dirs[0] / "summary.json").read_text(encoding="utf-8"))["notes"]["nfc_logging_flags"] is None
    assert "logcat -g" not in stack.adb_log.read_text(encoding="utf-8")
    assert len(list((run_dirs[0] / "screenshots").glob("*.png"))) == 4
    summary = json.loads((run_dirs[0] / "summary.json").read_text(encoding="utf-8"))
    assert summary["worker_origin"] == f"http://127.0.0.1:{status.port}"
    assert summary["notes"]["permission_prompt"] == "no Allow prompt found (permission already decided)"

    node_calls = read_jsonl(stack.node_calls)
    node_subs = [entry["args"][1] for entry in node_calls]
    assert node_subs[0] == "start" and node_subs[-1] == "stop"
    assert set(node_subs[1:-1]) == {"logs"} and len(node_subs[1:-1]) >= 2
    assert node_calls[0]["PORT"] == "" and node_calls[0]["DEV_PORTS"] == ""
    assert node_calls[0]["DEV_PERSIST"] == "ephemeral"
    adb_calls = read_jsonl(stack.adb_log)
    reverses = [call[3:] for call in adb_calls if call[2:3] == ["reverse"]]
    assert reverses == [[f"tcp:{status.port}", f"tcp:{status.port}"], ["--remove", f"tcp:{status.port}"]]
    forwards = [call[2:] for call in adb_calls if call[2:3] == ["forward"]]
    assert forwards == [["forward", f"tcp:{cdp.port}", "localabstract:chrome_devtools_remote"], ["forward", "--remove", f"tcp:{cdp.port}"]]
    # the log is cleared once, with the default buffers only, and the mark is taken right after it (issue #189)
    logcat_calls = [call[2:] for call in adb_calls if call[2:4] == ["shell", "logcat"]]
    assert logcat_calls[0] == ["shell", "logcat", "-c"]
    assert logcat_calls[1] == ["shell", "logcat", "-d", "-v", "epoch", "-t", "1"]
    assert sum("-c" in call for call in logcat_calls) == 1
    assert not any("-b" in call for call in logcat_calls)
    witness = summary["notes"]["tag_leak_witness"]
    assert witness["logcat_cleared"] is True
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", witness["logcat_cleared_at"])
    assert adb_calls[0][2:3] == ["getprop"] or any("getprop" in call for call in adb_calls[:3])
    lg_calls = [entry["args"] for entry in read_jsonl(tmp_path / "labgrid_calls.jsonl")]
    assert lg_calls.index(["-p", PHONE_PLACE, "acquire"]) < lg_calls.index(["-p", CAMERA_PLACE, "acquire"])
    assert lg_calls[-2:] == [["-p", CAMERA_PLACE, "release"], ["-p", PHONE_PLACE, "release"]]
    lg_users = {entry["lg_user"] for entry in read_jsonl(tmp_path / "labgrid_calls.jsonl")}
    assert lg_users == {"boltcard-hil"}


def _page_opened(stack: _FakeStack) -> bool:
    """The fake browser's view of the harness: the page was opened once `am start` was sent."""
    return stack.adb_log.exists() and any(call[2:5] == ["shell", "am", "start"] for call in read_jsonl(stack.adb_log))


def _opened_page(stack: _FakeStack, eval_value: Any = None, **kwargs: Any) -> FakeCdpServer:
    """The fake browser of an end-to-end run: one tab, at the Worker's real address, listed only after the open.

    The reader takes only tabs of that address, and a tab that exists before the page is opened
    is a stale one that the harness closes first.
    """
    return FakeCdpServer("", tabs=[FakeTab("1", f"{stack.worker_origin}/login", eval_value, after_open=True)], is_opened=lambda: _page_opened(stack), **kwargs)


def test_end_to_end_hil_run_with_a_stale_frozen_tab_and_a_permission_still_to_grant(tmp_path: Path) -> None:
    """Both defects of the hand runs in one fake, through the real module and the real DevTools program.

    The browser holds a stale tab of the same address, hidden and frozen, and the fresh tab's
    address still has the NFC permission at "prompt" until the harness grants it.
    """
    status = StatusServer()
    status.start()
    stack = _FakeStack(tmp_path, auto_port=status.port)
    ev_base = tmp_path / "evidence"
    origin = stack.worker_origin
    adb_state = tmp_path / "adb_state.json"
    adb_state.write_text(json.dumps({"nfc_reader_mode": "false"}), encoding="utf-8")
    granted = {"yes": False}
    tapped = {"yes": False}

    def cdp_value(_expression: str) -> str:
        if tapped["yes"]:
            return page_reply(origin=origin, ndef_raw="https://example.com/?p=AABB&c=CCDD", views=("public-view",))["value"]
        if not granted["yes"]:
            return page_reply(origin=origin, hold_state="idle", nfc_permission="prompt", scan_status="Starting NFC...")["value"]
        return page_reply(origin=origin)["value"]

    def on_grant(record: dict[str, Any]) -> None:
        granted["yes"] = True
        assert record["origin"] == origin
        # the phone's NFC service: reader mode on only once the page, now permitted, holds the reader
        adb_state.write_text(json.dumps({"nfc_reader_mode": "true"}), encoding="utf-8")

    def on_eval(_tab: FakeTab, _expression: str) -> None:
        if any("logcat" in call and "-t" in call for call in read_jsonl(stack.adb_log)):
            tapped["yes"] = True
            with stack.worker_log.open("a", encoding="utf-8") as fh:
                fh.write("[wrangler:info] POST /login 200 OK (9ms)\n")

    stale = FakeTab("stale", f"{origin}/login", visibility="hidden", frozen=True)
    fresh = FakeTab("fresh", f"{origin}/login", cdp_value, after_open=True)
    with FakeCdpServer("", tabs=[stale, fresh], is_opened=lambda: _page_opened(stack)) as cdp:
        cdp.on_grant = on_grant
        cdp.on_eval = on_eval
        try:
            proc = _run_hil_module(
                stack,
                "--hil",
                "--worker-port=0",  # the dev script's own choice; the default is the pinned port (full-stack run)
                "--hold-seconds",
                "0.2",
                "--sample-interval",
                "0.1",
                "--tap-timeout",
                "5",
                "--cdp-port",
                str(cdp.port),
                f"--evidence-dir={ev_base}",
                "--bench-lock=" + str(tmp_path / "lock"),
                "--board-serial=SYNTH-SERIAL-0001",
                *_local_cli(stack),
            )
        finally:
            status.close()

    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "3 passed" in proc.stdout
    assert cdp.closes == ["stale"], "the stale tab of the address is closed, and nothing else"
    assert cdp.grants == [{"origin": origin, "permissions": ["nfc"]}]
    assert cdp.requests.index("close:stale") < cdp.requests.index("Browser.grantPermissions") < cdp.requests.index("eval:fresh")
    assert "eval:stale" not in cdp.requests, "the reader never waits on the frozen tab"
    run_dir = next(iter(ev_base.glob("run-*")))
    summary = json.loads((run_dir / "summary.json").read_text(encoding="utf-8"))
    assert summary["notes"]["stale_tabs_closed"] == 1
    assert summary["notes"]["nfc_permission_grant"] == "nfc granted for the site's address before the page was opened"
    assert summary["notes"]["start_tap"] == "none (the page already holds the reader)"
    assert summary["verdicts"] == {"reader_hold": "pass", "tap_to_origin": "pass", "tag_leak": "pass"}
    # the run's command line, as the real module resolved it: what a repeat of the run needs
    assert summary["options"]["--hold-seconds"] == 0.2
    assert summary["options"]["--worker-port"] == 0
    assert summary["options"]["--cdp-port"] == cdp.port
    assert summary["options"]["--evidence-dir"] == str(ev_base)
    assert summary["options"]["--bench-lock"] == str(tmp_path / "lock")
    assert summary["options"]["--local-adb"] is True and summary["options"]["--local-site"] is True
    assert summary["options"]["--board-serial"] is True, "given, and its value never written"
    assert sorted(summary["options"]) == sorted(conftest.HIL_OPTION_NAMES), "every option, by its spelling"
    assert "SYNTH-SERIAL-0001" not in (run_dir / "summary.json").read_text(encoding="utf-8")
    samples = read_jsonl(run_dir / "samples.jsonl")
    assert samples and all(s["held"] is True and s["nfc_reader_mode"] is True for s in samples), samples


def _fake_page_after_mark(stack: _FakeStack) -> Any:
    """A DevTools answer that turns into a 'card detected' page once the harness has marked logcat."""
    marked = False

    def cdp_value(_expression: str) -> str:
        nonlocal marked
        if any("logcat" in call and "-t" in call for call in read_jsonl(stack.adb_log)):
            marked = True
        if marked:
            if not worker_line["added"]:
                worker_line["added"] = True
                with stack.worker_log.open("a", encoding="utf-8") as fh:
                    fh.write("[wrangler:info] POST /login 200 OK (9ms)\n")
            return _page_reply(ndef_raw="https://example.com/?p=AABB&c=CCDD", views=("public-view",))["value"]
        return _page_reply()["value"]

    worker_line = {"added": False}
    return cdp_value


def _stack_with_status(tmp_path: Path, **kwargs: Any) -> tuple[_FakeStack, StatusServer]:
    status = StatusServer()
    status.start()
    return _FakeStack(tmp_path, auto_port=status.port, **kwargs), status


def _worker_port(stack: _FakeStack) -> str:
    """The port of a fake stack's Worker, for a run to name: the option's default asks for the pinned port."""
    return stack.worker_origin.rsplit(":", 1)[1]


def _run_board_run(tmp_path: Path, stack: _FakeStack, *extra: str) -> tuple[subprocess.CompletedProcess[str], Path]:
    ev_base = tmp_path / "evidence"
    with _opened_page(stack, _fake_page_after_mark(stack)) as cdp:
        proc = _run_hil_module(
            stack,
            "--hil",
            "--hold-seconds",
            "0.2",
            "--sample-interval",
            "0.1",
            "--tap-timeout",
            "5",
            "--cdp-port",
            str(cdp.port),
            f"--evidence-dir={ev_base}",
            "--bench-lock=" + str(tmp_path / "lock"),
            *_board_cli(stack),
            f"--worker-port={_worker_port(stack)}",
            *extra,
            *_local_cli(stack),
        )
    run_dirs = list(ev_base.glob("run-*"))
    return proc, (run_dirs[0] if run_dirs else tmp_path / "no-run")


def _opens(stack: _FakeStack) -> int:
    """How often the board's port was opened by a run."""
    return read_jsonl(stack.bench_state)[0]["opens"] if stack.bench_state.exists() else 0


def _board_bench_state(stack: _FakeStack) -> dict[str, Any]:
    return read_jsonl(stack.bench_state)[0]


def test_end_to_end_hil_run_passes_with_the_board_as_card_source(tmp_path: Path) -> None:
    stack, status = _stack_with_status(tmp_path)
    try:
        proc, run_dir = _run_board_run(tmp_path, stack)
    finally:
        status.close()

    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "3 passed" in proc.stdout
    assert stack.holders() == {}
    assert stack.guard_hits() == []

    bench = _board_bench_state(stack)
    assert (bench["opens"], bench["closes"]) == (1, 1)
    assert bench["dtr_at_open"] is False and bench["rts_at_open"] is False
    assert bench["commands"] == ["nfc", "nfc url ...", "nfc stop"]
    assert len(read_jsonl(stack.ssh_calls)) == 1, "one console session carries the whole run"
    lg_calls = [entry["args"] for entry in read_jsonl(tmp_path / "labgrid_calls.jsonl")]
    assert lg_calls.index(["-p", CAMERA_PLACE, "acquire"]) < lg_calls.index(["-p", FAKE_BOARD_PLACE, "acquire"])
    assert lg_calls.index(["-p", FAKE_BOARD_PLACE, "release"]) < lg_calls.index(["-p", CAMERA_PLACE, "release"])
    assert lg_calls[-3:] == [["-p", FAKE_BOARD_PLACE, "release"], ["-p", CAMERA_PLACE, "release"], ["-p", PHONE_PLACE, "release"]]

    summary_text = (run_dir / "summary.json").read_text(encoding="utf-8")
    summary = json.loads(summary_text)
    assert summary["card_source"] == "nucula"
    assert summary["artifacts"]["card_source_trace"] == "nucula-console.txt"
    assert summary["notes"]["card_presentation"].startswith("presenting URL via NFC")
    assert summary["verdicts"] == {"reader_hold": "pass", "tap_to_origin": "pass", "tag_leak": "pass"}
    assert "00112233445566778899aabbccddeeff" not in summary_text
    assert fakes.DEFAULT_FAKE_BOARD["serial"] not in summary_text

    trace = (run_dir / "nucula-console.txt").read_text(encoding="utf-8")
    assert "nfc: idle" in trace
    assert "nfc stopped" in trace
    assert "00112233445566778899aabbccddeeff" not in trace
    assert "p=<REDACTED_CARD_DATA>&c=<REDACTED_CARD_DATA>" in trace
    assert fakes.DEFAULT_FAKE_BOARD["serial"] not in trace


def test_end_to_end_hil_run_presents_the_stored_message_of_the_card(tmp_path: Path) -> None:
    stack, status = _stack_with_status(tmp_path)
    try:
        proc, run_dir = _run_board_run(tmp_path, stack, "--card-message=card")
    finally:
        status.close()

    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "3 passed" in proc.stdout
    assert stack.holders() == {}
    bench = _board_bench_state(stack)
    assert bench["commands"] == ["nfc", "nfc ndef ...", "nfc stop"]
    assert bench["connections"] == 2, "one read of the identifier at start, one for the presentation"
    assert len(read_jsonl(stack.ssh_calls)) == 3, "the console session, and one reader program per read"
    for apdu in bench["card_apdus"]:
        on_list = tuple(apdu) in (SELECT_APPLICATION, SELECT_CC, SELECT_NDEF, GET_VERSION, MORE_DATA)
        assert on_list or (len(apdu) == 5 and apdu[:2] == [0, 0xB0] and 1 <= apdu[4] <= 16), apdu

    summary = json.loads((run_dir / "summary.json").read_text(encoding="utf-8"))
    assert summary["notes"]["card_presentation"] == (
        f"presenting NDEF via NFC ({len(fakes.DEFAULT_FAKE_CARD['message_hex']) // 2} bytes, 1 record, 120s)"
    )
    evidence_text = "".join(p.read_text(encoding="utf-8") for p in run_dir.rglob("*.txt"))
    evidence_text += (run_dir / "summary.json").read_text(encoding="utf-8")
    assert fakes.DEFAULT_FAKE_CARD["message_hex"] not in evidence_text
    assert fakes.FAKE_CARD_UID not in evidence_text


def test_a_card_with_a_plain_http_address_ends_the_run_before_it_is_presented(tmp_path: Path) -> None:
    """Through the real module and the real remote programs: the board is never told to present the card."""
    plain_http = fakes.uri_record_hex(f"plain.example/login?p={nucula_bench.CARD_P}&c={nucula_bench.CARD_C}", code=0x03)
    stack, status = _stack_with_status(tmp_path, card={"message_hex": plain_http})
    try:
        proc, run_dir = _run_board_run(tmp_path, stack, "--card-message=card")
    finally:
        status.close()

    assert proc.returncode != 0, "the run is red, not inconclusive"
    assert "2 failed, 1 passed" in proc.stdout, "the hold passed; the tap and the leak verdicts did not"
    assert "the card was not presented, so no tap could arrive: the card's stored message carries a plain-http address" in proc.stdout
    assert "reburn the card with an https template (bolty-cli burn" in proc.stdout
    assert stack.holders() == {}
    bench = _board_bench_state(stack)
    assert bench["commands"] == ["nfc"], "the status query of the start; no presentation, no stop"
    assert bench["connections"] == 2, "the identifier at start, the stored message for the refused presentation"
    assert len(read_jsonl(stack.ssh_calls)) == 3

    verdicts = read_jsonl(run_dir / "verdicts.jsonl")
    assert [v["status"] for v in verdicts] == ["pass", "fail", "inconclusive"]
    assert "the card's stored message carries a plain-http address" in verdicts[1]["reason"]
    summary = json.loads((run_dir / "summary.json").read_text(encoding="utf-8"))
    assert summary["run_stopped"] == "card_address_refused"
    assert summary["notes"]["card_presentation"].startswith("NOT presented: the card's stored message carries a plain-http address")
    assert summary["verdicts"] == {"reader_hold": "pass", "tap_to_origin": "fail", "tag_leak": "inconclusive"}
    evidence_text = "".join(path.read_text(encoding="utf-8") for path in run_dir.rglob("*.txt")) + (run_dir / "summary.json").read_text(
        encoding="utf-8"
    ) + (run_dir / "verdicts.jsonl").read_text(encoding="utf-8")
    for value in (nucula_bench.CARD_P, nucula_bench.CARD_C, plain_http, fakes.FAKE_CARD_UID, fakes.DEFAULT_FAKE_BOARD["serial"]):
        assert value not in evidence_text and value not in proc.stdout, value
    assert "nfc ndef" not in (run_dir / "nucula-console.txt").read_text(encoding="utf-8")


def test_a_tag_the_page_refuses_is_red_through_the_real_module(tmp_path: Path) -> None:
    """The page reads the tag, refuses its address and reports that; no tap reaches the Worker."""
    stack, status = _stack_with_status(tmp_path)
    ev_base = tmp_path / "evidence"
    reported = {"done": False}

    def cdp_value(_expression: str) -> str:
        if any("logcat" in call and "-t" in call for call in read_jsonl(stack.adb_log)) and not reported["done"]:
            reported["done"] = True
            with stack.worker_log.open("a", encoding="utf-8") as fh:
                fh.write(PAGE_REFUSAL_LOG)
        return _page_reply()["value"]  # the page never shows a tag read

    with _opened_page(stack, cdp_value) as cdp:
        try:
            proc = _run_hil_module(
                stack,
                "--hil",
                f"--worker-port={_worker_port(stack)}",
                "--hold-seconds",
                "0.2",
                "--sample-interval",
                "0.1",
                "--tap-timeout",
                "3",
                "--cdp-port",
                str(cdp.port),
                f"--evidence-dir={ev_base}",
                "--bench-lock=" + str(tmp_path / "lock"),
                *_local_cli(stack),
            )
        finally:
            status.close()

    assert proc.returncode != 0
    assert "2 failed, 1 passed" in proc.stdout, "the hold passed; the tap and the leak verdicts did not"
    run_dir = next(iter(ev_base.glob("run-*")))
    verdicts = read_jsonl(run_dir / "verdicts.jsonl")
    assert [v["status"] for v in verdicts] == ["pass", "fail", "inconclusive"]
    assert f'the page read the tag and refused its address, so no tap reached the local Worker ({stack.worker_origin}); it reported: "{PAGE_REFUSAL}"' == (
        verdicts[1]["reason"]
    )
    assert "nfc.js:extractNdefUrl" in (run_dir / "worker-requests.log").read_text(encoding="utf-8")
    assert stack.holders() == {}
    assert stack.guard_hits() == []


def test_a_quiet_android_log_leaves_the_leak_verdict_unjudged_through_the_real_module(tmp_path: Path) -> None:
    """Finding 1, the phone of hardware run 7: the tap reaches the Worker and Android's log says nothing about NFC.

    Through the real module and the real DevTools program: the run is red (2 passed, 1 failed) and the summary
    says what the log held.
    """
    stack, status = _stack_with_status(tmp_path)
    # the phone of the fake stack: a silent log after the mark, and one NFC logging switch left on (synthetic)
    (stack.root / "adb_state.json").write_text(
        json.dumps({"nfc_log_quiet": True, "nfc_logging": {"properties": FAKE_NFC_LOGGING["properties"]}}),
        encoding="utf-8",
    )
    ev_base = tmp_path / "evidence"

    with _opened_page(stack, _fake_page_after_mark(stack)) as cdp:
        try:
            proc = _run_hil_module(
                stack,
                "--hil",
                f"--worker-port={_worker_port(stack)}",
                "--hold-seconds",
                "0.2",
                "--sample-interval",
                "0.1",
                "--tap-timeout",
                "5",
                "--cdp-port",
                str(cdp.port),
                f"--evidence-dir={ev_base}",
                "--bench-lock=" + str(tmp_path / "lock"),
                *_local_cli(stack),
            )
        finally:
            status.close()

    assert proc.returncode != 0, "a leak verdict that rests on an empty witness is not green"
    assert "1 failed, 2 passed" in proc.stdout
    assert "test_no_tag_dispatch_leak" in proc.stdout
    run_dir = next(iter(ev_base.glob("run-*")))
    verdicts = read_jsonl(run_dir / "verdicts.jsonl")
    assert [(v["verdict"], v["status"]) for v in verdicts] == [
        ("reader_hold", "pass"),
        ("tap_to_origin", "pass"),
        ("tag_leak", "inconclusive"),
    ]
    assert verdicts[2]["reason"] == (
        "a tap was observed, but Android's log cannot witness that no tag was dispatched to any app: "
        "its 1 line(s) after the mark are not about NFC; "
        # the window was read and says nothing about NFC: the phone's NFC logging flags, named (issue #189)
        "the phone's NFC logging flags as read under the lease: " + FAKE_NFC_LOGGING_SUMMARY
    )
    summary = json.loads((run_dir / "summary.json").read_text(encoding="utf-8"))
    assert summary["verdicts"]["tag_leak"] == "inconclusive"
    assert summary["notes"]["tag_leak_witness"]["no_dispatch_witness"] == ""
    assert summary["notes"]["tag_leak_witness"]["logcat_nfc_lines"] == 0
    assert summary["notes"]["nfc_logging_flags"] == _fake_flag_record()
    # the three reads are reads: nothing was written to the phone for them (the fake adb logs `-s <serial>` first)
    logged = [json.loads(line) for line in stack.adb_log.read_text(encoding="utf-8").splitlines()]
    calls = [" ".join(args[2:] if args[:1] == ["-s"] else args) for args in logged]
    reads = [c for c in calls if "mLog" in c or "getprop $k" in c or "logcat -g" in c]
    assert reads == ["shell " + NFC_SERVICE_LOGGING_COMMAND, "shell " + nfc_logging_flags_command(), "shell logcat -g"]
    first_read = calls.index(reads[0])
    written = ("setprop", "settings put", "settings delete", "reboot", "pm clear", "logcat -c")
    assert not any(word in call for call in calls[first_read:] for word in written)
    assert "Top process state change" not in (run_dir / "logcat-nfc.txt").read_text(encoding="utf-8")
    assert stack.holders() == {}
    assert stack.guard_hits() == []


def test_card_message_with_no_card_on_the_reader_stops_before_the_board_is_opened(tmp_path: Path) -> None:
    stack, status = _stack_with_status(tmp_path, card={"present": False})
    try:
        proc, _ = _run_board_run(tmp_path, stack, "--card-message=card")
    finally:
        status.close()

    assert proc.returncode != 0
    assert "3 errors" in proc.stdout
    assert "card reader stopped the run: no card on the ACR1252 contactless field" in proc.stdout
    assert stack.holders() == {}
    assert _opens(stack) == 0, "the board was never opened"
    node_subs = [entry["args"][1] for entry in read_jsonl(stack.node_calls)]
    assert node_subs[0] == "start" and node_subs[-1] == "stop"


def test_the_worker_is_asked_for_the_pinned_port_and_a_taken_one_stops_the_run(tmp_path: Path) -> None:
    """The option's default is the port the phone's NFC permission was granted to. A run never moves to another."""
    stack, status = _stack_with_status(tmp_path, busy_port=PINNED_WORKER_PORT)
    try:
        proc = _run_hil_module(
            stack,
            "--hil",
            f"--evidence-dir={tmp_path / 'evidence'}",
            "--bench-lock=" + str(tmp_path / "lock"),
            *_local_cli(stack),
        )
    finally:
        status.close()

    assert proc.returncode != 0
    assert "3 errors" in proc.stdout
    assert f"local Worker (DEV_ENV=hil-phone) failed to start: PORT={PINNED_WORKER_PORT} is already in use" in proc.stdout
    assert "With PORT set the dev tool never falls back to another port" in proc.stdout
    node_calls = read_jsonl(stack.node_calls)
    assert node_calls[0]["args"][1] == "start"
    assert {entry["args"][1] for entry in node_calls} <= {"start", "stop"}, "no logs were asked of a Worker that is not the harness's"
    assert node_calls[0]["PORT"] == "8890" and node_calls[0]["DEV_PORTS"] == "8890"
    assert stack.holders() == {}
    assert stack.guard_hits() == []


def test_busy_board_place_skips_names_the_holder_and_never_touches_the_board(tmp_path: Path) -> None:
    stack, status = _stack_with_status(tmp_path, holders={FAKE_BOARD_PLACE: ["specter-film", "bench-x"]})
    try:
        proc, _ = _run_board_run(tmp_path, stack)
    finally:
        status.close()

    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "3 skipped" in proc.stdout
    assert "specter-film@bench-x" in proc.stdout
    assert stack.holders() == {FAKE_BOARD_PLACE: ["specter-film", "bench-x"]}
    assert not stack.ssh_calls.exists()
    assert not stack.bench_state.exists()


def test_console_held_by_another_process_skips_and_names_the_holder(tmp_path: Path) -> None:
    stack, status = _stack_with_status(tmp_path)
    port = next(stack.by_id_dir.iterdir())
    holder = subprocess.Popen(
        [
            sys.executable,
            "-c",
            textwrap.dedent(
                f"""\
                import ctypes, time
                ctypes.CDLL(None).prctl(15, b"synthconsoleh", 0, 0, 0)
                handle = open({str(port)!r})
                print("held", flush=True)
                assert handle
                time.sleep(60)
                """
            ),
        ],
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        assert holder.stdout is not None and holder.stdout.readline().strip() == "held"
        proc, _ = _run_board_run(tmp_path, stack)
    finally:
        holder.kill()
        holder.wait(timeout=5)
        status.close()

    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "3 skipped" in proc.stdout
    assert f"synthconsoleh (pid {holder.pid})" in proc.stdout
    assert stack.holders() == {}
    assert len(read_jsonl(stack.ssh_calls)) == 1
    assert _opens(stack) == 0, "the pre-flight opened nothing"


def test_session_with_the_board_presents_only_after_the_hold_window(tmp_path: Path) -> None:
    """In-process: the same session code drives the board through its real remote program and a fake clock."""
    bench = nucula_bench._bench(tmp_path)
    seen: list[tuple[list[str], int]] = []
    evidence = EvidenceRun(tmp_path / "ev-board")

    class Recording(NuculaCardSource):
        on_present: Any = None

        def present_card(self, timeout_s: float = 45.0) -> PresentationResult:
            commands = json.loads(bench["state"].read_text(encoding="utf-8"))["commands"]
            hold_samples = len(read_jsonl(evidence.samples_path))
            seen.append((commands, hold_samples))
            result = super().present_card(timeout_s)
            self.on_present("")
            return result

    source = Recording(
        console=nucula_bench._console(bench),
        labgrid_client=LabgridClient(binary=str(bench["labgrid"]), env={"LG_USERNAME": "boltcard-hil"}),
        evidence=evidence,
        sleep_fn=lambda seconds: None,
    )
    _, verdicts, evidence, _ = _run_scenario(tmp_path, scenario="happy", card_source=source, evidence=evidence)

    assert len(seen) == 1
    assert seen[0][0] == ["nfc"], "the board was only queried before the harness asked for the tag"
    assert seen[0][1] >= 2, "the hold window was sampled before the tag was presented"
    assert [v["status"] for v in verdicts] == ["pass", "pass", "pass"]
    assert json.loads(bench["state"].read_text(encoding="utf-8"))["commands"] == ["nfc", "nfc url ...", "nfc stop"]
    summary = json.loads(evidence.summary_path.read_text(encoding="utf-8"))
    assert summary["card_source"] == "nucula"
    assert summary["artifacts"]["card_source_trace"] == "nucula-console.txt"
    assert summary["notes"]["card_presentation"].startswith("presenting URL via NFC")
    assert (evidence.run_dir / "nucula-console.txt").exists()
    assert nucula_bench._holders(bench) == {}
    assert "00112233445566778899aabbccddeeff" not in evidence.summary_path.read_text(encoding="utf-8")


def test_network_guard_catches_an_unfaked_binary_invocation(tmp_path: Path) -> None:
    """Guard self-test: without --local-adb the harness reaches for `ssh`, which must hit the decoy."""
    stack = _FakeStack(tmp_path, auto_port=1)
    proc = _run_hil_module(
        stack,
        "--hil",
        "--bench-lock=" + str(tmp_path / "lock"),
        f"--labgrid-bin={stack.labgrid}",
        "--local-site",
        f"--node-bin={stack.node}",
    )
    assert proc.returncode != 0
    hits = stack.guard_hits()
    assert hits and all(hit["binary"] == "ssh" for hit in hits), hits
    assert "BatchMode=yes" in hits[0]["args"]
    assert "identity probe failed closed" in proc.stdout
    assert stack.holders() == {}


def test_path_option_as_separate_argument_is_refused_before_touching_the_bench(tmp_path: Path) -> None:
    """A bare path argument drags pytest's rootdir above the checkout; refuse it before any fixture runs."""
    stack = _FakeStack(tmp_path, auto_port=1)
    proc = _run_hil_module(
        stack,
        "--hil",
        "--labgrid-bin",
        str(stack.labgrid),
        f"--bench-lock={tmp_path / 'lock'}",
        "--local-adb",
        f"--adb-bin={stack.adb}",
        "--local-site",
        f"--node-bin={stack.node}",
    )
    output = proc.stdout + proc.stderr
    assert proc.returncode == 4
    assert "glued form" in output
    assert "--labgrid-bin=<value>" in output
    assert stack.holders() == {}
    assert not (tmp_path / "labgrid_calls.jsonl").exists()
    assert not stack.adb_log.exists()


def test_redact_text_keeps_loopback_and_redacts_other_addresses() -> None:
    assert redact_text("http://127.0.0.1:8895 and 198.51.100.40") == "http://127.0.0.1:8895 and <REDACTED_IP>"
    assert redact_text("http://[::1]:8895 and 2001:db8::1 and fe80::1%wlan0") == "http://[::1]:8895 and <REDACTED_IP> and <REDACTED_IP>"
    assert redact_text("mac 02:11:22:33:44:55 and 02-AA-BB-CC-DD-EE at 09:00:00") == "mac <REDACTED_MAC> and <REDACTED_MAC> at 09:00:00"
    assert redact_text("serial SYNTHABCD1234", extra_tokens=("SYNTHABCD1234",)) == "serial <REDACTED_SERIAL>"
    assert redact_text("short", extra_tokens=("ab",)) == "short"
