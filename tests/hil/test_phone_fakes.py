"""Fake-based unit tests for Phone, transports (fake adb & ssh scripts), CDP, and NFC logcat."""

from __future__ import annotations

import json
import os
import re
import subprocess
import textwrap
import time
from html.parser import HTMLParser
from pathlib import Path

import pytest

from . import cdp, fakes
from .conftest import REPO_ROOT
from .fakes import FakeCdpServer, FakeTab, page_reply, write_executable
from .phone import (
    CARD_DATA_CONTAINERS,
    CARD_DATA_RESTORE_EXPR,
    CARD_DATA_SCAN_EXPR,
    CHROME_PACKAGE,
    PNG_MAGIC,
    CdpError,
    CommandResult,
    LogcatClear,
    LocalAdbTransport,
    NFC_LOGGING_PROPERTIES,
    NFC_LOGGING_REASON_LIMIT,
    NFC_SERVICE_LOGGING_COMMAND,
    NfcLoggingFlags,
    Phone,
    PhoneError,
    PhoneLockedError,
    PhoneTransportError,
    ScriptedPhoneTransport,
    SshAdbTransport,
    cdp_eval_local,
    filter_logcat_after,
    logcat_last_timestamp,
    nfc_logging_flags_command,
    parse_foreground_app,
    parse_nfc_logcat,
    parse_nfc_logging_flags,
    parse_nfc_reader_mode,
    parse_page_state,
    CardDataScan,
    is_card_data_restore,
    is_card_data_scan,
    parse_card_data_scan,
    parse_screen_state,
    parse_ui_element_center,
)


def _write_fake_adb(tmp_path: Path, *, locked: bool = False) -> tuple[Path, Path]:
    log_file = tmp_path / "adb_calls.jsonl"
    script = write_executable(
        tmp_path / "fake-adb",
        textwrap.dedent(
            f"""\
            #!/usr/bin/env python3
            import json, sys
            from pathlib import Path

            log_path = Path({str(log_file)!r})
            args = sys.argv[1:]
            with log_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(args) + "\\n")

            if len(args) >= 2 and args[0] == "-s":
                serial = args[1]
                cmd = args[2:]
            else:
                serial = ""
                cmd = args

            if cmd == ["get-serialno"]:
                print(serial)
                sys.exit(0)
            if cmd[:2] == ["exec-out", "screencap"]:
                sys.stdout.buffer.write(b"\\x89PNG\\r\\n\\x1a\\nFAKEPNGDATA")
                sys.exit(0)
            if cmd and cmd[0] in ("forward", "reverse"):
                sys.exit(0)
            if cmd and cmd[0] == "shell":
                joined = " ".join(cmd[1:])
                if "dumpsys power" in joined:
                    kg = "true" if {locked!r} else "false"
                    print("mWakefulness=Awake")
                    print("mStayOn=false")
                    print(f"isKeyguardShowing={{kg}}")
                    sys.exit(0)
                if "settings get secure nfc_on" in joined:
                    print("1")
                    sys.exit(0)
                if "getprop ro.serialno" in joined:
                    print(serial)
                    sys.exit(0)
                # the reads of the NFC logging flags (issue #189): synthetic answers
                if "dumpsys nfc" in joined and "mEnableReader" not in joined:
                    print("mLoggingEnabled=false")
                    sys.exit(0)
                if "getprop $k" in joined:
                    for name in {NFC_LOGGING_PROPERTIES!r}:
                        print("prop " + name + "=[" + ("0" if name == "ro.debuggable" else "") + "]")
                    print("setting global.verbose_logging=[null]")
                    print("setting secure.verbose_logging=[null]")
                    sys.exit(0)
                if "logcat -g" in joined:
                    print("main: ring buffer is 256 KiB (250 KiB consumed), max entry is 4096 B, max payload is 4068 B")
                    sys.exit(0)
                if "dumpsys activity activities" in joined:
                    print("topResumedActivity=ActivityRecord{{abc u0 com.android.chrome/org.chromium.chrome.browser.ChromeTabbedActivity t42}}")
                    sys.exit(0)
                if "uiautomator dump" in joined:
                    print("<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>")
                    print('<hierarchy><node text="Start NFC Scan" bounds="[100,200][300,260]" /><node text="Allow" bounds="[600,1200][800,1300]" /></hierarchy>')
                    print("UI hierchary dumped to: /dev/tty")
                    sys.exit(0)
                if cmd[:3] == ["shell", "logcat", "-c"]:
                    sys.exit(0)
                if "logcat -d" in joined:
                    if "-t" in cmd:
                        print("1765610400.000  1000  1001 I NfcService: enableReaderMode flags=0x8f")
                        sys.exit(0)
                    print("1765610399.900  1000  1001 I NfcService: disableReaderMode")
                    print("1765610400.000  1000  1001 I NfcService: enableReaderMode flags=0x8f")
                    print("1765610405.000  1000  1001 I NfcService: disableReaderMode")
                    print("1765610405.250  1000  1002 I ActivityTaskManager: START u0 {{act=android.nfc.action.NDEF_DISCOVERED dat=https://example.com/?p=AA&c=BB cmp=com.example.wallet/.MainActivity (hasExtras)}}")
                    print("1765610405.251  1000  1002 D NfcDispatcher: extras: android.nfc.extra.TAG android.nfc.extra.NDEF_MESSAGES")
                    sys.exit(0)
                sys.exit(0)
            sys.stderr.write(f"unexpected adb args: {{args}}\\n")
            sys.exit(1)
            """
        ),
    )
    return script, log_file


def _write_fake_ssh(tmp_path: Path, fake_adb: Path) -> tuple[Path, Path]:
    log_file = tmp_path / "ssh_calls.jsonl"
    script = write_executable(
        tmp_path / "fake-ssh",
        textwrap.dedent(
            f"""\
            #!/usr/bin/env python3
            import json, os, subprocess, sys
            from pathlib import Path

            log_path = Path({str(log_file)!r})
            args = sys.argv[1:]
            stdin_data = sys.stdin.buffer.read() if not sys.stdin.isatty() else b""
            with log_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({{"args": args, "stdin_len": len(stdin_data)}}) + "\\n")

            remote_cmd = args[-1]
            env = os.environ.copy()
            env["PATH"] = str(Path({str(fake_adb)!r}).parent) + ":" + env.get("PATH", "")
            rewritten = remote_cmd.replace("adb ", {str(fake_adb)!r} + " ", 1)
            proc = subprocess.run(["bash", "-c", rewritten], input=stdin_data, capture_output=True, env=env)
            sys.stdout.buffer.write(proc.stdout)
            sys.stderr.buffer.write(proc.stderr)
            sys.exit(proc.returncode)
            """
        ),
    )
    return script, log_file


