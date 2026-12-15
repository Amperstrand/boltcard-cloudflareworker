"""Phone control, Chrome DevTools page-state inspection, and NFC logcat parsing."""

from __future__ import annotations

import json
import math
import os
import re
import shlex
import subprocess
import urllib.parse
import xml.etree.ElementTree as ET
from abc import ABC, abstractmethod
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from . import cdp
from .bench import DEFAULT_BENCH_HOST

CHROME_PACKAGE = "com.android.chrome"
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"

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

CARD_DATA_SCAN_MARKER = "/* boltcard-hil: card-data scan */"
CARD_DATA_RESTORE_MARKER = "/* boltcard-hil: card-data restore */"
# The login page shows a card's keys, identifier and tap parameters after a tap, and a QR code of them.
# Before a capture the page is asked to mark everything of the kind and hide it; `remaining` is what
# could not be hidden, and no image is written while it is not 0. The rule is by content, not by
# element: a hex run as long as a key, an identifier or a CMAC, a tap parameter, every canvas (a QR
# code is drawn into one), and form values.
#
# The looks are made while the capture is prepared and do not see what the page renders after the last
# of them. The page's own containers of card data close that window for what lands in them: each exists
# empty from load (`templates/loginPage.ts`) and is filled after the Worker's answer
# (`static/js/login.js`), so the injected style hides them whatever their content and whenever they
# land, at every look and not only when the content rule found something. A test holds this list against
# the page, and that no control the harness taps is inside it. Everything else stays under the content
# rule, seen at a look.
CARD_DATA_CONTAINERS = (
    "pub-keys", "priv-keys", "undep-keys", "ndef-raw", "pub-uid-display",
    "priv-uid-display", "priv-ndef", "pub-ndef", "undep-uid-display", "term-uid-display", "wiped-uid-display",
)
CARD_DATA_SCAN_EXPR = (
    CARD_DATA_SCAN_MARKER
    + """(async () => {
  const mark = "data-hil-card-data";
  const styleId = "hil-card-data-style";
  const containers = """
    + json.dumps(", ".join(f"#{name}" for name in CARD_DATA_CONTAINERS))
    + """;
  const sensitive = /[0-9A-Fa-f]{12,}|[?&][pc]=[0-9A-Fa-f]{8,}/i;
  const notRendered = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "TITLE", "META", "LINK"]);
  const marked = new Set();
  const stillShown = new Set();
  // a <select> shows the text of its <option>s whatever their own style says
  const shownBy = (el) => {
    for (let node = el; node; node = node.parentElement) {
      if (node.tagName === "SELECT") return node;
    }
    return el;
  };
  const isField = (el) => el.tagName === "INPUT" || el.tagName === "TEXTAREA";
  const fieldIsShown = (el) => el.type !== "password" && el.type !== "hidden";
  const pseudoContentIsSensitive = (el) => {
    for (const pseudo of ["::before", "::after"]) {
      const content = getComputedStyle(el, pseudo).content;
      if (content && content !== "none" && content !== "normal" && sensitive.test(content)) return true;
    }
    return false;
  };
  const hiddenByStyle = (el) => {
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      const cs = getComputedStyle(node);
      if (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse") return true;
    }
    return false;
  };
  const scan = (collect) => {
    const root = document.body || document.documentElement;
    if (!root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!sensitive.test(node.nodeValue || "")) continue;
      const parent = node.parentElement;
      if (parent && !notRendered.has(parent.tagName)) collect.add(shownBy(parent));
    }
    for (const el of document.querySelectorAll("canvas, .qr-container")) collect.add(el);
    for (const el of document.querySelectorAll("input, textarea")) {
      if (fieldIsShown(el) && sensitive.test(String(el.value || ""))) collect.add(el);
    }
    for (const el of root.querySelectorAll("*")) {
      if (pseudoContentIsSensitive(el)) collect.add(el);
    }
  };
  scan(marked);
  for (const el of marked) el.setAttribute(mark, "1");
  // at every look, with or without a find: the page's own containers are hidden before they are filled
  if (!document.getElementById(styleId)) {
    const style = document.createElement("style");
    style.id = styleId;
    style.textContent = "[" + mark + "], " + containers + " { visibility: hidden !important; }";
    (document.head || document.documentElement).appendChild(style);
  }
  let timer = 0;
  if (String(document.visibilityState || "") === "visible") {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      requestAnimationFrame(() => requestAnimationFrame(finish));
      timer = setTimeout(finish, 400);
    });
    clearTimeout(timer);
  }
  scan(stillShown);
  for (const el of Array.from(stillShown)) {
    if (hiddenByStyle(el)) stillShown.delete(el);
  }
  return JSON.stringify({
    visibility: String(document.visibilityState || ""),
    hidden: marked.size,
    remaining: stillShown.size
  });
})()"""
)
CARD_DATA_RESTORE_EXPR = CARD_DATA_RESTORE_MARKER + """(() => {
  const style = document.getElementById("hil-card-data-style");
  if (style) style.remove();
  for (const el of document.querySelectorAll("[data-hil-card-data]")) el.removeAttribute("data-hil-card-data");
  return JSON.stringify({ restored: true });
})()"""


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


