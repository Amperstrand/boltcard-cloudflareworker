"""Fake-based unit tests for Phone, transports (fake adb & ssh scripts), CDP, and NFC logcat."""

from __future__ import annotations

import base64
import hashlib
import json
import socket
import stat
import struct
import textwrap
import threading
from pathlib import Path

import pytest

from .phone import (
    CHROME_PACKAGE,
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
    parse_foreground_app,
    parse_nfc_logcat,
    parse_screen_state,
    parse_ui_element_center,
)


def _write_fake_adb(tmp_path: Path, *, locked: bool = False) -> tuple[Path, Path]:
    log_file = tmp_path / "adb_calls.jsonl"
    script = tmp_path / "fake-adb"
    script.write_text(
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
                if "dumpsys activity activities" in joined:
                    print("topResumedActivity=ActivityRecord{{abc u0 com.android.chrome/org.chromium.chrome.browser.ChromeTabbedActivity t42}}")
                    sys.exit(0)
                if "uiautomator dump" in joined:
                    print('<hierarchy><node text="Start NFC Scan" bounds="[100,200][300,260]" /><node text="Allow" bounds="[600,1200][800,1300]" /></hierarchy>')
                    sys.exit(0)
                if "logcat -d" in joined:
                    print("12-13 10:00:01.100  1000  1001 I NfcService: enableReaderMode flags=0x8f")
                    print("12-13 10:00:05.250  1000  1002 I ActivityTaskManager: START u0 {{act=android.nfc.action.NDEF_DISCOVERED dat=https://example.com/?p=AA&c=BB cmp=com.example.wallet/.MainActivity (hasExtras)}}")
                    print("12-13 10:00:05.251  1000  1002 D NfcDispatcher: extras: android.nfc.extra.TAG android.nfc.extra.NDEF_MESSAGES")
                    sys.exit(0)
                sys.exit(0)
            sys.stderr.write(f"unexpected adb args: {{args}}\\n")
            sys.exit(1)
            """
        ),
        encoding="utf-8",
    )
    script.chmod(script.stat().st_mode | stat.S_IXUSR)
    return script, log_file


def _write_fake_ssh(tmp_path: Path, fake_adb: Path) -> tuple[Path, Path]:
    log_file = tmp_path / "ssh_calls.jsonl"
    script = tmp_path / "fake-ssh"
    script.write_text(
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
        encoding="utf-8",
    )
    script.chmod(script.stat().st_mode | stat.S_IXUSR)
    return script, log_file


class _FakeCdpServer:
    """Minimal loopback HTTP + RFC 6455 WebSocket server for testing CDP evaluation."""

    def __init__(self, page_url: str, eval_value: object, *, exception_text: str | None = None) -> None:
        self.page_url = page_url
        self.eval_value = eval_value
        self.exception_text = exception_text
        self.received_expressions: list[str] = []
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._sock.bind(("127.0.0.1", 0))
        self.port = self._sock.getsockname()[1]
        self._sock.listen(5)
        self._sock.settimeout(0.1)
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._serve, daemon=True)

    def start(self) -> None:
        self._thread.start()

    def close(self) -> None:
        self._stop.set()
        try:
            self._sock.close()
        except OSError:
            pass
        self._thread.join(timeout=2.0)

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self._sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with conn:
                conn.settimeout(5.0)
                raw = b""
                while b"\r\n\r\n" not in raw:
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    raw += chunk
                if not raw:
                    continue
                head, rest = raw.split(b"\r\n\r\n", 1)
                lines = head.decode("latin1").splitlines()
                req_line = lines[0]
                if req_line.startswith("GET /json "):
                    payload = json.dumps(
                        [
                            {
                                "type": "page",
                                "url": self.page_url,
                                "webSocketDebuggerUrl": f"ws://127.0.0.1:{self.port}/devtools/page/1",
                            }
                        ]
                    ).encode("utf-8")
                    resp = (
                        f"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                        f"Content-Length: {len(payload)}\r\nConnection: close\r\n\r\n"
                    ).encode("ascii") + payload
                    conn.sendall(resp)
                    continue

                if req_line.startswith("GET /devtools/page/1 "):
                    hdrs = {}
                    for line in lines[1:]:
                        if ":" in line:
                            k, v = line.split(":", 1)
                            hdrs[k.strip().lower()] = v.strip()
                    key = hdrs["sec-websocket-key"]
                    accept = base64.b64encode(
                        hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
                    ).decode("ascii")
                    conn.sendall(
                        (
                            "HTTP/1.1 101 Switching Protocols\r\n"
                            "Upgrade: websocket\r\n"
                            "Connection: Upgrade\r\n"
                            f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
                        ).encode("ascii")
                    )

                    def recv_exact(n: int) -> bytes:
                        nonlocal rest
                        while len(rest) < n:
                            chunk = conn.recv(4096)
                            if not chunk:
                                raise EOFError
                            rest += chunk
                        out = rest[:n]
                        rest = rest[n:]
                        return out

                    h2 = recv_exact(2)
                    masked = bool(h2[1] & 0x80)
                    plen = h2[1] & 0x7F
                    if plen == 126:
                        plen = struct.unpack("!H", recv_exact(2))[0]
                    elif plen == 127:
                        plen = struct.unpack("!Q", recv_exact(8))[0]
                    mask = recv_exact(4) if masked else b""
                    data = recv_exact(plen)
                    if masked:
                        data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
                    req_obj = json.loads(data.decode("utf-8"))
                    self.received_expressions.append(req_obj["params"]["expression"])

                    if self.exception_text:
                        reply_body = {
                            "id": req_obj["id"],
                            "result": {"exceptionDetails": {"text": self.exception_text}},
                        }
                    else:
                        reply_body = {
                            "id": req_obj["id"],
                            "result": {"result": {"type": "string", "value": self.eval_value}},
                        }
                    bbody = json.dumps(reply_body).encode("utf-8")
                    frame = bytearray([0x81])
                    if len(bbody) < 126:
                        frame.append(len(bbody))
                    else:
                        frame.append(126)
                        frame.extend(struct.pack("!H", len(bbody)))
                    frame.extend(bbody)
                    conn.sendall(bytes(frame))


def test_phone_over_fake_adb_script(tmp_path: Path) -> None:
    fake_adb, log_file = _write_fake_adb(tmp_path, locked=False)
    phone = Phone("SYNTH000001", LocalAdbTransport(adb_bin=str(fake_adb)))

    assert phone.probe_serial() == "SYNTH000001"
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
    assert phone.find_ui_element_center("Allow") == (700, 1250)

    shot = phone.screenshot(tmp_path / "shot.png")
    assert shot.read_bytes().startswith(PNG_MAGIC)

    phone.setup_cdp_forward(9222)
    phone.setup_reverse(8895)
    phone.clear_logcat()
    report = phone.read_nfc_logcat()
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
    server = _FakeCdpServer("http://127.0.0.1:8895/login", sample_payload)
    server.start()
    try:
        local_reply = cdp_eval_local(server.port, "1+1")
        assert local_reply["url"] == "http://127.0.0.1:8895/login"
        assert json.loads(local_reply["value"])["holdState"] == "held"

        transport = SshAdbTransport(host="bench-small.example", user="root", ssh_bin=str(fake_ssh))
        phone = Phone("SYNTH000001", transport)
        assert phone.probe_serial() == "SYNTH000001"
        page = phone.read_page_state(server.port, url_prefix="http://127.0.0.1:8895")
        assert page.is_reader_held() is True
        assert page.hold_state == "held"
        assert page.nfc_permission == "granted"
        assert page.saw_tag_read() is False

        ssh_calls = [json.loads(line) for line in ssh_log.read_text(encoding="utf-8").splitlines()]
        assert any("BatchMode=yes" in c["args"] and "root@bench-small.example" in c["args"] for c in ssh_calls)
    finally:
        server.close()


def test_cdp_exception_raises_cdp_error() -> None:
    server = _FakeCdpServer("http://127.0.0.1:8895/login", None, exception_text="ReferenceError: boom")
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

    report = parse_nfc_logcat(
        "12-13 10:00:00.000 1 1 I NfcService: enableReaderMode\n"
        "12-13 10:00:01.000 1 1 I ActivityTaskManager: START u0 {act=android.nfc.action.TECH_DISCOVERED pkg=com.other.app}\n"
    )
    assert len(report.dispatch_events) == 1
    assert report.dispatch_events[0].target_package == "com.other.app"
    assert report.external_dispatches() == list(report.dispatch_events)