def test_phone_over_fake_adb_script(tmp_path: Path) -> None:
    fake_adb, log_file = _write_fake_adb(tmp_path, locked=False)
    phone = Phone("SYNTH000001", LocalAdbTransport(adb_bin=str(fake_adb)))

    assert phone.probe_serial() == "SYNTH000001"
    assert phone.device_reported_serial() == "SYNTH000001"
    state = phone.require_unlocked()
    assert state.screen_on is True
    assert state.keyguard_showing is False
    assert state.unlocked is True
    assert state.nfc_enabled is True
    assert phone.foreground_app() == CHROME_PACKAGE

    phone.open_url("http://127.0.0.1:8895/login")
    phone.bring_chrome_to_front()
    phone.tap(200, 230)
    assert phone.find_ui_element_center("Start NFC") == (200, 230)
    assert phone.find_ui_element_center(r"^Allow$") == (700, 1250)
    assert phone.find_ui_element_center("Hold") is None

    shot = phone.screenshot(tmp_path / "shot.png")
    assert shot.read_bytes().startswith(PNG_MAGIC)

    phone.setup_cdp_forward(9222)
    phone.setup_reverse(8895)
    # the log is cleared first, then the mark is taken with what the phone answered to that one read
    clear = phone.clear_logcat()
    assert clear == LogcatClear(cleared=True, output="", returncode=0)
    mark = phone.logcat_mark()
    assert mark.timestamp == 1765610400.0
    # what the read answered, on one line with single spaces (the fake printed two)
    assert mark.read == "1765610400.000 1000 1001 I NfcService: enableReaderMode flags=0x8f"
    assert mark.returncode == 0
    report = parse_nfc_logcat(phone.read_logcat_since(mark.timestamp))
    assert len(report.dispatch_events) == 1
    ev = report.dispatch_events[0]
    assert ev.action == "android.nfc.action.NDEF_DISCOVERED"
    assert ev.target_package == "com.example.wallet"
    assert ev.target_component == "com.example.wallet/.MainActivity"
    assert "android.nfc.extra.TAG" in ev.extras
    assert "android.nfc.extra.NDEF_MESSAGES" in ev.extras
    assert len(report.external_dispatches()) == 1
    assert len(report.reader_mode_lines) == 1

    calls = [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines()]
    flat = [" ".join(c) for c in calls]
    assert not any("input text" in line for line in flat)
    assert any("KEYCODE_WAKEUP" in line for line in flat)
    assert any("am start -a android.intent.action.VIEW" in line for line in flat)
    assert any("input tap 200 230" in line for line in flat)
    assert any("uiautomator dump /dev/tty" in line for line in flat)
    assert not any("hil-ui.xml" in line for line in flat)
    assert any("logcat -d -v epoch -T 1765610400.000" in line for line in flat)
    # the one clear: the default buffers only, and nothing written to the phone besides the taps and the key event
    assert [c for c in calls if "logcat" in c and "-c" in c] == [
        ["-s", "SYNTH000001", "shell", "logcat", "-c"]
    ]
    assert not any(c[:1] == ["shell"] and any(w in c for w in ("setprop", "reboot", "pm ", "stop")) for c in calls)
    assert not any("getprop" in line and "imei" in line for line in flat)


def test_device_reported_serial_falls_back_to_attached_check_or_fails_closed() -> None:
    def make(prop_output: str, *, serial_result: CommandResult | None = None) -> Phone:
        def handler(_serial: str, args: tuple[str, ...], _binary: bool) -> CommandResult:
            if tuple(args) == ("shell", "getprop", "ro.serialno"):
                return CommandResult(returncode=0, stdout=prop_output, stderr="")
            if tuple(args) == ("get-serialno",):
                return serial_result or CommandResult(returncode=0, stdout="SYNTH000001", stderr="")
            return CommandResult(returncode=0, stdout="", stderr="")

        return Phone("SYNTH000001", ScriptedPhoneTransport(handler))

    assert make("SYNTH000001\n").device_reported_serial() == "SYNTH000001"
    assert make("").device_reported_serial() == "SYNTH000001"
    assert make("OTHER00009\n").device_reported_serial() == "OTHER00009"
    detached = CommandResult(returncode=1, stdout="", stderr="device not found")
    with pytest.raises(PhoneTransportError, match="device not found"):
        make("", serial_result=detached).device_reported_serial()
    wrong_attached = CommandResult(returncode=0, stdout="", stderr="")
    assert make("", serial_result=wrong_attached).device_reported_serial() == ""


def test_phone_locked_raises_and_never_sends_pin(tmp_path: Path) -> None:
    fake_adb, log_file = _write_fake_adb(tmp_path, locked=True)
    phone = Phone("SYNTH000001", LocalAdbTransport(adb_bin=str(fake_adb)))

    with pytest.raises(PhoneLockedError, match="never sends a PIN"):
        phone.require_unlocked()

    calls = [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines()]
    assert not any("text" in c for c in calls)


def test_phone_rejects_non_loopback_urls_and_bad_coords(tmp_path: Path) -> None:
    fake_adb, _ = _write_fake_adb(tmp_path)
    phone = Phone("SYNTH000001", LocalAdbTransport(adb_bin=str(fake_adb)))

    with pytest.raises(ValueError, match="non-loopback"):
        phone.open_url("https://example.com/login")
    with pytest.raises(ValueError, match="non-negative"):
        phone.tap(-1, 50)


def test_phone_over_fake_ssh_and_live_loopback_cdp(tmp_path: Path) -> None:
    fake_adb, _ = _write_fake_adb(tmp_path)
    fake_ssh, ssh_log = _write_fake_ssh(tmp_path, fake_adb)
    sample_payload = json.dumps(
        {
            "url": "http://127.0.0.1:8895/login",
            "visibility": "visible",
            "hasFocus": True,
            "ndefReader": "function",
            "nfcPermission": "granted",
            "holdState": "held",
            "holdReason": "",
            "holdEnabled": True,
            "barAttrState": "held",
            "barText": "NFC: held",
            "scanStatus": "Scanning... tap your card",
            "ndefRaw": "",
            "visibleViews": ["login-view"],
        }
    )
    server = FakeCdpServer("http://127.0.0.1:8895/login", sample_payload)
    server.start()
    try:
        local_reply = cdp_eval_local(server.port, "1+1")
        assert local_reply["url"] == "http://127.0.0.1:8895/login"
        assert json.loads(local_reply["value"])["holdState"] == "held"

        transport = SshAdbTransport(host="bench-small.example", user="root", ssh_bin=str(fake_ssh))
        phone = Phone("SYNTH000001", transport)
        assert phone.probe_serial() == "SYNTH000001"
        assert phone.device_reported_serial() == "SYNTH000001"
        page = phone.read_page_state(server.port, url_prefix="http://127.0.0.1:8895")
        assert page.is_reader_held() is True
        assert page.hold_state == "held"
        assert page.nfc_permission == "granted"
        assert page.saw_tag_read() is False

        ssh_calls = [json.loads(line) for line in ssh_log.read_text(encoding="utf-8").splitlines()]
        assert any("BatchMode=yes" in c["args"] and "root@bench-small.example" in c["args"] for c in ssh_calls)
        assert server.received_expressions[0] == "1+1"
        assert "BoltcardNfc" in server.received_expressions[-1]
    finally:
        server.close()


def test_cdp_exception_raises_cdp_error() -> None:
    server = FakeCdpServer("http://127.0.0.1:8895/login", None, exception_text="ReferenceError: boom")
    server.start()
    try:
        with pytest.raises(CdpError, match="ReferenceError"):
            cdp_eval_local(server.port, "bad()")
    finally:
        server.close()


