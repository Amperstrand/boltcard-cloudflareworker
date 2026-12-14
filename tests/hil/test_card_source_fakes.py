"""Fake-based unit tests for card_source backends (operator, relay over fake ssh, the factory)."""

from __future__ import annotations

import json
import stat
import textwrap
from pathlib import Path

import pytest

from .bench import LabgridClient, PlaceBusyError
from .card_source import (
    DEFAULT_RELAY_PORT,
    DEFAULT_RELAY_UNIT,
    CardSourceError,
    OperatorCardSource,
    RelayCardSource,
    create_card_source,
)
from .card_source_nucula import NuculaCardSource


def _write_fake_ssh_for_relay(
    tmp_path: Path,
    *,
    initially_active: bool = False,
    listen_after_start: bool = True,
) -> tuple[Path, Path, Path]:
    state_file = tmp_path / "relay_state.json"
    log_file = tmp_path / "relay_ssh_calls.jsonl"
    state_file.write_text(
        json.dumps(
            {
                "active": initially_active,
                "listening": initially_active and listen_after_start,
                "listen_after_start": listen_after_start,
            }
        ),
        encoding="utf-8",
    )
    script = tmp_path / "fake-ssh-relay"
    script.write_text(
        textwrap.dedent(
            f"""\
            #!/usr/bin/env python3
            import json, sys
            from pathlib import Path

            state_path = Path({str(state_file)!r})
            log_path = Path({str(log_file)!r})
            args = sys.argv[1:]
            remote_cmd = args[-1]
            with log_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({{"args": args, "cmd": remote_cmd}}) + "\\n")

            state = json.loads(state_path.read_text(encoding="utf-8"))

            if remote_cmd.startswith("systemctl is-active "):
                if state["active"]:
                    print("active")
                    sys.exit(0)
                print("inactive")
                sys.exit(3)

            if remote_cmd.startswith("systemctl reset-failed "):
                sys.exit(0)

            if remote_cmd.startswith("systemd-run ") and "boltcard-relay-bridge" in remote_cmd:
                state["active"] = True
                state["listening"] = bool(state["listen_after_start"])
                state_path.write_text(json.dumps(state), encoding="utf-8")
                print("Running as unit: boltcard-relay-bridge.service")
                sys.exit(0)

            if remote_cmd.startswith("systemctl stop "):
                state["active"] = False
                state["listening"] = False
                state_path.write_text(json.dumps(state), encoding="utf-8")
                sys.exit(0)

            if remote_cmd.startswith("ss -ltnH sport = :"):
                if state["listening"]:
                    print("LISTEN 0 5 0.0.0.0:{DEFAULT_RELAY_PORT} 0.0.0.0:*")
                sys.exit(0)

            sys.stderr.write(f"unexpected remote cmd: {{remote_cmd}}\\n")
            sys.exit(2)
            """
        ),
        encoding="utf-8",
    )
    script.chmod(script.stat().st_mode | stat.S_IXUSR)
    return script, state_file, log_file


def _write_fake_lg_with_acr_holder(tmp_path: Path, holder: tuple[str, str] | None) -> Path:
    script = tmp_path / "fake-lg-acr"
    who_line = f"{holder[0]}  {holder[1]}  ref-acr1252-small  2026-12-13 00:00:00" if holder else ""
    acquired_line = f"  acquired: {holder[1]}/{holder[0]}" if holder else "  acquired: None"
    script.write_text(
        textwrap.dedent(
            f"""\
            #!/usr/bin/env python3
            import sys
            if "who" in sys.argv[1:]:
                print("User  Host       Place             Changed")
                if {who_line!r}:
                    print({who_line!r})
                sys.exit(0)
            if "show" in sys.argv[1:]:
                print("Place 'ref-acr1252-small':")
                print({acquired_line!r})
                sys.exit(0)
            sys.exit(1)
            """
        ),
        encoding="utf-8",
    )
    script.chmod(script.stat().st_mode | stat.S_IXUSR)
    return script


def test_operator_card_source_lifecycle() -> None:
    prompts: list[str] = []
    src = create_card_source("operator", on_prompt=prompts.append)
    assert isinstance(src, OperatorCardSource)
    assert src.health().ok is True
    assert src.health().active is False
    with src:
        assert src.health().active is True
        res = src.present_card(timeout_s=30.0)
        assert res.presented is True
        assert res.backend == "operator"
        assert len(prompts) == 1
        assert "30s" in prompts[0]
    assert src.health().active is False


