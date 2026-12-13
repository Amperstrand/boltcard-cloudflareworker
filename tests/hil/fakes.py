"""Reusable fakes for the HIL harness tests: executable scripts and loopback fake servers.

Nothing here touches hardware, the network beyond 127.0.0.1, or the real adb, ssh,
labgrid-client or node binaries.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import socket
import stat
import struct
import sys
import threading
from collections.abc import Mapping, Sequence
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"


def write_executable(path: Path, source: str) -> Path:
    """Write a script and make it executable (the fake adb / ssh / labgrid-client / node)."""
    path.write_text(source, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return path


def script_source(body: str, **placeholders: object) -> str:
    """Turn a template into a standalone script: absolute interpreter shebang, literals filled in.

    Fake scripts use an absolute shebang so they run under a PATH that contains only fakes.
    """
    text = body
    for name, value in placeholders.items():
        text = text.replace(f"__{name.upper()}__", repr(value))
    if "__" in text.replace("__main__", ""):
        leftover = sorted({part[:24] for part in text.split("__")[1::2] if part and part != "main"})
        raise ValueError(f"unfilled placeholder(s) in fake script: {leftover}")
    return f"#!{sys.executable}\n{text.lstrip()}"


def guarded_env(path_dirs: Sequence[Path], **extra: str) -> dict[str, str]:
    """Environment for a subprocess that must not reach any real bench tool or network.

    PATH holds only the given directories, proxy variables point at a closed loopback port,
    and every `HIL_*` / `LG_*` setting of the caller is removed so the run is hermetic.
    """
    env = os.environ.copy()
    for name in list(env):
        if name.startswith("HIL_") or name in ("LG_USERNAME", "LG_HOSTNAME"):
            del env[name]
    env["PATH"] = ":".join(str(d) for d in path_dirs)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["HTTP_PROXY"] = "http://127.0.0.1:1"
    env["HTTPS_PROXY"] = "http://127.0.0.1:1"
    env["http_proxy"] = "http://127.0.0.1:1"
    env["https_proxy"] = "http://127.0.0.1:1"
    env["NO_PROXY"] = "127.0.0.1,localhost"
    env["no_proxy"] = "127.0.0.1,localhost"
    env.update(extra)
    return env


GUARDED_BINARY_NAMES = ("ssh", "adb", "labgrid-client", "node", "wrangler", "pcsc_scan", "scard")

_GUARD_BODY = """
import json, os, sys
with open(__LOG__, "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"binary": os.path.basename(sys.argv[0]), "args": sys.argv[1:]}) + "\\n")
sys.stderr.write("network guard: refusing to invoke " + os.path.basename(sys.argv[0]) + "\\n")
sys.exit(97)
"""


def write_guard_dir(guard_dir: Path, log_path: Path, names: Sequence[str] = GUARDED_BINARY_NAMES) -> Path:
    """Fill `guard_dir` with decoys for every real bench tool: each one logs the call and exits 97."""
    guard_dir.mkdir(parents=True, exist_ok=True)
    for name in names:
        write_executable(guard_dir / name, script_source(_GUARD_BODY, log=str(log_path)))
    return guard_dir


def read_jsonl(path: Path) -> list[Any]:
    """Every JSON line of a call log (objects for labgrid/node/guard, arrays for adb)."""
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def labgrid_show_phone(serial: str) -> str:
    """`labgrid-client -p phone-s20 show` output as the bench prints it (synthetic serial)."""
    return (
        "Place 'phone-s20':\n"
        "  acquired: None\n"
        "  Matching resource 'USBDevice' (fake-nfc/phone-s20/USBDevice/USBDevice):\n"
        f"    {{'avail': True, 'cls': 'USBDevice', 'params': {{'match': 'ID_SERIAL_SHORT={serial}'}}}}\n"
    )


def labgrid_show_camera(serial: str) -> str:
    """`labgrid-client -p f469-specter-film show` output as the bench prints it (synthetic serial)."""
    return (
        "Place 'f469-specter-film':\n"
        "  acquired: None\n"
        "  Matching resource 'AndroidADDDevice' (fake-small-nfc/s20-camera/AndroidADDDevice/AndroidADDDevice):\n"
        f"    {{'avail': True, 'cls': 'AndroidADDDevice', 'params': {{'serial': '{serial}'}}}}\n"
    )


_FAKE_LABGRID_BODY = """
import json, os, sys
from pathlib import Path

state_path = Path(__STATE__)
args = sys.argv[1:]
with Path(__LOG__).open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({"args": args, "lg_user": os.environ.get("LG_USERNAME", "")}) + "\\n")