def test_screenshot_rejects_non_png_bytes(tmp_path: Path) -> None:
    transport = ScriptedPhoneTransport(
        lambda _s, _a, _b: CommandResult(returncode=0, stdout=b"not-a-png", stderr="")
    )
    phone = Phone("SYNTH000001", transport)
    with pytest.raises(PhoneError, match="PNG"):
        phone.screenshot(tmp_path / "bad.png")


def test_transport_error_propagates() -> None:
    transport = ScriptedPhoneTransport(
        lambda _s, _a, _b: CommandResult(returncode=1, stdout="", stderr="device offline")
    )
    phone = Phone("SYNTH000001", transport)
    with pytest.raises(PhoneTransportError, match="device offline"):
        phone.probe_serial()


def test_parsers_edge_cases() -> None:
    st = parse_screen_state("mWakefulness=Dozing\nmDreamingLockscreen=true\n", "0")
    assert st.screen_on is False
    assert st.keyguard_showing is True
    assert st.unlocked is False
    assert st.nfc_enabled is False

    assert parse_foreground_app("mResumedActivity: ActivityRecord{1 u0 com.example.app/.Act t1}") == "com.example.app"
    assert parse_ui_element_center("not xml", "Allow") is None
    assert parse_ui_element_center("", "Allow") is None

    report = parse_nfc_logcat(
        "12-13 10:00:00.000 1 1 I NfcService: enableReaderMode\n"
        "12-13 10:00:01.000 1 1 I ActivityTaskManager: START u0 {act=android.nfc.action.TECH_DISCOVERED pkg=com.other.app}\n"
    )
    assert len(report.dispatch_events) == 1
    assert report.dispatch_events[0].target_package == "com.other.app"
    assert report.external_dispatches() == list(report.dispatch_events)

    newer = parse_nfc_logcat(
        "1765610405.250 1000 1002 I ActivityTaskManager: START u0 "
        "{act=android.nfc.action.NDEF_DISCOVERED dat=https://example.com/ "
        "cmp=ComponentInfo{com.android.chrome/org.chromium.chrome.browser.ChromeTabbedActivity} (has extras)}\n"
    )
    assert len(newer.dispatch_events) == 1
    assert newer.dispatch_events[0].target_package == CHROME_PACKAGE
    assert newer.external_dispatches() == []
    assert newer.has_any_tag_dispatch() is True
    assert newer.dispatch_events[0].timestamp == "1765610405.250"

    empty = parse_nfc_logcat("1765610405.250 1000 1002 I WifiService: unrelated\n")
    assert empty.dispatch_events == ()
    assert empty.has_any_tag_dispatch() is False


def test_logcat_mark_and_window_keep_only_new_lines() -> None:
    dump = (
        "1765610399.900 1000 1001 I NfcService: disableReaderMode\n"
        "1765610400.000 1000 1001 I NfcService: enableReaderMode\n"
        "1765610405.250 1000 1002 I ActivityTaskManager: START u0 {act=android.nfc.action.NDEF_DISCOVERED\n"
        "  cmp=com.other.app/.Main}\n"
        "1765610406.000 1000 1002 D NfcDispatcher: dispatchTag\n"
    )
    assert logcat_last_timestamp(dump) == 1765610406.0
    assert logcat_last_timestamp("") == 0.0

    window = filter_logcat_after(dump, 1765610400.0)
    assert "1765610399.900" not in window
    assert "1765610400.000" not in window
    assert window.splitlines()[0].startswith("1765610405.250")
    assert "  cmp=com.other.app/.Main}" in window
    report = parse_nfc_logcat(window)
    assert len(report.dispatch_events) == 1
    assert report.dispatch_events[0].target_component == "com.other.app/.Main"
    assert filter_logcat_after(dump, 0.0) == dump
    assert filter_logcat_after(dump, 1765610406.0) == ""


def test_adb_text_read_decodes_invalid_utf8_with_replacement_and_keeps_binary_exact(tmp_path: Path) -> None:
    expected_png = PNG_MAGIC + b"\xa3\xff\x00\x80\r\nEXACTPNG"
    fake_adb = write_executable(
        tmp_path / "fake-adb-nonutf8",
        textwrap.dedent(
            f"""\
            #!/usr/bin/env python3
            import sys
            args = sys.argv[1:]
            cmd = args[2:] if len(args) >= 2 and args[0] == "-s" else args
            if cmd[:2] == ["exec-out", "screencap"]:
                sys.stdout.buffer.write({expected_png!r})
                sys.exit(0)
            if cmd and cmd[0] == "shell" and "logcat" in cmd:
                sys.stdout.buffer.write(
                    b"1765610400.000 1000 1001 I Old: before \\xa3 mark\\n"
                    b"1765610405.100 1000 1001 I NfcService: enableReaderMode price=\\xa310 raw=\\xff\\x80\\n"
                    b"1765610405.250 1000 1002 I ActivityTaskManager: START u0 "
                    b"{{act=android.nfc.action.NDEF_DISCOVERED cmp=com.example.wallet/.MainActivity}}\\n"
                )
                sys.stderr.buffer.write(b"warn \\xa3\\n")
                sys.exit(0)
            sys.exit(0)
            """
        ),
    )
    fake_ssh, _ = _write_fake_ssh(tmp_path, fake_adb)

    for idx, transport in enumerate(
        (
            LocalAdbTransport(adb_bin=str(fake_adb)),
            SshAdbTransport(host="bench-small.example", user="root", ssh_bin=str(fake_ssh)),
        )
    ):
        phone = Phone("SYNTH000001", transport)
        window = phone.read_logcat_since(1765610400.0)
        assert "before" not in window
        assert "price=\ufffd10" in window
        assert "raw=\ufffd\ufffd" in window
        report = parse_nfc_logcat(window)
        assert len(report.dispatch_events) == 1
        assert report.dispatch_events[0].target_package == "com.example.wallet"

        shot = phone.screenshot(tmp_path / f"shot-{idx}.png")
        assert shot.read_bytes() == expected_png


def test_read_logcat_since_bounds_the_adb_command_by_the_mark() -> None:
    transport = ScriptedPhoneTransport(
        lambda _s, _a, _b: CommandResult(
            returncode=0,
            stdout=(
                "1765610400.000 1000 1001 I NfcService: at-mark\n"
                "1765610405.500 1000 1001 I NfcService: after-mark\n"
            ),
            stderr="",
        )
    )
    phone = Phone("SYNTH000001", transport)

    window = phone.read_logcat_since(1765610400.0)
    assert "at-mark" not in window
    assert "after-mark" in window
    assert transport.adb_calls[-1] == (
        "SYNTH000001",
        ("shell", "logcat", "-d", "-v", "epoch", "-T", "1765610400.000"),
    )

    phone.read_logcat_since(1765610405.25)
    assert transport.adb_calls[-1] == (
        "SYNTH000001",
        ("shell", "logcat", "-d", "-v", "epoch", "-T", "1765610405.250"),
    )


