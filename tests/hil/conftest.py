"""Pytest options and fixtures for lockable labgrid-coordinated phone HIL tests.

Hardware tests are marked ``hil`` and skipped unless ``--hil`` is passed. With ``--hil``
every module follows the same order: bench flock, labgrid places, identity probe, then
the phone, the local Worker site and the card source. A busy lock or place skips the
module and names the holder; an identity mismatch fails closed.
"""

from __future__ import annotations

import os
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from .bench import (
    DEFAULT_ACR_PLACE,
    DEFAULT_BENCH_HOST,
    DEFAULT_BENCH_LOCK_PATH,
    DEFAULT_CAMERA_PLACE,
    DEFAULT_PHONE_PLACE,
    BenchLease,
    BenchLockBusyError,
    CoordinatorError,
    IdentityMismatchError,
    LabgridClient,
    PlaceBusyError,
    acquire_phone_bench,
    default_lg_username,
)
from .card_source import CardSource, create_card_source
from .card_source_acr import AcrCardReader, AcrReadError, READER_NAME_PARTS
from .card_source_nucula import (
    DEFAULT_BOARD_PLACE,
    DEFAULT_BENCH_URL,
    DEFAULT_BY_ID_DIR,
    DEFAULT_BOOT_SETTLE_S,
    DEFAULT_PORT_GLOB,
    MESSAGE_MODES,
    BoardError,
    NuculaSettings,
)
from .evidence import EvidenceRun, redact_text
from .phone import LocalAdbTransport, Phone, PhoneTransport, SshAdbTransport
from .site import (
    DEFAULT_DEV_ENV,
    DEFAULT_REMOTE_REPO_ROOT,
    PINNED_WORKER_PORT,
    LocalSiteRunner,
    LocalWorkerSite,
    SshSiteRunner,
)
from .verdicts import parse_tap_coordinates

DEFAULT_EVIDENCE_BASE_DIR = "/tmp/boltcard-hil-runs"
REPO_ROOT = Path(__file__).resolve().parents[2]

PATH_OPTION_NAMES = (
    "--adb-bin",
    "--adb-vendor-keys",
    "--bench-lock",
    "--board-by-id-dir",
    "--card-identifiers-file",
    "--evidence-dir",
    "--labgrid-bin",
    "--node-bin",
    "--python-bin",
    "--ssh-bin",
)

HIL_GROUP_NAME = "boltcard-hil"
HIL_GROUP_TITLE = "Phone-as-reader labgrid HIL bench options"
# Every option of the harness's group, by its first spelling, in the order they are declared. A test
# holds this against the declarations, so that an option added later cannot be left out of a run's
# evidence.
HIL_OPTION_NAMES = (
    "--hil",
    "--bench-host",
    "--ssh-user",
    "--phone-place",
    "--camera-place",
    "--acr-place",
    "--card-source",
    "--card-message",
    "--bench-card-url",
    "--board-place",
    "--board-serial",
    "--board-port-glob",
    "--board-by-id-dir",
    "--board-boot-seconds",
    "--python-bin",
    "--acr-reader-match",
    "--card-identifiers-file",
    "--hold-seconds",
    "--sample-interval",
    "--start-timeout",
    "--tap-timeout",
    "--manual-nfc-tap",
    "--worker-port",
    "--cdp-port",
    "--remote-repo-root",
    "--local-site",
    "--local-adb",
    "--evidence-dir",
    "--bench-lock",
    "--labgrid-bin",
    "--ssh-bin",
    "--adb-bin",
    "--node-bin",
    "--adb-vendor-keys",
)
# options whose value is never written to an evidence file: recorded as given, or as not given
NOT_WRITTEN_OPTIONS = ("--board-serial",)


def resolved_hil_options(config: pytest.Config) -> dict[str, Any]:
    """The harness's options as this run resolved them, for the run's evidence.

    Each value is the default, the environment or the command line, whichever won, and a path is
    the path it is: with them the run can be repeated exactly. An option of ``NOT_WRITTEN_OPTIONS``
    is recorded only as given or as not given.
    """
    resolved: dict[str, Any] = {}
    for name in HIL_OPTION_NAMES:
        value = config.getoption(name)
        resolved[name] = bool(value) if name in NOT_WRITTEN_OPTIONS else value
    return resolved


