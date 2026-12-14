"""The Nucula board as the card of a bench run: one held console session, the presentation, its trace.

The board emulates an NFC Forum Type 4 Tag. ``nfc url <https-url>`` presents one URI record and
``nfc ndef <hex>`` a raw message, each for 120 seconds (Amperstrand/nucula). Opening the board's
USB console resets the chip, so a run opens the port exactly once, waits for the board to come
up, sends every command through that one session, and keeps every line it received as evidence.

Exclusivity follows the order the harness pins. The bench lock and the phone places are held
when a card source starts; the source then takes the board's labgrid place, then probes the
board's identity (its port is found by USB identity, never by a device number) and checks that
no other process holds the console. Only then is the port opened. A missing board, an ambiguous
or mismatched identity, a console held elsewhere, or a board that does not answer stops the run
with that reason, before any command is sent.

The program that runs on the bench host is assembled from functions of this module, so the
remote program is exactly the code under test. It needs only the standard library until the
port is opened; pyserial is imported there, on the bench host.
"""

from __future__ import annotations

import fnmatch
import inspect
import json
import os
import queue
import re
import shlex
import subprocess
import textwrap
import threading
import time
from collections import deque
from collections.abc import Callable, Mapping, Sequence
from contextlib import ExitStack
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Protocol

from .bench import DEFAULT_BENCH_HOST, LabgridClient
from .card_source import CardSource, CardSourceError, CardSourceHealth, PresentationResult
from .card_source_acr import CardAddressRefusedError, check_tap_address
from .evidence import EvidenceRun, redact_text

DEFAULT_BOARD_PLACE = "ccid-nucula"
DEFAULT_PORT_GLOB = "usb-Espressif_USB_JTAG_serial_debug_unit_*-if00"
DEFAULT_BY_ID_DIR = "/dev/serial/by-id"
DEFAULT_BAUD = 115200
DEFAULT_BOOT_SETTLE_S = 26.0
DEFAULT_BOOT_TIMEOUT_S = 60.0
DEFAULT_ANSWER_WAIT_S = 4.0
DEFAULT_PROBE_WAIT_S = 3.0
DEFAULT_STOP_WAIT_S = 3.0
DEFAULT_SSH_TIMEOUT_S = 40.0
DEFAULT_BENCH_URL = "https://bench.example/login?p=00112233445566778899aabbccddeeff&c=0011223344556677"
TAG_LIFETIME_S = 120
TRACE_NAME = "nucula-console"
MESSAGE_MODES = ("bench", "card")
IDLE_STATUS = "idle"
_HEX_RUN_RE = re.compile(r"\b[0-9A-Fa-f]{32,}\b")


class BoardError(RuntimeError):
    """Base error of the board as a card source; ``reason`` is its stable code."""

    reason = "board_error"

    def __init__(self, message: str, **facts: object) -> None:
        super().__init__(message)
        self.facts: dict[str, object] = dict(facts)


class BoardNotFoundError(BoardError):
    reason = "board_not_found"


class BoardAmbiguousError(BoardError):
    reason = "board_ambiguous"


class BoardIdentityMismatchError(BoardError):
    reason = "board_identity_mismatch"


class BoardConsoleBusyError(BoardError):
    reason = "console_busy"


class BoardConsoleError(BoardError):
    reason = "console_error"


class BoardNotAnsweringError(BoardError):
    reason = "board_not_answering"


_BOARD_ERROR_CLASSES = {
    cls.reason: cls
    for cls in (
        BoardNotFoundError,
        BoardAmbiguousError,
        BoardIdentityMismatchError,
        BoardConsoleBusyError,
        BoardConsoleError,
        BoardNotAnsweringError,
    )
}


