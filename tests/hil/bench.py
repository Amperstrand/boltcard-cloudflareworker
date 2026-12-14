"""Bench exclusivity, labgrid place coordination, and device identity probing.

Acquisition order is the bench doctrine: the cross-project bench flock first,
then the labgrid places, then the identity probe. Each step unwinds in reverse
when a later one fails, so a run never leaves a lock or a place behind.
"""

from __future__ import annotations

import fcntl
import getpass
import json
import os
import re
import socket
import subprocess
import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_BENCH_LOCK_PATH = Path("/tmp/amperstrand-bench.lock")
LOCK_HOLDER_SIDECAR_SUFFIX = ".holder"
DEFAULT_BENCH_HOST = "ai-legion-small"
DEFAULT_LG_USERNAME = "boltcard-hil"
DEFAULT_PHONE_PLACE = "phone-s20"
DEFAULT_CAMERA_PLACE = "f469-specter-film"
DEFAULT_ACR_PLACE = "ref-acr1252-small"
RESERVED_HOST_PORTS = frozenset({8787, 8788, 8899, 35963, 35964, 35973, 35974})

_SERIAL_PATTERNS = (
    re.compile(r"ID_SERIAL_SHORT=([A-Za-z0-9._-]+)"),
    re.compile(r"""['"]serial['"]\s*:\s*['"]([A-Za-z0-9._-]+)['"]"""),
)
_PROXY_PATTERN = re.compile(r"""['"]proxy['"]\s*:\s*['"]([A-Za-z0-9._-]+)['"]""")
_ACQUIRED_RE = re.compile(r"^\s*acquired:\s*(.+?)\s*$", re.M)


class BenchError(RuntimeError):
    """Base error for bench coordination failures."""


class BenchLockBusyError(BenchError):
    """Raised when the cross-project bench flock is already held."""

    def __init__(self, lock_path: Path, holder: str) -> None:
        self.lock_path = lock_path
        self.holder = holder
        super().__init__(f"bench lock {lock_path} is held by {holder}")


class CoordinatorError(BenchError):
    """Raised when labgrid-client fails or the coordinator is unreachable."""


class PlaceBusyError(BenchError):
    """Raised when a required labgrid place is held by another session."""

    def __init__(self, place: str, holder: str, detail: str = "") -> None:
        self.place = place
        self.holder = holder
        msg = f"labgrid place '{place}' is held by {holder}"
        if detail:
            msg = f"{msg} ({detail})"
        super().__init__(msg)


class IdentityMismatchError(BenchError):
    """Raised when the probed device identity does not match the acquired place.

    The message deliberately names neither serial.
    """

    def __init__(
        self,
        place: str,
        expected_serial: str | None,
        reported_serial: str | None,
        detail: str = "",
    ) -> None:
        self.place = place
        self.expected_serial = expected_serial
        self.reported_serial = reported_serial
        msg = (
            f"identity probe failed for '{place}': "
            f"expected_present={bool(expected_serial)} "
            f"reported_present={bool(reported_serial)} "
            f"matched={bool(expected_serial and expected_serial == reported_serial)}"
        )
        if detail:
            msg = f"{msg} ({detail})"
        super().__init__(msg)


@dataclass(frozen=True)
class BenchLease:
    """Active exclusive lease over the bench flock, labgrid places, and verified serial."""

    lock_path: Path
    places: tuple[str, ...]
    serial: str


def default_lg_username() -> str:
    """Name other lanes see in `labgrid-client who` while this harness holds a place."""
    return os.environ.get("LG_USERNAME") or os.environ.get("HIL_LG_USERNAME") or DEFAULT_LG_USERNAME