CdpError = cdp.CdpError
"""Raised when a Chrome DevTools request fails or is not answered in its bound."""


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
    """What one read of Android's log after the mark holds.

    ``raw_lines`` are the lines about NFC only; ``window_lines`` is every line the window held before
    that filter, and ``read_error`` is why the log could not be read (empty when it was).
    """

    raw_lines: tuple[str, ...]
    dispatch_events: tuple[TagDispatchEvent, ...]
    reader_mode_lines: tuple[str, ...]
    window_lines: int = 0
    read_error: str = ""

    def external_dispatches(self, browser_package: str = CHROME_PACKAGE) -> list[TagDispatchEvent]:
        return [ev for ev in self.dispatch_events if ev.target_package != browser_package]

    def has_any_tag_dispatch(self) -> bool:
        return bool(self.dispatch_events)

    @property
    def read_ok(self) -> bool:
        """Whether Android's log was read at all."""
        return not self.read_error

    def is_witness(self) -> bool:
        """Whether the log can stand witness that no tag was dispatched to any app.

        It can when it was read and holds at least one line about NFC: a window without any says
        nothing about what the NFC stack did, on a phone whose log is quiet it stays empty.
        """
        return self.read_ok and bool(self.raw_lines)


@dataclass(frozen=True)
class LogcatMark:
    """Where the window of Android's log starts, and the read that took it.

    `timestamp` is the time of the newest line in the log, or 0.0 when the read held no line with one:
    the log was empty, or its last line was not an entry. A window read without a timestamp is the
    whole log, so `read` keeps what the phone answered, and `returncode` how the read ended, that the
    two can be told apart in the evidence of a run.
    """

    timestamp: float
    read: str
    returncode: int = 0


@dataclass(frozen=True)
class LogcatClear:
    """The outcome of clearing Android's log: whether the phone accepted it, and what it said."""

    cleared: bool
    output: str
    returncode: int = 0


def cdp_program() -> str:
    """The DevTools program for the bench host: this repository's `cdp.py`, run there as `python3 -c <text>`."""
    return Path(__file__).with_name("cdp.py").read_text(encoding="utf-8")


def cdp_eval_local(cdp_port: int, expression: str, *, url_prefix: str | None = None, timeout: float = 15.0) -> dict[str, Any]:
    """Run the harness's DevTools program in this process against loopback."""
    return cdp.run(cdp_port, "eval", {"url_prefix": url_prefix, "expression": expression, "timeout": timeout})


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


def parse_nfc_logcat(logcat_text: str, *, read_error: str = "") -> NfcLogcatReport:
    """The NFC lines and tag dispatches of a log window; `read_error` when the window could not be read."""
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
        window_lines=len(lines),
        read_error=read_error,
    )


def logcat_last_timestamp(logcat_text: str) -> float:
    """Newest `logcat -v epoch` timestamp in a dump, or 0.0 when the buffer is empty."""
    newest = 0.0
    for line in logcat_text.splitlines():
        match = _LOGCAT_EPOCH_RE.match(line)
        if match:
            newest = max(newest, float(match.group(1)))
    return newest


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


_NFC_READER_MODE_RE = re.compile(r"\bmEnableReader:\s*(true|false)\b", re.IGNORECASE)


def parse_nfc_reader_mode(dumpsys_text: str) -> bool | None:
    """`mEnableReader: true|false` out of `dumpsys nfc`, the line the NFC service prints for reader mode.

    `None` when the service does not print it, so an Android build that words it differently
    reports "not reported" instead of a wrong answer.
    """
    match = _NFC_READER_MODE_RE.search(dumpsys_text)
    return None if match is None else match.group(1).lower() == "true"