def describe_board_error(reason: str, facts: Mapping[str, Any]) -> str:
    """A sentence for a pre-flight failure; it never contains a board serial or a port path."""
    looked = f" (looked for {facts.get('port_glob') or DEFAULT_PORT_GLOB} under {facts.get('by_id_dir') or DEFAULT_BY_ID_DIR})"
    if reason == BoardNotFoundError.reason:
        return "no Nucula board is attached to the bench host" + looked
    if reason == BoardAmbiguousError.reason:
        return f"{facts.get('count')} Nucula boards are attached; pass the expected board serial so the run picks one"
    if reason == BoardIdentityMismatchError.reason:
        return "the attached board's USB identity does not match the expected serial (neither serial is printed)"
    if reason == BoardConsoleBusyError.reason:
        holders = facts.get("holders") or ["unknown process"]
        return f"the board's console port is already open in another process ({', '.join(str(h) for h in holders)})"
    if reason == "by_id_unreadable":
        return f"the bench host cannot list its by-id directory ({facts.get('detail')})"
    return f"board pre-flight failed ({reason})"


def board_error_from(event: Mapping[str, Any]) -> BoardError:
    """The error class a remote pre-flight failure maps to."""
    reason = str(event.get("reason") or "board_error")
    facts = {k: v for k, v in event.items() if k not in ("event", "ok", "reason")}
    cls = _BOARD_ERROR_CLASSES.get(reason, BoardError)
    return cls(describe_board_error(reason, facts), **facts)


def board_serial_of(port_name: str):
    """USB serial inside an Espressif by-id port name, or None."""
    match = re.search(r"_unit_(.+)-if[0-9]+$", port_name)
    return match.group(1) if match else None


def find_board_port(entries, port_glob, expected_serial=""):
    """The board's port among the names of a by-id directory: by USB identity, never by device number."""
    ports = sorted(name for name in entries if fnmatch.fnmatchcase(name, port_glob))
    if len(ports) > 1 and expected_serial:
        wanted = [name for name in ports if (board_serial_of(name) or "").casefold() == expected_serial.casefold()]
        if len(wanted) == 1:
            return wanted[0]
    if not ports:
        raise BoardNotFoundError("no board", port_glob=port_glob)
    if len(ports) > 1:
        raise BoardAmbiguousError("several boards", count=len(ports), port_glob=port_glob)
    return ports[0]


def check_board_identity(port_name, expected_serial):
    """Refuse a board whose USB serial is not the expected one; no expectation accepts the single board."""
    if not expected_serial:
        return
    actual = board_serial_of(port_name)
    if not actual or actual.casefold() != expected_serial.casefold():
        raise BoardIdentityMismatchError("identity mismatch")


def _remote_mask(text):
    """Masks MAC addresses in one console line and bounds its length."""
    return re.sub(r"[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}", "<MAC>", text)[:240]


def _remote_comm(pid):
    try:
        with open("/proc/" + pid + "/comm", "r", encoding="utf-8", errors="replace") as handle:
            return handle.read().strip() or "unknown"
    except OSError:
        return "unknown"


def _remote_console_holders(port_path):
    """Other processes with the board's port open, as (pid, command name)."""
    real = os.path.realpath(port_path)
    mine = os.getpid()
    holders = []
    for entry in os.listdir("/proc"):
        if not entry.isdigit() or int(entry) == mine:
            continue
        fd_dir = "/proc/" + entry + "/fd"
        try:
            descriptors = os.listdir(fd_dir)
        except OSError:
            continue
        for descriptor in descriptors:
            try:
                target = os.path.realpath(fd_dir + "/" + descriptor)
            except OSError:
                continue
            if target == real:
                holders.append((int(entry), _remote_comm(entry)))
                break
    return sorted(holders)


def _remote_preflight(req):
    """Runs on the bench host: the board's port by USB identity, its identity, who else holds the console."""
    by_id_dir = str(req.get("by_id_dir") or "")
    port_glob = str(req.get("port_glob") or "")
    if not by_id_dir or not port_glob:
        return {"ok": False, "reason": "by_id_unreadable", "detail": "no by-id directory or port pattern given"}
    try:
        entries = sorted(os.listdir(by_id_dir))
    except OSError as exc:
        return {"ok": False, "reason": "by_id_unreadable", "detail": type(exc).__name__, "by_id_dir": by_id_dir, "port_glob": port_glob}
    try:
        port_name = find_board_port(entries, port_glob, str(req.get("expect_serial") or ""))
        check_board_identity(port_name, str(req.get("expect_serial") or ""))
    except BoardError as exc:
        facts = {"reason": exc.reason, "by_id_dir": by_id_dir, "port_glob": port_glob}
        facts.update(getattr(exc, "facts", {}))
        return {"ok": False, **facts}
    port_path = by_id_dir.rstrip("/") + "/" + port_name
    holders = _remote_console_holders(port_path)
    if holders:
        return {
            "ok": False,
            "reason": BoardConsoleBusyError.reason,
            "holders": ["%s (pid %d)" % (comm, pid) for pid, comm in holders],
            "by_id_dir": by_id_dir,
            "port_glob": port_glob,
        }
    serial = board_serial_of(port_name) or ""
    return {
        "ok": True,
        "port": port_path,
        "serial": serial,
        "port_masked": port_path.replace(serial, "<serial>") if serial else _remote_mask(port_path),
    }