def pytest_configure(config: pytest.Config) -> None:
    config.addinivalue_line(
        "markers",
        "hil: hardware-in-the-loop bench test (skipped by default unless --hil is passed)",
    )
    _refuse_dragged_rootdir(config)


def _refuse_dragged_rootdir(config: pytest.Config) -> None:
    """Refuse a run whose pytest rootdir was pulled above the checkout.

    pytest treats every bare argument naming an existing path as a test anchor, so
    `--labgrid-bin /usr/bin/labgrid-client` moves the rootdir to `/`. That makes pytest
    walk the whole tree while collecting and import any conftest.py found in the
    directories between that rootdir and this checkout, in a run that holds the bench
    lock and drives hardware. Write path options glued to their name instead.
    """
    if getattr(config.option, "rootdir", None):
        return
    rootdir = Path(config.rootdir).resolve()
    if rootdir == REPO_ROOT or REPO_ROOT in rootdir.parents:
        return
    glued = " ".join(f"{name}=<value>" for name in PATH_OPTION_NAMES)
    raise pytest.UsageError(
        f"pytest rootdir {rootdir} lies above the checkout {REPO_ROOT}: a path option was "
        f"written as a separate argument. Pass path options in the glued form ({glued}) "
        f"or add --rootdir={REPO_ROOT}, and run pytest from the checkout root."
    )


def _env_float(name: str, fallback: str) -> float:
    try:
        return float(os.environ.get(name, fallback))
    except ValueError:
        return float(fallback)


def _env_int(name: str, fallback: int) -> int:
    try:
        return int(os.environ.get(name, str(fallback)))
    except ValueError:
        return fallback


def pytest_addoption(parser: pytest.Parser) -> None:
    group = parser.getgroup(HIL_GROUP_NAME, HIL_GROUP_TITLE)
    _add_hil_options(group)