NFC_LOGGING_PROPERTIES = (
    "log.tag.Nfc",
    "log.tag.NfcService",
    "log.tag.NfcDispatcher",
    "persist.log.tag.Nfc",
    "persist.nfc.debug",
    "persist.nfc.verbose",
    "persist.sys.nfc.verbose_logging",
    "ro.debuggable",
    "ro.build.type",
    "ro.build.version.release",
)
"""The system properties that decide what the NFC service logs, read by name. A bare `getprop` prints every
property of the phone, its serial among them, so it is never run. `ro.debuggable` is 1 on a userdebug build only,
and `ro.build.type` and `ro.build.version.release` say what was built."""

NFC_LOGGING_SETTINGS = (("global", "verbose_logging"), ("secure", "verbose_logging"))
NFC_SERVICE_LOGGING_COMMAND = "dumpsys nfc | grep -aiE 'verbos|debug|logcat|logging|mLog'"
NFC_LOGGING_REASON_LIMIT = 900
"""How much of the flags a verdict's reason names; the whole record is in the evidence beside it."""
_FLAG_VALUE_RE = re.compile(r"^(?P<kind>prop|setting) (?P<name>[A-Za-z0-9_.]+)=\[(?P<value>.*)\]$")


def nfc_logging_flags_command() -> str:
    """One shell command, all of it reads: each named property by name, and each named setting.

    The phone's shell runs it as written: `$k` and `$(...)` expand there, so no quote in it is escaped.
    """
    settings = "; ".join(
        f'echo "setting {scope}.{name}=[$(settings get {scope} {name})]"' for scope, name in NFC_LOGGING_SETTINGS
    )
    return f'for k in {" ".join(NFC_LOGGING_PROPERTIES)}; do echo "prop $k=[$(getprop $k)]"; done; {settings}'


@dataclass(frozen=True)
class NfcLoggingFlags:
    """What decides whether the phone's NFC service logs anything: the service's own record (the lines of
    `dumpsys nfc` that mention logging), the named system properties and settings, and the sizes of the log's
    buffers. Read under the lease, and nothing written (issue #189)."""

    service_lines: tuple[str, ...]
    properties: tuple[tuple[str, str], ...]
    settings: tuple[tuple[str, str], ...]
    buffer_lines: tuple[str, ...]
    errors: tuple[str, ...] = ()

    @classmethod
    def unread(cls, reason: str) -> "NfcLoggingFlags":
        """The flags could not be read; the reason is kept, and the verdict goes on without them."""
        return cls(service_lines=(), properties=(), settings=(), buffer_lines=(), errors=(reason,))

    def summary(self, limit: int = NFC_LOGGING_REASON_LIMIT) -> str:
        """The flags on one line, for a verdict's reason; cut with a mark when longer than `limit`."""
        parts = [
            "dumpsys nfc: " + (", ".join(self.service_lines) or "no line about logging"),
            "properties: " + (", ".join(f"{name}={value}" for name, value in self.properties) or "none reported"),
            "settings: " + (", ".join(f"{name}={value}" for name, value in self.settings) or "none reported"),
            "buffers: " + (", ".join(self.buffer_lines) or "not reported"),
        ]
        if self.errors:
            parts.append("not read: " + "; ".join(self.errors))
        text = "; ".join(parts)
        return text if len(text) <= limit else text[:limit].rstrip() + " ..."

    def redacted(self, mask: Callable[[str], str]) -> "NfcLoggingFlags":
        """The same flags with `mask` applied to every line and value of them."""
        return NfcLoggingFlags(
            service_lines=tuple(mask(line) for line in self.service_lines),
            properties=tuple((name, mask(value)) for name, value in self.properties),
            settings=tuple((name, mask(value)) for name, value in self.settings),
            buffer_lines=tuple(mask(line) for line in self.buffer_lines),
            errors=tuple(mask(error) for error in self.errors),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "service_lines": list(self.service_lines),
            "properties": {name: value for name, value in self.properties},
            "settings": {name: value for name, value in self.settings},
            "buffer_lines": list(self.buffer_lines),
            "errors": list(self.errors),
        }