def _remote_open_port(path, baud):
    """The ONE open of the run: data-terminal-ready and request-to-send are cleared BEFORE the open."""
    import serial

    port = serial.Serial()
    port.port = path
    port.baudrate = baud
    port.timeout = 0
    port.dtr = False
    port.rts = False
    port.open()
    return port


def _remote_console_main():
    """Runs on the bench host: pre-flight, then one console session driven by commands on stdin."""
    out = sys.stdout

    def emit(event):
        out.write(json.dumps(event) + "\n")
        out.flush()

    try:
        req = json.loads(sys.stdin.readline() or "{}")
    except ValueError:
        req = {}
    if not isinstance(req, dict):
        req = {}
    event = {"event": "preflight"}
    event.update(_remote_preflight(req))
    emit(event)
    if not event.get("ok"):
        return
    settle_s = max(0.0, float(req.get("boot_settle_s") or 0.0))
    baud = int(req.get("baud") or 115200)
    commands = queue.Queue()

    def read_commands():
        try:
            for raw in sys.stdin:
                try:
                    cmd = json.loads(raw)
                except ValueError:
                    cmd = None
                if not isinstance(cmd, dict) or cmd.get("op") not in ("open", "send", "close"):
                    cmd = {"op": "close", "why": "bad_command"}
                commands.put(cmd)
                if cmd["op"] == "close":
                    break
        finally:
            commands.put({"op": "close", "why": "stdin_closed"})

    threading.Thread(target=read_commands, daemon=True).start()

    port = None
    opened_at = 0.0
    pending = None
    buffer = bytearray()
    last_line = [""]

    def emit_line(text):
        if not text:
            return
        if text.startswith(PROMPT_VALUE):
            text = text[len(PROMPT_VALUE):]
        last = last_line[0]
        if last and text == last:
            text = last.split(" ", 1)[0] + " <command echo redacted>"
        emit({"event": "line", "t": round(time.monotonic() - opened_at, 2), "text": _remote_mask(text)})

    def drain():
        try:
            waiting = port.in_waiting
            if waiting:
                buffer.extend(port.read(waiting))
        except Exception as exc:
            emit({"event": "error", "error": type(exc).__name__ + ": console read failed"})
            return False
        while True:
            index = buffer.find(b"\n")
            if index < 0:
                break
            raw = bytes(buffer[:index])
            del buffer[: index + 1]
            emit_line(raw.decode("utf-8", "replace").strip("\r"))
        tail = bytes(buffer).decode("utf-8", "replace")
        if tail.endswith(PROMPT_VALUE):
            del buffer[:]
            emit_line(tail.strip())
        return True

    def write_command(cmd):
        line = str(cmd.get("line") or "")
        try:
            port.write((line + "\n").encode("utf-8"))
            port.flush()
        except Exception as exc:
            emit({"event": "error", "error": type(exc).__name__ + ": console write failed"})
            return False
        last_line[0] = line
        emit({"event": "sent"})
        return True

    alive = True
    while alive:
        try:
            cmd = commands.get(timeout=0.1)
        except queue.Empty:
            cmd = None
        if cmd is not None:
            op = cmd["op"]
            if op == "close":
                break
            if op == "open":
                if port is None:
                    try:
                        port = _remote_open_port(event["port"], baud)
                    except Exception as exc:
                        emit({"event": "error", "error": _remote_mask(type(exc).__name__ + ": " + str(exc))})
                        return
                    opened_at = time.monotonic()
                    emit({"event": "opened", "settle_s": settle_s})
                else:
                    emit({"event": "refused", "why": "already_open"})
            elif port is None:
                emit({"event": "refused", "why": "not_open"})
            elif time.monotonic() - opened_at < settle_s:
                pending = cmd
            else:
                alive = write_command(cmd)
        if alive and pending is not None and time.monotonic() - opened_at >= settle_s:
            alive = write_command(pending)
            pending = None
        if alive:
            alive = drain()
    if port is not None:
        try:
            port.close()
        except Exception:
            pass
    emit({"event": "closed"})


