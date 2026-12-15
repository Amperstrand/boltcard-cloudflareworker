"""Loopback Chrome DevTools client of the phone harness: standard library only.

One program, run two ways. ``LocalAdbTransport`` calls ``run()`` in this process;
``SshAdbTransport`` sends the text of this very file to the bench host as ``python3 -c <text>``
with one JSON request on standard input (``main()``), so both paths run the same code.
Nothing here imports a neighbour module, because the text runs on its own on the bench host.

Every wait is bounded. A tab that does not answer within the bound is skipped, never waited
for. The bounds follow the hand-run helper ``cdp-eval.mjs``, which also takes the tab by its
address: a few seconds to list, to open, and for the reply.
"""

from __future__ import annotations

import base64
import hashlib
import http.client
import json
import os
import re
import socket
import struct
import sys
import time
import urllib.parse
from typing import Any, NamedTuple

PROBE_TIMEOUT_S = 5.0
LIVE_PAGE_ATTEMPTS = 3
LIVE_PAGE_PAUSE_S = 0.5
MAX_CANDIDATES = 6
MAX_STALE_CLOSES = 12
MAX_COVERING_CLOSES = 3
OPERATIONS = ("eval", "close_tabs", "close_covering_tabs", "grant")
VISIBILITY_EXPR = "document.visibilityState"
_WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
_TARGET_ID_RE = re.compile(r"[A-Za-z0-9._-]{1,64}")
_LOOPBACK_HOSTS = ("127.0.0.1", "localhost")
# addresses whose pages may be closed in front of the harness's page: this phone itself, by any of its names
_COVERING_TAB_HOSTS = ("127.0.0.1", "localhost", "::1")


class CdpError(RuntimeError):
    """A DevTools request failed, was refused, or was not answered within its bound."""


class CdpTarget(NamedTuple):
    """One entry of ``GET /json``: an identifier, a type, the address, and its socket."""

    id: str
    type: str
    url: str
    ws_url: str

    @property
    def is_page(self) -> bool:
        return self.type == "page" and bool(self.ws_url)


def _http_get(port: int, path: str, timeout: float) -> tuple[int, str]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request("GET", path)
        resp = conn.getresponse()
        return resp.status, resp.read().decode("utf-8", errors="replace")
    except OSError as exc:
        raise CdpError(f"failed to reach CDP on 127.0.0.1:{port}: {exc}") from exc
    finally:
        conn.close()


def _http_json(port: int, path: str, timeout: float) -> tuple[int, Any]:
    status, body = _http_get(port, path, timeout)
    try:
        return status, json.loads(body)
    except json.JSONDecodeError as exc:
        raise CdpError(f"invalid JSON from CDP {path.rsplit('/', 1)[0]}: {exc}") from exc


def list_targets(port: int, *, timeout: float = PROBE_TIMEOUT_S) -> list[CdpTarget]:
    """Every target the debugging socket lists, in the order it lists them."""
    status, data = _http_json(port, "/json", timeout)
    if status != 200:
        raise CdpError(f"CDP /json returned HTTP {status}")
    if not isinstance(data, list):
        raise CdpError("CDP /json did not return a list of targets")
    targets: list[CdpTarget] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        targets.append(
            CdpTarget(
                id=str(item.get("id") or ""),
                type=str(item.get("type") or ""),
                url=str(item.get("url") or ""),
                ws_url=str(item.get("webSocketDebuggerUrl") or ""),
            )
        )
    return targets


def close_target(port: int, target_id: str, *, timeout: float = PROBE_TIMEOUT_S) -> bool:
    """``GET /json/close/<id>``: true when the browser accepted the close."""
    if not _TARGET_ID_RE.fullmatch(target_id or ""):
        raise CdpError("refusing to close a target that has no identifier")
    status, _ = _http_get(port, f"/json/close/{target_id}", timeout)
    return status == 200