def test_an_unmarked_read_takes_the_whole_buffer_and_never_a_tail() -> None:
    """Issue #189. Without a mark the read used to ask for `-T 500`: a tail of the log, on which no verdict may rest.
    The fake phone answers the mark read with a buffer's heading, which carries no timestamp, as every hardware
    run's buffer may have; the read must then be the whole log, bounded by nothing."""
    dump = (
        "1765610399.900 1000 1001 I NfcService: before\n"
        "1765610405.500 1000 1001 I NfcService: after\n"
        "1765610406.000 1000 999 I ActivityManager: still after\n"
    )
    seen: list[tuple[str, ...]] = []

    def handler(_serial: str, args: tuple[str, ...], _binary: bool) -> CommandResult:
        seen.append(args)
        if "-t" in args:
            return CommandResult(0, "--------- beginning of main\n", "")
        return CommandResult(0, dump, "")

    phone = Phone("SYNTH000001", ScriptedPhoneTransport(handler))

    mark = phone.logcat_mark()
    assert mark.timestamp == 0.0, "a line that is not a log entry gives no mark"
    for unmarked in (mark.timestamp, 0.0, -5.0, float("nan")):
        seen.clear()
        window = phone.read_logcat_since(unmarked)
        assert window == dump, "the whole buffer, the oldest line included"
        assert seen == [("shell", "logcat", "-d", "-v", "epoch")], "no bound of any kind: no -T, no tail -t"
    assert not hasattr(phone, "format_logcat_since_arg")


def test_a_refused_clear_is_returned_and_raises_nothing() -> None:
    """The clear may be refused by the phone: the caller is told in the return value and the run is not stopped."""
    outputs = {
        ("shell", "logcat", "-c"): CommandResult(1, "", "logcat: Unable to clear the log device! Permission denied\n"),
    }

    def handler(_serial: str, args: tuple[str, ...], _binary: bool) -> CommandResult:
        return outputs[tuple(args)]

    phone = Phone("SYNTH000001", ScriptedPhoneTransport(handler))
    assert phone.clear_logcat() == LogcatClear(
        cleared=False, returncode=1, output="logcat: Unable to clear the log device! Permission denied"
    )
    # a mark read that fails is a mark of 0.0 with the phone's words beside it
    outputs[("shell", "logcat", "-d", "-v", "epoch", "-t", "1")] = CommandResult(1, "", "logcat: read failed\n")
    mark = phone.logcat_mark()
    assert (mark.timestamp, mark.returncode, mark.read) == (0.0, 1, "logcat: read failed")


# ---------------------------------------------------------------- the live tab, stale tabs, the permission

ORIGIN_95 = "http://127.0.0.1:8895"
LOGIN_95 = f"{ORIGIN_95}/login"


def _state(**overrides: Any) -> str:
    return str(page_reply(origin=ORIGIN_95, **overrides)["value"])


def test_reader_takes_the_tab_that_is_visible_and_answers_and_skips_a_frozen_one() -> None:
    """Defect 1 as the hand run met it: the newest listed tab of the address is a hidden one that never answers."""
    fresh = FakeTab("fresh", LOGIN_95, _state())
    stale = FakeTab("stale", LOGIN_95, visibility="hidden", frozen=True)
    with FakeCdpServer("", tabs=[fresh, stale]) as server:
        started = time.monotonic()
        reply = cdp_eval_local(server.port, "1+1", url_prefix=ORIGIN_95, timeout=0.5)
        elapsed = time.monotonic() - started

    assert json.loads(reply["value"])["visibility"] == "visible"
    assert reply["target_id"] == "fresh"
    assert elapsed < 3, "a frozen tab is skipped within its short bound"
    assert server.requests[-1] == "eval:fresh"


def test_reader_prefers_the_visible_tab_over_a_hidden_tab_that_answers() -> None:
    hidden = FakeTab("hidden", LOGIN_95, _state(visibility="hidden"), visibility="hidden")
    shown = FakeTab("shown", LOGIN_95, _state())
    with FakeCdpServer("", tabs=[hidden, shown]) as server:
        reply = cdp_eval_local(server.port, "1+1", url_prefix=ORIGIN_95, timeout=0.5)

    assert reply["target_id"] == "shown"


def test_reader_reports_a_hidden_page_as_hidden_rather_than_failing() -> None:
    hidden = FakeTab("hidden", LOGIN_95, _state(visibility="hidden", hold_state="released"), visibility="hidden")
    with FakeCdpServer("", tabs=[hidden]) as server:
        page = parse_page_state(cdp_eval_local(server.port, "1+1", url_prefix=ORIGIN_95, timeout=0.5))

    assert page is not None and page.visibility == "hidden"
    assert page.is_reader_held() is False


def test_reader_gives_up_within_bounds_when_no_tab_answers() -> None:
    frozen = FakeTab("frozen", LOGIN_95, visibility="hidden", frozen=True)
    with FakeCdpServer("", tabs=[frozen]) as server:
        started = time.monotonic()
        with pytest.raises(CdpError, match="no tab of the page answered"):
            cdp_eval_local(server.port, "1+1", url_prefix=ORIGIN_95, timeout=0.3)
        elapsed = time.monotonic() - started

    # three attempts of 0.3 s and two pauses of 0.5 s: never the old fifteen-second wait
    assert elapsed < 3.5


def test_reader_retries_when_a_tab_answers_only_on_a_later_attempt() -> None:
    tab = FakeTab("tab", LOGIN_95, _state(), frozen=True)
    with FakeCdpServer("", tabs=[tab]) as server:
        server.on_frozen = lambda stalled: setattr(stalled, "frozen", False)
        reply = cdp_eval_local(server.port, "1+1", url_prefix=ORIGIN_95, timeout=0.3)

    assert reply["attempt"] == 2
    assert reply["tab_count"] == 1


def test_the_bench_host_copy_of_the_reader_takes_the_live_tab_too(tmp_path: Path) -> None:
    """The same program text runs over ssh: the stale tab is closed there and the live tab is read."""
    fake_adb, _ = _write_fake_adb(tmp_path, locked=False)
    fake_ssh, _ = _write_fake_ssh(tmp_path, fake_adb)
    stale = FakeTab("stale", LOGIN_95, visibility="hidden", frozen=True)
    older = FakeTab("older", LOGIN_95, visibility="hidden")
    transport = SshAdbTransport(host="bench-small.example", user="root", ssh_bin=str(fake_ssh))
    with FakeCdpServer("", tabs=[older, stale]) as server:
        phone = Phone("SYNTH000001", transport)
        assert phone.close_stale_tabs(server.port, url_prefix=ORIGIN_95) == 2, "both stale tabs, and the fresh one with them"
        fresh = FakeTab("fresh", LOGIN_95, _state())
        server.tabs.append(fresh)
        page = phone.read_page_state(server.port, url_prefix=ORIGIN_95, timeout=0.5)
        grant = phone.grant_nfc_permission(server.port, origin=ORIGIN_95)

    assert server.tab_ids() == ["fresh"]
    assert page is not None and page.is_reader_held() is True
    assert grant == {"origin": ORIGIN_95, "granted": ["nfc"]}
    assert server.grants == [{"origin": ORIGIN_95, "permissions": ["nfc"]}]


