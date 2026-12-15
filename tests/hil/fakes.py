"""Reusable fakes for the HIL harness tests: executable scripts and loopback fake servers.

Nothing here touches hardware, the network beyond 127.0.0.1, or the real adb, ssh,
labgrid-client or node binaries.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import socket
import stat
import struct
import sys
import threading
import time
from collections.abc import Callable, Mapping, Sequence
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

from .phone import NFC_LOGGING_PROPERTIES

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


FAKE_BOARD_SERIAL = "02:11:22:33:44:55"
FAKE_BOARD_PLACE = "ccid-nucula"
FAKE_CARD_UID = "04aabbccddee80"
FAKE_BENCH_CARD_BODY = "bench.example/login?p=00112233445566778899aabbccddeeff&c=0011223344556677"

DEFAULT_FAKE_BOARD = {
    "serial": FAKE_BOARD_SERIAL,
    "attached": True,
    "extra_serials": [],
    "firmware": "current",
    "mac": "02:11:22:33:44:66",
}

DEFAULT_FAKE_CARD = {
    "readers": ["ACS ACR1252 1S CL Reader SAM 00", "ACS ACR1252 1S CL Reader PICC 00"],
    "present": True,
    "t4t": True,
    "pyscard": True,
    "version_frames": ["04050201010502", "00040501010003", FAKE_CARD_UID],
}


def uri_record_hex(body: str, *, code: int) -> str:
    """One short NDEF URI record as hex (the pcscd bridge's `_build_ndef_url_record` without the 2-byte length).

    `body` is the address without its scheme; `code` is the URI identifier code, never defaulted: 0x03 is
    http:// and 0x04 is https://, and a default would turn a plain-http address into an https one silently.
    """
    payload = bytes([code]) + body.encode("utf-8")
    return (bytes([0xD1, 0x01, len(payload), 0x55]) + payload).hex()


DEFAULT_FAKE_CARD["message_hex"] = uri_record_hex(FAKE_BENCH_CARD_BODY, code=0x04)


def labgrid_show_board() -> str:
    """`labgrid-client -p ccid-nucula show` output as the bench prints it (no USB serial in it)."""
    return (
        f"Place '{FAKE_BOARD_PLACE}':\n"
        "  acquired: None\n"
        "  Matching resource 'NetworkService' (fake-small/ccid-nucula/NetworkService/NetworkService):\n"
        "    {'avail': True, 'cls': 'NetworkService', 'params': {'address': 'board-console', 'port': 3232}}\n"
    )


def write_fake_bench(
    root: Path,
    *,
    by_id_dir: Path,
    board: Mapping[str, Any] | None = None,
    card: Mapping[str, Any] | None = None,
) -> Path:
    """A fake board console (pyserial) and a fake smartcard stack, configured by JSON next to the fixture.

    `by_id_dir` is filled with the board's by-id port name (found by USB identity, never by number).
    The fake keeps what it was asked to do in `fake_bench_state.json`: opens, closes, the state of
    data-terminal-ready and request-to-send at each open, the commands, and every APDU sent.
    """
    config = {
        "board": {**DEFAULT_FAKE_BOARD, "by_id_dir": str(by_id_dir), **(board or {})},
        "card": {**DEFAULT_FAKE_CARD, **(card or {})},
    }
    root.mkdir(parents=True, exist_ok=True)
    by_id_dir.mkdir(parents=True, exist_ok=True)
    for stale in by_id_dir.iterdir():
        stale.unlink()
    names = [config["board"]["serial"], *config["board"]["extra_serials"]] if config["board"]["attached"] else [
        *config["board"]["extra_serials"]
    ]
    for serial in names:
        (by_id_dir / f"usb-Espressif_USB_JTAG_serial_debug_unit_{serial}-if00").touch()
    (root / "fake_bench_config.json").write_text(json.dumps(config), encoding="utf-8")
    return write_executable(root / "hil_fake_bench.py", _FAKE_BENCH_FIXTURE)


def write_fake_ssh_bench(path: Path, *, fixture: Path, log_path: Path, scripts: Sequence[str]) -> Path:
    """A fake `ssh` that runs exactly the given remote programs (compared by SHA-256), each with the fixture.

    Any other remote command, or a program that differs by one byte from the ones the fake was
    written for, exits 98: a change to the remote program must update its fake.
    """
    known = [hashlib.sha256(script.encode("utf-8")).hexdigest() for script in scripts]
    return write_executable(
        path,
        script_source(
            _FAKE_SSH_BENCH_BODY,
            log=str(log_path),
            known=json.dumps(known),
            fixture=str(fixture),
        ),
    )


_FAKE_SSH_BENCH_BODY = """
import hashlib, importlib.util, json, shlex, sys
from pathlib import Path

args = sys.argv[1:]
parts = shlex.split(args[-1]) if args else []
with Path(__LOG__).open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({"args": args[:-1], "remote_argv": parts[:2], "script_bytes": len(parts[2]) if len(parts) > 2 else 0}) + "\\n")
known = json.loads(__KNOWN__)
if len(parts) != 3 or parts[1] != "-c" or hashlib.sha256(parts[2].encode("utf-8")).hexdigest() not in known:
    sys.stderr.write("fake ssh: unexpected remote command\\n")
    sys.exit(98)
