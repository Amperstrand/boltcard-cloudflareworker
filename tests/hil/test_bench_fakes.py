"""Fake-based unit tests for bench locking, labgrid coordination, and identity probing."""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import textwrap
import time
from pathlib import Path
from typing import Any

import pytest

from .bench import (
    DEFAULT_CAMERA_PLACE,
    DEFAULT_LG_USERNAME,
    DEFAULT_PHONE_PLACE,
    BenchLockBusyError,
    CoordinatorError,
    IdentityMismatchError,
    LabgridClient,
    PlaceBusyError,
    acquire_phone_bench,
    bench_lock,
    format_lock_holder,
    parse_place_acquired,
    parse_place_proxy_host,
    parse_place_serials,
    parse_who_output,
)


def _write_fake_labgrid(
    tmp_path: Path,
    *,
    initial_holders: dict[str, tuple[str, str]] | None = None,
    show_map: dict[str, str] | None = None,
    race_place: str | None = None,
    race_holder: tuple[str, str] = ("otherlane", "bench-host"),
    post_acquire_holder: tuple[str, str] | None = None,
    silently_not_acquired: bool = False,
    lock_file: Path | None = None,
) -> tuple[Path, Path, Path]:
    state_file = tmp_path / "lg_state.json"
    log_file = tmp_path / "lg_calls.jsonl"
    state_file.write_text(
        json.dumps(
            {
                "holders": initial_holders or {},
                "show": show_map or {},
                "race_place": race_place,
                "race_holder": list(race_holder),
                "race_fired": False,
                "post_acquire_holder": list(post_acquire_holder) if post_acquire_holder else None,
                "silently_not_acquired": silently_not_acquired,
            }
        ),
        encoding="utf-8",
    )
    script = tmp_path / "fake-labgrid-client"
    script.write_text(
        textwrap.dedent(
            f"""\
            #!/usr/bin/env python3
            import fcntl, getpass, json, os, sys
            from pathlib import Path

            state_path = Path({str(state_file)!r})
            log_path = Path({str(log_file)!r})
            lock_path = Path({str(lock_file)!r}) if {lock_file is not None!r} else None
            args = sys.argv[1:]

            state = json.loads(state_path.read_text(encoding="utf-8"))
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

            entry = {{"args": args, "lg_user": os.environ.get("LG_USERNAME", "")}}
            if lock_path is not None and cmd in ("acquire", "release"):
                entry["lock_content"] = lock_path.read_text(encoding="utf-8") if lock_path.exists() else ""
                lock_held = False
                if lock_path.exists():
                    probe_fd = os.open(str(lock_path), os.O_RDONLY)
                    try:
                        try:
                            fcntl.flock(probe_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except BlockingIOError:
                            lock_held = True
                        else:
                            fcntl.flock(probe_fd, fcntl.LOCK_UN)
                    finally:
                        os.close(probe_fd)
                entry["lock_held"] = lock_held
            with log_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(entry) + "\\n")

            holders = state["holders"]

            if cmd == "who":
                print("User  Host       Place             Changed")
                for pl, pair in sorted(holders.items()):
                    print(f"{{pair[0]}}  {{pair[1]}}  {{pl}}  2026-12-13 00:00:00.000000")
                sys.exit(0)
            if cmd == "places":
                for pl in sorted(state["show"].keys()):
                    print(pl)
                sys.exit(0)
            if cmd == "resources":
                print("fake-host/phone/USBDevice")
                sys.exit(0)
            if cmd == "show":
                if place not in state["show"]:
                    sys.stderr.write(f"labgrid-client: Error: place pattern {{place}} matches nothing\\n")
                    sys.exit(1)
                text = state["show"][place]
                if place in holders and not state.get("silently_not_acquired"):
                    owner = holders[place]
                    if state.get("post_acquire_holder"):
                        owner = state["post_acquire_holder"]
                    text = text.replace("acquired: None", f"acquired: {{owner[1]}}/{{owner[0]}}", 1)
                print(text)
                sys.exit(0)
            if cmd == "acquire":
                if place == state.get("race_place") and not state.get("race_fired"):
                    state["race_fired"] = True
                    holders[place] = state["race_holder"]
                    state_path.write_text(json.dumps(state), encoding="utf-8")
                    sys.stderr.write(f"place {{place}} is already acquired\\n")
                    sys.exit(1)
                if place in holders:
                    sys.stderr.write(f"place {{place}} is already acquired by {{holders[place][0]}}\\n")
                    sys.exit(1)
                user = os.environ.get("LG_USERNAME") or getpass.getuser()
                holders[place] = [user, "test-host"]
                state_path.write_text(json.dumps(state), encoding="utf-8")
                sys.exit(0)
            if cmd == "release":
                holders.pop(place, None)
                state_path.write_text(json.dumps(state), encoding="utf-8")
                sys.exit(0)
            sys.stderr.write(f"unknown command: {{cmd}}\\n")
            sys.exit(2)
            """
        ),
        encoding="utf-8",
    )
    script.chmod(script.stat().st_mode | stat.S_IXUSR)
    return script, state_file, log_file


