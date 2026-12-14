"""Local Worker site manager (scripts/dev/worker.mjs) and adb reverse wiring."""

from __future__ import annotations

import http.client
import json
import os
import re
import shlex
import subprocess
import time
from abc import ABC, abstractmethod
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .bench import DEFAULT_BENCH_HOST, RESERVED_HOST_PORTS
from .phone import CommandResult, Phone, PhoneError

# The port the harness module asks the dev script for. The NFC permission belongs to the address, so the
# address of the Worker does not move from run to run; the class itself still lets the dev script choose.
PINNED_WORKER_PORT = 8890
DEFAULT_DEV_ENV = "hil-phone"
DEFAULT_REMOTE_REPO_ROOT = "/root/boltcard-rig/boltcard-cloudflareworker"
_ENV_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$")
_WORKER_URL_RE = re.compile(r"^WORKER_URL=(http://127\.0\.0\.1:(\d+))\s*$", re.M)
_REQUEST_LOG_RE = re.compile(
    r"\b(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+(/\S*)\s+(\d{3})\b"
)
# The ``clientMessage`` of a report the Worker logs for POST /api/client-error (handlers/clientErrorHandler.ts).
_CLIENT_MESSAGE_RE = re.compile(r'"clientMessage"\s*:\s*"((?:[^"\\]|\\.)*)"')
_CARD_ENDPOINT_PREFIXES = (
    "/api/verify-identity",
    "/api/identify-card",
    "/api/balance-check",
    "/api/credential",
    "/card/info",
    "/operator/pos/charge",
    "/operator/topup/apply",
    "/operator/refund/apply",
)

_REMOTE_STATUS_SCRIPT = """
import http.client, json, sys
port = int(sys.argv[1])
timeout = float(sys.argv[2])
conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
try:
    conn.request("GET", "/status", headers={"Accept": "application/json"})
    resp = conn.getresponse()
    body = resp.read().decode("utf-8", errors="replace")
    parsed = None
    try:
        parsed = json.loads(body)
    except Exception:
        parsed = None
    print(json.dumps({"status": resp.status, "json": parsed}))
except Exception as exc:
    print(json.dumps({"status": 0, "json": None, "error": str(exc)}))
finally:
    conn.close()
""".strip()


class SiteError(RuntimeError):
    """Raised when starting, probing, or stopping the local Worker fails, or when its request log cannot be read."""


@dataclass(frozen=True)
class WorkerRequest:
    method: str
    path: str
    status: int
    raw_line: str

    def is_card_submission(self) -> bool:
        base_path, _, query = self.path.partition("?")
        if self.method == "POST" and base_path == "/login":
            return True
        if self.method == "GET" and base_path == "/" and "p=" in query and "c=" in query:
            return True
        return any(base_path == prefix or base_path.startswith(prefix + "/") for prefix in _CARD_ENDPOINT_PREFIXES)

    def to_dict(self) -> dict[str, Any]:
        return {
            "method": self.method,
            "path": self.path,
            "status": self.status,
            "raw_line": self.raw_line,
            "card_submission": self.is_card_submission(),
        }


def parse_worker_requests(log_text: str) -> list[WorkerRequest]:
    requests: list[WorkerRequest] = []
    for line in log_text.splitlines():
        match = _REQUEST_LOG_RE.search(line)
        if not match:
            continue
        requests.append(
            WorkerRequest(
                method=match.group(1),
                path=match.group(2),
                status=int(match.group(3)),
                raw_line=line.strip(),
            )
        )
    return requests


def find_card_requests(log_text: str) -> list[WorkerRequest]:
    return [req for req in parse_worker_requests(log_text) if req.is_card_submission()]


def find_client_messages(log_text: str) -> list[str]:
    """What the page reported to the Worker (``POST /api/client-error``) in a request log, in order and as written.

    The Worker logs each report as one JSON object whose ``clientStack`` holds line breaks, so the log is
    not line-parseable. The ``clientMessage`` of every report is taken with its escapes resolved; a report
    cut short at the end of the log has none to take. The text is the page's own: mask it before it is shown.
    """
    messages: list[str] = []
    for match in _CLIENT_MESSAGE_RE.finditer(log_text):
        try:
            value = json.loads('"' + match.group(1) + '"')
        except ValueError:
            continue
        if isinstance(value, str):
            messages.append(value)
    return messages


def extract_log_delta(before_log: str, after_log: str) -> str:
    if not before_log:
        return after_log
    if after_log.startswith(before_log):
        return after_log[len(before_log) :]
    before_lines = before_log.splitlines()
    after_lines = after_log.splitlines()
    if len(after_lines) >= len(before_lines) and after_lines[: len(before_lines)] == before_lines:
        return "\n".join(after_lines[len(before_lines) :])
    overlap = 0
    max_overlap = min(len(before_lines), len(after_lines))
    for k in range(max_overlap, 0, -1):
        if before_lines[-k:] == after_lines[:k]:
            overlap = k
            break
    return "\n".join(after_lines[overlap:])


