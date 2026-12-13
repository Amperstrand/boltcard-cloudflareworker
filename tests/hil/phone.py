"""Phone control, Chrome DevTools page-state inspection, and NFC logcat parsing."""

from __future__ import annotations

import base64
import hashlib
import http.client
import json
import math
import os
import re
import shlex
import socket
import struct
import subprocess
import urllib.parse
import xml.etree.ElementTree as ET
from abc import ABC, abstractmethod
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .bench import DEFAULT_BENCH_HOST

CHROME_PACKAGE = "com.android.chrome"
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
DEFAULT_LOGCAT_UNMARKED_TAIL_LINES = 500
_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

DEFAULT_HOLD_STATE_EXPR = """(async () => {
  const out = {};
  out.url = String(location.href || "");
  out.visibility = String(document.visibilityState || "");
  out.hasFocus = Boolean(document.hasFocus && document.hasFocus());
  out.ndefReader = typeof window.NDEFReader;
  try {
    out.nfcPermission = (await navigator.permissions.query({ name: "nfc" })).state;
  } catch (e) {
    out.nfcPermission = "error:" + (e && e.name ? e.name : "unknown");
  }
  const nfc = window.BoltcardNfc || null;
  let stateObj = null;
  if (nfc && typeof nfc.getState === "function") {
    try { stateObj = nfc.getState(); } catch (e) { stateObj = { state: "error", reason: String(e) }; }
  }
  out.holdState = stateObj && typeof stateObj.state === "string" ? stateObj.state : "";
  out.holdReason = stateObj && typeof stateObj.reason === "string" ? stateObj.reason : "";
  out.holdEnabled = stateObj && typeof stateObj.holdEnabled === "boolean" ? stateObj.holdEnabled : null;
  const bar = document.getElementById("nfc-hold-bar");
  const barStatus = document.getElementById("nfc-hold-status");
  out.barAttrState = bar ? String(bar.getAttribute("data-nfc-hold-state") || "") : "";
  out.barText = barStatus ? String(barStatus.textContent || "").trim() : "";
  const scanStatus = document.getElementById("scan-status");
  out.scanStatus = scanStatus ? String(scanStatus.textContent || "").trim() : "";
  const ndefRaw = document.getElementById("ndef-raw");
  out.ndefRaw = ndefRaw ? String(ndefRaw.textContent || "").trim() : "";
  const viewIds = ["login-view", "undeployed-view", "public-view", "private-view", "terminated-view", "error-box"];
  out.visibleViews = viewIds.filter((id) => {
    const el = document.getElementById(id);
    return Boolean(el && !el.classList.contains("hidden"));
  });
  return JSON.stringify(out);
})()"""