def parse_nfc_logging_flags(service: CommandResult, properties: CommandResult, sizes: CommandResult) -> NfcLoggingFlags:
    """The three reads as one record. A value the phone left empty, or answered `null`, is `<unset>`; one it did not
    report at all is `<not reported>`; a read that failed, or said something that is not a value, is in `errors`,
    with what the phone said. What a read printed is kept from its output alone."""

    def printed(res: CommandResult) -> list[str]:
        return [line.strip() for line in res.text.splitlines() if line.strip()]

    def said(res: CommandResult) -> str:
        return " ".join((res.text + res.stderr).split()) or "the phone said nothing"

    values: dict[tuple[str, str], str] = {}
    stray: list[str] = []
    for line in printed(properties):
        match = _FLAG_VALUE_RE.match(line)
        if match is None:
            stray.append(line)
            continue
        value = match.group("value")
        values[(match.group("kind"), match.group("name"))] = "<unset>" if value in ("", "null") else value
    errors: list[str] = []
    # `grep` answers 1 when no line matched: that is "no line about logging", not a failed read
    if service.returncode not in (0, 1) or service.stderr.strip():
        errors.append(f"dumpsys nfc (exit {service.returncode}): {said(service)}")
    if stray:
        errors.append("getprop and settings get: " + "; ".join(stray))
    if properties.returncode != 0 or properties.stderr.strip():
        errors.append(f"getprop and settings get (exit {properties.returncode}): {said(properties)}")
    if sizes.returncode != 0 or sizes.stderr.strip():
        errors.append(f"logcat -g (exit {sizes.returncode}): {said(sizes)}")
    return NfcLoggingFlags(
        service_lines=tuple(printed(service)),
        properties=tuple((name, values.get(("prop", name), "<not reported>")) for name in NFC_LOGGING_PROPERTIES),
        settings=tuple(
            (f"{scope}.{name}", values.get(("setting", f"{scope}.{name}"), "<not reported>"))
            for scope, name in NFC_LOGGING_SETTINGS
        ),
        buffer_lines=tuple(printed(sizes)),
        errors=tuple(errors),
    )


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


@dataclass(frozen=True)
class CardDataScan:
    """What the page showed of the card when it was read before a capture.

    `hidden` is how many elements carried card data and were hidden; `remaining` is how many are still
    shown, and a capture waits until it is 0.
    """

    visibility: str
    hidden: int
    remaining: int


def is_card_data_scan(expression: str) -> bool:
    return expression.startswith(CARD_DATA_SCAN_MARKER)


def is_card_data_restore(expression: str) -> bool:
    return expression.startswith(CARD_DATA_RESTORE_MARKER)


