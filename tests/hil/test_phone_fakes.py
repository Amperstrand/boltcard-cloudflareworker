"""Fake-based unit tests for Phone, transports (fake adb & ssh scripts), CDP, and NFC logcat."""

from __future__ import annotations

import json
import textwrap
from pathlib import Path

import pytest

from .fakes import FakeCdpServer, write_executable
from .phone import (
    CHROME_PACKAGE,
    DEFAULT_LOGCAT_UNMARKED_TAIL_LINES,
    PNG_MAGIC,
    CdpError,
    CommandResult,
    LocalAdbTransport,
    Phone,
    PhoneError,
    PhoneLockedError,
    PhoneTransportError,
    ScriptedPhoneTransport,
    SshAdbTransport,
    cdp_eval_local,
    filter_logcat_after,
    format_logcat_since_arg,
    logcat_last_timestamp,
    parse_foreground_app,
    parse_nfc_logcat,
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
                if "dumpsys activity activities" in joined:
                    print("topResumedActivity=ActivityRecord{{abc u0 com.android.chrome/org.chromium.chrome.browser.ChromeTabbedActivity t42}}")
                    sys.exit(0)
                if "uiautomator dump" in joined:
                    print("<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>")
                    print('<hierarchy><node text="Start NFC Scan" bounds="[100,200][300,260]" /><node text="Allow" bounds="[600,1200][800,1300]" /></hierarchy>')
                    print("UI hierchary dumped to: /dev/tty")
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
    mark = phone.logcat_mark()
    assert mark == 1765610400.0
    report = parse_nfc_logcat(phone.read_logcat_since(mark))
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
    assert not any("logcat" in c and "-c" in c for c in calls)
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

    unmarked = phone.read_logcat_since(0.0)
    assert "after-mark" in unmarked
    _, unmarked_args = transport.adb_calls[-1]
    assert "-T" in unmarked_args
    t_value = unmarked_args[unmarked_args.index("-T") + 1]
    assert t_value == str(DEFAULT_LOGCAT_UNMARKED_TAIL_LINES)
    assert "-t" not in unmarked_args
    assert "-c" not in unmarked_args
    assert format_logcat_since_arg(1765610400.123) == "1765610400.123"
    assert format_logcat_since_arg(-5.0) == str(DEFAULT_LOGCAT_UNMARKED_TAIL_LINES)
    assert format_logcat_since_arg(float("nan")) == str(DEFAULT_LOGCAT_UNMARKED_TAIL_LINES)
    assert format_logcat_since_arg(float("inf")) == str(DEFAULT_LOGCAT_UNMARKED_TAIL_LINES)