def _require_loopback_origin(url_prefix: str) -> None:
    """What the harness may close tabs of, or grant a permission to: its own loopback address.

    An address whose port is not a number is refused like any other that is not the harness's
    own, with this function's sentence and not the parser's. The harness builds the address
    itself, so no run reaches the case; the port is read inside the guard all the same.
    """
    parsed = urllib.parse.urlparse(url_prefix or "")
    try:
        port = parsed.port
    except ValueError:
        port = None
    if parsed.scheme != "http" or parsed.hostname not in _LOOPBACK_HOSTS or not port:
        raise ValueError(f"refusing non-loopback CDP address: {url_prefix!r}")


def _is_own_page(url: str) -> bool:
    """Whether a tab is a page served from this phone: http(s) on a loopback address, with an explicit port.

    Only such a tab is a candidate for the tab in front of the harness's page. A tab of any other
    address is not the harness's to touch: it is neither evaluated in nor closed. An address that
    cannot be parsed, or whose port is not a number, makes the tab no candidate.
    """
    try:
        parsed = urllib.parse.urlparse(url or "")
        port = parsed.port
    except ValueError:
        return False
    return parsed.scheme in ("http", "https") and parsed.hostname in _COVERING_TAB_HOSTS and bool(port)


def _is_of(url: str, url_prefix: str | None) -> bool:
    """Whether a tab's address belongs to `url_prefix` (the whole origin, never a longer port)."""
    if not url_prefix:
        return True
    return url == url_prefix or url.startswith(url_prefix.rstrip("/") + "/")


def _ws_call(port: int, ws_url: str, message: dict[str, Any], *, timeout: float) -> dict[str, Any]:
    """One request over a fresh WebSocket, and the reply that carries its identifier.

    The address is the browser's own (``webSocketDebuggerUrl``). A port in it that is not a
    number is `CdpError` like every socket that cannot be used, and not the parser's error.
    """
    parsed = urllib.parse.urlparse(ws_url)
    host = parsed.hostname or "127.0.0.1"
    if host not in _LOOPBACK_HOSTS:
        raise CdpError(f"refusing non-loopback CDP WebSocket host: {host}")
    try:
        ws_port = parsed.port or port
    except ValueError as exc:
        raise CdpError(f"CDP WebSocket address has no usable port: {ws_url!r}") from exc
    ws_path = parsed.path + (f"?{parsed.query}" if parsed.query else "")

    key = base64.b64encode(os.urandom(16)).decode("ascii")
    expected = base64.b64encode(hashlib.sha1((key + _WS_GUID).encode("ascii")).digest()).decode("ascii")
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
                name, value = line.split(":", 1)
                headers[name.strip().lower()] = value.strip()
        if headers.get("sec-websocket-accept") != expected:
            raise CdpError("CDP WebSocket Sec-WebSocket-Accept mismatch")

        _ws_send_text(sock, json.dumps(message))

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
            head = recv_exact(2)
            fin = bool(head[0] & 0x80)
            opcode = head[0] & 0x0F
            masked = bool(head[1] & 0x80)
            plen = head[1] & 0x7F
            if plen == 126:
                plen = struct.unpack("!H", recv_exact(2))[0]
            elif plen == 127:
                plen = struct.unpack("!Q", recv_exact(8))[0]
            frame_mask = recv_exact(4) if masked else b""
            data = recv_exact(plen)
            if masked:
                data = bytes(b ^ frame_mask[i % 4] for i, b in enumerate(data))
            if opcode == 0x8:
                raise CdpError("CDP WebSocket closed before the reply")
            if opcode == 0x9:
                continue
            if opcode in (0x0, 0x1, 0x2):
                fragments.append(data)
                if not fin:
                    continue
                reply = json.loads(b"".join(fragments).decode("utf-8"))
                if reply.get("id") != message.get("id"):
                    continue
                return reply
    except socket.timeout as exc:
        raise CdpError(f"CDP socket did not answer within {timeout:g}s") from exc
    except OSError as exc:
        raise CdpError(f"CDP WebSocket I/O error: {exc}") from exc
    finally:
        sock.close()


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


