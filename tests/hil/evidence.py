"""Run-directory evidence writer with automatic redaction of card data, serials, MACs, and non-loopback IPs."""

from __future__ import annotations

import ipaddress
import json
import os
import re
from collections.abc import Sequence
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

_IPV4_RE = re.compile(r"\b(\d{1,3}(?:\.\d{1,3}){3})\b")
_IPV6_RE = re.compile(
    r"(?<![0-9A-Za-z_:])"
    r"("
    r"(?:[0-9A-Fa-f]{0,4}:){2,6}\d{1,3}(?:\.\d{1,3}){3}"
    r"|(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}"
    r")"
    r"(?:%[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)?"
    r"(?![0-9A-Za-z_:])"
)
_CARD_PARAM_RE = re.compile(r"(?<![A-Za-z0-9_])([pc])=([0-9A-Fa-f]{16,})(?![A-Za-z0-9_])")
_MAC_RE = re.compile(
    r"(?<![0-9A-Fa-f:])(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}(?![0-9A-Fa-f:])"
    r"|(?<![0-9A-Fa-f-])(?:[0-9A-Fa-f]{2}-){5}[0-9A-Fa-f]{2}(?![0-9A-Fa-f-])"
)
_SAFE_NAME_RE = re.compile(r"[^A-Za-z0-9._-]+")
# A run of hex as long as a card identifier, a key or a stored message.
_HEX_RUN_RE = re.compile(r"\b[0-9A-Fa-f]{14,}\b")

LOGCAT_WINDOW_KEEP_LINES = 5000
"""How many lines of the window of Android's log are kept in `logcat-window.txt`, at most: the first ones, where the
tap was logged, and a last line that says the rest was not kept (issue #189)."""


def _replace_non_loopback_ip(match: re.Match[str]) -> str:
    ip = match.group(1)
    try:
        if ipaddress.IPv4Address(ip).is_loopback:
            return ip
    except ValueError:
        return ip
    return "<REDACTED_IP>"


def _replace_non_loopback_ipv6(match: re.Match[str]) -> str:
    token = match.group(0)
    if token == "::":
        return token
    try:
        addr = ipaddress.IPv6Address(token)
    except ValueError:
        return token
    if addr.is_loopback or (addr.ipv4_mapped is not None and addr.ipv4_mapped.is_loopback):
        return token
    return "<REDACTED_IP>"


def _replace_card_param(match: re.Match[str]) -> str:
    return f"{match.group(1)}=<REDACTED_CARD_DATA>"


def redact_text(text: str, *, extra_tokens: Sequence[str] = ()) -> str:
    """Masks card tap parameters (``p=``/``c=`` hex values), MACs, non-loopback IPs and the given tokens."""
    out = _CARD_PARAM_RE.sub(_replace_card_param, text)
    out = _IPV6_RE.sub(_replace_non_loopback_ipv6, out)
    out = _MAC_RE.sub("<REDACTED_MAC>", out)
    out = _IPV4_RE.sub(_replace_non_loopback_ip, out)
    for token in extra_tokens:
        clean = token.strip()
        if len(clean) >= 4:
            out = out.replace(clean, "<REDACTED_SERIAL>")
    return out


def redact_report(text: str, *, extra_tokens: Sequence[str] = (), limit: int = 300) -> str:
    """Text that came from elsewhere (the page's own error report) on its way into a verdict.

    ``redact_text``, and no run of hex as long as a card identifier, a key or a stored message; on one
    line, and cut with a mark when longer than ``limit``.
    """
    out = " ".join(_HEX_RUN_RE.sub("<hex redacted>", redact_text(text, extra_tokens=extra_tokens)).split())
    return out if len(out) <= limit else out[:limit].rstrip() + " ..."


def redact_log_line(line: str, *, extra_tokens: Sequence[str] = ()) -> str:
    """A line of Android's log as it is kept in evidence: masked like a report from the page (addresses, card data,
    serials, and no run of hex as long as a card identifier, a key or a stored message), on its own line and not
    cut, with its timestamp and its words."""
    return _HEX_RUN_RE.sub("<hex redacted>", redact_text(line, extra_tokens=extra_tokens))


def redact_obj(obj: Any, *, extra_tokens: Sequence[str] = ()) -> Any:
    if isinstance(obj, str):
        return redact_text(obj, extra_tokens=extra_tokens)
    if isinstance(obj, list):
        return [redact_obj(item, extra_tokens=extra_tokens) for item in obj]
    if isinstance(obj, tuple):
        return [redact_obj(item, extra_tokens=extra_tokens) for item in obj]
    if isinstance(obj, dict):
        return {str(k): redact_obj(v, extra_tokens=extra_tokens) for k, v in obj.items()}
    return obj