def parse_card_data_scan(cdp_reply: dict[str, Any]) -> CardDataScan:
    """The answer of ``CARD_DATA_SCAN_EXPR``; anything that is not a full answer is an error, never "nothing"."""
    raw_value = cdp_reply.get("value")
    if isinstance(raw_value, str):
        try:
            data = json.loads(raw_value)
        except json.JSONDecodeError as exc:
            raise CdpError(f"card data scan returned non-JSON string: {exc}") from exc
    elif isinstance(raw_value, dict):
        data = raw_value
    else:
        raise CdpError(f"unexpected card data scan value type: {type(raw_value).__name__}")

    counts: list[int] = []
    for key in ("hidden", "remaining"):
        value = data.get(key)
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            raise CdpError(f"card data scan did not report {key}: {value!r}")
        counts.append(value)
    return CardDataScan(visibility=str(data.get("visibility") or ""), hidden=counts[0], remaining=counts[1])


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
    def cdp(self, cdp_port: int, operation: str, params: dict[str, Any]) -> dict[str, Any]:
        """Run one operation of the DevTools program (`cdp.OPERATIONS`) over the forwarded port."""

    def eval_cdp(
        self,
        cdp_port: int,
        expression: str,
        *,
        url_prefix: str | None = None,
        timeout: float = 15.0,
    ) -> dict[str, Any]:
        """Evaluate JavaScript in the tab of `url_prefix` that is visible and answers (bounded, retried)."""
        return self.cdp(
            cdp_port,
            "eval",
            {
                "url_prefix": url_prefix,
                "expression": expression,
                "timeout": min(float(timeout), cdp.PROBE_TIMEOUT_S),
                "attempts": cdp.LIVE_PAGE_ATTEMPTS,
                "pause_s": cdp.LIVE_PAGE_PAUSE_S,
                "max_candidates": cdp.MAX_CANDIDATES,
            },
        )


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

    def cdp(self, cdp_port: int, operation: str, params: dict[str, Any]) -> dict[str, Any]:
        return cdp.run(cdp_port, operation, params)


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

    def cdp(self, cdp_port: int, operation: str, params: dict[str, Any]) -> dict[str, Any]:
        bound = cdp.operation_bound(operation, params)
        payload = json.dumps({"port": cdp_port, "operation": operation, "params": params})
        remote_cmd = shlex.join([self.python_bin, "-c", cdp_program()])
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
                timeout=bound + 10.0,
                check=False,
                env=run_env,
            )
        except OSError as exc:
            raise CdpError(f"failed to execute remote CDP via {self.ssh_bin}: {exc}") from exc
        except subprocess.TimeoutExpired as exc:
            raise CdpError(f"remote CDP {operation} timed out after {bound + 10.0:g}s") from exc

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
    """In-memory scripted transport for deterministic fake-driven tests.

    The two card-data expressions (``CARD_DATA_SCAN_EXPR``, ``CARD_DATA_RESTORE_EXPR``) are answered by
    `card_data_handler` and recorded in `card_data_calls`, apart from `cdp_calls`: they are not page-state
    reads, so the page-state handler keeps its numbering.
    """

    def __init__(
        self,
        adb_handler: Callable[[str, tuple[str, ...], bool], CommandResult],
        cdp_handler: Callable[[int, str, str | None], dict[str, Any]] | None = None,
        cdp_op_handler: Callable[[int, str, dict[str, Any]], dict[str, Any]] | None = None,
        card_data_handler: Callable[[int, str, str | None], dict[str, Any]] | None = None,
    ) -> None:
        self._adb_handler = adb_handler
        self._cdp_handler = cdp_handler
        self._cdp_op_handler = cdp_op_handler
        self._card_data_handler = card_data_handler
        self.adb_calls: list[tuple[str, tuple[str, ...]]] = []
        self.cdp_calls: list[tuple[int, str, str | None]] = []
        self.cdp_ops: list[tuple[int, str, dict[str, Any]]] = []
        self.card_data_calls: list[tuple[int, str, str | None]] = []

    @staticmethod
    def _default_card_data_reply(expression: str) -> dict[str, Any]:
        """A page that is the visible tab and shows nothing of a card."""
        if is_card_data_scan(expression):
            value: Any = {"visibility": "visible", "hidden": 0, "remaining": 0}
        else:
            value = {"restored": True}
        return {"url": "", "value": json.dumps(value)}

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
        if is_card_data_scan(expression) or is_card_data_restore(expression):
            self.card_data_calls.append((cdp_port, expression, url_prefix))
            if self._card_data_handler is not None:
                return self._card_data_handler(cdp_port, expression, url_prefix)
            return self._default_card_data_reply(expression)
        self.cdp_calls.append((cdp_port, expression, url_prefix))
        if self._cdp_handler is None:
            raise CdpError("no CDP handler configured in ScriptedPhoneTransport")
        return self._cdp_handler(cdp_port, expression, url_prefix)

    def cdp(self, cdp_port: int, operation: str, params: dict[str, Any]) -> dict[str, Any]:
        """Scripted like `eval_cdp`: every other operation is recorded and answered by `cdp_op_handler`.

        Without a handler a close reports nothing closed and a grant reports the permission granted.
        """
        self.cdp_ops.append((cdp_port, operation, dict(params)))
        if self._cdp_op_handler is not None:
            return self._cdp_op_handler(cdp_port, operation, dict(params))
        if operation == "grant":
            return {"origin": params.get("origin", ""), "granted": list(params.get("permissions") or ("nfc",))}
        return {"closed": 0, "probed": 0, "stale": 0}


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

    def scan_card_data(self, cdp_port: int, *, url_prefix: str, timeout: float = 15.0) -> CardDataScan:
        """Hide what the page shows of the card, for the capture that follows; what is still shown is `remaining`.

        `PhoneError`/`CdpError` when the page could not be asked: the caller then writes no image.
        """
        reply = self.transport.eval_cdp(cdp_port, CARD_DATA_SCAN_EXPR, url_prefix=url_prefix, timeout=timeout)
        return parse_card_data_scan(reply)

    def restore_card_data(self, cdp_port: int, *, url_prefix: str, timeout: float = 15.0) -> None:
        """Show again what `scan_card_data` hid; the page is left as it was."""
        self.transport.eval_cdp(cdp_port, CARD_DATA_RESTORE_EXPR, url_prefix=url_prefix, timeout=timeout)

    def close_stale_tabs(self, cdp_port: int, *, url_prefix: str, timeout: float = cdp.PROBE_TIMEOUT_S) -> int:
        """Close the tabs earlier runs left at the harness's own address; how many were closed.

        Only tabs of that whole loopback origin are touched. One login tab is left per run, and a
        hidden one stops answering after a while, which is what the reader then picked.
        """
        result = self.transport.cdp(cdp_port, "close_tabs", {"url_prefix": url_prefix, "timeout": timeout})
        return int(result.get("closed", 0))

    def close_covering_tabs(self, cdp_port: int, *, url_prefix: str, timeout: float = cdp.PROBE_TIMEOUT_S) -> int:
        """Close the tab in front of the harness's page: the other tab that reports itself visible.

        For a page that is hidden while Chrome is the foreground app. A hidden page holds no
        reader; with the covering tab gone the page is visible again and arms itself again.
        Only pages served from this phone are looked for: a tab of another address is neither
        evaluated in nor closed.
        """
        result = self.transport.cdp(cdp_port, "close_covering_tabs", {"url_prefix": url_prefix, "timeout": timeout})
        return int(result.get("closed", 0))

    def grant_nfc_permission(
        self,
        cdp_port: int,
        *,
        origin: str,
        permissions: Sequence[str] = ("nfc",),
        timeout: float = cdp.PROBE_TIMEOUT_S,
    ) -> dict[str, Any]:
        """Grant the NFC permission to the harness's address before the page is opened.

        The permission belongs to the address: on an address where it is still "prompt" the page
        never arms by itself. A refused grant raises `CdpError` naming the refusal.
        """
        reply = self.transport.cdp(
            cdp_port, "grant", {"origin": origin, "permissions": list(permissions), "timeout": timeout}
        )
        return {
            "origin": str(reply.get("origin") or origin),
            "granted": [str(name) for name in reply.get("granted") or permissions],
        }

    def nfc_reader_mode(self) -> bool | None:
        """What the phone's NFC service says about reader mode: True, False, or None when it does not say."""
        out = self._adb("shell", "dumpsys nfc | grep -aE 'mEnableReader'", check=False, timeout=15.0).text
        return parse_nfc_reader_mode(out)

    def clear_logcat(self, *, timeout: float = 20.0) -> LogcatClear:
        """Clear Android's log on the phone (`logcat -c`, the default buffers and no other), once, under the lease.

        A refused clear is not an error: the caller is told in the return value and goes on, because the
        window of a run can still be bounded by the mark.
        """
        res = self._adb("shell", "logcat", "-c", check=False, timeout=timeout)
        return LogcatClear(cleared=res.returncode == 0, output=" ".join((res.text + res.stderr).split()), returncode=res.returncode)

    def logcat_mark(self) -> LogcatMark:
        """The newest log line's time right now, and what the read of it answered.

        The read is one line (`-t 1`); a line that is not an entry (a buffer's heading, for one)
        gives no timestamp, and the window is then read whole.
        """
        res = self._adb("shell", "logcat", "-d", "-v", "epoch", "-t", "1", check=False)
        return LogcatMark(
            timestamp=logcat_last_timestamp(res.text),
            read=" ".join((res.text + res.stderr).split()),
            returncode=res.returncode,
        )

    def read_logcat_since(self, mark: float, *, timeout: float = 20.0) -> str:
        """Read the lines logged strictly after `mark`, bounded on the phone by `-T <mark>`.

        Without a mark the read is the whole log, with no bound. It used to be a tail of the last few
        hundred lines, which is not the window of a run: what the phone logged since the mark was cut
        off when more than that many lines came after it (issue #189). No other caller needs a tail.
        """
        if math.isfinite(mark) and mark > 0.0:
            out = self._adb("shell", "logcat", "-d", "-v", "epoch", "-T", f"{mark:.3f}", timeout=timeout).text
            return filter_logcat_after(out, mark)
        return self._adb("shell", "logcat", "-d", "-v", "epoch", timeout=timeout).text

    def nfc_logging_flags(self, *, timeout: float = 15.0) -> NfcLoggingFlags:
        """Read what decides whether the phone's NFC service logs anything (issue #189).

        Three reads under the lease the session holds, and nothing written: the service's own record, the named
        properties and settings, and the sizes of the log's buffers. A read that fails is in the record, not raised.
        """
        service = self._adb("shell", NFC_SERVICE_LOGGING_COMMAND, check=False, timeout=timeout)
        properties = self._adb("shell", nfc_logging_flags_command(), check=False, timeout=timeout)
        sizes = self._adb("shell", "logcat", "-g", check=False, timeout=timeout)
        return parse_nfc_logging_flags(service, properties, sizes)