def _add_hil_options(group: Any) -> None:
    """Declare the harness's options on `group`; any object with ``addoption`` serves, for the test."""
    group.addoption(
        "--hil",
        action="store_true",
        default=False,
        help="Enable hardware-in-the-loop bench tests (skipped by default).",
    )
    group.addoption(
        "--bench-host",
        action="store",
        default=os.environ.get("HIL_BENCH_HOST", DEFAULT_BENCH_HOST),
        help="SSH host alias where the phone and local Worker run.",
    )
    group.addoption(
        "--ssh-user",
        action="store",
        default=os.environ.get("HIL_SSH_USER", "root"),
        help="SSH user for the bench host.",
    )
    group.addoption(
        "--phone-place",
        action="store",
        default=os.environ.get("HIL_PHONE_PLACE", DEFAULT_PHONE_PLACE),
        help="Labgrid place exporting the reader phone (adb).",
    )
    group.addoption(
        "--camera-place",
        action="store",
        default=os.environ.get("HIL_CAMERA_PLACE", DEFAULT_CAMERA_PLACE),
        help="Labgrid place exporting the same phone's camera seat (held together with the phone).",
    )
    group.addoption(
        "--acr-place",
        action="store",
        default=os.environ.get("HIL_ACR_PLACE", DEFAULT_ACR_PLACE),
        help="Labgrid place exporting the ACR1252 smartcard reader on the bench host.",
    )
    group.addoption(
        "--card-source",
        action="store",
        choices=("operator", "relay", "nucula"),
        default=os.environ.get("HIL_CARD_SOURCE", "operator"),
        help="Card presentation backend: operator, relay, or nucula (the board presents the tag).",
    )
    group.addoption(
        "--card-message",
        action="store",
        choices=MESSAGE_MODES,
        default=os.environ.get("HIL_CARD_MESSAGE", "bench"),
        help="What the board presents: 'bench' (a bench address with a dummy signature) or 'card' "
        "(the stored message read from the real card on the ACR1252).",
    )
    group.addoption(
        "--bench-card-url",
        action="store",
        default=os.environ.get("HIL_BENCH_CARD_URL", DEFAULT_BENCH_URL),
        help="The https address the board presents in --card-message=bench mode.",
    )
    group.addoption(
        "--board-place",
        action="store",
        default=os.environ.get("HIL_BOARD_PLACE", DEFAULT_BOARD_PLACE),
        help="Labgrid place of the Nucula board; it is held for the whole card-source session.",
    )
    group.addoption(
        "--board-serial",
        action="store",
        default=os.environ.get("HIL_BOARD_SERIAL", ""),
        help="Expected USB serial of the board (optional; never printed or written to evidence).",
    )
    group.addoption(
        "--board-port-glob",
        action="store",
        default=os.environ.get("HIL_BOARD_PORT_GLOB", DEFAULT_PORT_GLOB),
        help="Pattern of the board's by-id port name on the bench host.",
    )
    group.addoption(
        "--board-by-id-dir",
        action="store",
        default=os.environ.get("HIL_BOARD_BY_ID_DIR", DEFAULT_BY_ID_DIR),
        help="Directory of USB by-id port names on the bench host.",
    )
    group.addoption(
        "--board-boot-seconds",
        action="store",
        type=float,
        default=_env_float("HIL_BOARD_BOOT_SECONDS", DEFAULT_BOOT_SETTLE_S),
        help="Seconds to wait after the console open before the first command (the open resets the board).",
    )
    group.addoption(
        "--python-bin",
        action="store",
        default=os.environ.get("HIL_PYTHON_BIN", "python3"),
        help="Path of python on the bench host for the board console and card reader programs.",
    )
    group.addoption(
        "--acr-reader-match",
        action="store",
        default=os.environ.get("HIL_ACR_READER_MATCH", ",".join(READER_NAME_PARTS)),
        help="Comma-separated name parts that must all occur in the ACR1252 contactless reader name.",
    )
    group.addoption(
        "--card-identifiers-file",
        action="store",
        default=os.environ.get("HIL_CARD_IDENTIFIERS_FILE", ""),
        help="Optional protected file outside the checkout that keeps full card identifiers.",
    )
    group.addoption(
        "--hold-seconds",
        action="store",
        type=float,
        default=_env_float("HIL_HOLD_SECONDS", 60.0),
        help="Duration in seconds to sample the held Web NFC reader state.",
    )
    group.addoption(
        "--sample-interval",
        action="store",
        type=float,
        default=_env_float("HIL_SAMPLE_INTERVAL", 5.0),
        help="Interval in seconds between reader-hold samples.",
    )
    group.addoption(
        "--start-timeout",
        action="store",
        type=float,
        default=_env_float("HIL_START_TIMEOUT", 10.0),
        help="Seconds to wait for the reader to become held before the hold window starts.",
    )
    group.addoption(
        "--tap-timeout",
        action="store",
        type=float,
        default=_env_float("HIL_TAP_TIMEOUT", 45.0),
        help="Timeout in seconds waiting for the page and local Worker to see a tap.",
    )
    group.addoption(
        "--manual-nfc-tap",
        action="store",
        default=os.environ.get("HIL_MANUAL_NFC_TAP", ""),
        help="X,Y coordinates of the page's NFC start button, used only when it cannot be found.",
    )
    group.addoption(
        "--worker-port",
        action="store",
        type=int,
        default=_env_int("HIL_WORKER_PORT", PINNED_WORKER_PORT),
        help=f"Loopback port for the local Worker. The default, {PINNED_WORKER_PORT}, keeps its address still: "
        "the phone's NFC permission is granted per address. 0 lets scripts/dev/worker.mjs pick a free pool "
        "port instead, and a moved address needs the grant again.",
    )
    group.addoption(
        "--cdp-port",
        action="store",
        type=int,
        default=_env_int("HIL_CDP_PORT", 9222),
        help="Host-side TCP port forwarded to Chrome DevTools on the phone.",
    )
    group.addoption(
        "--remote-repo-root",
        action="store",
        default=os.environ.get("HIL_REMOTE_REPO_ROOT", DEFAULT_REMOTE_REPO_ROOT),
        help="Checkout path on the bench host for scripts/dev/worker.mjs when run over SSH.",
    )
    group.addoption(
        "--local-site",
        action="store_true",
        default=False,
        help="Run scripts/dev/worker.mjs on this host instead of over SSH.",
    )
    group.addoption(
        "--local-adb",
        action="store_true",
        default=False,
        help="Run adb on this host instead of over SSH.",
    )
    group.addoption(
        "--evidence-dir",
        action="store",
        default=os.environ.get("HIL_EVIDENCE_DIR", DEFAULT_EVIDENCE_BASE_DIR),
        help="Base directory for evidence; each run gets its own run-<stamp>-<pid> subdirectory.",
    )
    group.addoption(
        "--bench-lock",
        action="store",
        default=os.environ.get("HIL_BENCH_LOCK", str(DEFAULT_BENCH_LOCK_PATH)),
        help="Path to the cross-project bench flock file.",
    )
    group.addoption(
        "--labgrid-bin",
        action="store",
        default=os.environ.get("HIL_LABGRID_BIN", "labgrid-client"),
        help="Path to labgrid-client executable.",
    )
    group.addoption(
        "--ssh-bin",
        action="store",
        default=os.environ.get("HIL_SSH_BIN", "ssh"),
        help="Path to ssh executable.",
    )
    group.addoption(
        "--adb-bin",
        action="store",
        default=os.environ.get("HIL_ADB_BIN", "adb"),
        help="Path to adb executable (on the bench host unless --local-adb).",
    )
    group.addoption(
        "--node-bin",
        action="store",
        default=os.environ.get("HIL_NODE_BIN", "node"),
        help="Path to node executable for scripts/dev/worker.mjs.",
    )
    group.addoption(
        "--adb-vendor-keys",
        action="store",
        default=os.environ.get("HIL_ADB_VENDOR_KEYS", ""),
        help="Optional ADB_VENDOR_KEYS path on the phone host.",
    )


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    """Skip tests carrying the `hil` marker unless --hil is passed (fake tests carry no marker)."""
    if config.getoption("--hil"):
        return
    skip_marker = pytest.mark.skip(reason="HIL hardware test: pass --hil to run")
    for item in items:
        if item.get_closest_marker("hil") is not None:
            item.add_marker(skip_marker)