spec = importlib.util.spec_from_file_location("hil_fake_bench", __FIXTURE__)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
exec(compile(parts[2], "<remote>", "exec"), dict(globals()))
"""


_FAKE_BENCH_FIXTURE = '''
"""Loaded by the fake ssh: a fake pyserial board console and a fake pyscard stack."""
import json, sys, threading, types
from pathlib import Path

HERE = Path(__file__).resolve().parent
CONFIG = json.loads((HERE / "fake_bench_config.json").read_text(encoding="utf-8"))
STATE_PATH = HERE / "fake_bench_state.json"
LOCK = threading.Lock()
BOARD = CONFIG["board"]
CARD = CONFIG["card"]


def load():
    with LOCK:
        if not STATE_PATH.exists():
            return {"opens": 0, "closes": 0, "commands": [], "card_apdus": [], "connections": 0}
        return json.loads(STATE_PATH.read_text(encoding="utf-8"))


def save(state):
    with LOCK:
        STATE_PATH.write_text(json.dumps(state), encoding="utf-8")


def board_answer(line):
    """The console's answer to one command, by firmware variant."""
    mode = BOARD["firmware"]
    words = line.split(" ", 1)
    verb = words[0]
    arg = words[1] if len(words) > 1 else ""
    if mode == "silent":
        return ""
    if verb == "nfc" and not arg:
        return "nfc: off" if mode == "no-frontend" else "nfc: idle"
    if verb == "nfc" and arg == "stop":
        return "nfc stopped"
    if verb == "nfc" and arg.startswith("url "):
        if mode == "old":
            return "usage: nfc [request <amount>|stop]"
        url = arg[4:]
        if not url.startswith("https://"):
            return "error: only https:// URLs are allowed"
        return "presenting URL via NFC (%d bytes, 120s): %s" % (len(url) - 1, url)
    if verb == "nfc" and arg.startswith("ndef "):
        if mode == "old":
            return "usage: nfc [request <amount>|stop]"
        return "presenting NDEF via NFC (%d bytes, 1 record, 120s)" % (len(arg[5:]) // 2)
    return ""


BOOT_LINES = (
    "rst:0x15 (USB_UART_CHIP_RESET),boot:0xd (SPI_FAST_FLASH_BOOT)",
    "I (24) boot: ESP-IDF v5.5.5 2nd stage bootloader",
    "I (31) load:0x3fff0030,len 4848",
    "W (261) wifi:wifi driver task started",
    "I (295) wifi:station MAC: " + BOARD["mac"],
    "I (15337) display:display disconnected: OLED power off",
)


class SerialException(Exception):
    pass


class Serial:
    """What pyserial shows of the board: one open resets it, every command is echoed."""

    def __init__(self):
        self.port = None
        self.baudrate = 9600
        self.timeout = None
        self.is_open = False
        self._dtr = True
        self._rts = True
        self._rx = bytearray()
        self._tx = bytearray()

    @property
    def dtr(self):
        return self._dtr

    @dtr.setter
    def dtr(self, value):
        self._dtr = bool(value)

    @property
    def rts(self):
        return self._rts

    @rts.setter
    def rts(self, value):
        self._rts = bool(value)

    def open(self):
        if self.is_open:
            raise SerialException("Port is already open")
        self.is_open = True
        state = load()
        state["opens"] += 1
        state["dtr_at_open"] = self._dtr
        state["rts_at_open"] = self._rts
        state["port_is_by_id"] = str(self.port).startswith(BOARD["by_id_dir"])
        state["baud_at_open"] = self.baudrate
        save(state)
        for line in BOOT_LINES:
            self._rx += (line + "\\n").encode()
        if BOARD["firmware"] != "silent":
            self._rx += b"nucula> "

    def close(self):
        if self.is_open:
            self.is_open = False
            state = load()
            state["closes"] += 1
            save(state)

    @property
    def in_waiting(self):
        return len(self._rx)

    def read(self, size=1):
        out = bytes(self._rx[:size])
        del self._rx[:size]
        return out

    def write(self, data):
        if not self.is_open:
            raise SerialException("Port is closed")
        self._tx += bytes(data)
        while b"\\n" in self._tx:
            raw, _, rest = bytes(self._tx).partition(b"\\n")
            self._tx = bytearray(rest)
            line = raw.decode("utf-8", "replace").strip("\\r")
            words = line.split(" ", 2)
            state = load()
            state["commands"].append(" ".join(words[:2]) + (" ..." if len(words) > 2 else ""))
            save(state)
            self._rx += (line + "\\r\\n").encode()
            answer = board_answer(line)
            if answer:
                self._rx += (answer + "\\r\\n").encode()
            self._rx += b"nucula> "
        return len(data)

    def flush(self):
        return None


class CardConnectionException(Exception):
    pass


class Connection:
    frames = 0

    def connect(self):
        state = load()
        state["connections"] += 1
        save(state)
        if not CARD["present"]:
            raise CardConnectionException("No card present")

    def disconnect(self):
        return None

    def transmit(self, apdu):
        state = load()
        state["card_apdus"].append([int(byte) for byte in apdu])
        save(state)
        return self.respond(apdu)

    def respond(self, apdu):
        a = [int(byte) for byte in apdu]
        ok = (0x90, 0x00) if CARD["t4t"] else (0x6A, 0x82)
        if a == [0x90, 0x60, 0, 0, 0]:
            Connection.frames = 0
            return list(bytes.fromhex(CARD["version_frames"][0])), 0x91, 0xAF
        if a == [0x90, 0xAF, 0, 0, 0]:
            Connection.frames += 1
            frame = CARD["version_frames"][Connection.frames]
            return list(bytes.fromhex(frame)), 0x91, 0x00 if Connection.frames == 2 else 0xAF
        if len(a) > 1 and a[1] == 0xA4:
            return [], ok[0], ok[1]
        if a[:2] == [0x00, 0xB0]:
            content = bytes.fromhex(CARD["message_hex"])
            if CARD.get("nlen", True):
                content = len(content).to_bytes(2, "big") + content
            offset = (a[2] << 8) | a[3]
            return list(content[offset:offset + a[4]]), 0x90, 0x00
        return [], 0x6F, 0x00


class Reader:
    def __init__(self, name):
        self.name = name

    def __str__(self):
        return self.name

    def createConnection(self):
        return Connection()


def readers():
    return [Reader(name) for name in CARD["readers"]]


def install_smartcard():
    exceptions = types.ModuleType("smartcard.Exceptions")
    exceptions.CardConnectionException = CardConnectionException
    exceptions.NoReadersException = type("NoReadersException", (Exception,), {})
    exceptions.SmartcardException = type("SmartcardException", (Exception,), {})
    system = types.ModuleType("smartcard.System")
    system.readers = readers
    package = types.ModuleType("smartcard")
    package.__path__ = []
    package.System = system
    package.Exceptions = exceptions
    sys.modules["smartcard"] = package
    sys.modules["smartcard.System"] = system
    sys.modules["smartcard.Exceptions"] = exceptions


serial = types.ModuleType("serial")
serial.Serial = Serial
serial.SerialException = SerialException
sys.modules["serial"] = serial
if CARD.get("pyscard", True):
    install_smartcard()
else:
    # "not installed on the bench host": block the real package too, so a host that has one is never reached
    sys.modules["smartcard"] = None
    sys.modules["smartcard.System"] = None
    sys.modules["smartcard.Exceptions"] = None
'''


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
    # What decides whether the NFC service logs anything (issue #189): three reads, synthetic answers, and the
    # state key "nfc_logging" changes them: service (lines), properties (name to value), settings, buffers
    # (lines), refuse (what each read answers when it fails).
    logging = state.get("nfc_logging", {})
    if "dumpsys nfc" in joined and "mEnableReader" not in joined:
        if logging.get("refuse"):
            sys.stderr.write(logging["refuse"])
            sys.exit(1)
        for line in logging.get("service", ["mLoggingEnabled=false", "debug flags: 0x0", "verbose logging: off"]):
            print(line)
        sys.exit(0)
    if "getprop $k" in joined:
        if logging.get("refuse"):
            sys.stderr.write(logging["refuse"])
            sys.exit(1)
        values = {name: "" for name in __NFC_PROPERTIES__}
        values.update({"ro.debuggable": "0", "ro.build.type": "user", "ro.build.version.release": "13"})
        values.update(logging.get("properties", {}))
        for name in __NFC_PROPERTIES__:
            print(f"prop {name}=[{values[name]}]")
        print("setting global.verbose_logging=[" + logging.get("settings", {}).get("global.verbose_logging", "null") + "]")
        print("setting secure.verbose_logging=[" + logging.get("settings", {}).get("secure.verbose_logging", "null") + "]")
        sys.exit(0)
    if "logcat -g" in joined:
        if logging.get("refuse"):
            sys.stderr.write(logging["refuse"])
            sys.exit(1)
        for line in logging.get("buffers", ["main: ring buffer is 256 KiB (250 KiB consumed), max entry is 4096 B, max payload is 4068 B"]):
            print(line)
        sys.exit(0)
    if "dumpsys nfc" in joined:
        # the line the hand run greps for: on only while a reader-mode client (the page) exists
        print("State: on")
        print(f"mEnableReader: {str(state.get('nfc_reader_mode', 'true')).lower()}")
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
    if cmd[:3] == ["shell", "logcat", "-c"]:
        # the harness clears the log once, before it takes the mark: what was logged before is gone
        state["cleared"] = True
        state_path.write_text(json.dumps(state), encoding="utf-8")
        sys.exit(0)
    if "logcat" in joined:
        # before the clear the buffer held one line more; the line between the clear and the mark stays
        before_clear = [] if state.get("cleared") else ["1765610399.900 1000 1001 I NfcService: disableReaderMode"]
        after_tap = []
        if state.get("marked"):
            # Android goes on logging other things after the mark; the state "nfc_log_quiet" is the phone of
            # hardware run 7, whose log after the mark held no line about NFC although the page read the tag
            after_tap.append("1765610406.100 1000 999 I ActivityManager: Top process state change to TOP")
            if not state.get("nfc_log_quiet"):
                after_tap.append("1765610406.000 1000 1001 I NfcService: disableReaderMode")
        if "-t" in cmd:
            state["marked"] = True
            state_path.write_text(json.dumps(state), encoding="utf-8")
            print("1765610400.000 1000 1001 I NfcService: enableReaderMode flags=0x8f")
        else:
            # one buffer for every read, bounded or whole: the harness's own filter cuts what is not after the mark
            for line in before_clear + ["1765610400.000 1000 1001 I NfcService: enableReaderMode flags=0x8f"] + after_tap:
                print(line)
        sys.exit(0)
    sys.exit(0)
sys.exit(0)
"""


def write_fake_adb(
    path: Path,
    *,
    state_path: Path,
    log_path: Path,
    reported_serial: str = "",
    nfc_properties: Sequence[str] = NFC_LOGGING_PROPERTIES,
) -> Path:
    """A fake `adb`: echoes the serial, answers the state queries, remembers the logcat mark and the clear."""
    return write_executable(
        path,
        script_source(
            _FAKE_ADB_BODY,
            state=str(state_path),
            log=str(log_path),
            reported_serial=reported_serial,
            nfc_properties=list(nfc_properties),
        ),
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
    if port == str(__BUSY_PORT__):
        sys.stderr.write(
            f"PORT={port} is already in use. With PORT set the dev tool never falls back to another port: "
            f"free it, pick another PORT, or unset PORT to auto-select from {__BUSY_PORT__}-{__BUSY_PORT__ + 8}.\\n"
        )
        sys.exit(1)
    print(f"WORKER_URL=http://127.0.0.1:{port}")
    sys.exit(0)
if sub == "logs":
    sys.stdout.write(Path(__WORKER_LOG__).read_text(encoding="utf-8"))
    sys.exit(0)
if sub == "stop":
    sys.exit(0)
sys.exit(1)
"""


def write_fake_node(
    path: Path, *, calls_path: Path, worker_log_path: Path, auto_port: int, busy_port: int = 0
) -> Path:
    """A fake `node scripts/dev/worker.mjs` start / logs / stop.

    `busy_port`, when not 0, is a port the fake answers for as taken, in the words and with the exit of the
    real dev script (scripts/dev/lib.mjs, selectPort): with PORT set it never falls back to another port.
    """
    return write_executable(
        path,
        script_source(
            _FAKE_NODE_BODY,
            calls=str(calls_path),
            worker_log=str(worker_log_path),
            auto_port=int(auto_port),
            busy_port=int(busy_port),
        ),
    )


def free_loopback_port() -> int:
    """A TCP port that was free a moment ago (for loopback-only fake servers)."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _resolve(spec: Any, expression: str) -> Any:
    return spec(expression) if callable(spec) else spec


VISIBILITY_PROBE = "document.visibilityState"
# The harness's two card-data expressions (phone.py) are recognised by these markers. The strings are
# a second copy on purpose: a marker changed there must fail a test here, not be followed silently.
CARD_DATA_SCAN_MARKER = "/* boltcard-hil: card-data scan */"
CARD_DATA_RESTORE_MARKER = "/* boltcard-hil: card-data restore */"


class FakeTab:
    """One tab of the fake browser: what it answers, whether it is hidden, and whether it is frozen.

    A frozen tab completes the socket handshake and then never answers, which is what a hidden
    tab of the real Chrome does after a while. `visibility` is what the tab answers when it is
    asked for `document.visibilityState`. A tab with `after_open` is listed only once the server's
    `is_opened` says the harness has opened the page: the page does not exist before that.
    `card_data_hidden`/`card_data_remaining` are what the tab answers to the harness's card-data
    scan: how many elements of the kind it hid, and how many are still shown.
    """

    def __init__(
        self,
        tab_id: str,
        url: str,
        eval_value: Any = None,
        *,
        visibility: str = "visible",
        frozen: bool = False,
        exception_text: str | None = None,
        after_open: bool = False,
        card_data_hidden: int = 0,
        card_data_remaining: int = 0,
    ) -> None:
        self.id = tab_id
        self.url = url
        self.eval_value = eval_value
        self.visibility = visibility
        self.frozen = frozen
        self.exception_text = exception_text
        self.after_open = after_open
        self.card_data_hidden = card_data_hidden
        self.card_data_remaining = card_data_remaining
        self.card_data_scans = 0
        self.card_data_restores = 0


def page_reply(
    *,
    origin: str,
    hold_state: str = "held",
    visibility: str = "visible",
    nfc_permission: str = "granted",
    ndef_raw: str = "",
    scan_status: str = "Scanning... tap your card",
    views: tuple[str, ...] = ("login-view",),
) -> dict[str, Any]:
    """What the harness's state expression reads from the login page, as a DevTools reply."""
    page = {
        "url": f"{origin}/login",
        "visibility": visibility,
        "hasFocus": visibility == "visible",
        "ndefReader": "function",
        "nfcPermission": nfc_permission,
        "holdState": hold_state,
        "holdReason": "",
        "holdEnabled": True,
        "barAttrState": hold_state,
        "barText": f"NFC: {hold_state}",
        "scanStatus": scan_status,
        "ndefRaw": ndef_raw,
        "visibleViews": list(views),
    }
    return {"url": f"{origin}/login", "value": json.dumps(page)}


class FakeCdpServer:
    """Loopback HTTP + RFC 6455 WebSocket server standing in for Chrome DevTools.

    Serves `GET /json` (every tab), `GET /json/version` (the browser socket),
    `GET /json/close/<id>`, one `Runtime.evaluate` per page socket, and `Browser.grantPermissions`
    on the browser socket. `tabs` is the tab list (one visible answering tab by default);
    `eval_value` and `exception_text` may be callables taking the evaluated expression, so a test
    can change the fake page state between calls. `grants`, `closes` and `requests` (in arrival
    order) record what the harness asked for; `on_frozen`, `on_eval` and `on_grant` are hooks.
    `browser_socket` replaces the browser's own debugger address in `GET /json/version`.
    """

    def __init__(
        self,
        page_url: str,
        eval_value: object = None,
        *,
        exception_text: str | None = None,
        tabs: Sequence[FakeTab] | None = None,
        grant_refusal: str | None = None,
        is_opened: Callable[[], bool] | None = None,
        browser_socket: str | None = None,
    ) -> None:
        single = [FakeTab("1", page_url, eval_value, exception_text=exception_text)]
        self.tabs: list[FakeTab] = list(tabs) if tabs is not None else single
        self.grant_refusal = grant_refusal
        self.browser_socket = browser_socket
        self.grants: list[dict[str, Any]] = []
        self.closes: list[str] = []
        self.requests: list[str] = []
        self.received_expressions: list[str] = []
        self.on_frozen: Callable[[FakeTab], None] | None = None
        self.on_eval: Callable[[FakeTab, str], None] | None = None
        self.on_grant: Callable[[dict[str, Any]], None] | None = None
        self.is_opened = is_opened
        self._lock = threading.Lock()
        self._sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._sock.bind(("127.0.0.1", 0))
        self.port = int(self._sock.getsockname()[1])
        self._sock.listen(8)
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

    def tab_ids(self) -> list[str]:
        with self._lock:
            return [tab.id for tab in self.tabs]

    def _tab(self, tab_id: str) -> FakeTab | None:
        with self._lock:
            return next((tab for tab in self.tabs if tab.id == tab_id), None)

    def _serve(self) -> None:
        # one thread per connection: a frozen tab must not hold up the next listing
        while not self._stop.is_set():
            try:
                conn, _ = self._sock.accept()
            except (socket.timeout, TimeoutError):
                continue
            except OSError:
                break
            threading.Thread(target=self._connection, args=(conn,), daemon=True).start()

    def _connection(self, conn: socket.socket) -> None:
        with conn:
            conn.settimeout(8.0)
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
            opened = self.is_opened() if (self.is_opened is not None and any(t.after_open for t in self.tabs)) else True
            with self._lock:
                targets = [
                    {
                        "id": tab.id,
                        "type": "page",
                        "url": tab.url,
                        "webSocketDebuggerUrl": f"ws://127.0.0.1:{self.port}/devtools/page/{tab.id}",
                    }
                    for tab in self.tabs
                    if opened or not tab.after_open
                ]
            self.requests.append("list")
            self._respond(conn, json.dumps(targets).encode("utf-8"))
            return
        if req_line.startswith("GET /json/version "):
            socket_url = self.browser_socket or f"ws://127.0.0.1:{self.port}/devtools/browser/1"
            version = {"Browser": "fake", "webSocketDebuggerUrl": socket_url}
            self._respond(conn, json.dumps(version).encode("utf-8"))
            return
        if req_line.startswith("GET /json/close/"):
            target_id = req_line.split(" ")[1].rsplit("/", 1)[-1]
            self.requests.append(f"close:{target_id}")
            with self._lock:
                before = len(self.tabs)
                self.tabs = [tab for tab in self.tabs if tab.id != target_id]
            if len(self.tabs) == before:
                self._respond(conn, b"No such target id", status="404 Not Found")
                return
            self.closes.append(target_id)
            self._respond(conn, b"Target is closing")
            return
        page = re.match(r"GET /devtools/page/([A-Za-z0-9._-]+) ", req_line)
        if page:
            self._upgrade(conn, lines)
            self._page_socket(conn, rest, self._tab(page.group(1)))
            return
        if req_line.startswith("GET /devtools/browser/"):
            self._upgrade(conn, lines)
            req_obj = json.loads(self._read_frame(conn, rest)[0].decode("utf-8"))
            self.requests.append(req_obj.get("method", "browser"))
            if req_obj.get("method") != "Browser.grantPermissions":
                self._send_frame(conn, {"id": req_obj.get("id"), "error": {"code": -32601, "message": "Method not found"}})
                return
            params = req_obj.get("params") or {}
            self.grants.append({"origin": params.get("origin"), "permissions": list(params.get("permissions") or [])})
            if self.grant_refusal:
                self._send_frame(conn, {"id": req_obj.get("id"), "error": {"code": -32601, "message": self.grant_refusal}})
                return
            if self.on_grant is not None:
                self.on_grant(dict(self.grants[-1]))
            self._send_frame(conn, {"id": req_obj.get("id"), "result": {}})

    def _respond(self, conn: socket.socket, body: bytes, status: str = "200 OK") -> None:
        conn.sendall(
            (
                f"HTTP/1.1 {status}\r\nContent-Type: application/json\r\n"
                f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n"
            ).encode("ascii")
            + body
        )

    def _upgrade(self, conn: socket.socket, lines: list[str]) -> None:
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

    def _read_frame(self, conn: socket.socket, rest: bytes) -> tuple[bytes, bytes]:
        def recv_exact(count: int) -> bytes:
            nonlocal rest
            while len(rest) < count:
                chunk = conn.recv(4096)
                if not chunk:
                    raise EOFError
                rest += chunk
            out, rest = rest[:count], rest[count:]
            return out

        head = recv_exact(2)
        masked = bool(head[1] & 0x80)
        plen = head[1] & 0x7F
        if plen == 126:
            plen = struct.unpack("!H", recv_exact(2))[0]
        elif plen == 127:
            plen = struct.unpack("!Q", recv_exact(8))[0]
        mask = recv_exact(4) if masked else b""
        data = recv_exact(plen)
        if masked:
            data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        return data, rest

    def _send_frame(self, conn: socket.socket, message: dict[str, Any]) -> None:
        body = json.dumps(message).encode("utf-8")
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

    def _page_socket(self, conn: socket.socket, rest: bytes, tab: FakeTab | None) -> None:
        req_obj = json.loads(self._read_frame(conn, rest)[0].decode("utf-8"))
        expression = str(req_obj["params"]["expression"])
        if tab is None:
            self._send_frame(conn, {"id": req_obj["id"], "error": {"code": -32000, "message": "No such target"}})
            return
        self.requests.append(f"eval:{tab.id}")
        self.received_expressions.append(expression)
        if tab.frozen:
            if self.on_frozen is not None:
                self.on_frozen(tab)
            self._wait_for_client_to_leave(conn)
            return
        if self.on_eval is not None:
            self.on_eval(tab, expression)
        if tab.exception_text:
            self._send_frame(conn, {"id": req_obj["id"], "result": {"exceptionDetails": {"text": tab.exception_text}}})
            return
        if expression.startswith(CARD_DATA_SCAN_MARKER):
            # what the page says about the card data it hides for a capture; the tab's own visibility, as the
            # real expression reports it
            tab.card_data_scans += 1
            value = json.dumps(
                {"visibility": tab.visibility, "hidden": tab.card_data_hidden, "remaining": tab.card_data_remaining}
            )
        elif expression.startswith(CARD_DATA_RESTORE_MARKER):
            tab.card_data_restores += 1
            value = json.dumps({"restored": True})
        elif expression == VISIBILITY_PROBE:
            value = tab.visibility
        else:
            value = _resolve(tab.eval_value, expression)
        self._send_frame(conn, {"id": req_obj["id"], "result": {"result": {"type": "string", "value": value}}})

    def _wait_for_client_to_leave(self, conn: socket.socket) -> None:
        """Stand still like a frozen tab until the client gives up (it must, within its bound)."""
        conn.settimeout(0.1)
        deadline = time.monotonic() + 8.0
        while not self._stop.is_set() and time.monotonic() < deadline:
            try:
                if not conn.recv(1024):
                    return
            except (socket.timeout, TimeoutError):
                continue
            except OSError:
                return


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