def _read_call_entries(log_file: Path) -> list[dict[str, Any]]:
    if not log_file.exists():
        return []
    return [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines() if line.strip()]


def _read_calls(log_file: Path) -> list[list[str]]:
    return [entry["args"] for entry in _read_call_entries(log_file)]


def _show_usb_place(serial: str) -> str:
    return textwrap.dedent(
        f"""\
        Place 'phone-s20':
          acquired: None
        Matching resource 'USBDevice' (fake-nfc/phone-s20/USBDevice/USBDevice):
          {{'avail': True,
           'cls': 'USBDevice',
           'params': {{'extra': {{'proxy': 'ai-legion'}},
                      'match': 'ID_VENDOR_ID=04e8 ID_MODEL_ID=6860 '
                               'ID_SERIAL_SHORT={serial}'}}}}
        """
    )


def _show_camera_place(serial: str) -> str:
    return textwrap.dedent(
        f"""\
        Place 'f469-specter-film':
          acquired: None
        Matching resource 'AndroidADDDevice' (fake-small-nfc/s20-camera/AndroidADDDevice/AndroidADDDevice):
          {{'avail': True,
           'cls': 'AndroidADDDevice',
           'params': {{'extra': {{'proxy': 'ai-legion-small'}},
                      'serial': '{serial}'}}}}
        """
    )


def test_parse_helpers() -> None:
    who = "User  Host       Place             Changed\nroot  ai-legion  phone-s20  2026-12-13 09:00:00\n"
    assert parse_who_output(who) == {"phone-s20": "root@ai-legion"}
    assert parse_place_serials(_show_usb_place("SYNTH000001")) == ["SYNTH000001"]
    assert parse_place_serials(_show_camera_place("SYNTH000001")) == ["SYNTH000001"]
    assert parse_place_proxy_host(_show_camera_place("SYNTH000001")) == "ai-legion-small"
    assert parse_place_acquired(_show_usb_place("SYNTH000001")) is None
    held = _show_usb_place("SYNTH000001").replace("acquired: None", "acquired: bench-host/boltcard-hil")
    assert parse_place_acquired(held) == "bench-host/boltcard-hil"
    assert format_lock_holder("boltcard-hil", "boltcard-hil").startswith("{")
    assert DEFAULT_PHONE_PLACE == "phone-s20"
    assert DEFAULT_CAMERA_PLACE == "f469-specter-film"
    assert DEFAULT_LG_USERNAME == "boltcard-hil"


def test_acquire_that_does_not_hold_the_place_fails_closed(tmp_path: Path) -> None:
    show_map = {"phone-s20": _show_usb_place("SYNTH000001")}

    fake_lg, _, _ = _write_fake_labgrid(tmp_path, show_map=show_map, silently_not_acquired=True)
    with pytest.raises(CoordinatorError, match="not reported as acquired"):
        with LabgridClient(str(fake_lg), env={"LG_USERNAME": "boltcard-hil"}).hold_places(["phone-s20"]):
            pass

    (tmp_path / "other").mkdir()
    fake_lg, _, calls_log = _write_fake_labgrid(
        tmp_path / "other",
        show_map=show_map,
        post_acquire_holder=("someone-else", "bench-host"),
    )
    with pytest.raises(PlaceBusyError) as exc_info:
        with LabgridClient(str(fake_lg), env={"LG_USERNAME": "boltcard-hil"}).hold_places(["phone-s20"]):
            pass
    assert exc_info.value.holder == "bench-host/someone-else"
    assert ["-p", "phone-s20", "release"] in _read_calls(calls_log)