def test_stale_tabs_of_the_harness_address_are_closed_and_nothing_else() -> None:
    own_old = FakeTab("own-old", LOGIN_95, visibility="hidden", frozen=True)
    own_root = FakeTab("own-root", f"{ORIGIN_95}/")
    lookalike = FakeTab("lookalike", "http://127.0.0.1:88951/login")
    other = FakeTab("other", "chrome://newtab/")
    with FakeCdpServer("", tabs=[own_old, own_root, lookalike, other]) as server:
        result = cdp.run(server.port, "close_tabs", {"url_prefix": ORIGIN_95})
        with pytest.raises(ValueError, match="non-loopback"):
            cdp.run(server.port, "close_tabs", {"url_prefix": "https://bench.example"})
        with pytest.raises(CdpError, match="unknown CDP operation"):
            cdp.run(server.port, "close_everything", {"url_prefix": ORIGIN_95})

    assert result == {"closed": 2, "stale": 2}
    assert server.closes == ["own-old", "own-root"], "only tabs of the whole origin, never a longer port"
    assert server.tab_ids() == ["lookalike", "other"]


@pytest.mark.parametrize("bad_port", ["abc", "99999"])
def test_a_harness_address_whose_port_is_not_a_number_is_refused_like_any_other_address(
    tmp_path: Path, bad_port: str
) -> None:
    """Issue #174, item 3. The harness builds this address itself, so no run reaches the case; its port is
    read inside the guard all the same. Such an address is not the harness's own: every operation that
    takes it refuses it with the module's sentence and not the parser's, before anything is asked of
    the browser, in this process and on the bench host."""
    bad = f"http://127.0.0.1:{bad_port}"
    refusal = f"refusing non-loopback CDP address: {bad!r}"

    with FakeCdpServer("") as server:
        for operation, params in (
            ("close_tabs", {"url_prefix": bad}),
            ("close_covering_tabs", {"url_prefix": bad}),
            ("grant", {"origin": bad}),
        ):
            with pytest.raises(ValueError, match=re.escape(refusal)) as exc_info:
                cdp.run(server.port, operation, params)
            assert str(exc_info.value) == refusal
        assert server.requests == [], "nothing was asked of the browser"
        assert server.tab_ids() == ["1"]

    # the same program on the bench host answers over its protocol: the refusal arrives there as the
    # module's own error, in its sentence
    fake_adb, _ = _write_fake_adb(tmp_path, locked=False)
    fake_ssh, _ = _write_fake_ssh(tmp_path, fake_adb)
    phone = Phone("SYNTH000001", SshAdbTransport(host="bench-small.example", user="root", ssh_bin=str(fake_ssh)))
    with FakeCdpServer("") as server:
        for refuse in (
            lambda: phone.close_stale_tabs(server.port, url_prefix=bad),
            lambda: phone.grant_nfc_permission(server.port, origin=bad),
        ):
            with pytest.raises(CdpError, match=re.escape(refusal)) as exc_info:
                refuse()
            assert "Port could not be cast" not in str(exc_info.value)
            assert "out of range" not in str(exc_info.value)

    assert server.requests == [], "nothing was asked of the browser from there either"


def test_the_covering_tab_is_the_other_tab_that_says_it_is_visible() -> None:
    ours = FakeTab("ours", LOGIN_95, _state(visibility="hidden"), visibility="hidden")
    covering = FakeTab("covering", "http://127.0.0.1:8891/login")
    background = FakeTab("background", "http://localhost:8892/login", visibility="hidden", frozen=True)
    with FakeCdpServer("", tabs=[ours, covering, background]) as server:
        first = cdp.run(server.port, "close_covering_tabs", {"url_prefix": ORIGIN_95, "timeout": 0.3})
        again = cdp.run(server.port, "close_covering_tabs", {"url_prefix": ORIGIN_95, "timeout": 0.3})

    assert first == {"closed": 1, "probed": 2}
    assert again == {"closed": 0, "probed": 1}
    assert server.closes == ["covering"]
    assert server.tab_ids() == ["ours", "background"]


def test_a_tab_of_another_address_is_neither_probed_nor_closed_as_a_covering_tab() -> None:
    """Review finding 3: only pages of this phone are looked for in front of the page, by any of its names."""
    ours = FakeTab("ours", LOGIN_95, _state(visibility="hidden"), visibility="hidden")
    newtab = FakeTab("newtab", "chrome://newtab/")
    outside = FakeTab("outside", "https://example.org/")
    lan = FakeTab("lan", "http://192.168.1.2:8890/login")
    lookalike = FakeTab("lookalike", "http://127.0.0.1.evil.example:8890/login")
    noport = FakeTab("noport", "http://127.0.0.1/")
    v6 = FakeTab("v6", "http://[::1]:8893/login", visibility="hidden", frozen=True)
    with FakeCdpServer("", tabs=[ours, v6, noport, lookalike, lan, outside, newtab]) as server:
        # the phone's own page by its IPv6 name is the only candidate, and it is frozen, so it is left alone
        result = cdp.run(server.port, "close_covering_tabs", {"url_prefix": ORIGIN_95, "timeout": 0.3})

    assert result == {"closed": 0, "probed": 1}, "the other addresses are not candidates; the frozen own page is left alone"
    assert server.requests == ["list", "eval:v6"], "one listing, and one evaluation: of the phone's own page only"
    assert server.closes == []
    assert server.tab_ids() == ["ours", "v6", "noport", "lookalike", "lan", "outside", "newtab"]


@pytest.mark.parametrize(
    "url",
    [
        "http://127.0.0.1:abc/login",  # a port that is not a number
        "http://127.0.0.1:99999/login",  # a port out of range
        "http://[::1/login",  # an address that cannot be parsed
        "",
    ],
)
def test_an_address_that_gives_no_port_makes_a_tab_no_candidate(url: str) -> None:
    """Second review note N4: the port is read inside the guard, so such a tab is left alone instead of
    stopping the look for the covering tab."""
    assert cdp._is_own_page(url) is False

    ours = FakeTab("ours", LOGIN_95, _state(visibility="hidden"), visibility="hidden")
    odd = FakeTab("odd", url)
    with FakeCdpServer("", tabs=[ours, odd]) as server:
        result = cdp.run(server.port, "close_covering_tabs", {"url_prefix": ORIGIN_95, "timeout": 0.3})

    assert result == {"closed": 0, "probed": 0}
    assert server.requests == ["list"], "one listing, and no evaluation"
    assert server.closes == []
    assert server.tab_ids() == ["ours", "odd"]


def test_a_permission_is_granted_to_the_harness_origin_through_the_browser_socket() -> None:
    with FakeCdpServer("") as server:
        granted = cdp.run(server.port, "grant", {"origin": ORIGIN_95, "permissions": ["nfc"]})
        with pytest.raises(ValueError, match="non-loopback"):
            cdp.run(server.port, "grant", {"origin": "https://bench.example", "permissions": ["nfc"]})

    assert granted == {"origin": ORIGIN_95, "granted": ["nfc"]}
    assert server.grants == [{"origin": ORIGIN_95, "permissions": ["nfc"]}]
    assert "eval:1" not in server.requests