PROMPT_VALUE = "nucula> "
_REMOTE_HEADER = "import fnmatch, json, os, queue, re, sys, threading, time\n\nPROMPT_VALUE = 'nucula> '\n\n\n"
_SHIPPED = (
    BoardError,
    BoardNotFoundError,
    BoardAmbiguousError,
    BoardIdentityMismatchError,
    BoardConsoleBusyError,
    board_serial_of,
    find_board_port,
    check_board_identity,
    _remote_mask,
    _remote_comm,
    _remote_console_holders,
    _remote_preflight,
    _remote_open_port,
    _remote_console_main,
)


def remote_console_script() -> str:
    """The console program for the bench host, assembled from this module's own functions."""
    parts = [_REMOTE_HEADER]
    for member in _SHIPPED:
        parts.append(textwrap.dedent(inspect.getsource(member)).rstrip() + "\n\n")
    parts.append("_remote_console_main()\n")
    return "".join(parts)


def validate_https_url(url: str) -> str:
    """The board's own rule for ``nfc url``, checked here so a refusal comes before the board is touched."""
    if not url.startswith("https://"):
        raise ValueError("the board presents https URLs only")
    rest = url[len("https://"):]
    if not rest or rest[0] in "/?#:@":
        raise ValueError("the URL has no host")
    if any(ord(ch) <= 0x20 or ord(ch) == 0x7F for ch in url):
        raise ValueError("the URL contains whitespace or a control character")
    if len(url) > 2000:
        raise ValueError("the URL is too long for one NDEF record")
    return url


@dataclass(frozen=True)
class NuculaSettings:
    """Everything a run may change about the board session."""

    place: str = DEFAULT_BOARD_PLACE
    port_glob: str = DEFAULT_PORT_GLOB
    by_id_dir: str = DEFAULT_BY_ID_DIR
    expected_serial: str = ""
    baud: int = DEFAULT_BAUD
    boot_settle_s: float = DEFAULT_BOOT_SETTLE_S
    boot_timeout_s: float = DEFAULT_BOOT_TIMEOUT_S
    answer_wait_s: float = DEFAULT_ANSWER_WAIT_S
    probe_wait_s: float = DEFAULT_PROBE_WAIT_S
    stop_wait_s: float = DEFAULT_STOP_WAIT_S
    message: str = "bench"
    bench_url: str = DEFAULT_BENCH_URL

    def validate(self) -> None:
        if self.message not in MESSAGE_MODES:
            raise ValueError(f"card message must be one of {', '.join(MESSAGE_MODES)}, not {self.message!r}")
        if self.message == "bench":
            validate_https_url(self.bench_url)
        for name in ("boot_settle_s", "boot_timeout_s", "answer_wait_s", "probe_wait_s", "stop_wait_s"):
            if getattr(self, name) < 0:
                raise ValueError(f"{name} must not be negative")
        if not self.place.strip():
            raise ValueError("the board's labgrid place must have a name")
        if int(self.baud) <= 0:
            raise ValueError("baud must be positive")


class ConsoleChannel(Protocol):
    """A line channel to the remote console program (ssh in a run, anything in a test)."""

    def send_line(self, text: str) -> None: ...

    def recv_line(self, timeout_s: float) -> tuple[str, str] | None: ...

    def returncode(self, timeout_s: float) -> int | None: ...

    def kill(self) -> None: ...

    def stderr_tail(self) -> str: ...