state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.exists() else {"holders": {}}
holders = state.setdefault("holders", {})
show = json.loads(__SHOW__)
place = None
rest = []
i = 0
while i < len(args):
    if args[i] == "-p" and i + 1 < len(args):
        place = args[i + 1]
        i += 2
    else:
        rest.append(args[i])
        i += 1
cmd = rest[0] if rest else ""

def save():
    state_path.write_text(json.dumps(state), encoding="utf-8")

if cmd == "who":
    print("User  Host  Place  Changed")
    for held_place, pair in sorted(holders.items()):
        print(f"{pair[0]}  {pair[1]}  {held_place}  2026-12-13 00:00:00")
    sys.exit(0)
if cmd == "show":
    if place not in show:
        sys.stderr.write("labgrid-client: Error: place pattern matches nothing\\n")
        sys.exit(1)
    text = show[place]
    if place in holders:
        text = text.replace("acquired: None", f"acquired: {holders[place][1]}/{holders[place][0]}", 1)
    print(text)
    sys.exit(0)
if cmd == "acquire":
    if place in holders:
        sys.stderr.write("place is already acquired\\n")
        sys.exit(1)
    holders[place] = [os.environ.get("LG_USERNAME") or "hil", "bench-host"]
    save()
    sys.exit(0)
if cmd == "release":
    holders.pop(place, None)
    save()
    sys.exit(0)
sys.exit(2)
"""


def write_fake_labgrid(
    path: Path,
    *,
    state_path: Path,
    log_path: Path,
    show_map: Mapping[str, str],
    holders: Mapping[str, Sequence[str]] | None = None,
) -> Path:
    """A fake `labgrid-client` holding its place table in `state_path`."""
    if not state_path.exists():
        state_path.write_text(json.dumps({"holders": {k: list(v) for k, v in (holders or {}).items()}}), encoding="utf-8")
    return write_executable(
        path,
        script_source(
            _FAKE_LABGRID_BODY,
            state=str(state_path),
            log=str(log_path),
            show=json.dumps(dict(show_map)),
        ),
    )


_FAKE_ADB_BODY = """
import json, sys
from pathlib import Path

args = sys.argv[1:]
with Path(__LOG__).open("a", encoding="utf-8") as fh:
    fh.write(json.dumps(args) + "\\n")

state_path = Path(__STATE__)
state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.exists() else {}
serial = args[1] if len(args) >= 2 and args[0] == "-s" else ""
cmd = args[2:] if len(args) >= 2 and args[0] == "-s" else args

if cmd == ["get-serialno"]:
    print(serial)
    sys.exit(0)
if cmd[:2] == ["exec-out", "screencap"]:
    sys.stdout.buffer.write(b"\\x89PNG\\r\\n\\x1a\\nFAKEPNG")
    sys.exit(0)
if cmd and cmd[0] in ("forward", "reverse"):
    sys.exit(0)