def test_a_refused_permission_grant_is_an_error_that_names_the_refusal() -> None:
    with FakeCdpServer("", grant_refusal="Browser.grantPermissions wasn't found") as server:
        with pytest.raises(CdpError, match="was refused: Browser.grantPermissions wasn't found"):
            cdp.run(server.port, "grant", {"origin": ORIGIN_95, "permissions": ["nfc"]})

    assert server.grants == [{"origin": ORIGIN_95, "permissions": ["nfc"]}]


@pytest.mark.parametrize("bad_port", ["abc", "99999"])
def test_a_browser_socket_address_whose_port_is_not_a_number_is_the_modules_own_error(bad_port: str) -> None:
    """Issue #174, item 3. The address of the browser's debugger socket is the browser's own, read from
    `/json/version`. A port in it that is not a number is `CdpError`, like every socket that cannot be
    used, and not the parser's error; nothing is asked of the socket."""
    socket_url = f"ws://127.0.0.1:{bad_port}/devtools/browser/1"
    with FakeCdpServer("", browser_socket=socket_url) as server:
        with pytest.raises(CdpError, match="no usable port") as exc_info:
            cdp.run(server.port, "grant", {"origin": ORIGIN_95, "permissions": ["nfc"]})

    assert str(exc_info.value) == f"CDP WebSocket address has no usable port: {socket_url!r}"
    assert server.grants == []


def test_nfc_service_reader_mode_is_read_from_the_line_the_hand_run_greps() -> None:
    assert parse_nfc_reader_mode("mState=On\nmEnableReader: true\n") is True
    assert parse_nfc_reader_mode("mEnableReader: false\n") is False
    assert parse_nfc_reader_mode("mState=On\n") is None
    assert parse_nfc_reader_mode("") is None


def test_the_fake_browser_knows_the_card_data_expressions_by_their_markers() -> None:
    """Finding 2. The markers are pinned in two places on purpose: a change in `phone.py` must fail here."""
    assert fakes.CARD_DATA_SCAN_MARKER == "/* boltcard-hil: card-data scan */"
    assert fakes.CARD_DATA_RESTORE_MARKER == "/* boltcard-hil: card-data restore */"
    assert CARD_DATA_SCAN_EXPR.startswith(fakes.CARD_DATA_SCAN_MARKER)
    assert CARD_DATA_RESTORE_EXPR.startswith(fakes.CARD_DATA_RESTORE_MARKER)
    assert is_card_data_scan(CARD_DATA_SCAN_EXPR) and is_card_data_restore(CARD_DATA_RESTORE_EXPR)
    assert not is_card_data_scan("1+1") and not is_card_data_restore("document.visibilityState")


IDENTIFIER_AND_TAP_CONTAINERS = (
    "priv-uid-display",
    "priv-ndef",
    "pub-ndef",
    "undep-uid-display",
    "term-uid-display",
    "wiped-uid-display",
)


def test_the_injected_style_hides_the_pages_own_containers_whatever_their_content_at_every_look() -> None:
    """Issue #174, item 1. The content rule sees the page at a look; what the page renders after the last look
    was captured. The style the scan injects names the page's own containers of card data, so each is hidden
    from the moment it is filled, and it is injected at every look, also when the content rule found
    nothing: an empty container is hidden before it is filled. The restore takes the style away again.
    Issue #182: the six the page fills beside the key preview (the identifier of four views, the tap's own
    address in two) are read back out of the expression the page is given, and each is in its rule."""
    # the rule as the page's style sheet gets it, pinned here in full: a change in `phone.py` must fail
    assert CARD_DATA_CONTAINERS == (
        "pub-keys", "priv-keys", "undep-keys", "ndef-raw", "pub-uid-display",
        "priv-uid-display", "priv-ndef", "pub-ndef", "undep-uid-display", "term-uid-display", "wiped-uid-display",
    )
    selector = ", ".join(f"#{name}" for name in CARD_DATA_CONTAINERS)
    assert f'  const containers = {json.dumps(selector)};\n' in CARD_DATA_SCAN_EXPR
    declared = re.search(r'\n  const containers = ("[^"\n]*");\n', CARD_DATA_SCAN_EXPR)
    assert declared, "the scan names no containers"
    in_the_rule = set(json.loads(declared.group(1)).split(", "))
    for name in IDENTIFIER_AND_TAP_CONTAINERS:
        assert f"#{name}" in in_the_rule, f"the injected style does not hide #{name}"
    assert 'const mark = "data-hil-card-data";' in CARD_DATA_SCAN_EXPR
    assert 'const styleId = "hil-card-data-style";' in CARD_DATA_SCAN_EXPR
    assert (
        'style.textContent = "[" + mark + "], " + containers + " { visibility: hidden !important; }";'
        in CARD_DATA_SCAN_EXPR
    )
    assert "if (!document.getElementById(styleId)) {" in CARD_DATA_SCAN_EXPR
    assert "marked.size &&" not in CARD_DATA_SCAN_EXPR, "the style is not withheld while nothing was found"
    assert 'document.getElementById("hil-card-data-style")' in CARD_DATA_RESTORE_EXPR
    assert "if (style) style.remove();" in CARD_DATA_RESTORE_EXPR


class _TemplateElements(HTMLParser):
    """The elements of the login page's template that carry an id: their tag, what is inside them, and
    the ids above them."""

    _EMPTY = {"meta", "link", "br", "hr", "img", "input", "path", "source", "wbr"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.open: list[tuple[str, str]] = []
        self.tag_of: dict[str, str] = {}
        self.above: dict[str, list[str]] = {}
        self.ids_inside: dict[str, set[str]] = {}
        self.tags_inside: dict[str, set[str]] = {}

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        element_id = dict(attrs).get("id") or ""
        if element_id:
            self.tag_of[element_id] = tag
            self.above[element_id] = [opened_id for _, opened_id in self.open if opened_id]
        for _, opened_id in self.open:
            if not opened_id:
                continue
            self.tags_inside.setdefault(opened_id, set()).add(tag)
            if element_id:
                self.ids_inside.setdefault(opened_id, set()).add(element_id)
        if tag not in self._EMPTY:
            self.open.append((tag, element_id))

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)
        if tag not in self._EMPTY:
            self.open.pop()

    def handle_endtag(self, tag: str) -> None:
        for index in range(len(self.open) - 1, -1, -1):
            if self.open[index][0] == tag:
                del self.open[index:]
                return