def test_bench_lock_busy_reports_holder(tmp_path: Path) -> None:
    lock_file = tmp_path / "bench.lock"
    ready_file = tmp_path / "ready"
    holder_script = textwrap.dedent(
        f"""\
        import fcntl, json, os, time
        from pathlib import Path
        fd = os.open({str(lock_file)!r}, os.O_RDWR | os.O_CREAT, 0o666)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        os.ftruncate(fd, 0)
        os.write(fd, (json.dumps({{"user": "specter-lane", "host": "bench-a", "label": "camera-capture", "pid": os.getpid()}}) + "\\n").encode())
        Path({str(ready_file)!r}).write_text("ok")
        time.sleep(30)
        """
    )
    proc = subprocess.Popen([sys.executable, "-c", holder_script])
    try:
        deadline = time.monotonic() + 5.0
        while not ready_file.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        assert ready_file.exists()

        with pytest.raises(BenchLockBusyError) as exc_info:
            with bench_lock(lock_file, holder_label="boltcard-hil"):
                pass
        assert "specter-lane@bench-a" in exc_info.value.holder
        assert "camera-capture" in exc_info.value.holder
    finally:
        proc.terminate()
        proc.wait(timeout=5)

    with bench_lock(lock_file, holder_label="after-release") as acquired:
        assert acquired == lock_file


def test_hold_places_releases_all_in_reverse_even_on_exception(tmp_path: Path) -> None:
    fake_lg, state_file, log_file = _write_fake_labgrid(
        tmp_path,
        show_map={
            "phone-s20": _show_usb_place("SYNTH000001"),
            "f469-specter-film": _show_camera_place("SYNTH000001"),
        },
    )
    client = LabgridClient(str(fake_lg), env={"LG_USERNAME": "boltcard-test"})

    with pytest.raises(RuntimeError, match="boom"):
        with client.hold_places(["phone-s20", "f469-specter-film"]) as held:
            assert held == ["phone-s20", "f469-specter-film"]
            state = json.loads(state_file.read_text(encoding="utf-8"))
            assert set(state["holders"].keys()) == {"phone-s20", "f469-specter-film"}
            raise RuntimeError("boom")

    state = json.loads(state_file.read_text(encoding="utf-8"))
    assert state["holders"] == {}
    calls = _read_calls(log_file)
    release_calls = [c for c in calls if "release" in c]
    assert release_calls == [["-p", "f469-specter-film", "release"], ["-p", "phone-s20", "release"]]


def test_second_place_busy_rolls_back_first_place_and_names_holder(tmp_path: Path) -> None:
    fake_lg, state_file, _ = _write_fake_labgrid(
        tmp_path,
        initial_holders={"f469-specter-film": ("camera-bot", "ai-legion-small")},
        show_map={
            "phone-s20": _show_usb_place("SYNTH000001"),
            "f469-specter-film": _show_camera_place("SYNTH000001"),
        },
    )
    client = LabgridClient(str(fake_lg))

    with pytest.raises(PlaceBusyError) as exc_info:
        with client.hold_places(["phone-s20", "f469-specter-film"]):
            pass

    assert exc_info.value.place == "f469-specter-film"
    assert exc_info.value.holder == "camera-bot@ai-legion-small"
    state = json.loads(state_file.read_text(encoding="utf-8"))
    assert "phone-s20" not in state["holders"]
    assert "f469-specter-film" in state["holders"]


def test_acquire_race_reports_winning_holder(tmp_path: Path) -> None:
    fake_lg, _, _ = _write_fake_labgrid(
        tmp_path,
        show_map={"phone-s20": _show_usb_place("SYNTH000001")},
        race_place="phone-s20",
        race_holder=("racer", "bench-b"),
    )
    client = LabgridClient(str(fake_lg))

    with pytest.raises(PlaceBusyError) as exc_info:
        with client.hold_places(["phone-s20"]):
            pass
    assert exc_info.value.holder == "racer@bench-b"