def _skip(reason: str) -> None:
    pytest.skip(redact_text(reason))


@pytest.fixture(scope="module")
def hil_places(request: pytest.FixtureRequest) -> tuple[str, ...]:
    phone_place = str(request.config.getoption("--phone-place") or "").strip()
    camera_place = str(request.config.getoption("--camera-place") or "").strip()
    ordered: list[str] = []
    for place in (phone_place, camera_place):
        if place and place not in ordered:
            ordered.append(place)
    if not ordered:
        pytest.fail("at least one phone labgrid place must be configured")
    return tuple(ordered)


@pytest.fixture(scope="module")
def hil_labgrid_client(request: pytest.FixtureRequest) -> LabgridClient:
    return LabgridClient(
        binary=str(request.config.getoption("--labgrid-bin")),
        env={"LG_USERNAME": default_lg_username()},
    )


@pytest.fixture(scope="module")
def hil_phone_transport(request: pytest.FixtureRequest) -> PhoneTransport:
    adb_bin = str(request.config.getoption("--adb-bin"))
    vendor_keys = str(request.config.getoption("--adb-vendor-keys") or "")
    if request.config.getoption("--local-adb"):
        return LocalAdbTransport(adb_bin=adb_bin, adb_vendor_keys=vendor_keys)
    return SshAdbTransport(
        host=str(request.config.getoption("--bench-host")),
        user=str(request.config.getoption("--ssh-user")),
        ssh_bin=str(request.config.getoption("--ssh-bin")),
        adb_bin=adb_bin,
        adb_vendor_keys=vendor_keys,
    )


@pytest.fixture(scope="module")
def hil_bench_lease(
    request: pytest.FixtureRequest,
    hil_places: tuple[str, ...],
    hil_labgrid_client: LabgridClient,
    hil_phone_transport: PhoneTransport,
) -> Iterator[BenchLease]:
    """Acquire flock -> labgrid places -> verify phone identity; always release in finally."""
    lock_path = Path(str(request.config.getoption("--bench-lock")))

    def report_serial(expected_serial: str) -> str:
        return Phone(expected_serial, hil_phone_transport).device_reported_serial()

    try:
        with acquire_phone_bench(
            places=hil_places,
            lock_path=lock_path,
            client=hil_labgrid_client,
            report_serial_fn=report_serial,
        ) as lease:
            yield lease
    except BenchLockBusyError as exc:
        _skip(f"bench lock busy: {exc}")
    except PlaceBusyError as exc:
        _skip(f"labgrid place busy: {exc}")
    except CoordinatorError as exc:
        _skip(f"labgrid coordinator unavailable: {exc}")
    except IdentityMismatchError as exc:
        pytest.fail(f"phone identity probe failed closed: {exc}")


@pytest.fixture(scope="module")
def hil_phone(hil_bench_lease: BenchLease, hil_phone_transport: PhoneTransport) -> Phone:
    return Phone(hil_bench_lease.serial, hil_phone_transport)