_REMOTE_CDP_SCRIPT = """
import base64, hashlib, http.client, json, os, socket, struct, sys, urllib.parse
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

def main():
    payload = json.loads(sys.stdin.read())
    port = int(payload["port"])
    expr = str(payload["expression"])
    url_prefix = payload.get("url_prefix")
    timeout = float(payload.get("timeout", 15.0))

    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request("GET", "/json")
        resp = conn.getresponse()
        body = resp.read().decode("utf-8", errors="replace")
    finally:
        conn.close()
    if resp.status != 200:
        print(json.dumps({"error": f"cdp /json HTTP {resp.status}"}))
        sys.exit(1)
    pages = [p for p in json.loads(body) if p.get("type") == "page" and p.get("webSocketDebuggerUrl")]
    if url_prefix:
        matching = [p for p in pages if str(p.get("url", "")).startswith(url_prefix)]
        if matching:
            pages = matching
    if not pages:
        print(json.dumps({"error": "no debuggable page"}))
        sys.exit(1)
    page = pages[-1]
    parsed = urllib.parse.urlparse(page["webSocketDebuggerUrl"])
    host = parsed.hostname or "127.0.0.1"
    if host not in ("127.0.0.1", "localhost"):
        print(json.dumps({"error": f"refusing non-loopback websocket host {host}"}))
        sys.exit(1)
    ws_port = parsed.port or port
    ws_path = parsed.path + (f"?{parsed.query}" if parsed.query else "")
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    expected_accept = base64.b64encode(hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")
    sock = socket.create_connection((host, ws_port), timeout=timeout)
    sock.settimeout(timeout)
    try:
        req = (
            f"GET {ws_path} HTTP/1.1\\r\\n"
            f"Host: {host}:{ws_port}\\r\\n"
            "Upgrade: websocket\\r\\n"
            "Connection: Upgrade\\r\\n"
            f"Sec-WebSocket-Key: {key}\\r\\n"
            "Sec-WebSocket-Version: 13\\r\\n\\r\\n"
        )
        sock.sendall(req.encode("ascii"))
        buf = b""
        while b"\\r\\n\\r\\n" not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                raise RuntimeError("eof during websocket handshake")
            buf += chunk
        header_bytes, leftover = buf.split(b"\\r\\n\\r\\n", 1)
        header_text = header_bytes.decode("latin1")
        if " 101 " not in header_text.splitlines()[0]:
            raise RuntimeError("websocket upgrade rejected")
        headers = {}
        for line in header_text.splitlines()[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        if headers.get("sec-websocket-accept") != expected_accept:
            raise RuntimeError("websocket accept mismatch")
        msg_bytes = json.dumps({
            "id": 1,
            "method": "Runtime.evaluate",
            "params": {"expression": expr, "awaitPromise": True, "returnByValue": True},
        }).encode("utf-8")
        mask = os.urandom(4)
        length = len(msg_bytes)
        frame = bytearray([0x81])
        if length < 126:
            frame.append(0x80 | length)
        elif length < 65536:
            frame.append(0x80 | 126)
            frame.extend(struct.pack("!H", length))
        else:
            frame.append(0x80 | 127)
            frame.extend(struct.pack("!Q", length))
        frame.extend(mask)
        frame.extend(bytes(b ^ mask[i % 4] for i, b in enumerate(msg_bytes)))
        sock.sendall(bytes(frame))

        def recv_exact(n):
            nonlocal leftover
            while len(leftover) < n:
                chunk = sock.recv(4096)
                if not chunk:
                    raise RuntimeError("eof reading websocket frame")
                leftover += chunk
            out = leftover[:n]
            leftover = leftover[n:]
            return out

        fragments = []
        while True:
            hdr = recv_exact(2)
            fin = bool(hdr[0] & 0x80)
            opcode = hdr[0] & 0x0F
            masked = bool(hdr[1] & 0x80)
            plen = hdr[1] & 0x7F
            if plen == 126:
                plen = struct.unpack("!H", recv_exact(2))[0]
            elif plen == 127:
                plen = struct.unpack("!Q", recv_exact(8))[0]
            fmask = recv_exact(4) if masked else b""
            data = recv_exact(plen)
            if masked:
                data = bytes(b ^ fmask[i % 4] for i, b in enumerate(data))
            if opcode == 0x8:
                raise RuntimeError("websocket closed before reply")
            if opcode == 0x9:
                continue
            if opcode in (0x0, 0x1, 0x2):
                fragments.append(data)
                if not fin:
                    continue
                assembled = b"".join(fragments)
                fragments.clear()
                reply = json.loads(assembled.decode("utf-8"))
                if reply.get("id") == 1:
                    res = reply.get("result") or {}
                    if res.get("exceptionDetails"):
                        exc_text = res["exceptionDetails"].get("text", "exception")
                        desc = (res["exceptionDetails"].get("exception") or {}).get("description", "")
                        print(json.dumps({"error": f"{exc_text} {desc}".strip()}))
                        sys.exit(1)
                    print(json.dumps({"url": page.get("url", ""), "value": (res.get("result") or {}).get("value")}))
                    sys.exit(0)
    finally:
        sock.close()

main()
""".strip()

_WAKEFULNESS_RE = re.compile(r"mWakefulness=([A-Za-z]+)")
_STAY_ON_RE = re.compile(r"mStayOn=(\S+)")
_BOOL_FLAG_RES = (
    re.compile(r"isKeyguardShowing=(true|false)", re.I),
    re.compile(r"mShowingLockscreen=(true|false)", re.I),
    re.compile(r"mDreamingLockscreen=(true|false)", re.I),
    re.compile(r"mKeyguardShowing=(true|false)", re.I),
)
_RESUMED_ACTIVITY_RE = re.compile(
    r"(?:topResumedActivity|mResumedActivity)[=:]\s*ActivityRecord\{[^}]*\s([A-Za-z0-9_.]+)/([^}\s]+)"
)
_BOUNDS_RE = re.compile(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]")
_DISPATCH_ACTION_RE = re.compile(r"(android\.nfc\.action\.(?:NDEF|TECH|TAG)_DISCOVERED)")
_COMPONENT_RE = re.compile(r"(?:cmp|component)=(?:ComponentInfo\{)?([A-Za-z0-9_.]+)/([A-Za-z0-9_.$]+)")
_PKG_RE = re.compile(r"\bpkg=([A-Za-z0-9_.]+)")
_DATA_URI_RE = re.compile(r"\bdat=([^\s}]+)")
_NFC_EXTRA_RE = re.compile(r"(android\.nfc\.extra\.[A-Z0-9_]+|hasExtras)")
_LOGCAT_TS_RE = re.compile(r"^(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3}|\d{9,}\.\d{3})")
_LOGCAT_EPOCH_RE = re.compile(r"^(\d{9,}\.\d{3})\s")
_UI_HIERARCHY_RE = re.compile(r"(?:<\?xml[^>]*\?>\s*)?<hierarchy\b.*</hierarchy>", re.S)
_NFC_LOGCAT_FILTER_RE = re.compile(
    r"NDEF_DISCOVERED|TECH_DISCOVERED|TAG_DISCOVERED|android\.nfc\.extra\.|"
    r"NfcDispatcher|NfcService|NfcNci|ReaderMode|enableReaderMode|disableReaderMode|"
    r"dispatchTag|chromium.*nfc|NdefReader",
    re.I,
)


class PhoneError(RuntimeError):
    """Base error for phone interactions."""


class PhoneTransportError(PhoneError):
    """Raised when an adb or ssh transport command fails."""


class PhoneLockedError(PhoneError):
    """Raised when the phone screen is locked and requires manual unlock."""