def test_relay_start_health_stop_order_with_fake_ssh(tmp_path: Path) -> None:
    fake_ssh, state_file, log_file = _write_fake_ssh_for_relay(tmp_path)
    fake_lg = _write_fake_lg_with_acr_holder(tmp_path, holder=None)
    src = create_card_source(
        "relay",
        host="bench-small.example",
        user="root",
        ssh_bin=str(fake_ssh),
        labgrid_client=LabgridClient(str(fake_lg)),
    )
    assert isinstance(src, RelayCardSource)
    assert src.health().ok is False

    with src:
        health = src.health()
        assert health.ok is True
        assert health.active is True
        assert DEFAULT_RELAY_UNIT in health.detail
        pres = src.present_card()
        assert pres.presented is True

    state = json.loads(state_file.read_text(encoding="utf-8"))
    assert state["active"] is False
    assert state["listening"] is False

    cmds = [json.loads(line)["cmd"] for line in log_file.read_text(encoding="utf-8").splitlines()]
    is_active_idx = next(i for i, c in enumerate(cmds) if c == f"systemctl is-active {DEFAULT_RELAY_UNIT}")
    start_idx = next(i for i, c in enumerate(cmds) if c.startswith("systemd-run ") and DEFAULT_RELAY_UNIT in c)
    ss_idx = next(i for i, c in enumerate(cmds) if c == f"ss -ltnH sport = :{DEFAULT_RELAY_PORT}")
    stop_idx = next(i for i, c in enumerate(cmds) if c == f"systemctl stop {DEFAULT_RELAY_UNIT}")
    assert is_active_idx < start_idx < ss_idx < stop_idx


def test_relay_ssh_output_that_is_not_utf8_is_decoded_with_replacement(tmp_path: Path) -> None:
    """As the `adb` reads already do: a warning line that is not UTF-8 never stops a read."""
    fake_ssh = tmp_path / "fake-ssh-relay-nonutf8"
    fake_ssh.write_text(
        rf"""#!/usr/bin/env python3
import sys
sys.stderr.buffer.write(b"warning \xff\xfe\n")
if sys.argv[-1].startswith("systemctl is-active "):
    print("active")
else:
    print("LISTEN 0 5 0.0.0.0:{DEFAULT_RELAY_PORT} 0.0.0.0:*")
sys.exit(0)
""",
        encoding="utf-8",
    )
    fake_ssh.chmod(fake_ssh.stat().st_mode | stat.S_IXUSR)
    src = RelayCardSource(host="bench-small.example", user="root", ssh_bin=str(fake_ssh))

    health = src.health()

    assert health.ok is True
    assert health.active is True


def test_relay_refuses_to_hijack_or_stop_preexisting_unit(tmp_path: Path) -> None:
    fake_ssh, state_file, log_file = _write_fake_ssh_for_relay(tmp_path, initially_active=True)
    src = RelayCardSource(host="bench-small.example", ssh_bin=str(fake_ssh))

    with pytest.raises(CardSourceError, match="already active"):
        src.start()

    src.stop()
    state = json.loads(state_file.read_text(encoding="utf-8"))
    assert state["active"] is True
    cmds = [json.loads(line)["cmd"] for line in log_file.read_text(encoding="utf-8").splitlines()]
    assert not any("systemctl stop" in c for c in cmds)
    assert not any("systemd-run" in c for c in cmds)


def test_relay_stops_unit_if_port_never_listens(tmp_path: Path) -> None:
    fake_ssh, state_file, log_file = _write_fake_ssh_for_relay(tmp_path, listen_after_start=False)
    src = RelayCardSource(
        host="bench-small.example",
        ssh_bin=str(fake_ssh),
        startup_timeout_s=0.1,
        poll_interval_s=0.02,
    )

    with pytest.raises(CardSourceError, match="did not become healthy"):
        src.start()

    assert json.loads(state_file.read_text(encoding="utf-8"))["active"] is False
    cmds = [json.loads(line)["cmd"] for line in log_file.read_text(encoding="utf-8").splitlines()]
    assert any("systemctl stop" in c for c in cmds)


def test_relay_checks_acr_place_and_refuses_when_held_by_other_lane(tmp_path: Path) -> None:
    fake_ssh, _, log_file = _write_fake_ssh_for_relay(tmp_path)
    fake_lg = _write_fake_lg_with_acr_holder(tmp_path, holder=("bolty-lane", "ai-legion"))
    src = RelayCardSource(
        host="bench-small.example",
        ssh_bin=str(fake_ssh),
        labgrid_client=LabgridClient(str(fake_lg)),
    )

    with pytest.raises(PlaceBusyError) as exc_info:
        src.start()
    assert exc_info.value.place == "ref-acr1252-small"
    assert exc_info.value.holder == "bolty-lane@ai-legion"
    assert not log_file.exists()


def test_nucula_card_source_is_built_with_a_console_not_refused() -> None:
    """The board backend exists now; its behaviour is covered by test_nucula_fakes.py."""
    src = create_card_source("nucula")
    assert isinstance(src, NuculaCardSource)
    assert src.name == "nucula"
    assert src.health().ok is False


def test_unknown_card_source_raises_value_error() -> None:
    with pytest.raises(ValueError, match="unknown card source"):
        create_card_source("acr1252-emu")