def evaluate(port: int, target: CdpTarget, expression: str, *, timeout: float = PROBE_TIMEOUT_S) -> dict[str, Any]:
    """``Runtime.evaluate`` in one tab: the tab's address and the value, or ``CdpError``."""
    reply = _ws_call(
        port,
        target.ws_url,
        {
            "id": 1,
            "method": "Runtime.evaluate",
            "params": {"expression": expression, "awaitPromise": True, "returnByValue": True},
        },
        timeout=timeout,
    )
    result = reply.get("result") or {}
    if result.get("exceptionDetails"):
        details = result["exceptionDetails"]
        text = str(details.get("text") or "JS exception")
        desc = str((details.get("exception") or {}).get("description") or "")
        raise CdpError(f"Runtime.evaluate failed: {text} {desc}".strip())
    return {"url": target.url, "value": (result.get("result") or {}).get("value")}


def _visibility(reply: dict[str, Any]) -> str:
    """The `visibility` field of a page-state reply (the state expression returns a JSON string)."""
    value = reply.get("value")
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError:
            return ""
    return str(value.get("visibility") or "") if isinstance(value, dict) else ""


def read_live_page(
    port: int,
    url_prefix: str | None,
    expression: str,
    *,
    timeout: float = PROBE_TIMEOUT_S,
    attempts: int = LIVE_PAGE_ATTEMPTS,
    pause_s: float = LIVE_PAGE_PAUSE_S,
    max_candidates: int = MAX_CANDIDATES,
    sleep_fn=time.sleep,
) -> dict[str, Any]:
    """Evaluate `expression` in the tab of `url_prefix` that is visible AND answers.

    Each candidate gets one short bound. The first candidate that answers with visibility
    "visible" wins. A candidate that answers while hidden is kept as the fallback, so a hidden
    page is reported as hidden. A candidate that does not answer in the bound is skipped. When
    nothing answers, the listing is tried again, up to `attempts` times.
    """
    problems: list[str] = []
    for attempt in range(1, max(1, attempts) + 1):
        candidates = [t for t in list_targets(port, timeout=timeout) if t.is_page and _is_of(t.url, url_prefix)]
        hidden: dict[str, Any] | None = None
        for target in candidates[-max_candidates:]:
            try:
                reply = evaluate(port, target, expression, timeout=timeout)
            except CdpError as exc:
                problems.append(str(exc))
                continue
            found = {**reply, "target_id": target.id, "tab_count": len(candidates), "attempt": attempt}
            if _visibility(reply) == "visible":
                return found
            hidden = hidden or found
        if hidden is not None:
            return hidden
        if attempt < attempts and pause_s > 0:
            sleep_fn(pause_s)
    raise CdpError(
        "no tab of the page answered within bounds "
        f"({len(problems)} unanswered, {attempts} attempt(s)): {problems[-1] if problems else 'no such tab'}"
    )


def close_tabs(port: int, url_prefix: str, *, timeout: float = PROBE_TIMEOUT_S, limit: int = MAX_STALE_CLOSES) -> dict[str, Any]:
    """Close every tab of `url_prefix`: the stale tabs of earlier runs at the harness's own address."""
    _require_loopback_origin(url_prefix)
    own = [t for t in list_targets(port, timeout=timeout) if t.is_page and _is_of(t.url, url_prefix)]
    closed = sum(1 for target in own[:limit] if close_target(port, target.id, timeout=timeout))
    return {"closed": closed, "stale": len(own)}


def close_covering_tabs(
    port: int,
    url_prefix: str,
    *,
    timeout: float = PROBE_TIMEOUT_S,
    limit: int = MAX_COVERING_CLOSES,
    max_probe: int = MAX_CANDIDATES,
) -> dict[str, Any]:
    """Close the tabs in front of the harness's page.

    Called when that page is hidden while Chrome is the foreground app. What covers it then is
    another tab of the same window, and only that tab answers that it is visible. Tabs of the
    harness's own address are never touched here, and a tab that does not answer is left alone.
    Neither is a tab of any other address: only pages served from this phone are looked at.
    """
    _require_loopback_origin(url_prefix)
    others = [
        t
        for t in list_targets(port, timeout=timeout)
        if t.is_page and not _is_of(t.url, url_prefix) and _is_own_page(t.url)
    ]
    closed = 0
    probed = 0
    for target in others[-max_probe:]:
        probed += 1
        try:
            reply = evaluate(port, target, VISIBILITY_EXPR, timeout=timeout)
        except CdpError:
            continue
        if reply.get("value") == "visible":
            if close_target(port, target.id, timeout=timeout):
                closed += 1
            if closed >= limit:
                break
    return {"closed": closed, "probed": probed}