class EvidenceRun:
    """Structured artifact directory for one HIL phone-reader test run."""

    def __init__(self, run_dir: str | Path, *, redact_tokens: Sequence[str] = ()) -> None:
        self.run_dir = Path(run_dir)
        self.screenshots_dir = self.run_dir / "screenshots"
        self.samples_path = self.run_dir / "samples.jsonl"
        self.verdicts_path = self.run_dir / "verdicts.jsonl"
        self.logcat_path = self.run_dir / "logcat-nfc.txt"
        self.logcat_window_path = self.run_dir / "logcat-window.txt"
        self.worker_log_path = self.run_dir / "worker-requests.log"
        self.summary_path = self.run_dir / "summary.json"
        self._redact_tokens = list(t for t in redact_tokens if t and t.strip())
        self.run_dir.mkdir(parents=True, exist_ok=True)
        self.screenshots_dir.mkdir(parents=True, exist_ok=True)

    def trace_path(self, name: str) -> Path:
        """Path of a text trace an instrument writes itself (one file per instrument in the run directory)."""
        clean = _SAFE_NAME_RE.sub("_", Path(name).name)
        if not clean.endswith(".txt"):
            clean = f"{clean}.txt"
        return self.run_dir / clean

    def add_redact_token(self, token: str) -> None:
        """A serial learned during the run (the board's USB serial): masked in everything written afterwards."""
        if token and token.strip() and token not in self._redact_tokens:
            self._redact_tokens.append(token)

    @property
    def redact_tokens(self) -> tuple[str, ...]:
        return tuple(self._redact_tokens)

    @classmethod
    def create_default(
        cls,
        *,
        base_dir: str | Path = "/tmp/boltcard-hil-runs",
        redact_tokens: Sequence[str] = (),
    ) -> EvidenceRun:
        """A fresh run directory (`run-<UTC stamp>-<pid>`), so runs never share artifact files."""
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        return cls(Path(base_dir) / f"run-{stamp}-{os.getpid()}", redact_tokens=redact_tokens)

    def screenshot_path(self, filename: str) -> Path:
        clean = _SAFE_NAME_RE.sub("_", Path(filename).name)
        if not clean.endswith(".png"):
            clean = f"{clean}.png"
        return self.screenshots_dir / clean

    def record_sample(self, sample: dict[str, Any]) -> None:
        redacted = redact_obj(sample, extra_tokens=self._redact_tokens)
        with self.samples_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(redacted, sort_keys=True) + "\n")

    def record_verdict(self, verdict: dict[str, Any]) -> None:
        redacted = redact_obj(verdict, extra_tokens=self._redact_tokens)
        with self.verdicts_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(redacted, sort_keys=True) + "\n")

    def write_logcat(self, lines: Sequence[str]) -> Path:
        content = "\n".join(redact_log_line(line, extra_tokens=self._redact_tokens) for line in lines)
        if content:
            content += "\n"
        self.logcat_path.write_text(content, encoding="utf-8")
        return self.logcat_path

    def write_logcat_window(self, lines: Sequence[str]) -> dict[str, Any]:
        """Every line of the log window of the run, masked, with its timestamps, in `logcat-window.txt`.

        The first ``LOGCAT_WINDOW_KEEP_LINES`` lines at most: when more came, a last line that is not a log
        line says how many were kept and how many were not. A window that was not read writes an empty file;
        `notes.tag_leak_witness.logcat_read_ok` of the summary says when that is so. Returns what was written:
        the file's name, how many lines the window had, how many were kept, and whether it was cut.
        """
        kept = list(lines[:LOGCAT_WINDOW_KEEP_LINES])
        text = "\n".join(redact_log_line(line, extra_tokens=self._redact_tokens) for line in kept)
        cut = len(lines) - len(kept)
        if cut:
            text += f"\n... logcat window cut: the first {len(kept)} of {len(lines)} lines kept, the last {cut} not"
        self.logcat_window_path.write_text(text + "\n" if text else "", encoding="utf-8")
        return {"file": self.logcat_window_path.name, "lines": len(lines), "kept": len(kept), "cut": cut > 0}

    def write_worker_log(self, log_text: str) -> Path:
        redacted = redact_text(log_text, extra_tokens=self._redact_tokens)
        if redacted and not redacted.endswith("\n"):
            redacted += "\n"
        self.worker_log_path.write_text(redacted, encoding="utf-8")
        return self.worker_log_path

    def write_summary(self, metadata: dict[str, Any]) -> Path:
        redacted = redact_obj(metadata, extra_tokens=self._redact_tokens)
        self.summary_path.write_text(json.dumps(redacted, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        return self.summary_path