def test_the_hidden_containers_are_the_pages_own_and_hold_no_control_the_harness_taps() -> None:
    """Issue #174, item 1. The containers the injected style hides are the login page's own, read from its
    template and script: each exists there empty from load and is filled with card data by the script, and
    every container the script fills with the key preview is among them. None holds the start button, the
    one control of the page the harness taps (the `Allow` prompt is Android's own, not in the page).
    Issue #182: the elements the script fills with the card's identifier or with the tap's address are read
    out of the script the same way, and each of those six is among the containers."""
    assert CARD_DATA_CONTAINERS == (
        "pub-keys", "priv-keys", "undep-keys", "ndef-raw", "pub-uid-display",
        "priv-uid-display", "priv-ndef", "pub-ndef", "undep-uid-display", "term-uid-display", "wiped-uid-display",
    )

    page = _TemplateElements()
    page.feed((REPO_ROOT / "templates" / "loginPage.ts").read_text(encoding="utf-8"))
    assert not page.open, "the template is read whole"
    script = (REPO_ROOT / "static" / "js" / "login.js").read_text(encoding="utf-8")
    filled = set(re.findall(r"getElementById\('([^']+)'\)\.(?:replaceChildren\(|textContent = )", script))

    for name in CARD_DATA_CONTAINERS:
        assert name in page.tag_of, f"the template has no element #{name}"
        assert name in filled, f"the script fills no #{name}"
        assert not page.ids_inside.get(name) and not page.tags_inside.get(name), f"#{name} is not empty from load"

    key_previews = set(re.findall(r"getElementById\('([^']+)'\)\.replaceChildren\(buildKeysRows\(", script))
    assert key_previews == {"undep-keys", "pub-keys", "priv-keys"}
    assert key_previews <= set(CARD_DATA_CONTAINERS)

    identifier_fill = r"getElementById\('([^']+)'\)\.textContent = 'UID: ' \+ result\.uidHex\.toUpperCase\(\)"
    tap_fill = r"getElementById\('([^']+)'\)\.textContent = result\.ndef \|\| ''"
    identifiers = set(re.findall(identifier_fill, script))
    taps = set(re.findall(tap_fill, script))
    assert identifiers == {
        "pub-uid-display", "priv-uid-display", "undep-uid-display", "term-uid-display", "wiped-uid-display",
    }
    assert taps == {"pub-ndef", "priv-ndef"}
    assert set(IDENTIFIER_AND_TAP_CONTAINERS) == (identifiers - {"pub-uid-display"}) | taps
    for name in IDENTIFIER_AND_TAP_CONTAINERS:
        assert name in CARD_DATA_CONTAINERS, f"#{name} is filled beside the key preview and not hidden by rule"

    start_button = "nfc-start-btn"
    assert start_button in page.tag_of
    for name in CARD_DATA_CONTAINERS:
        assert start_button not in page.ids_inside.get(name, set())
        assert not page.tags_inside.get(name, set()) & {"button", "a", "input", "select", "textarea", "label", "summary"}


def test_card_data_scan_answer_is_parsed_and_an_incomplete_one_is_refused() -> None:
    """Finding 2: an answer that does not say what is still shown is an error, never "nothing"."""
    good = parse_card_data_scan({"url": "", "value": json.dumps({"visibility": "visible", "hidden": 3, "remaining": 0})})
    assert good == CardDataScan(visibility="visible", hidden=3, remaining=0)

    for bad in (
        {"visibility": "visible", "hidden": 3},
        {"visibility": "visible", "hidden": 3, "remaining": -1},
        {"visibility": "visible", "hidden": True, "remaining": 0},
        {"visibility": "visible", "hidden": 3, "remaining": "0"},
        {},
    ):
        with pytest.raises(CdpError, match="card data scan did not report"):
            parse_card_data_scan({"url": "", "value": json.dumps(bad)})
    with pytest.raises(CdpError, match="non-JSON"):
        parse_card_data_scan({"url": "", "value": "not json"})
    with pytest.raises(CdpError, match="value type"):
        parse_card_data_scan({"url": "", "result": {}})


def test_scan_and_restore_go_through_the_transport_apart_from_the_page_state_reads() -> None:
    """Finding 2: the two expressions do not count as page-state reads, which tests number."""
    transport = ScriptedPhoneTransport(lambda _s, _a, _b: CommandResult(0, "", ""), lambda _p, _e, _u: {"url": "", "value": "{}"})
    phone = Phone("SYNTH000001", transport)

    assert phone.scan_card_data(9222, url_prefix="http://127.0.0.1:8895") == CardDataScan("visible", 0, 0)
    phone.restore_card_data(9222, url_prefix="http://127.0.0.1:8895")

    assert transport.cdp_calls == []
    assert [call[1].split("*/")[0] for call in transport.card_data_calls] == [
        "/* boltcard-hil: card-data scan ",
        "/* boltcard-hil: card-data restore ",
    ]



# One buffer size line and one line of the service's record; synthetic.
FAKE_BUFFER_LINE = "main: ring buffer is 256 KiB (250 KiB consumed), max entry is 4096 B, max payload is 4068 B"
FAKE_SERVICE_LINE = "mLoggingEnabled=false"


def test_the_nfc_logging_flags_are_three_reads_that_write_nothing(tmp_path: Path) -> None:
    """Issue #189. What decides whether the phone's NFC service logs is read by name (never with a bare `getprop`,
    which prints every property of the phone, its serial among them), with the log's buffer sizes; the reads write
    nothing, and every answer of the fake phone is synthetic."""
    fake_adb, log_file = _write_fake_adb(tmp_path)
    phone = Phone("SYNTH000001", LocalAdbTransport(adb_bin=str(fake_adb)))

    flags = phone.nfc_logging_flags()

    assert [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines()] == [
        ["-s", "SYNTH000001", "shell", NFC_SERVICE_LOGGING_COMMAND],
        ["-s", "SYNTH000001", "shell", nfc_logging_flags_command()],
        ["-s", "SYNTH000001", "shell", "logcat", "-g"],
    ]
    command = nfc_logging_flags_command()
    assert command.startswith(
        f"for k in {' '.join(NFC_LOGGING_PROPERTIES)}; do echo \"prop $k=[$(getprop $k)]\"; done; "
        'echo "setting global.verbose_logging=[$(settings get global verbose_logging)]"; '
        'echo "setting secure.verbose_logging=[$(settings get secure verbose_logging)]"'
    ), "one loop over the named properties, then the two named settings: every part of it a read"
    for written in ("setprop", "settings put", "settings delete", "logcat -c", "getprop ro.", "reboot"):
        assert written not in command, written
    assert flags.service_lines == (FAKE_SERVICE_LINE,)
    assert flags.properties == tuple((name, "0" if name == "ro.debuggable" else "<unset>") for name in NFC_LOGGING_PROPERTIES)
    assert flags.settings == (("global.verbose_logging", "<unset>"), ("secure.verbose_logging", "<unset>"))
    assert flags.buffer_lines == (FAKE_BUFFER_LINE,)
    assert flags.errors == ()
    assert flags.to_dict() == {
        "service_lines": [FAKE_SERVICE_LINE],
        "properties": {name: "0" if name == "ro.debuggable" else "<unset>" for name in NFC_LOGGING_PROPERTIES},
        "settings": {"global.verbose_logging": "<unset>", "secure.verbose_logging": "<unset>"},
        "buffer_lines": [FAKE_BUFFER_LINE],
        "errors": [],
    }