def test_identity_mismatch_fails_closed_and_releases_places_and_lock(tmp_path: Path) -> None:
    fake_lg, state_file, log_file = _write_fake_labgrid(
        tmp_path,
        show_map={
            "phone-s20": _show_usb_place("SYNTH000001"),
            "f469-specter-film": _show_camera_place("SYNTH000001"),
        },
    )
    lock_file = tmp_path / "bench.lock"
    client = LabgridClient(str(fake_lg))

    with pytest.raises(IdentityMismatchError) as exc_info:
        with acquire_phone_bench(
            places=("phone-s20", "f469-specter-film"),
            lock_path=lock_file,
            client=client,
            report_serial_fn=lambda _expected: "DIFFERENT99",
        ):
            pass

    assert exc_info.value.expected_serial == "SYNTH000001"
    assert exc_info.value.reported_serial == "DIFFERENT99"
    state = json.loads(state_file.read_text(encoding="utf-8"))
    assert state["holders"] == {}
    calls = _read_calls(log_file)
    assert ["-p", "f469-specter-film", "release"] in calls
    assert ["-p", "phone-s20", "release"] in calls
    with bench_lock(lock_file):
        pass


def test_places_disagreeing_on_serial_fails_closed(tmp_path: Path) -> None:
    fake_lg, state_file, _ = _write_fake_labgrid(
        tmp_path,
        show_map={
            "phone-s20": _show_usb_place("SYNTH000001"),
            "f469-specter-film": _show_camera_place("SYNTH000002"),
        },
    )
    lock_file = tmp_path / "bench.lock"
    client = LabgridClient(str(fake_lg))

    with pytest.raises(IdentityMismatchError, match="disagree"):
        with acquire_phone_bench(
            places=("phone-s20", "f469-specter-film"),
            lock_path=lock_file,
            client=client,
            report_serial_fn=lambda s: s,
        ):
            pass

    assert json.loads(state_file.read_text(encoding="utf-8"))["holders"] == {}


def test_acquire_phone_bench_happy_path_and_cleanup(tmp_path: Path) -> None:
    fake_lg, state_file, _ = _write_fake_labgrid(
        tmp_path,
        show_map={
            "phone-s20": _show_usb_place("SYNTH000001"),
            "f469-specter-film": _show_camera_place("SYNTH000001"),
        },
    )
    lock_file = tmp_path / "bench.lock"
    client = LabgridClient(str(fake_lg))

    with acquire_phone_bench(
        places=("phone-s20", "f469-specter-film"),
        lock_path=lock_file,
        client=client,
        report_serial_fn=lambda expected: expected,
    ) as lease:
        assert lease.serial == "SYNTH000001"
        assert lease.places == ("phone-s20", "f469-specter-film")
        assert set(json.loads(state_file.read_text(encoding="utf-8"))["holders"].keys()) == {
            "phone-s20",
            "f469-specter-film",
        }

    assert json.loads(state_file.read_text(encoding="utf-8"))["holders"] == {}


def test_acquire_phone_bench_takes_lock_before_labgrid_places(tmp_path: Path) -> None:
    lock_file = tmp_path / "bench.lock"
    fake_lg, _, log_file = _write_fake_labgrid(
        tmp_path,
        show_map={
            "phone-s20": _show_usb_place("SYNTH000001"),
            "f469-specter-film": _show_camera_place("SYNTH000001"),
        },
        lock_file=lock_file,
    )
    client = LabgridClient(str(fake_lg), env={"LG_USERNAME": "boltcard-hil"})

    with acquire_phone_bench(
        places=("phone-s20", "f469-specter-film"),
        lock_path=lock_file,
        client=client,
        report_serial_fn=lambda expected: expected,
    ):
        pass

    entries = _read_call_entries(log_file)
    acquire_entries = [entry for entry in entries if "acquire" in entry["args"]]
    assert [entry["args"] for entry in acquire_entries] == [
        ["-p", "phone-s20", "acquire"],
        ["-p", "f469-specter-film", "acquire"],
    ]
    for entry in acquire_entries:
        raw_lock = entry["lock_content"]
        assert raw_lock, f"bench lock file was missing or empty during {entry['args']}"
        holder = json.loads(raw_lock)
        assert holder["label"] == "boltcard-phone-hil"
        assert holder["pid"] == os.getpid()
        assert holder["lg_username"] == "boltcard-hil"
        assert entry["lock_held"] is True

    release_entries = [entry for entry in entries if "release" in entry["args"]]
    assert [entry["args"] for entry in release_entries] == [
        ["-p", "f469-specter-film", "release"],
        ["-p", "phone-s20", "release"],
    ]
    for entry in release_entries:
        assert entry["lock_held"] is True


def test_missing_binary_raises_coordinator_error(tmp_path: Path) -> None:
    client = LabgridClient(str(tmp_path / "does-not-exist"))
    with pytest.raises(CoordinatorError):
        client.who()