class SiteCommandRunner(ABC):
    """Command and loopback health runner for the local Worker dev script."""

    @abstractmethod
    def run(
        self,
        cmd: Sequence[str],
        *,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
        timeout: float = 90.0,
    ) -> CommandResult:
        """Run a command locally or on the bench host."""

    @abstractmethod
    def check_status(self, port: int, *, timeout: float = 5.0) -> tuple[int, dict[str, Any] | None]:
        """Probe GET http://127.0.0.1:<port>/status and return (http_status, parsed_json)."""


class LocalSiteRunner(SiteCommandRunner):
    """Run scripts/dev/worker.mjs locally and probe 127.0.0.1 directly."""

    def run(
        self,
        cmd: Sequence[str],
        *,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
        timeout: float = 90.0,
    ) -> CommandResult:
        run_env = os.environ.copy()
        if env:
            run_env.update(env)
        try:
            proc = subprocess.run(
                list(cmd),
                cwd=cwd,
                env=run_env,
                capture_output=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout,
                check=False,
            )
        except OSError as exc:
            raise SiteError(f"failed to run {cmd[0]}: {exc}") from exc
        except subprocess.TimeoutExpired as exc:
            raise SiteError(f"command {list(cmd[:3])} timed out after {timeout}s") from exc
        return CommandResult(returncode=proc.returncode, stdout=proc.stdout, stderr=proc.stderr)

    def check_status(self, port: int, *, timeout: float = 5.0) -> tuple[int, dict[str, Any] | None]:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
        try:
            conn.request("GET", "/status", headers={"Accept": "application/json"})
            resp = conn.getresponse()
            body = resp.read().decode("utf-8", errors="replace")
            status = resp.status
        except OSError:
            return (0, None)
        finally:
            conn.close()
        try:
            parsed = json.loads(body)
        except json.JSONDecodeError:
            parsed = None
        return (status, parsed if isinstance(parsed, dict) else None)


