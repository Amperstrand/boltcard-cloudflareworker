"""Card-source backends: operator tap, boltcard-relay-bridge over SSH, and nucula refusal."""

from __future__ import annotations

import os
import shlex
import subprocess
import sys
import time
from abc import ABC, abstractmethod
from collections.abc import Callable, Mapping
from dataclasses import dataclass

from .bench import DEFAULT_ACR_PLACE, DEFAULT_BENCH_HOST, LabgridClient, PlaceBusyError
from .phone import CommandResult

DEFAULT_RELAY_UNIT = "boltcard-relay-bridge"
DEFAULT_RELAY_SCRIPT = "/root/bench/relay_bridge.py"
DEFAULT_RELAY_PORT = 8799

NUCULA_UNAVAILABLE_REASON = (
    "nucula card source is not available: the Nucula board firmware has no NFC listen "
    "(card-emulation) mode (reader-only today); use 'operator' or 'relay' instead"
)


class CardSourceError(RuntimeError):
    """Base error for card-source lifecycle or health failures."""


class NuculaUnavailableError(CardSourceError):
    """Raised when the unsupported nucula card-emulation backend is requested."""


@dataclass(frozen=True)
class CardSourceHealth:
    ok: bool
    backend: str
    active: bool
    detail: str


@dataclass(frozen=True)
class PresentationResult:
    presented: bool
    backend: str
    detail: str


class CardSource(ABC):
    """Unified interface for presenting a boltcard to the reader phone."""

    name: str

    @abstractmethod
    def start(self) -> None:
        """Prepare the card source for tapping."""

    @abstractmethod
    def stop(self) -> None:
        """Tear down resources started by this card source."""

    @abstractmethod
    def health(self) -> CardSourceHealth:
        """Return current readiness/health of the card source."""

    @abstractmethod
    def present_card(self, timeout_s: float = 45.0) -> PresentationResult:
        """Prompt or trigger card presentation to the phone."""

    def __enter__(self) -> CardSource:
        self.start()
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        del exc_type, exc, tb
        self.stop()


class OperatorCardSource(CardSource):
    """A person lays a physical test card onto the phone's NFC antenna."""

    name = "operator"

    def __init__(self, *, on_prompt: Callable[[str], None] | None = None) -> None:
        self._on_prompt = on_prompt or (lambda msg: print(msg, file=sys.stderr, flush=True))
        self._started = False

    def start(self) -> None:
        self._started = True

    def stop(self) -> None:
        self._started = False

    def health(self) -> CardSourceHealth:
        return CardSourceHealth(
            ok=True,
            backend=self.name,
            active=self._started,
            detail="operator-assisted physical card presentation",
        )

    def present_card(self, timeout_s: float = 45.0) -> PresentationResult:
        if not self._started:
            self.start()
        self._on_prompt(
            f"[hil/operator] Lay a synthetic test boltcard on the phone's upper-back NFC antenna "
            f"(waiting up to {int(timeout_s)}s for the page to read it)..."
        )
        return PresentationResult(
            presented=True,
            backend=self.name,
            detail="operator prompted to lay test card on phone",
        )