class SshConsoleChannel:
    """The remote console program over one ssh process, as a line channel."""

    def __init__(self, argv: Sequence[str], env: Mapping[str, str] | None = None) -> None:
        try:
            self._proc = subprocess.Popen(
                list(argv),
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                env=dict(env) if env is not None else None,
            )
        except OSError as exc:
            raise BoardConsoleError(f"cannot start ssh ({type(exc).__name__})") from exc
        self._events: queue.Queue[tuple[str, str]] = queue.Queue()
        self._stderr: deque[str] = deque(maxlen=40)
        threading.Thread(target=self._pump_stdout, daemon=True).start()
        threading.Thread(target=self._pump_stderr, daemon=True).start()

    def _pump_stdout(self) -> None:
        stdout = self._proc.stdout
        assert stdout is not None
        try:
            for line in stdout:
                self._events.put(("line", line.rstrip("\n")))
        finally:
            self._events.put(("eof", ""))

    def _pump_stderr(self) -> None:
        stderr = self._proc.stderr
        assert stderr is not None
        for line in stderr:
            self._stderr.append(line)

    def send_line(self, text: str) -> None:
        stdin = self._proc.stdin
        assert stdin is not None
        try:
            stdin.write(text + "\n")
            stdin.flush()
        except (BrokenPipeError, ValueError, OSError) as exc:
            raise BoardConsoleError(f"the console session is closed ({type(exc).__name__})") from exc

    def recv_line(self, timeout_s: float) -> tuple[str, str] | None:
        try:
            return self._events.get(timeout=max(0.0, timeout_s))
        except queue.Empty:
            return None

    def returncode(self, timeout_s: float) -> int | None:
        try:
            return self._proc.wait(timeout=max(0.0, timeout_s))
        except subprocess.TimeoutExpired:
            return None

    def kill(self) -> None:
        if self._proc.poll() is None:
            self._proc.kill()
        self._proc.wait(timeout=10)

    def stderr_tail(self) -> str:
        return "".join(self._stderr)[-400:].strip()


def _parse_event(raw: str) -> dict[str, Any]:
    try:
        event = json.loads(raw)
    except ValueError:
        return {"event": "line", "t": None, "text": raw}
    return event if isinstance(event, dict) else {"event": "line", "t": None, "text": raw}


def _is_status_line(text: str) -> bool:
    return text.startswith("nfc: ")


def _is_presentation_answer(text: str) -> bool:
    return text.startswith(("presenting ", "error:", "usage:"))


def _is_stop_answer(text: str) -> bool:
    return text.startswith("nfc stopped")