if cmd and cmd[0] == "shell":
    joined = " ".join(cmd[1:])
    if "dumpsys power" in joined:
        print("mWakefulness=Awake")
        print("mStayOn=false")
        print("isKeyguardShowing=false")
        sys.exit(0)
    if "settings get secure nfc_on" in joined:
        print("1")
        sys.exit(0)
    if "getprop ro.serialno" in joined:
        print(__REPORTED_SERIAL__ or serial)
        sys.exit(0)
    if "dumpsys activity activities" in joined:
        print("topResumedActivity=ActivityRecord{1 u0 com.android.chrome/org.chromium.chrome.browser.ChromeTabbedActivity t1}")
        sys.exit(0)
    if "uiautomator dump" in joined:
        print("<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>")
        print('<hierarchy><node text="Start NFC Scan" bounds="[10,20][30,40]" /></hierarchy>')
        print("UI hierchary dumped to: /dev/tty")
        sys.exit(0)
    if "logcat" in joined:
        if "-t" in cmd:
            state["marked"] = True
            state_path.write_text(json.dumps(state), encoding="utf-8")
            print("1765610400.000 1000 1001 I NfcService: enableReaderMode flags=0x8f")
            sys.exit(0)
        print("1765610399.900 1000 1001 I NfcService: disableReaderMode")
        print("1765610400.000 1000 1001 I NfcService: enableReaderMode flags=0x8f")
        if state.get("marked"):
            print("1765610406.000 1000 1001 I NfcService: disableReaderMode")
        sys.exit(0)
    sys.exit(0)
sys.exit(0)
"""


def write_fake_adb(path: Path, *, state_path: Path, log_path: Path, reported_serial: str = "") -> Path:
    """A fake `adb`: echoes the serial, answers the state queries, and remembers the logcat mark."""
    return write_executable(
        path,
        script_source(_FAKE_ADB_BODY, state=str(state_path), log=str(log_path), reported_serial=reported_serial),
    )


_FAKE_NODE_BODY = """
import json, os, sys
from pathlib import Path

args = sys.argv[1:]
sub = args[1] if len(args) > 1 else ""
with Path(__CALLS__).open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({
        "args": args,
        "DEV_ENV": os.environ.get("DEV_ENV", ""),
        "PORT": os.environ.get("PORT", ""),
        "DEV_PORTS": os.environ.get("DEV_PORTS", ""),
        "DEV_PERSIST": os.environ.get("DEV_PERSIST", ""),
    }) + "\\n")

if sub == "start":
    port = os.environ.get("PORT") or str(__AUTO_PORT__)
    print(f"WORKER_URL=http://127.0.0.1:{port}")
    sys.exit(0)
if sub == "logs":
    sys.stdout.write(Path(__WORKER_LOG__).read_text(encoding="utf-8"))
    sys.exit(0)
if sub == "stop":
    sys.exit(0)
sys.exit(1)
"""


def write_fake_node(path: Path, *, calls_path: Path, worker_log_path: Path, auto_port: int) -> Path:
    """A fake `node scripts/dev/worker.mjs` start / logs / stop."""
    return write_executable(
        path,
        script_source(
            _FAKE_NODE_BODY,
            calls=str(calls_path),
            worker_log=str(worker_log_path),
            auto_port=int(auto_port),
        ),
    )


def free_loopback_port() -> int:
    """A TCP port that was free a moment ago (for loopback-only fake servers)."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _resolve(spec: Any, expression: str) -> Any:
    return spec(expression) if callable(spec) else spec