@pytest.fixture(scope="module")
def hil_site(request: pytest.FixtureRequest, hil_phone: Phone) -> Iterator[LocalWorkerSite]:
    port = int(request.config.getoption("--worker-port")) or None
    node_bin = str(request.config.getoption("--node-bin"))
    if request.config.getoption("--local-site"):
        runner = LocalSiteRunner()
        site_repo: str | Path = Path(__file__).resolve().parents[2]
    else:
        runner = SshSiteRunner(
            host=str(request.config.getoption("--bench-host")),
            user=str(request.config.getoption("--ssh-user")),
            ssh_bin=str(request.config.getoption("--ssh-bin")),
        )
        site_repo = str(request.config.getoption("--remote-repo-root") or "").strip()

    site = LocalWorkerSite(
        repo_root=site_repo,
        port=port,
        dev_env=DEFAULT_DEV_ENV,
        phone=hil_phone,
        runner=runner,
        node_bin=node_bin,
    )
    with site:
        yield site


@pytest.fixture(scope="module")
def hil_card_source(
    request: pytest.FixtureRequest,
    hil_labgrid_client: LabgridClient,
    hil_evidence_run: EvidenceRun,
) -> Iterator[CardSource]:
    """The card source of the run. For the board: place held, board identified, console opened once."""
    backend = str(request.config.getoption("--card-source"))
    message = str(request.config.getoption("--card-message"))
    nucula_settings: NuculaSettings | None = None
    card_reader: AcrCardReader | None = None
    if backend == "nucula":
        must_contain = tuple(
            part.strip() for part in str(request.config.getoption("--acr-reader-match")).split(",") if part.strip()
        )
        card_reader = AcrCardReader(
            host=str(request.config.getoption("--bench-host")),
            user=str(request.config.getoption("--ssh-user")),
            ssh_bin=str(request.config.getoption("--ssh-bin")),
            python_bin=str(request.config.getoption("--python-bin")),
            labgrid_client=hil_labgrid_client,
            acr_place=str(request.config.getoption("--acr-place") or ""),
            must_contain=must_contain or READER_NAME_PARTS,
            identifiers_file=str(request.config.getoption("--card-identifiers-file") or "") or None,
        )
        nucula_settings = NuculaSettings(
            place=str(request.config.getoption("--board-place")),
            port_glob=str(request.config.getoption("--board-port-glob")),
            by_id_dir=str(request.config.getoption("--board-by-id-dir")),
            expected_serial=str(request.config.getoption("--board-serial") or "").strip(),
            boot_settle_s=float(request.config.getoption("--board-boot-seconds")),
            message=message,
            bench_url=str(request.config.getoption("--bench-card-url")),
        )
    source = create_card_source(
        backend,
        host=str(request.config.getoption("--bench-host")),
        user=str(request.config.getoption("--ssh-user")),
        ssh_bin=str(request.config.getoption("--ssh-bin")),
        acr_place=str(request.config.getoption("--acr-place") or ""),
        labgrid_client=hil_labgrid_client,
        python_bin=str(request.config.getoption("--python-bin")),
        nucula_settings=nucula_settings,
        nucula_evidence=hil_evidence_run,
        card_reader=card_reader if message == "card" else None,
    )
    try:
        with source:
            yield source
    except (PlaceBusyError, BoardError) as exc:
        reason = redact_text(str(exc))
        if isinstance(exc, BoardError) and exc.reason != "console_busy":
            pytest.fail(f"board stopped the run: {reason} (evidence: {hil_evidence_run.run_dir})")
        _skip(f"card-source place busy: {reason}")
    except CoordinatorError as exc:
        _skip(f"labgrid coordinator unavailable: {exc}")
    except AcrReadError as exc:
        pytest.fail(f"card reader stopped the run: {redact_text(str(exc))} (evidence: {hil_evidence_run.run_dir})")


@pytest.fixture(scope="module")
def hil_evidence_run(request: pytest.FixtureRequest, hil_bench_lease: BenchLease) -> EvidenceRun:
    base_dir = str(request.config.getoption("--evidence-dir") or "").strip() or DEFAULT_EVIDENCE_BASE_DIR
    return EvidenceRun.create_default(base_dir=base_dir, redact_tokens=(hil_bench_lease.serial,))