class BoardConsole:
    """One console session of the board: pre-flight, one open, commands, lines; closed exactly once."""

    on_trace: Callable[[float | None, str], None] | None = None
    ssh_timeout_s = DEFAULT_SSH_TIMEOUT_S
    poll_s = 0.02

    def __init__(
        self,
        *,
        settings: NuculaSettings,
        host: str,
        user: str = "root",
        ssh_bin: str = "ssh",
        python_bin: str = "python3",
        env: Mapping[str, str] | None = None,
        channel_factory: Callable[[], ConsoleChannel] | None = None,
    ) -> None:
        self.settings = settings
        self.target = f"{user}@{host}"
        self.ssh_bin = ssh_bin
        self.python_bin = python_bin
        self._env = dict(env) if env is not None else None
        self._channel_factory = channel_factory or (lambda: SshConsoleChannel(self._argv(), self._env))
        self._channel: ConsoleChannel | None = None
        self.lines: list[tuple[float, str]] = []
        self.serial = ""
        self.port_masked = ""
        self.opened_at: float | None = None

    def _argv(self) -> list[str]:
        remote = shlex.join([self.python_bin, "-c", remote_console_script()])
        return [self.ssh_bin, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", self.target, remote]

    @property
    def is_open(self) -> bool:
        return self._channel is not None and self.opened_at is not None

    @property
    def texts(self) -> list[str]:
        return [text for _, text in self.lines]

    def _trace(self, elapsed_s: float | None, text: str) -> None:
        if self.on_trace is not None:
            self.on_trace(elapsed_s, text)

    def _record_line(self, event: Mapping[str, Any]) -> None:
        try:
            elapsed = float(event.get("t"))
        except (TypeError, ValueError):
            elapsed = 0.0
        text = str(event.get("text") or "")
        self.lines.append((elapsed, text))
        self._trace(elapsed, text)

    def _ended(self, channel: ConsoleChannel | None) -> BoardConsoleError:
        code = channel.returncode(2.0) if channel is not None else None
        tail = channel.stderr_tail() if channel is not None else ""
        detail = f": {tail}" if tail else ""
        return BoardConsoleError(f"the console session ended (ssh exit {code}){detail}")

    def _next_notable(self, timeout_s: float) -> dict[str, Any] | None:
        channel = self._require_channel()
        while True:
            raw = channel.recv_line(timeout_s)
            if raw is None:
                return None
            kind, text = raw
            if kind == "eof":
                raise self._ended(channel)
            event = _parse_event(text)
            name = str(event.get("event"))
            if name == "line":
                self._record_line(event)
                continue
            if name == "error":
                raise BoardConsoleError(f"the remote console reported an error: {event.get('error')}")
            if name == "refused":
                raise BoardConsoleError(f"the remote console refused a command ({event.get('why')})")
            return event

    def _await(self, name: str, *, timeout_s: float) -> dict[str, Any]:
        deadline = time.monotonic() + timeout_s
        while True:
            remaining = deadline - time.monotonic()
            event = self._next_notable(min(remaining, 0.5) if remaining > 0 else 0.0)
            if event is not None and event.get("event") == name:
                return event
            if remaining <= 0:
                raise BoardConsoleError(f"no {name} from the remote console within {timeout_s:.0f}s")

    def _send(self, payload: Mapping[str, Any]) -> None:
        try:
            self._require_channel().send_line(json.dumps(payload))
        except BoardConsoleError:
            self.abort()
            raise

    def _require_channel(self) -> ConsoleChannel:
        if self._channel is None:
            raise BoardConsoleError("the console session was never started")
        return self._channel

    def preflight(self) -> dict[str, Any]:
        """Start the one session and run the remote pre-flight; nothing is opened when it fails."""
        if self._channel is not None:
            raise BoardConsoleError("the console pre-flight already ran")
        self._channel = self._channel_factory()
        try:
            self._send(
                {
                    "by_id_dir": self.settings.by_id_dir,
                    "port_glob": self.settings.port_glob,
                    "expect_serial": self.settings.expected_serial,
                    "baud": int(self.settings.baud),
                    "boot_settle_s": float(self.settings.boot_settle_s),
                }
            )
            event = self._await("preflight", timeout_s=self.ssh_timeout_s)
        except BaseException:
            self.abort()
            raise
        if not event.get("ok"):
            self.abort()
            raise board_error_from(event)
        self.serial = str(event.get("serial") or "")
        self.port_masked = str(event.get("port_masked") or "")
        self._trace(None, f"pre-flight passed: port {self.port_masked}")
        return event

    def open(self) -> None:
        """Open the port once; the board resets on the open."""
        if self.opened_at is not None:
            raise BoardConsoleError("the console is already open")
        self._send({"op": "open"})
        event = self._await("opened", timeout_s=self.ssh_timeout_s)
        self.opened_at = time.monotonic()
        self._trace(None, f"opened; the board resets on the open, first command after {event.get('settle_s')}s")

    def send(self, line: str, *, until: Callable[[str], bool] | None = None, timeout_s: float) -> list[str]:
        """Send one command and return the lines received until ``until`` accepts one or ``timeout_s`` passes."""
        if not self.is_open:
            raise BoardConsoleError("the console is not open")
        self._next_notable(0.0)
        mark = len(self.lines)
        self._send({"op": "send", "line": line})
        self._await("sent", timeout_s=self.settings.boot_settle_s + self.ssh_timeout_s)
        self._trace(None, "> " + _trace_command(line))
        deadline = time.monotonic() + timeout_s
        while True:
            fresh = [text for _, text in self.lines[mark:]]
            if until is None or any(until(text) for text in fresh):
                return fresh
            extra = self._next_notable(0.0)
            if extra is not None:
                raise BoardConsoleError(f"unexpected console event {extra.get('event')} while waiting for the answer")
            if time.monotonic() >= deadline:
                return [text for _, text in self.lines[mark:]]
            time.sleep(self.poll_s)

    def close(self) -> None:
        """Tell the remote program to close the port and end the session."""
        channel, self._channel = self._channel, None
        self.opened_at = None
        if channel is None:
            return
        try:
            channel.send_line(json.dumps({"op": "close"}))
        except BoardConsoleError:
            pass
        deadline = time.monotonic() + 10.0
        while time.monotonic() < deadline:
            raw = channel.recv_line(0.5)
            if raw is None:
                continue
            kind, text = raw
            if kind == "eof":
                break
            event = _parse_event(text)
            if event.get("event") == "line":
                self._record_line(event)
            elif event.get("event") == "closed":
                break
        channel.returncode(5.0)
        channel.kill()
        self._trace(None, "closed")

    def abort(self) -> None:
        """End a session that never opened (failed pre-flight, ssh that cannot start)."""
        channel, self._channel = self._channel, None
        self.opened_at = None
        if channel is not None:
            channel.kill()


def _trace_command(line: str) -> str:
    words = line.split(" ", 2)
    if len(words) > 2:
        return f"{words[0]} {words[1]} <redacted>"
    return line


class CardReadLike(Protocol):
    """The masked report is all the card source needs from a read."""

    @property
    def report(self) -> str: ...


class CardMessageReader(Protocol):
    """What the card message mode needs from a reader of the real card."""

    def check_available(self) -> None: ...

    def read(self, *, message: bool = False) -> CardReadLike: ...

    def read_stored_message_hex(self) -> str: ...


class NuculaCardSource(CardSource):
    """The board presents the tag: a bench address, or the stored message of the real card."""

    name = "nucula"

    def __init__(
        self,
        *,
        console: BoardConsole,
        labgrid_client: LabgridClient | None = None,
        evidence: EvidenceRun | None = None,
        card_reader: CardMessageReader | None = None,
        sleep_fn: Callable[[float], None] = time.sleep,
    ) -> None:
        settings = console.settings
        settings.validate()
        self.settings = settings
        self.console = console
        self.labgrid_client = labgrid_client
        self.evidence = evidence
        self.card_reader = card_reader
        self._sleep = sleep_fn
        self._stack: ExitStack | None = None
        self._started = False
        self._presented = False
        self.board_status = ""
        self.last_presentation = ""
        self.trace_path: Path | None = evidence.trace_path(TRACE_NAME) if evidence is not None else None
        console.on_trace = self._trace

    def _trace(self, elapsed_s: float | None, text: str) -> None:
        if self.trace_path is None:
            return
        tokens = (self.console.serial,) if self.console.serial else ()
        stamp = f"{elapsed_s:7.2f} " if elapsed_s is not None else "      -- "
        # A stored card message is hex; no run of it belongs in evidence, whatever the echo looks like.
        clean = redact_text(text, extra_tokens=tokens)
        clean = _HEX_RUN_RE.sub("<hex redacted>", clean)
        with self.trace_path.open("a", encoding="utf-8") as fh:
            fh.write(stamp + clean + "\n")

    def start(self) -> None:
        """Take the board's place, pre-flight the board, open the one console session, wait for the board."""
        if self._started:
            return
        self._presented = False
        self._stack = ExitStack()
        try:
            if self.labgrid_client is None or not self.settings.place:
                raise CardSourceError("nucula needs the coordinator: the board's labgrid place is the board's lock")
            self._stack.enter_context(self.labgrid_client.hold_places([self.settings.place]))
            self._trace(None, f"board place {self.settings.place} held")
            if self.card_reader is not None:
                self.card_reader.check_available()
                self._trace(None, self.card_reader.read().report)
            self.console.preflight()
            if self.evidence is not None and self.console.serial:
                self.evidence.add_redact_token(self.console.serial)
            self.console.open()
            self._wait_for_board()
        except BaseException:
            self.stop()
            raise
        self._started = True

    def _wait_for_board(self) -> None:
        assert self.console.opened_at is not None
        remaining = self.settings.boot_settle_s - (time.monotonic() - self.console.opened_at)
        if remaining > 0:
            self._sleep(remaining)
        time.sleep(0.2)
        deadline = time.monotonic() + self.settings.boot_timeout_s
        status = None
        while status is None:
            lines = self.console.send("nfc", until=_is_status_line, timeout_s=self.settings.probe_wait_s)
            status = next((text for text in lines if _is_status_line(text)), None)
            if status is None and time.monotonic() >= deadline:
                raise BoardNotAnsweringError(
                    f"the board did not answer the 'nfc' status query within {self.settings.boot_timeout_s:.0f}s of the open"
                )
            if status is None:
                time.sleep(self.settings.probe_wait_s)
        state = status[len("nfc: "):].split(" ", 1)[0]
        if state in ("off", "?", ""):
            raise BoardNotAnsweringError(f"the board's NFC front end is not available (nfc: {state})")
        if state != IDLE_STATUS:
            raise BoardNotAnsweringError(f"the board is not idle after the open (nfc: {status[len('nfc: '):]})")
        self.board_status = status[len("nfc: "):].strip()

    def _presentation_line(self) -> str:
        if self.settings.message == "card":
            if self.card_reader is None:
                raise CardSourceError("card message mode needs the ACR1252 reader")
            message_hex = self.card_reader.read_stored_message_hex()
            check_tap_address(bytes.fromhex(message_hex))
            return f"nfc ndef {message_hex}"
        return f"nfc url {self.settings.bench_url}"

    def present_card(self, timeout_s: float = 45.0) -> PresentationResult:
        """Present the tag for the board's 120-second lifetime (or until ``stop``).

        A card whose stored address the login page refuses is not presented: the run stops with that cause.
        """
        del timeout_s
        if not self._started:
            raise CardSourceError("the nucula card source is not started")
        try:
            line = self._presentation_line()
        except CardAddressRefusedError as exc:
            self._trace(None, f"card not presented, its address refused: {exc}")
            raise
        lines = self.console.send(line, until=_is_presentation_answer, timeout_s=self.settings.answer_wait_s)
        answer = next((text for text in lines if text.startswith("presenting ")), None)
        if answer is None:
            refused = next((text for text in lines if text.startswith(("error:", "usage:"))), None)
            if refused is not None:
                if refused.startswith("usage:"):
                    raise CardSourceError(
                        f"the board firmware has no presentation verb (it answered: {refused}); "
                        "update the board firmware"
                    )
                raise CardSourceError(f"the board refused the presentation: {refused}")
            raise BoardNotAnsweringError(
                f"the board did not confirm the presentation within {self.settings.answer_wait_s:.0f}s"
            )
        self._presented = True
        self.last_presentation = answer
        return PresentationResult(presented=True, backend=self.name, detail=answer)

    def stop(self) -> None:
        """Stop the presentation if there was one, close the console, release the board's place."""
        try:
            if self.console.is_open:
                if self._presented:
                    try:
                        self.console.send("nfc stop", until=_is_stop_answer, timeout_s=self.settings.stop_wait_s)
                    except BoardError as exc:
                        self._trace(None, f"nfc stop: {exc}")
                self.console.close()
            else:
                self.console.abort()
        finally:
            self._presented = False
            self._started = False
            if self._stack is not None:
                stack, self._stack = self._stack, None
                stack.close()

    def health(self) -> CardSourceHealth:
        return CardSourceHealth(
            ok=self._started,
            backend=self.name,
            active=self._started,
            detail=(f"board console open, {self.board_status}" if self._started else "board console closed"),
        )


def nucula_console(
    *,
    host: str | None = None,
    user: str | None = None,
    ssh_bin: str = "ssh",
    python_bin: str = "python3",
    settings: NuculaSettings = NuculaSettings(),
    env: Mapping[str, str] | None = None,
) -> BoardConsole:
    """The board console of a run: one ssh session to the bench host."""
    return BoardConsole(
        settings=settings,
        host=host or os.environ.get("HIL_BENCH_HOST") or DEFAULT_BENCH_HOST,
        user=user or os.environ.get("HIL_SSH_USER") or "root",
        ssh_bin=ssh_bin,
        python_bin=python_bin,
        env=env,
    )