class SshSiteRunner(SiteCommandRunner):
    """Run scripts/dev/worker.mjs on the bench host over SSH and probe its loopback."""

    def __init__(
        self,
        *,
        host: str | None = None,
        user: str | None = None,
        ssh_bin: str = "ssh",
        python_bin: str = "python3",
        env: Mapping[str, str] | None = None,
    ) -> None:
        self.host = host or os.environ.get("HIL_BENCH_HOST") or DEFAULT_BENCH_HOST
        self.user = user or os.environ.get("HIL_SSH_USER") or "root"
        self.ssh_bin = ssh_bin
        self.python_bin = python_bin
        self._env = dict(env) if env is not None else None

    @property
    def target(self) -> str:
        return f"{self.user}@{self.host}"

    def _ssh_base(self) -> list[str]:
        return [self.ssh_bin, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", self.target]

    def run(
        self,
        cmd: Sequence[str],
        *,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
        timeout: float = 90.0,
    ) -> CommandResult:
        env_prefix = " ".join(f"{k}={shlex.quote(v)}" for k, v in (env or {}).items())
        quoted_cmd = shlex.join(cmd)
        full_cmd = f"{env_prefix} {quoted_cmd}".strip()
        if cwd:
            full_cmd = f"cd {shlex.quote(cwd)} && {full_cmd}"
        run_env = os.environ.copy()
        if self._env:
            run_env.update(self._env)
        try:
            proc = subprocess.run(
                [*self._ssh_base(), full_cmd],
                capture_output=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout,
                check=False,
                env=run_env,
            )
        except OSError as exc:
            raise SiteError(f"failed to run ssh command via {self.ssh_bin}: {exc}") from exc
        except subprocess.TimeoutExpired as exc:
            raise SiteError(f"ssh site command timed out after {timeout}s") from exc
        return CommandResult(returncode=proc.returncode, stdout=proc.stdout, stderr=proc.stderr)

    def check_status(self, port: int, *, timeout: float = 5.0) -> tuple[int, dict[str, Any] | None]:
        res = self.run(
            [self.python_bin, "-c", _REMOTE_STATUS_SCRIPT, str(port), str(timeout)],
            timeout=timeout + 10.0,
        )
        if res.returncode != 0:
            return (0, None)
        try:
            data = json.loads(res.text.strip())
        except json.JSONDecodeError:
            return (0, None)
        status = int(data.get("status") or 0)
        payload = data.get("json")
        return (status, payload if isinstance(payload, dict) else None)


def validate_worker_port(port: int) -> int:
    """Reject malformed ports and the ports reserved for other lanes' services."""
    if isinstance(port, bool) or not isinstance(port, int) or port < 1 or port > 65535:
        raise ValueError(f"invalid Worker port: {port!r}")
    if port in RESERVED_HOST_PORTS:
        raise ValueError(f"port {port} is reserved for other lanes/services")
    return port


class LocalWorkerSite:
    """Start/stop the loopback dev Worker via scripts/dev/worker.mjs and wire adb reverse.

    `port=None` (the default) lets the dev script pick a free port from its own pool and
    reads it back from the `WORKER_URL=` line, so the harness never assumes a port. The harness
    module passes `PINNED_WORKER_PORT` instead, because the phone's NFC permission is bound to
    the address; `--worker-port 0` asks for this automatic choice.
    """

    def __init__(
        self,
        *,
        repo_root: str | Path,
        port: int | None = None,
        dev_env: str = DEFAULT_DEV_ENV,
        phone: Phone | None = None,
        runner: SiteCommandRunner | None = None,
        node_bin: str = "node",
        worker_script: str = "scripts/dev/worker.mjs",
        ready_timeout_s: float = 30.0,
        poll_interval_s: float = 0.25,
    ) -> None:
        if port is not None:
            validate_worker_port(port)
        if not _ENV_NAME_RE.match(dev_env):
            raise ValueError(f"invalid DEV_ENV name: {dev_env!r}")
        self.repo_root = str(repo_root)
        self.port = port
        self.dev_env = dev_env
        self.phone = phone
        self.runner = runner or LocalSiteRunner()
        self.node_bin = node_bin
        self.worker_script = worker_script
        self.ready_timeout_s = ready_timeout_s
        self.poll_interval_s = poll_interval_s
        self._started = False
        self._reverse_active = False
        self.status_payload: dict[str, Any] | None = None

    @property
    def base_url(self) -> str:
        if self.port is None:
            raise SiteError("Worker site has no port yet: start it first or pass an explicit port")
        return f"http://127.0.0.1:{self.port}"

    def _worker_env(self) -> dict[str, str]:
        env = {"DEV_ENV": self.dev_env, "DEV_PERSIST": "ephemeral"}
        if self.port is not None:
            env["PORT"] = str(self.port)
            env["DEV_PORTS"] = str(self.port)
        return env

    def _resolve_port(self, start_stdout: str) -> None:
        match = _WORKER_URL_RE.search(start_stdout)
        if not match:
            raise SiteError("dev script finished without printing WORKER_URL=http://127.0.0.1:<port>")
        resolved = int(match.group(2))
        if self.port is not None and resolved != self.port:
            raise SiteError(f"Worker started on port {resolved} instead of the requested {self.port}")
        if resolved in RESERVED_HOST_PORTS:
            raise SiteError(f"Worker started on port {resolved}, which is reserved for other lanes/services")
        self.port = resolved

    def start(self) -> str:
        start_res = self.runner.run(
            [self.node_bin, self.worker_script, "start"],
            cwd=self.repo_root,
            env=self._worker_env(),
            timeout=max(90.0, self.ready_timeout_s + 30.0),
        )
        if start_res.returncode != 0:
            detail = (start_res.stderr or start_res.text).strip()[:300]
            raise SiteError(f"local Worker (DEV_ENV={self.dev_env}) failed to start: {detail}")

        self._started = True
        try:
            self._resolve_port(start_res.text)
            self.wait_until_ready()
            if self.phone is not None:
                self.phone.setup_reverse(self.port, self.port)
                self._reverse_active = True
        except Exception:
            self.stop()
            raise
        return self.base_url

    def wait_until_ready(self) -> dict[str, Any]:
        deadline = time.monotonic() + self.ready_timeout_s
        last_status = 0
        while True:
            status, payload = self.runner.check_status(self.port, timeout=3.0)
            last_status = status
            if status == 200 and payload is not None:
                self.status_payload = payload
                return payload
            if time.monotonic() >= deadline:
                raise SiteError(
                    f"local Worker at {self.base_url}/status did not answer HTTP 200 "
                    f"within {self.ready_timeout_s}s (last status={last_status})"
                )
            time.sleep(self.poll_interval_s)

    def read_request_log(self, lines: int = 500) -> str:
        """The Worker's request log, or `SiteError` when the dev script did not give it.

        An empty answer is the log of a Worker that served nothing yet; it is never returned in place of
        a log that could not be read, because a caller would then count every older request as new.
        """
        res = self.runner.run(
            [self.node_bin, self.worker_script, "logs", str(lines)],
            cwd=self.repo_root,
            env={"DEV_ENV": self.dev_env},
            timeout=20.0,
        )
        if res.returncode != 0:
            detail = (res.stderr or res.text).strip()[:240]
            raise SiteError(f"the Worker's request log could not be read (exit {res.returncode}): {detail}")
        return res.text

    def stop(self) -> None:
        try:
            if self._reverse_active and self.phone is not None:
                try:
                    self.phone.remove_reverse(self.port)
                except PhoneError:
                    pass
                self._reverse_active = False
        finally:
            if self._started:
                try:
                    self.runner.run(
                        [self.node_bin, self.worker_script, "stop"],
                        cwd=self.repo_root,
                        env={"DEV_ENV": self.dev_env},
                        timeout=30.0,
                    )
                finally:
                    self._started = False

    def __enter__(self) -> LocalWorkerSite:
        self.start()
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        del exc_type, exc, tb
        self.stop()