class CdpError(PhoneError):
    """Raised when Chrome DevTools Protocol evaluation fails."""


@dataclass(frozen=True)
class CommandResult:
    returncode: int
    stdout: str | bytes
    stderr: str

    @property
    def text(self) -> str:
        if isinstance(self.stdout, bytes):
            return self.stdout.decode("utf-8", errors="replace")
        return self.stdout


@dataclass(frozen=True)
class ScreenState:
    wakefulness: str
    screen_on: bool
    keyguard_showing: bool
    unlocked: bool
    stay_on: str
    nfc_enabled: bool | None
    raw: str


@dataclass(frozen=True)
class PageState:
    url: str
    visibility: str
    has_focus: bool
    ndef_reader: str
    nfc_permission: str
    hold_state: str
    hold_reason: str
    hold_enabled: bool | None
    bar_attr_state: str
    bar_text: str
    scan_status: str
    ndef_raw: str
    visible_views: tuple[str, ...]
    raw: dict[str, Any]
    sampled_at: str

    def is_reader_held(self) -> bool:
        return (
            self.visibility == "visible"
            and self.ndef_reader == "function"
            and self.nfc_permission == "granted"
            and self.hold_state == "held"
            and (not self.bar_attr_state or self.bar_attr_state == "held")
        )

    def saw_tag_read(self) -> bool:
        if self.ndef_raw:
            return True
        if any(v in self.visible_views for v in ("undeployed-view", "public-view", "private-view", "terminated-view")):
            return True
        lowered = self.scan_status.lower()
        return "card detected" in lowered or "verifying" in lowered or "uid read" in lowered

    def to_dict(self) -> dict[str, Any]:
        return {
            "sampled_at": self.sampled_at,
            "url": self.url,
            "visibility": self.visibility,
            "has_focus": self.has_focus,
            "ndef_reader": self.ndef_reader,
            "nfc_permission": self.nfc_permission,
            "hold_state": self.hold_state,
            "hold_reason": self.hold_reason,
            "hold_enabled": self.hold_enabled,
            "bar_attr_state": self.bar_attr_state,
            "bar_text": self.bar_text,
            "scan_status": self.scan_status,
            "ndef_raw": self.ndef_raw,
            "visible_views": list(self.visible_views),
            "reader_held": self.is_reader_held(),
            "saw_tag_read": self.saw_tag_read(),
        }


@dataclass(frozen=True)
class TagDispatchEvent:
    timestamp: str
    action: str
    target_component: str | None
    target_package: str | None
    data_uri: str | None
    extras: tuple[str, ...]
    raw_line: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "timestamp": self.timestamp,
            "action": self.action,
            "target_component": self.target_component,
            "target_package": self.target_package,
            "data_uri": self.data_uri,
            "extras": list(self.extras),
            "raw_line": self.raw_line,
        }


@dataclass(frozen=True)
class NfcLogcatReport:
    raw_lines: tuple[str, ...]
    dispatch_events: tuple[TagDispatchEvent, ...]
    reader_mode_lines: tuple[str, ...]

    def external_dispatches(self, browser_package: str = CHROME_PACKAGE) -> list[TagDispatchEvent]:
        return [ev for ev in self.dispatch_events if ev.target_package != browser_package]

    def has_any_tag_dispatch(self) -> bool:
        return bool(self.dispatch_events)


def _ws_send_text(sock: socket.socket, text: str) -> None:
    payload = text.encode("utf-8")
    mask = os.urandom(4)
    length = len(payload)
    frame = bytearray([0x81])
    if length < 126:
        frame.append(0x80 | length)
    elif length < 65536:
        frame.append(0x80 | 126)
        frame.extend(struct.pack("!H", length))
    else:
        frame.append(0x80 | 127)
        frame.extend(struct.pack("!Q", length))
    frame.extend(mask)
    frame.extend(bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))
    sock.sendall(bytes(frame))