class FakeCdpServer:
    """Minimal loopback HTTP + RFC 6455 WebSocket server standing in for Chrome DevTools.

    Serves `GET /json` and one `Runtime.evaluate` per socket. `page_url`, `eval_value` and
    `exception_text` may be callables taking the evaluated expression, so a test can change
    the fake page state between calls.
    """

    def __init__(self, page_url: str, eval_value: object = None, *, exception_text: str | None = None) -> None:
        self.page_url = page_url
        self.eval_value = eval_value
        self.exception_text = exception_text
        self.received_expressions: list[str] = []
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._sock.bind(("127.0.0.1", 0))
        self.port = int(self._sock.getsockname()[1])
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

    def __enter__(self) -> FakeCdpServer:
        self.start()
        return self

    def __exit__(self, *exc: object) -> None:
        del exc
        self.close()

    def _serve(self) -> None:
        while not self._stop.is_set():
            try:
                conn, _ = self._sock.accept()
            except (socket.timeout, TimeoutError):
                continue
            except OSError:
                break
            with conn:
                conn.settimeout(5.0)
                try:
                    self._handle(conn)
                except (OSError, EOFError, KeyError, ValueError):
                    pass

    def _read_request_head(self, conn: socket.socket) -> tuple[list[str], bytes]:
        raw = b""
        while b"\r\n\r\n" not in raw:
            chunk = conn.recv(4096)
            if not chunk:
                break
            raw += chunk
        if not raw:
            return [], b""
        head, rest = raw.split(b"\r\n\r\n", 1)
        return head.decode("latin1").splitlines(), rest

    def _handle(self, conn: socket.socket) -> None:
        lines, rest = self._read_request_head(conn)
        if not lines:
            return
        req_line = lines[0]
        if req_line.startswith("GET /json "):
            payload = json.dumps(
                [
                    {
                        "type": "page",
                        "url": _resolve(self.page_url, ""),
                        "webSocketDebuggerUrl": f"ws://127.0.0.1:{self.port}/devtools/page/1",
                    }
                ]
            ).encode("utf-8")
            resp = (
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                f"Content-Length: {len(payload)}\r\nConnection: close\r\n\r\n"
            ).encode("ascii") + payload
            conn.sendall(resp)
            return
        if not req_line.startswith("GET /devtools/page/1 "):
            return

        hdrs: dict[str, str] = {}
        for line in lines[1:]:
            if ":" in line:
                name, value = line.split(":", 1)
                hdrs[name.strip().lower()] = value.strip()
        key = hdrs["sec-websocket-key"]
        accept = base64.b64encode(hashlib.sha1((key + _WS_GUID).encode("ascii")).digest()).decode("ascii")
        conn.sendall(
            (
                "HTTP/1.1 101 Switching Protocols\r\n"
                "Upgrade: websocket\r\n"
                "Connection: Upgrade\r\n"
                f"Sec-WebSocket-Accept: {accept}\r\n\r\n"
            ).encode("ascii")
        )

        def recv_exact(count: int) -> bytes:
            nonlocal rest
            while len(rest) < count:
                chunk = conn.recv(4096)
                if not chunk:
                    raise EOFError
                rest += chunk
            out = rest[:count]
            rest = rest[count:]
            return out

        head2 = recv_exact(2)
        masked = bool(head2[1] & 0x80)
        plen = head2[1] & 0x7F
        if plen == 126:
            plen = struct.unpack("!H", recv_exact(2))[0]
        elif plen == 127:
            plen = struct.unpack("!Q", recv_exact(8))[0]
        mask = recv_exact(4) if masked else b""
        data = recv_exact(plen)
        if masked:
            data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        req_obj = json.loads(data.decode("utf-8"))
        expression = str(req_obj["params"]["expression"])
        self.received_expressions.append(expression)

        exception_text = _resolve(self.exception_text, expression)
        reply_body: dict[str, Any]
        if exception_text:
            reply_body = {"id": req_obj["id"], "result": {"exceptionDetails": {"text": exception_text}}}
        else:
            reply_body = {
                "id": req_obj["id"],
                "result": {"result": {"type": "string", "value": _resolve(self.eval_value, expression)}},
            }
        body = json.dumps(reply_body).encode("utf-8")
        frame = bytearray([0x81])
        if len(body) < 126:
            frame.append(len(body))
        elif len(body) < 65536:
            frame.append(126)
            frame.extend(struct.pack("!H", len(body)))
        else:
            frame.append(127)
            frame.extend(struct.pack("!Q", len(body)))
        frame.extend(body)
        conn.sendall(bytes(frame))


class _StatusHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        body = b'{"status":"ok"}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        del format, args


class StatusServer:
    """Loopback HTTP server answering `GET /status` with 200 and a JSON body (the fake Worker)."""

    def __init__(self) -> None:
        self._httpd = HTTPServer(("127.0.0.1", 0), _StatusHandler)
        self.port = int(self._httpd.server_address[1])
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)

    def start(self) -> None:
        self._thread.start()

    def close(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()
        self._thread.join(timeout=2.0)

    def __enter__(self) -> StatusServer:
        self.start()
        return self

    def __exit__(self, *exc: object) -> None:
        del exc
        self.close()