def format_lock_holder(label: str | None = None, lg_username: str | None = None) -> str:
    payload = {
        "pid": os.getpid(),
        "user": getpass.getuser(),
        "host": socket.gethostname(),
        "lg_username": lg_username or os.environ.get("LG_USERNAME", ""),
        "label": label or "boltcard-hil",
        "acquired_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    return json.dumps(payload, sort_keys=True) + "\n"


def lock_holder_sidecar_path(lock_path: Path) -> Path:
    """Writable sidecar next to `lock_path` recording this run's holder label."""
    path = Path(lock_path)
    return path.with_name(f"{path.name}{LOCK_HOLDER_SIDECAR_SUFFIX}")


def _parse_lock_holder_text(raw: str) -> str:
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return raw.splitlines()[0][:160]
    if not isinstance(data, dict):
        return raw.splitlines()[0][:160]
    parts = [f"{data.get('user') or 'unknown'}@{data.get('host') or 'unknown'}"]
    if data.get("label"):
        parts.append(f"label={data['label']}")
    if data.get("lg_username"):
        parts.append(f"lg={data['lg_username']}")
    if data.get("pid"):
        parts.append(f"pid={data['pid']}")
    return " ".join(parts)


def _holder_candidate_paths(lock_path: Path) -> list[tuple[Path, bool]]:
    path = Path(lock_path)
    primary_sidecar = lock_holder_sidecar_path(path)
    candidates: list[tuple[Path, bool]] = [(path, False), (primary_sidecar, True)]
    prefix = f"{primary_sidecar.name}."
    try:
        for entry in path.parent.iterdir():
            if entry.name.startswith(prefix) and entry.name[len(prefix) :].isdigit():
                candidates.append((entry, True))
    except OSError:
        pass
    return candidates


def read_lock_holder(lock_path: Path) -> str:
    best_key: tuple[int, int] | None = None
    best_raw = ""
    for candidate, is_sidecar in _holder_candidate_paths(lock_path):
        try:
            st = candidate.stat()
            raw = candidate.read_text(encoding="utf-8", errors="replace").strip()
        except OSError:
            continue
        if not raw:
            continue
        key = (st.st_mtime_ns, 1 if is_sidecar else 0)
        if best_key is None or key > best_key:
            best_key = key
            best_raw = raw
    if not best_raw:
        return "unknown holder"
    return _parse_lock_holder_text(best_raw)


def _open_lock_fd(path: Path) -> tuple[int, bool]:
    """Open the lock file for flock; existing files open read-only so fs.protected_regular=2 cannot block."""
    try:
        return os.open(str(path), os.O_RDONLY), False
    except FileNotFoundError:
        pass
    try:
        return os.open(str(path), os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o666), True
    except (FileExistsError, PermissionError):
        return os.open(str(path), os.O_RDONLY), False


def _write_holder_sidecar(lock_path: Path, payload: str) -> Path | None:
    """Write the holder JSON to a writable sidecar without opening another user's existing file for write."""
    path = Path(lock_path)
    primary = lock_holder_sidecar_path(path)
    fallback = path.with_name(f"{primary.name}.{os.getuid()}")
    tmp_path = path.with_name(f"{primary.name}.{os.getpid()}.{time.monotonic_ns()}.tmp")
    data = payload.encode("utf-8")
    fd = -1
    try:
        fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
        os.write(fd, data)
        try:
            os.fsync(fd)
        except OSError:
            pass
    except OSError:
        if fd >= 0:
            os.close(fd)
        try:
            tmp_path.unlink()
        except OSError:
            pass
        return None
    os.close(fd)

    for target in (primary, fallback):
        try:
            os.replace(str(tmp_path), str(target))
            return target
        except OSError:
            continue

    try:
        tmp_path.unlink()
    except OSError:
        pass
    return None


@contextmanager
def bench_lock(
    lock_path: Path = DEFAULT_BENCH_LOCK_PATH,
    *,
    holder_label: str | None = None,
    lg_username: str | None = None,
) -> Iterator[Path]:
    """Acquire the non-blocking cross-project bench flock and release it on exit."""
    path = Path(lock_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, writable = _open_lock_fd(path)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        holder = read_lock_holder(path)
        raise BenchLockBusyError(path, holder) from None
    except Exception:
        os.close(fd)
        raise

    holder_payload = format_lock_holder(holder_label, lg_username)
    sidecar_path: Path | None = None
    try:
        if writable:
            try:
                os.lseek(fd, 0, os.SEEK_SET)
                os.ftruncate(fd, 0)
                os.write(fd, holder_payload.encode("utf-8"))
                os.fsync(fd)
            except OSError:
                pass
        sidecar_path = _write_holder_sidecar(path, holder_payload)
        yield path
    finally:
        if sidecar_path is not None:
            try:
                sidecar_path.unlink()
            except OSError:
                pass
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        finally:
            os.close(fd)


def parse_who_output(stdout: str) -> dict[str, str]:
    """Parse `labgrid-client who` stdout (`User  Host  Place  Changed`) into {place: 'user@host'}."""
    holders: dict[str, str] = {}
    lines = [line.strip() for line in stdout.splitlines() if line.strip()]
    if not lines:
        return holders
    start_idx = 1 if lines[0].lower().startswith("user") else 0
    for line in lines[start_idx:]:
        parts = line.split()
        if len(parts) >= 3:
            user, host, place = parts[0], parts[1], parts[2]
            holders[place] = f"{user}@{host}"
    return holders


def parse_place_serials(show_stdout: str) -> list[str]:
    """Extract unique device serials exported by `labgrid-client -p <place> show`."""
    found: list[str] = []
    for pattern in _SERIAL_PATTERNS:
        for match in pattern.finditer(show_stdout):
            token = match.group(1).strip()
            if token and token not in found:
                found.append(token)
    return found


def parse_place_acquired(show_stdout: str) -> str | None:
    """Extract the `acquired:` owner of a place (None while the place is free)."""
    match = _ACQUIRED_RE.search(show_stdout)
    if not match:
        return None
    value = match.group(1).strip()
    return None if value in ("", "None") else value


def parse_place_proxy_host(show_stdout: str) -> str | None:
    """Extract the exporter proxy host from `labgrid-client -p <place> show`."""
    match = _PROXY_PATTERN.search(show_stdout)
    return match.group(1) if match else None


class LabgridClient:
    """Subprocess wrapper around `labgrid-client` (never the labgrid Python API)."""

    def __init__(
        self,
        binary: str = "labgrid-client",
        *,
        timeout_s: float = 30.0,
        env: Mapping[str, str] | None = None,
    ) -> None:
        self.binary = binary
        self.timeout_s = timeout_s
        self._env = dict(env) if env is not None else {}
        self.username = self._env.get("LG_USERNAME") or os.environ.get("LG_USERNAME") or getpass.getuser()

    def _run(self, *args: str) -> subprocess.CompletedProcess[str]:
        run_env = os.environ.copy()
        run_env.update(self._env)
        try:
            return subprocess.run(
                [self.binary, *args],
                capture_output=True,
                encoding="utf-8",
                errors="replace",
                timeout=self.timeout_s,
                check=False,
                env=run_env,
            )
        except OSError as exc:
            raise CoordinatorError(f"failed to invoke {self.binary}: {exc}") from exc
        except subprocess.TimeoutExpired as exc:
            raise CoordinatorError(f"{self.binary} {' '.join(args)} timed out after {self.timeout_s}s") from exc

    def places(self) -> list[str]:
        proc = self._run("places")
        if proc.returncode != 0:
            raise CoordinatorError((proc.stderr or proc.stdout).strip() or "labgrid places failed")
        return [line.strip().split()[0] for line in proc.stdout.splitlines() if line.strip()]

    def resources(self) -> list[str]:
        proc = self._run("resources")
        if proc.returncode != 0:
            raise CoordinatorError((proc.stderr or proc.stdout).strip() or "labgrid resources failed")
        return [line.strip() for line in proc.stdout.splitlines() if line.strip()]

    def who(self) -> dict[str, str]:
        proc = self._run("who")
        if proc.returncode != 0:
            raise CoordinatorError((proc.stderr or proc.stdout).strip() or "labgrid who failed")
        return parse_who_output(proc.stdout)

    def place_holder(self, place: str) -> str:
        """Current holder of `place` as 'user@host', or '' while it is free."""
        try:
            holder = self.who().get(place, "")
        except CoordinatorError:
            holder = ""
        if holder:
            return holder
        acquired = parse_place_acquired(self.show(place))
        if not acquired:
            return ""
        if "/" in acquired:
            host, _, user = acquired.partition("/")
            return f"{user}@{host}"
        return acquired

    def show(self, place: str) -> str:
        proc = self._run("-p", place, "show")
        if proc.returncode != 0:
            raise CoordinatorError(
                f"labgrid show failed for '{place}': {(proc.stderr or proc.stdout).strip()[:200]}"
            )
        return proc.stdout

    def expected_serial(self, place: str) -> str:
        serials = parse_place_serials(self.show(place))
        if not serials:
            raise IdentityMismatchError(place, None, None, "no serial exported by labgrid place")
        if len(serials) > 1:
            raise IdentityMismatchError(place, None, None, f"ambiguous serial count: {len(serials)}")
        return serials[0]

    def release(self, place: str) -> bool:
        proc = self._run("-p", place, "release")
        return proc.returncode == 0

    def _release_quietly(self, place: str) -> None:
        """Give back an acquisition this session may hold; never masks the original error."""
        try:
            self.release(place)
        except CoordinatorError:
            pass

    def acquire(self, place: str) -> None:
        holder = self.place_holder(place)
        if holder:
            raise PlaceBusyError(place, holder)
        proc = self._run("-p", place, "acquire")
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout).strip()[:200]
            race_holder = self.place_holder(place)
            if race_holder or "acquire" in detail.lower():
                raise PlaceBusyError(place, race_holder or "unknown session", detail)
            raise CoordinatorError(f"labgrid acquire '{place}' failed: {detail}")
        try:
            acquired = parse_place_acquired(self.show(place))
        except CoordinatorError:
            self._release_quietly(place)
            raise
        if not acquired:
            self._release_quietly(place)
            raise CoordinatorError(
                f"labgrid acquire '{place}' returned 0 but the place is not reported as acquired"
            )
        if self.username and self.username not in acquired:
            self._release_quietly(place)
            raise PlaceBusyError(place, acquired, "place is reported as acquired by another session")

    @contextmanager
    def hold_places(self, places: Sequence[str]) -> Iterator[list[str]]:
        """Acquire each place in order and release the acquired ones in reverse order."""
        ordered: list[str] = []
        for place in places:
            clean = place.strip()
            if clean and clean not in ordered:
                ordered.append(clean)
        if not ordered:
            raise ValueError("at least one labgrid place is required")

        acquired: list[str] = []
        try:
            for place in ordered:
                self.acquire(place)
                acquired.append(place)
            yield list(acquired)
        finally:
            for place in reversed(acquired):
                try:
                    self.release(place)
                except CoordinatorError:
                    pass


def verify_phone_identity(
    client: LabgridClient,
    places: Sequence[str],
    report_serial_fn: Callable[[str], str],
) -> str:
    """Verify the serial the live device reports equals the serial the acquired place(s) export.

    The first place (`places[0]`, the phone place) must export at most one serial.
    Co-held compound seats (such as `f469-specter-film`, which can bundle another
    board with the phone camera) satisfy the cross-check when they export either no
    serials or a set of serials containing the primary place's phone serial.
    """
    place_serial_lists: list[tuple[str, list[str]]] = [
        (place, parse_place_serials(client.show(place))) for place in places
    ]
    if not place_serial_lists:
        raise IdentityMismatchError("", None, None, "no adb serial exported by acquired places")

    primary_place, primary_serials = place_serial_lists[0]
    if len(primary_serials) > 1:
        raise IdentityMismatchError(
            primary_place, None, None, f"ambiguous serial count: {len(primary_serials)}"
        )

    expected: str | None = primary_serials[0] if len(primary_serials) == 1 else None
    resolved_place = primary_place if expected is not None else ""

    for place, serials in place_serial_lists[1:]:
        if not serials:
            continue
        if expected is None:
            if len(serials) > 1:
                raise IdentityMismatchError(place, None, None, f"ambiguous serial count: {len(serials)}")
            expected = serials[0]
            resolved_place = place
        elif expected not in serials:
            joined = f"{resolved_place},{place}"
            raise IdentityMismatchError(joined, None, None, "acquired places disagree on device serial")

    if expected is None:
        joined = ",".join(places)
        raise IdentityMismatchError(joined, None, None, "no adb serial exported by acquired places")

    try:
        reported = report_serial_fn(expected).strip()
    except Exception as exc:
        raise IdentityMismatchError(
            resolved_place, expected, None, f"device serial probe raised {type(exc).__name__}"
        ) from exc

    if not reported or reported.lower() == "unknown" or reported != expected:
        raise IdentityMismatchError(
            resolved_place,
            expected,
            reported or None,
            "device reported a different adb serial than the labgrid place",
        )
    return expected


@contextmanager
def acquire_phone_bench(
    *,
    places: Sequence[str] = (DEFAULT_PHONE_PLACE, DEFAULT_CAMERA_PLACE),
    lock_path: Path = DEFAULT_BENCH_LOCK_PATH,
    client: LabgridClient | None = None,
    report_serial_fn: Callable[[str], str],
    holder_label: str = "boltcard-phone-hil",
    lg_username: str | None = None,
) -> Iterator[BenchLease]:
    """Acquire flock, then labgrid places, then probe identity; unwind strictly in reverse."""
    clean_places = tuple(p.strip() for p in places if p and p.strip())
    lg_user = lg_username or default_lg_username()
    lg_client = client or LabgridClient(env={"LG_USERNAME": lg_user})

    with bench_lock(lock_path, holder_label=holder_label, lg_username=lg_user) as active_lock:
        with lg_client.hold_places(clean_places) as acquired:
            serial = verify_phone_identity(lg_client, acquired, report_serial_fn)
            yield BenchLease(lock_path=active_lock, places=tuple(acquired), serial=serial)