def test_the_flags_record_names_what_the_phone_did_not_answer_and_what_it_refused() -> None:
    """Issue #189. An empty or `null` value is `<unset>`, a value the phone never printed is `<not reported>`, and a
    read that failed is an error with what the phone said. `grep` answering 1 is no failure: no line matched."""
    read = CommandResult(0, "", "")

    def parsed(service: CommandResult, answer: str, sizes: CommandResult = read) -> NfcLoggingFlags:
        return parse_nfc_logging_flags(service, CommandResult(0, answer, ""), sizes)

    # two properties and one setting answered, one of them empty and one null; the rest not reported
    flags = parsed(
        CommandResult(0, FAKE_SERVICE_LINE + "\n", ""),
        "prop log.tag.Nfc=[]\nprop persist.nfc.verbose=[1]\nsetting global.verbose_logging=[null]\n",
        CommandResult(0, FAKE_BUFFER_LINE + "\n", ""),
    )
    assert flags.properties == tuple(
        (name, {"log.tag.Nfc": "<unset>", "persist.nfc.verbose": "1"}.get(name, "<not reported>"))
        for name in NFC_LOGGING_PROPERTIES
    )
    assert flags.settings == (("global.verbose_logging", "<unset>"), ("secure.verbose_logging", "<not reported>"))
    assert flags.errors == ()
    assert flags.summary() == (
        "dumpsys nfc: mLoggingEnabled=false; properties: log.tag.Nfc=<unset>, log.tag.NfcService=<not reported>, "
        "log.tag.NfcDispatcher=<not reported>, persist.log.tag.Nfc=<not reported>, persist.nfc.debug=<not reported>, "
        "persist.nfc.verbose=1, persist.sys.nfc.verbose_logging=<not reported>, ro.debuggable=<not reported>, "
        "ro.build.type=<not reported>, ro.build.version.release=<not reported>; "
        "settings: global.verbose_logging=<unset>, secure.verbose_logging=<not reported>; "
        "buffers: main: ring buffer is 256 KiB (250 KiB consumed), max entry is 4096 B, max payload is 4068 B"
    )

    # nothing at all was answered: said so for each part
    empty = parsed(CommandResult(0, "", ""), "", CommandResult(0, "", ""))
    assert empty.summary() == (
        "dumpsys nfc: no line about logging; properties: " + ", ".join(f"{name}=<not reported>" for name in NFC_LOGGING_PROPERTIES)
        + "; settings: global.verbose_logging=<not reported>, secure.verbose_logging=<not reported>; buffers: not reported"
    )

    # grep answering 1 is "no line matched"; anything else the read refused, or said, is an error
    quiet = parse_nfc_logging_flags(CommandResult(1, "", ""), CommandResult(0, "", ""), read)
    assert quiet.errors == () and quiet.service_lines == ()
    refused = parse_nfc_logging_flags(
        CommandResult(2, "", "dumpsys: Permission denied\n"),
        CommandResult(0, "getprop: not found\n", ""),
        CommandResult(1, "", "logcat: Unable to open log device!\n"),
    )
    assert refused.errors == (
        "dumpsys nfc (exit 2): dumpsys: Permission denied",
        "getprop and settings get: getprop: not found",
        "logcat -g (exit 1): logcat: Unable to open log device!",
    )
    assert refused.summary().endswith(
        "not read: dumpsys nfc (exit 2): dumpsys: Permission denied; "
        "getprop and settings get: getprop: not found; logcat -g (exit 1): logcat: Unable to open log device!"
    )

    # what a read printed to stderr is no value: it is an error, said with the exit, and kept off the lines
    on_stderr = parse_nfc_logging_flags(
        CommandResult(1, "", "dumpsys: not found\n"),
        CommandResult(0, "", "getprop: not found\n"),
        CommandResult(1, "main: ring buffer is 256 KiB\n", "logcat: quota exceeded\n"),
    )
    assert on_stderr.errors == (
        "dumpsys nfc (exit 1): dumpsys: not found",
        "getprop and settings get (exit 0): getprop: not found",
        "logcat -g (exit 1): main: ring buffer is 256 KiB logcat: quota exceeded",
    )
    assert on_stderr.service_lines == () and on_stderr.buffer_lines == ("main: ring buffer is 256 KiB",)
    assert on_stderr.properties == tuple((name, "<not reported>") for name in NFC_LOGGING_PROPERTIES)

    # a summary longer than its limit is cut with a mark, and the record can be masked line by line
    long = NfcLoggingFlags(service_lines=("x" * 1000,), properties=(), settings=(), buffer_lines=())
    assert long.summary().endswith(" ...") and len(long.summary()) == NFC_LOGGING_REASON_LIMIT + 4
    masked = refused.redacted(lambda line: line.replace("Permission denied", "<refused>"))
    assert masked.errors[0] == "dumpsys nfc (exit 2): dumpsys: <refused>"
    assert NfcLoggingFlags.unread("adb is gone").errors == ("adb is gone",)
    assert NfcLoggingFlags.unread("adb is gone").summary() == (
        "dumpsys nfc: no line about logging; properties: none reported; settings: none reported; buffers: not reported; "
        "not read: adb is gone"
    )


def test_the_flags_commands_are_shell_that_prints_what_the_parser_reads(tmp_path: Path) -> None:
    """Issue #189. Both reads of the flags are one string that the phone's shell runs as written. They are run on
    this host's POSIX shell with a fake `dumpsys`, `getprop` and `settings` on PATH, so that a quote escaped once
    too many, or a line the filter should keep, is caught here and not on the phone. Every answer is synthetic."""
    bindir = tmp_path / "bin"
    bindir.mkdir()
    write_executable(
        bindir / "dumpsys",
        "#!/bin/sh\n"
        "# synthetic record of an NFC service\n"
        "printf '%s\\n' 'mState=on' 'mEnableReader: true' 'mLoggingEnabled=false' "
        "'verbose_logging: 0' 'mIsNfcAllowed=true'\n",
    )
    write_executable(
        bindir / "getprop",
        "#!/bin/sh\n"
        "# synthetic: a userdebug build with one switch left on; every other property is unset\n"
        "case \"$1\" in\n"
        "  ro.debuggable) echo 1;;\n"
        "  ro.build.type) echo userdebug;;\n"
        "  persist.nfc.verbose) echo 1;;\n"
        "esac\n",
    )
    write_executable(
        bindir / "settings",
        "#!/bin/sh\n"
        "# synthetic: `settings get <scope> <name>`; nothing is set\n"
        "echo null\n",
    )
    # the host's own shell builtins and `grep` beside the three fakes, and nothing else
    env = {"PATH": f"{bindir}:{os.defpath}"}

    service = subprocess.run(["/bin/sh", "-c", NFC_SERVICE_LOGGING_COMMAND], capture_output=True, text=True, env=env, check=True)
    values = subprocess.run(["/bin/sh", "-c", nfc_logging_flags_command()], capture_output=True, text=True, env=env, check=True)
    assert (service.stderr, values.stderr) == ("", "")

    # the filter keeps the lines about logging and verbose, and neither the state nor the reader-mode line
    assert service.stdout.splitlines() == ["mLoggingEnabled=false", "verbose_logging: 0"]
    flags = parse_nfc_logging_flags(
        CommandResult(0, service.stdout, ""), CommandResult(0, values.stdout, ""), CommandResult(0, "", "")
    )
    assert flags.errors == (), "every line of the answer is one the parser reads"
    assert flags.service_lines == ("mLoggingEnabled=false", "verbose_logging: 0")
    switched_on = {"ro.debuggable": "1", "ro.build.type": "userdebug", "persist.nfc.verbose": "1"}
    assert flags.properties == tuple((name, switched_on.get(name, "<unset>")) for name in NFC_LOGGING_PROPERTIES)
    assert flags.settings == (("global.verbose_logging", "<unset>"), ("secure.verbose_logging", "<unset>"))