def cdp_eval_local(
    cdp_port: int,
    expression: str,
    *,
    url_prefix: str | None = None,
    timeout: float = 15.0,
) -> dict[str, Any]:
    """Evaluate a JS expression in the newest Chrome tab via loopback CDP (pure stdlib)."""
    conn = http.client.HTTPConnection("127.0.0.1", cdp_port, timeout=timeout)
    try:
        conn.request("GET", "/json")
        resp = conn.getresponse()
        body = resp.read().decode("utf-8", errors="replace")
        status = resp.status
    except OSError as exc:
        raise CdpError(f"failed to reach CDP /json on 127.0.0.1:{cdp_port}: {exc}") from exc
    finally:
        conn.close()

    if status != 200:
        raise CdpError(f"CDP /json returned HTTP {status}")

    try:
        targets = json.loads(body)
    except json.JSONDecodeError as exc:
        raise CdpError(f"invalid JSON from CDP /json: {exc}") from exc

    pages = [t for t in targets if isinstance(t, dict) and t.get("type") == "page" and t.get("webSocketDebuggerUrl")]
    if url_prefix:
        filtered = [t for t in pages if str(t.get("url", "")).startswith(url_prefix)]
        if filtered:
            pages = filtered
    if not pages:
        raise CdpError("no debuggable Chrome page tab found")

    page = pages[-1]
    ws_url = str(page["webSocketDebuggerUrl"])
    parsed = urllib.parse.urlparse(ws_url)
    host = parsed.hostname or "127.0.0.1"
    if host not in ("127.0.0.1", "localhost"):
        raise CdpError(f"refusing non-loopback CDP WebSocket host: {host}")
    ws_port = parsed.port or cdp_port
    ws_path = parsed.path + (f"?{parsed.query}" if parsed.query else "")

    key = base64.b64encode(os.urandom(16)).decode("ascii")
    expected_accept = base64.b64encode(hashlib.sha1((key + _WS_GUID).encode("ascii")).digest()).decode("ascii")

    try:
        sock = socket.create_connection((host, ws_port), timeout=timeout)
    except OSError as exc:
        raise CdpError(f"failed to open CDP WebSocket on {host}:{ws_port}: {exc}") from exc

    sock.settimeout(timeout)
    try:
        handshake = (
            f"GET {ws_path} HTTP/1.1\r\n"
            f"Host: {host}:{ws_port}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        )
        sock.sendall(handshake.encode("ascii"))
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                raise CdpError("EOF during CDP WebSocket handshake")
            buf += chunk
        header_raw, leftover = buf.split(b"\r\n\r\n", 1)
        header_lines = header_raw.decode("latin1").splitlines()
        if not header_lines or " 101 " not in header_lines[0]:
            raise CdpError(f"CDP WebSocket upgrade rejected: {header_lines[0] if header_lines else ''}")
        headers: dict[str, str] = {}
        for line in header_lines[1:]:
            if ":" in line:
                name, val = line.split(":", 1)
                headers[name.strip().lower()] = val.strip()
        if headers.get("sec-websocket-accept") != expected_accept:
            raise CdpError("CDP WebSocket Sec-WebSocket-Accept mismatch")

        request_msg = json.dumps(
            {
                "id": 1,
                "method": "Runtime.evaluate",
                "params": {"expression": expression, "awaitPromise": True, "returnByValue": True},
            }
        )
        _ws_send_text(sock, request_msg)

        def recv_exact(count: int) -> bytes:
            nonlocal leftover
            while len(leftover) < count:
                chunk = sock.recv(4096)
                if not chunk:
                    raise CdpError("EOF while reading CDP WebSocket frame")
                leftover += chunk
            out = leftover[:count]
            leftover = leftover[count:]
            return out

        fragments: list[bytes] = []
        while True:
            hdr = recv_exact(2)
            fin = bool(hdr[0] & 0x80)
            opcode = hdr[0] & 0x0F
            masked = bool(hdr[1] & 0x80)
            plen = hdr[1] & 0x7F
            if plen == 126:
                plen = struct.unpack("!H", recv_exact(2))[0]
            elif plen == 127:
                plen = struct.unpack("!Q", recv_exact(8))[0]
            fmask = recv_exact(4) if masked else b""
            data = recv_exact(plen)
            if masked:
                data = bytes(b ^ fmask[i % 4] for i, b in enumerate(data))
            if opcode == 0x8:
                raise CdpError("CDP WebSocket closed before Runtime.evaluate reply")
            if opcode == 0x9:
                continue
            if opcode in (0x0, 0x1, 0x2):
                fragments.append(data)
                if not fin:
                    continue
                assembled = b"".join(fragments)
                fragments.clear()
                reply = json.loads(assembled.decode("utf-8"))
                if reply.get("id") != 1:
                    continue
                result = reply.get("result") or {}
                if result.get("exceptionDetails"):
                    exc_details = result["exceptionDetails"]
                    text = str(exc_details.get("text") or "JS exception")
                    desc = str((exc_details.get("exception") or {}).get("description") or "")
                    raise CdpError(f"Runtime.evaluate failed: {text} {desc}".strip())
                return {"url": str(page.get("url", "")), "value": (result.get("result") or {}).get("value")}
    except OSError as exc:
        raise CdpError(f"CDP WebSocket I/O error: {exc}") from exc
    finally:
        sock.close()


def parse_screen_state(dumpsys_output: str, nfc_setting: str = "") -> ScreenState:
    wake_match = _WAKEFULNESS_RE.search(dumpsys_output)
    wakefulness = wake_match.group(1) if wake_match else "Unknown"
    stay_match = _STAY_ON_RE.search(dumpsys_output)
    stay_on = stay_match.group(1) if stay_match else "unknown"
    keyguard_showing = False
    for pattern in _BOOL_FLAG_RES:
        for match in pattern.finditer(dumpsys_output):
            if match.group(1).lower() == "true":
                keyguard_showing = True
    screen_on = wakefulness.lower() == "awake"
    unlocked = screen_on and not keyguard_showing

    nfc_clean = nfc_setting.strip().lower()
    nfc_enabled: bool | None = None
    if nfc_clean in ("1", "true", "on", "state_on"):
        nfc_enabled = True
    elif nfc_clean in ("0", "false", "off", "state_off"):
        nfc_enabled = False

    return ScreenState(
        wakefulness=wakefulness,
        screen_on=screen_on,
        keyguard_showing=keyguard_showing,
        unlocked=unlocked,
        stay_on=stay_on,
        nfc_enabled=nfc_enabled,
        raw=dumpsys_output,
    )


def parse_foreground_app(dumpsys_activities: str) -> str:
    match = _RESUMED_ACTIVITY_RE.search(dumpsys_activities)
    return match.group(1) if match else ""


def extract_ui_hierarchy(ui_output: str) -> str | None:
    """Isolate the `<hierarchy>...</hierarchy>` document from `uiautomator dump` output."""
    match = _UI_HIERARCHY_RE.search(ui_output)
    if match:
        return match.group(0)
    xml_start = ui_output.find("<")
    if xml_start < 0:
        return None
    xml_end = ui_output.rfind(">")
    if xml_end <= xml_start:
        return None
    return ui_output[xml_start : xml_end + 1]


def parse_ui_element_center(ui_output: str, pattern: str) -> tuple[int, int] | None:
    xml_text = extract_ui_hierarchy(ui_output)
    if not xml_text:
        return None
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return None
    regex = re.compile(pattern, re.I)
    for node in root.iter():
        text = node.attrib.get("text", "")
        desc = node.attrib.get("content-desc", "")
        if not (regex.search(text) or regex.search(desc)):
            continue
        bounds = node.attrib.get("bounds", "")
        m = _BOUNDS_RE.search(bounds)
        if m:
            x1, y1, x2, y2 = (int(m.group(i)) for i in range(1, 5))
            return ((x1 + x2) // 2, (y1 + y2) // 2)
    return None


def parse_nfc_logcat(logcat_text: str) -> NfcLogcatReport:
    lines = logcat_text.splitlines()
    raw_filtered: list[str] = []
    reader_mode_lines: list[str] = []
    dispatch_events: list[TagDispatchEvent] = []

    for idx, line in enumerate(lines):
        if _NFC_LOGCAT_FILTER_RE.search(line):
            raw_filtered.append(line)
        if re.search(r"ReaderMode|enableReaderMode|disableReaderMode", line, re.I):
            reader_mode_lines.append(line)

        action_match = _DISPATCH_ACTION_RE.search(line)
        if not action_match:
            continue
        action = action_match.group(1)
        ts_match = _LOGCAT_TS_RE.match(line)
        timestamp = ts_match.group(1) if ts_match else ""

        window = " ".join(lines[idx : min(idx + 3, len(lines))])
        comp_match = _COMPONENT_RE.search(line) or _COMPONENT_RE.search(window)
        target_component: str | None = None
        target_package: str | None = None
        if comp_match:
            target_package = comp_match.group(1)
            target_component = f"{comp_match.group(1)}/{comp_match.group(2)}"
        else:
            pkg_match = _PKG_RE.search(line) or _PKG_RE.search(window)
            if pkg_match:
                target_package = pkg_match.group(1)

        data_match = _DATA_URI_RE.search(line) or _DATA_URI_RE.search(window)
        data_uri = data_match.group(1) if data_match else None

        extras_found: list[str] = []
        for extra_match in _NFC_EXTRA_RE.finditer(window):
            token = extra_match.group(1)
            if token not in extras_found:
                extras_found.append(token)

        dispatch_events.append(
            TagDispatchEvent(
                timestamp=timestamp,
                action=action,
                target_component=target_component,
                target_package=target_package,
                data_uri=data_uri,
                extras=tuple(extras_found),
                raw_line=line,
            )
        )

    return NfcLogcatReport(
        raw_lines=tuple(raw_filtered),
        dispatch_events=tuple(dispatch_events),
        reader_mode_lines=tuple(reader_mode_lines),
    )


def logcat_last_timestamp(logcat_text: str) -> float:
    """Newest `logcat -v epoch` timestamp in a dump, or 0.0 when the buffer is empty."""
    newest = 0.0
    for line in logcat_text.splitlines():
        match = _LOGCAT_EPOCH_RE.match(line)
        if match:
            newest = max(newest, float(match.group(1)))
    return newest


def format_logcat_since_arg(mark: float) -> str:
    """Format a `-T` bound for Android `logcat`: epoch `sssss.mmm` when marked, bounded tail otherwise."""
    if math.isfinite(mark) and mark > 0.0:
        return f"{mark:.3f}"
    return str(DEFAULT_LOGCAT_UNMARKED_TAIL_LINES)


def filter_logcat_after(logcat_text: str, boundary: float) -> str:
    """Lines logged strictly after `boundary` (headerless continuation lines stay with their entry)."""
    if boundary <= 0.0:
        return logcat_text
    kept: list[str] = []
    keep_continuation = False
    for line in logcat_text.splitlines():
        match = _LOGCAT_EPOCH_RE.match(line)
        if match:
            keep_continuation = float(match.group(1)) > boundary
        elif not keep_continuation:
            continue
        if keep_continuation:
            kept.append(line)
    return "\n".join(kept)


def parse_page_state(cdp_reply: dict[str, Any]) -> PageState:
    raw_value = cdp_reply.get("value")
    if isinstance(raw_value, str):
        try:
            data = json.loads(raw_value)
        except json.JSONDecodeError as exc:
            raise CdpError(f"page state expression returned non-JSON string: {exc}") from exc
    elif isinstance(raw_value, dict):
        data = raw_value
    else:
        raise CdpError(f"unexpected page state value type: {type(raw_value).__name__}")

    return PageState(
        url=str(data.get("url") or cdp_reply.get("url") or ""),
        visibility=str(data.get("visibility") or ""),
        has_focus=bool(data.get("hasFocus", False)),
        ndef_reader=str(data.get("ndefReader") or ""),
        nfc_permission=str(data.get("nfcPermission") or ""),
        hold_state=str(data.get("holdState") or ""),
        hold_reason=str(data.get("holdReason") or ""),
        hold_enabled=data.get("holdEnabled") if isinstance(data.get("holdEnabled"), bool) else None,
        bar_attr_state=str(data.get("barAttrState") or ""),
        bar_text=str(data.get("barText") or ""),
        scan_status=str(data.get("scanStatus") or ""),
        ndef_raw=str(data.get("ndefRaw") or ""),
        visible_views=tuple(str(v) for v in (data.get("visibleViews") or [])),
        raw=data,
        sampled_at=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    )


class PhoneTransport(ABC):
    """Transport abstraction for driving adb and CDP (real SSH+adb or fake script)."""

    @abstractmethod
    def run_adb(
        self,
        serial: str,
        args: Sequence[str],
        *,
        timeout: float = 30.0,
        binary: bool = False,
    ) -> CommandResult:
        """Execute an adb subcommand targeting `serial`."""

    @abstractmethod
    def eval_cdp(
        self,
        cdp_port: int,
        expression: str,
        *,
        url_prefix: str | None = None,
        timeout: float = 15.0,
    ) -> dict[str, Any]:
        """Evaluate JavaScript in Chrome over the forwarded DevTools port."""


class LocalAdbTransport(PhoneTransport):
    """Run adb locally (used when tests run on the phone's host or with a fake adb script)."""

    def __init__(
        self,
        adb_bin: str = "adb",
        *,
        adb_vendor_keys: str = "",
        env: dict[str, str] | None = None,
    ) -> None:
        self.adb_bin = adb_bin
        self.adb_vendor_keys = adb_vendor_keys
        self._env = dict(env) if env is not None else None

    def run_adb(
        self,
        serial: str,
        args: Sequence[str],
        *,
        timeout: float = 30.0,
        binary: bool = False,
    ) -> CommandResult:
        cmd = [self.adb_bin, "-s", serial, *args]
        run_env = os.environ.copy()
        if self._env:
            run_env.update(self._env)
        if self.adb_vendor_keys:
            run_env["ADB_VENDOR_KEYS"] = self.adb_vendor_keys
        run_kwargs: dict[str, Any] = {
            "capture_output": True,
            "timeout": timeout,
            "check": False,
            "env": run_env,
        }
        if binary:
            run_kwargs["text"] = False
        else:
            run_kwargs["encoding"] = "utf-8"
            run_kwargs["errors"] = "replace"
        try:
            proc = subprocess.run(cmd, **run_kwargs)
        except OSError as exc:
            raise PhoneTransportError(f"failed to execute {self.adb_bin}: {exc}") from exc
        except subprocess.TimeoutExpired as exc:
            raise PhoneTransportError(f"adb {list(args[:3])} timed out after {timeout}s") from exc

        stderr = proc.stderr.decode("utf-8", errors="replace") if isinstance(proc.stderr, bytes) else (proc.stderr or "")
        return CommandResult(returncode=proc.returncode, stdout=proc.stdout, stderr=stderr)

    def eval_cdp(
        self,
        cdp_port: int,
        expression: str,
        *,
        url_prefix: str | None = None,
        timeout: float = 15.0,
    ) -> dict[str, Any]:
        return cdp_eval_local(cdp_port, expression, url_prefix=url_prefix, timeout=timeout)


class SshAdbTransport(PhoneTransport):
    """Run adb and loopback CDP evaluation on the bench host over SSH."""

    def __init__(
        self,
        *,
        host: str | None = None,
        user: str | None = None,
        ssh_bin: str = "ssh",
        adb_bin: str = "adb",
        adb_vendor_keys: str = "",
        python_bin: str = "python3",
        env: dict[str, str] | None = None,
    ) -> None:
        self.host = host or os.environ.get("HIL_BENCH_HOST") or DEFAULT_BENCH_HOST
        self.user = user or os.environ.get("HIL_SSH_USER") or "root"
        self.ssh_bin = ssh_bin
        self.adb_bin = adb_bin
        self.adb_vendor_keys = adb_vendor_keys
        self.python_bin = python_bin
        self._env = dict(env) if env is not None else None

    @property
    def target(self) -> str:
        return f"{self.user}@{self.host}"

    def _ssh_base(self) -> list[str]:
        return [
            self.ssh_bin,
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=10",
            self.target,
        ]

    def run_adb(
        self,
        serial: str,
        args: Sequence[str],
        *,
        timeout: float = 30.0,
        binary: bool = False,
    ) -> CommandResult:
        adb_cmd = shlex.join([self.adb_bin, "-s", serial, *args])
        if self.adb_vendor_keys:
            remote_cmd = f"ADB_VENDOR_KEYS={shlex.quote(self.adb_vendor_keys)} {adb_cmd}"
        else:
            remote_cmd = adb_cmd
        run_env = os.environ.copy()
        if self._env:
            run_env.update(self._env)
        run_kwargs: dict[str, Any] = {
            "capture_output": True,
            "timeout": timeout,
            "check": False,
            "env": run_env,
        }
        if binary:
            run_kwargs["text"] = False
        else:
            run_kwargs["encoding"] = "utf-8"
            run_kwargs["errors"] = "replace"
        try:
            proc = subprocess.run([*self._ssh_base(), remote_cmd], **run_kwargs)
        except OSError as exc:
            raise PhoneTransportError(f"failed to execute {self.ssh_bin}: {exc}") from exc
        except subprocess.TimeoutExpired as exc:
            raise PhoneTransportError(f"ssh adb {list(args[:3])} timed out after {timeout}s") from exc

        stderr = proc.stderr.decode("utf-8", errors="replace") if isinstance(proc.stderr, bytes) else (proc.stderr or "")
        return CommandResult(returncode=proc.returncode, stdout=proc.stdout, stderr=stderr)

    def eval_cdp(
        self,
        cdp_port: int,
        expression: str,
        *,
        url_prefix: str | None = None,
        timeout: float = 15.0,
    ) -> dict[str, Any]:
        payload = json.dumps(
            {"port": cdp_port, "expression": expression, "url_prefix": url_prefix, "timeout": timeout}
        )
        remote_cmd = shlex.join([self.python_bin, "-c", _REMOTE_CDP_SCRIPT])
        run_env = os.environ.copy()
        if self._env:
            run_env.update(self._env)
        try:
            proc = subprocess.run(
                [*self._ssh_base(), remote_cmd],
                input=payload,
                capture_output=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout + 10.0,
                check=False,
                env=run_env,
            )
        except OSError as exc:
            raise CdpError(f"failed to execute remote CDP via {self.ssh_bin}: {exc}") from exc
        except subprocess.TimeoutExpired as exc:
            raise CdpError(f"remote CDP eval timed out after {timeout}s") from exc

        out = (proc.stdout or "").strip()
        if proc.returncode != 0:
            detail = out or (proc.stderr or "").strip()
            raise CdpError(f"remote CDP eval failed (rc={proc.returncode}): {detail[:240]}")
        try:
            parsed = json.loads(out)
        except json.JSONDecodeError as exc:
            raise CdpError(f"invalid JSON from remote CDP eval: {exc}") from exc
        if parsed.get("error"):
            raise CdpError(str(parsed["error"]))
        return parsed


class ScriptedPhoneTransport(PhoneTransport):
    """In-memory scripted transport for deterministic fake-driven tests."""

    def __init__(
        self,
        adb_handler: Callable[[str, tuple[str, ...], bool], CommandResult],
        cdp_handler: Callable[[int, str, str | None], dict[str, Any]] | None = None,
    ) -> None:
        self._adb_handler = adb_handler
        self._cdp_handler = cdp_handler
        self.adb_calls: list[tuple[str, tuple[str, ...]]] = []
        self.cdp_calls: list[tuple[int, str, str | None]] = []

    def run_adb(
        self,
        serial: str,
        args: Sequence[str],
        *,
        timeout: float = 30.0,
        binary: bool = False,
    ) -> CommandResult:
        del timeout
        arg_tuple = tuple(args)
        self.adb_calls.append((serial, arg_tuple))
        return self._adb_handler(serial, arg_tuple, binary)

    def eval_cdp(
        self,
        cdp_port: int,
        expression: str,
        *,
        url_prefix: str | None = None,
        timeout: float = 15.0,
    ) -> dict[str, Any]:
        del timeout
        self.cdp_calls.append((cdp_port, expression, url_prefix))
        if self._cdp_handler is None:
            raise CdpError("no CDP handler configured in ScriptedPhoneTransport")
        return self._cdp_handler(cdp_port, expression, url_prefix)


class Phone:
    """High-level phone controller for Chrome Web NFC reader-hold testing."""

    def __init__(
        self,
        serial: str,
        transport: PhoneTransport,
        *,
        browser_package: str = CHROME_PACKAGE,
    ) -> None:
        if not serial or not serial.strip():
            raise ValueError("phone serial must be non-empty")
        self.serial = serial.strip()
        self.transport = transport
        self.browser_package = browser_package

    def _adb(
        self,
        *args: str,
        timeout: float = 30.0,
        binary: bool = False,
        check: bool = True,
    ) -> CommandResult:
        res = self.transport.run_adb(self.serial, args, timeout=timeout, binary=binary)
        if check and res.returncode != 0:
            detail = (res.stderr or res.text).strip()[:240]
            raise PhoneTransportError(f"adb {list(args[:4])} failed (rc={res.returncode}): {detail}")
        return res

    def probe_serial(self) -> str:
        """`adb get-serialno`: adb echoes the serial only while that device is attached."""
        return self._adb("get-serialno").text.strip()

    def device_reported_serial(self) -> str:
        """Serial the device itself reports (`ro.serialno`).

        Devices that hide the property fall back to the attached-serial check: adb
        echoes `-s <serial>` only while a device with exactly that serial is attached.
        """
        res = self._adb("shell", "getprop", "ro.serialno", check=False)
        if res.returncode != 0:
            detail = (res.stderr or res.text).strip()[:160]
            raise PhoneTransportError(f"adb getprop ro.serialno failed (rc={res.returncode}): {detail}")
        reported = res.text.strip()
        if reported and reported.lower() != "unknown":
            return reported
        attached = self.probe_serial()
        return attached if attached == self.serial else ""

    def screen_state(self) -> ScreenState:
        power_and_win = self._adb(
            "shell",
            "dumpsys power | grep -E 'mWakefulness=|mStayOn'; "
            "dumpsys window | grep -E 'mDreamingLockscreen|isKeyguardShowing|mShowingLockscreen|mKeyguardShowing'",
        ).text
        nfc_setting = self._adb("shell", "settings get secure nfc_on", check=False).text
        return parse_screen_state(power_and_win, nfc_setting)

    def wake_and_check_unlocked(self) -> ScreenState:
        """Wake the screen and query unlock state; never sends a PIN or credential."""
        self._adb("shell", "input", "keyevent", "KEYCODE_WAKEUP")
        return self.screen_state()

    def require_unlocked(self) -> ScreenState:
        state = self.wake_and_check_unlocked()
        if not state.unlocked:
            raise PhoneLockedError(
                "phone is locked (wakefulness="
                f"{state.wakefulness}, keyguard_showing={state.keyguard_showing}); "
                "a person must unlock it manually (the harness never sends a PIN)"
            )
        return state

    def foreground_app(self) -> str:
        out = self._adb(
            "shell",
            "dumpsys activity activities | grep -E 'topResumedActivity|mResumedActivity'",
            check=False,
        ).text
        return parse_foreground_app(out)

    def open_url(self, url: str) -> None:
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme not in ("http", "https"):
            raise ValueError(f"refusing unsupported URL scheme: {parsed.scheme!r}")
        if parsed.hostname not in ("127.0.0.1", "localhost"):
            raise ValueError(f"refusing non-loopback URL host in harness: {parsed.hostname!r}")
        self._adb(
            "shell",
            "am",
            "start",
            "-a",
            "android.intent.action.VIEW",
            "-c",
            "android.intent.category.BROWSABLE",
            "-p",
            self.browser_package,
            "-d",
            url,
        )

    def bring_chrome_to_front(self) -> None:
        self._adb(
            "shell",
            "am",
            "start",
            "-a",
            "android.intent.action.MAIN",
            "-c",
            "android.intent.category.LAUNCHER",
            "-p",
            self.browser_package,
        )

    def tap(self, x: int, y: int) -> None:
        if not isinstance(x, int) or not isinstance(y, int) or x < 0 or y < 0:
            raise ValueError(f"tap coordinates must be non-negative integers, got ({x!r}, {y!r})")
        self._adb("shell", "input", "tap", str(x), str(y))

    def find_ui_element_center(self, pattern: str) -> tuple[int, int] | None:
        dump = self._adb("shell", "uiautomator", "dump", "/dev/tty", check=False).text
        return parse_ui_element_center(dump, pattern)

    def screenshot(self, dest: Path) -> Path:
        res = self._adb("exec-out", "screencap", "-p", binary=True, timeout=30.0)
        data = res.stdout if isinstance(res.stdout, bytes) else res.stdout.encode("latin1")
        if not data.startswith(PNG_MAGIC):
            raise PhoneError(f"screencap did not return a PNG image (got {len(data)} bytes)")
        target = Path(dest)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(target.suffix + ".tmp")
        tmp.write_bytes(data)
        tmp.replace(target)
        return target

    def setup_cdp_forward(self, local_port: int) -> None:
        self._adb("forward", f"tcp:{local_port}", "localabstract:chrome_devtools_remote")

    def remove_cdp_forward(self, local_port: int) -> None:
        self._adb("forward", "--remove", f"tcp:{local_port}", check=False)

    def setup_reverse(self, remote_port: int, local_port: int | None = None) -> None:
        host_port = remote_port if local_port is None else local_port
        self._adb("reverse", f"tcp:{remote_port}", f"tcp:{host_port}")

    def remove_reverse(self, remote_port: int) -> None:
        self._adb("reverse", "--remove", f"tcp:{remote_port}", check=False)

    def read_page_state(
        self,
        cdp_port: int,
        *,
        expression: str = DEFAULT_HOLD_STATE_EXPR,
        url_prefix: str | None = None,
        timeout: float = 15.0,
    ) -> PageState:
        reply = self.transport.eval_cdp(cdp_port, expression, url_prefix=url_prefix, timeout=timeout)
        return parse_page_state(reply)

    def logcat_mark(self) -> float:
        """Timestamp of the newest log line right now; the log buffer itself is never cleared."""
        out = self._adb("shell", "logcat", "-d", "-v", "epoch", "-t", "1", check=False).text
        return logcat_last_timestamp(out)

    def read_logcat_since(self, mark: float, *, timeout: float = 20.0) -> str:
        """Read logcat bounded at `mark` and keep only the lines logged strictly after `mark`."""
        since_arg = format_logcat_since_arg(mark)
        out = self._adb("shell", "logcat", "-d", "-v", "epoch", "-T", since_arg, timeout=timeout).text
        return filter_logcat_after(out, mark)