def grant_permissions(
    port: int, origin: str, permissions: tuple[str, ...] = ("nfc",), *, timeout: float = PROBE_TIMEOUT_S
) -> dict[str, Any]:
    """``Browser.grantPermissions`` for one origin through the browser-level socket.

    The NFC permission belongs to the address. A page on an address where it is still "prompt"
    never holds the reader, so the harness grants it before the page is opened.
    """
    _require_loopback_origin(origin)
    status, version = _http_json(port, "/json/version", timeout)
    ws_url = version.get("webSocketDebuggerUrl") if isinstance(version, dict) else None
    if status != 200 or not ws_url:
        raise CdpError("CDP /json/version gave no browser socket")
    reply = _ws_call(
        port,
        str(ws_url),
        {"id": 1, "method": "Browser.grantPermissions", "params": {"origin": origin, "permissions": list(permissions)}},
        timeout=timeout,
    )
    error = reply.get("error")
    if error:
        raise CdpError(f"Browser.grantPermissions was refused: {error.get('message') if isinstance(error, dict) else error}")
    return {"origin": origin, "granted": list(permissions)}


def run(port: int, operation: str, params: dict[str, Any]) -> dict[str, Any]:
    """One named operation; `params` carries the bounds, so both paths share them."""
    timeout = float(params.get("timeout", PROBE_TIMEOUT_S))
    if operation == "eval":
        return read_live_page(
            port,
            params.get("url_prefix") or None,
            str(params["expression"]),
            timeout=timeout,
            attempts=int(params.get("attempts", LIVE_PAGE_ATTEMPTS)),
            pause_s=float(params.get("pause_s", LIVE_PAGE_PAUSE_S)),
            max_candidates=int(params.get("max_candidates", MAX_CANDIDATES)),
        )
    if operation == "close_tabs":
        return close_tabs(port, str(params["url_prefix"]), timeout=timeout)
    if operation == "close_covering_tabs":
        return close_covering_tabs(port, str(params["url_prefix"]), timeout=timeout)
    if operation == "grant":
        return grant_permissions(port, str(params["origin"]), tuple(params.get("permissions") or ("nfc",)), timeout=timeout)
    raise CdpError(f"unknown CDP operation: {operation}")


def operation_bound(operation: str, params: dict[str, Any]) -> float:
    """The worst-case seconds one operation can take: the caller's own wait is set from this."""
    timeout = float(params.get("timeout", PROBE_TIMEOUT_S))
    if operation == "eval":
        rounds = int(params.get("attempts", LIVE_PAGE_ATTEMPTS))
        return (
            rounds * (1 + int(params.get("max_candidates", MAX_CANDIDATES))) * timeout
            + (rounds - 1) * max(0.0, float(params.get("pause_s", LIVE_PAGE_PAUSE_S)))
        )
    if operation == "close_covering_tabs":
        return (2 * MAX_COVERING_CLOSES + MAX_CANDIDATES + 1) * timeout
    return (MAX_STALE_CLOSES + 1) * timeout


def main() -> None:
    """The bench-host entry: one JSON request on standard input, one JSON answer on standard output."""
    request = json.loads(sys.stdin.read())
    try:
        out = run(int(request["port"]), str(request["operation"]), dict(request.get("params") or {}))
    except (CdpError, ValueError, KeyError) as exc:
        print(json.dumps({"error": str(exc)}))
        sys.exit(1)
    print(json.dumps(out))


if __name__ == "__main__":
    main()