class RelayCardSource(CardSource):
    """Start/stop the proven `boltcard-relay-bridge` systemd unit on the bench host over SSH.

    The bridge takes the labgrid ACR place itself, once per client session, so this class
    never acquires that place: it only checks, read-only, that nobody else holds it.
    """

    name = "relay"

    def __init__(
        self,
        *,
        host: str | None = None,
        user: str | None = None,
        ssh_bin: str = "ssh",
        unit_name: str = DEFAULT_RELAY_UNIT,
        bridge_script: str = DEFAULT_RELAY_SCRIPT,
        bridge_port: int = DEFAULT_RELAY_PORT,
        acr_place: str = DEFAULT_ACR_PLACE,
        labgrid_client: LabgridClient | None = None,
        startup_timeout_s: float = 15.0,
        poll_interval_s: float = 0.25,
        env: Mapping[str, str] | None = None,
    ) -> None:
        self.host = host or os.environ.get("HIL_BENCH_HOST") or DEFAULT_BENCH_HOST
        self.user = user or os.environ.get("HIL_SSH_USER") or "root"
        self.ssh_bin = ssh_bin
        self.unit_name = unit_name
        self.bridge_script = bridge_script
        self.bridge_port = bridge_port
        self.acr_place = acr_place
        self.labgrid_client = labgrid_client
        self.startup_timeout_s = startup_timeout_s
        self.poll_interval_s = poll_interval_s
        self._env = dict(env) if env is not None else None
        self._started_by_us = False

    @property
    def target(self) -> str:
        return f"{self.user}@{self.host}"

    def _ssh(self, remote_cmd: str, *, timeout: float = 20.0) -> CommandResult:
        run_env = os.environ.copy()
        if self._env:
            run_env.update(self._env)
        try:
            proc = subprocess.run(
                [
                    self.ssh_bin,
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "ConnectTimeout=10",
                    self.target,
                    remote_cmd,
                ],
                capture_output=True,
                text=True,
                timeout=timeout,
                check=False,
                env=run_env,
            )
        except OSError as exc:
            raise CardSourceError(f"failed to invoke {self.ssh_bin}: {exc}") from exc
        except subprocess.TimeoutExpired as exc:
            raise CardSourceError(f"ssh command to {self.target} timed out after {timeout}s") from exc
        return CommandResult(returncode=proc.returncode, stdout=proc.stdout, stderr=proc.stderr)

    def _is_unit_active(self) -> tuple[bool, str]:
        res = self._ssh(shlex.join(["systemctl", "is-active", self.unit_name]))
        state = res.text.strip() or res.stderr.strip() or f"rc={res.returncode}"
        return (res.returncode == 0 and state == "active", state)

    def _is_port_listening(self) -> bool:
        res = self._ssh(f"ss -ltnH sport = :{int(self.bridge_port)}")
        return res.returncode == 0 and bool(res.text.strip())

    def health(self) -> CardSourceHealth:
        active, state = self._is_unit_active()
        if not active:
            return CardSourceHealth(
                ok=False,
                backend=self.name,
                active=False,
                detail=f"{self.unit_name} is {state}",
            )
        listening = self._is_port_listening()
        if not listening:
            return CardSourceHealth(
                ok=False,
                backend=self.name,
                active=True,
                detail=f"{self.unit_name} is active but port {self.bridge_port} is not listening",
            )
        return CardSourceHealth(
            ok=True,
            backend=self.name,
            active=True,
            detail=f"{self.unit_name} active and listening on port {self.bridge_port}",
        )

    def start(self) -> None:
        if self.labgrid_client is not None and self.acr_place:
            holder = self.labgrid_client.place_holder(self.acr_place)
            if holder:
                raise PlaceBusyError(self.acr_place, holder, "required by relay bridge")

        already_active, state = self._is_unit_active()
        if already_active:
            raise CardSourceError(
                f"{self.unit_name} is already active ({state}) on {self.host}; "
                "refusing to hijack or stop a unit this run did not start"
            )

        self._ssh(shlex.join(["systemctl", "reset-failed", self.unit_name]))
        start_cmd = shlex.join(
            ["systemd-run", f"--unit={self.unit_name}", "python3", self.bridge_script]
        )
        res = self._ssh(start_cmd)
        if res.returncode != 0:
            detail = (res.stderr or res.text).strip()[:240]
            raise CardSourceError(f"failed to start {self.unit_name} on {self.host}: {detail}")

        self._started_by_us = True
        deadline = time.monotonic() + self.startup_timeout_s
        last_health = self.health()
        while not last_health.ok:
            if time.monotonic() >= deadline:
                self.stop()
                raise CardSourceError(
                    f"{self.unit_name} did not become healthy within {self.startup_timeout_s}s: {last_health.detail}"
                )
            time.sleep(self.poll_interval_s)
            last_health = self.health()

    def stop(self) -> None:
        if not self._started_by_us:
            return
        try:
            self._ssh(shlex.join(["systemctl", "stop", self.unit_name]))
            self._ssh(shlex.join(["systemctl", "reset-failed", self.unit_name]))
        finally:
            self._started_by_us = False

    def present_card(self, timeout_s: float = 45.0) -> PresentationResult:
        del timeout_s
        status = self.health()
        if not status.ok:
            raise CardSourceError(f"relay card source unhealthy: {status.detail}")
        return PresentationResult(
            presented=True,
            backend=self.name,
            detail=(
                f"{status.detail}; bring the HCE relay phone (boltcard-hce app in relay mode) "
                "face to face with the reader phone"
            ),
        )


class NuculaCardSource(CardSource):
    """Explicit refusal backend for the Nucula board (no listen / card-emulation mode)."""

    name = "nucula"

    def start(self) -> None:
        raise NuculaUnavailableError(NUCULA_UNAVAILABLE_REASON)

    def stop(self) -> None:
        return None

    def health(self) -> CardSourceHealth:
        return CardSourceHealth(
            ok=False,
            backend=self.name,
            active=False,
            detail=NUCULA_UNAVAILABLE_REASON,
        )

    def present_card(self, timeout_s: float = 45.0) -> PresentationResult:
        del timeout_s
        raise NuculaUnavailableError(NUCULA_UNAVAILABLE_REASON)


def create_card_source(
    backend: str,
    *,
    host: str | None = None,
    user: str | None = None,
    ssh_bin: str = "ssh",
    acr_place: str = DEFAULT_ACR_PLACE,
    labgrid_client: LabgridClient | None = None,
    on_prompt: Callable[[str], None] | None = None,
) -> CardSource:
    normalized = backend.strip().lower()
    if normalized == "operator":
        return OperatorCardSource(on_prompt=on_prompt)
    if normalized == "relay":
        return RelayCardSource(
            host=host,
            user=user,
            ssh_bin=ssh_bin,
            acr_place=acr_place,
            labgrid_client=labgrid_client,
        )
    if normalized == "nucula":
        return NuculaCardSource()
    raise ValueError(f"unknown card source backend: {backend!r} (expected operator, relay, or nucula)")
