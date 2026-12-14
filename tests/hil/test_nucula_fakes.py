"""Fake-based tests of the board as a card source: port by identity, one console session, trace, lifecycle.

Nothing here touches a serial port, the bench or the network: a fake ssh runs this module's real
remote program against a fake pyserial board, and a fake labgrid-client holds the places.
"""

from __future__ import annotations

import json
import subprocess
import sys
import textwrap
import time
from pathlib import Path
from typing import Any

import pytest

from . import fakes
from .bench import DEFAULT_ACR_PLACE, LabgridClient
from .card_source import CardSourceError
from .card_source_acr import (
    AcrCardReader,
    CardAddressRefusedError,
    NoCardError,
    ReaderNotFoundError,
    remote_acr_script,
)
from .card_source_nucula import (
    DEFAULT_BENCH_URL,
    TRACE_NAME,
    BoardAmbiguousError,
    BoardConsole,
    BoardConsoleBusyError,
    BoardConsoleError,
    BoardIdentityMismatchError,
    BoardNotFoundError,
    BoardNotAnsweringError,
    NuculaCardSource,
    NuculaSettings,
    find_board_port,
    remote_console_script,
    validate_https_url,
)
from .evidence import EvidenceRun

PORT_GLOB = "usb-Espressif_USB_JTAG_serial_debug_unit_*-if00"
CARD_P = "00112233445566778899aabbccddeeff"
CARD_C = "0011223344556677"


def _bench(
    tmp_path: Path, *, board: dict[str, Any] | None = None, card: dict[str, Any] | None = None
) -> dict[str, Any]:
    by_id = tmp_path / "by-id"
    fixture = fakes.write_fake_bench(tmp_path, by_id_dir=by_id, board=board, card=card)
    ssh = fakes.write_fake_ssh_bench(
        tmp_path / "ssh",
        fixture=fixture,
        log_path=tmp_path / "ssh-calls.jsonl",
        scripts=[remote_console_script(), remote_acr_script()],
    )
    labgrid = fakes.write_fake_labgrid(
        tmp_path / "labgrid",
        state_path=tmp_path / "lg-state.json",
        log_path=tmp_path / "lg-calls.jsonl",
        show_map={
            fakes.FAKE_BOARD_PLACE: fakes.labgrid_show_board(),
            DEFAULT_ACR_PLACE: f"Place '{DEFAULT_ACR_PLACE}':\n  acquired: None\n",
        },
    )
    return {
        "by_id": by_id,
        "ssh": ssh,
        "labgrid": labgrid,
        "state": tmp_path / "fake_bench_state.json",
        "lg_state": tmp_path / "lg-state.json",
        "ssh_calls": tmp_path / "ssh-calls.jsonl",
        "lg_calls": tmp_path / "lg-calls.jsonl",
    }


def _settings(bench: dict[str, Any], **overrides: Any) -> NuculaSettings:
    base: dict[str, Any] = {
        "by_id_dir": str(bench["by_id"]),
        "boot_settle_s": 0.0,
        "boot_timeout_s": 1.0,
        "probe_wait_s": 0.1,
        "answer_wait_s": 1.0,
        "stop_wait_s": 1.0,
    }
    base.update(overrides)
    return NuculaSettings(**base)


def _console(bench: dict[str, Any], **overrides: Any) -> BoardConsole:
    return BoardConsole(
        settings=_settings(bench, **overrides), host="bench.invalid", ssh_bin=str(bench["ssh"]), python_bin="python3"
    )


def _reader(bench: dict[str, Any]) -> AcrCardReader:
    return AcrCardReader(host="bench.invalid", ssh_bin=str(bench["ssh"]), python_bin="python3")


def _source(bench: dict[str, Any], *, evidence: EvidenceRun | None = None, **overrides: Any) -> NuculaCardSource:
    reader = overrides.pop("card_reader", None)
    return NuculaCardSource(
        console=_console(bench, **overrides),
        labgrid_client=LabgridClient(binary=str(bench["labgrid"]), env={"LG_USERNAME": "boltcard-hil"}),
        evidence=evidence,
        card_reader=reader,
        sleep_fn=lambda seconds: None,
    )


def _state(bench: dict[str, Any]) -> dict[str, Any]:
    return json.loads(bench["state"].read_text(encoding="utf-8")) if bench["state"].exists() else {}


def _holders(bench: dict[str, Any]) -> dict[str, Any]:
    path = bench["lg_state"]
    return json.loads(path.read_text(encoding="utf-8"))["holders"] if path.exists() else {}


def _is_status(text: str) -> bool:
    return text.startswith("nfc: ")


def test_port_is_found_by_usb_identity_never_by_device_number() -> None:
    entries = [
        "usb-Espressif_USB_JTAG_serial_debug_unit_B-if00-port0",
        "ttyUSB0",
        "usb-Other_vendor_if00",
        "usb-Espressif_USB_JTAG_serial_debug_unit_A-if00",
    ]
    assert find_board_port(entries, PORT_GLOB) == "usb-Espressif_USB_JTAG_serial_debug_unit_A-if00"

    with pytest.raises(BoardNotFoundError):
        find_board_port(["ttyUSB0", "usb-Espressif_USB_JTAG_serial_debug_unit_A-if00-port0"], PORT_GLOB)
    with pytest.raises(BoardAmbiguousError):
        find_board_port([*entries, "usb-Espressif_USB_JTAG_serial_debug_unit_C-if00"], PORT_GLOB)


def test_identity_mismatch_stops_before_the_port_is_opened_and_prints_neither_serial(tmp_path: Path) -> None:
    bench = _bench(tmp_path)
    console = _console(bench, expected_serial="99:99:99:99:99:99")

    with pytest.raises(BoardIdentityMismatchError, match="USB identity does not match") as exc_info:
        console.preflight()

    assert exc_info.value.reason == "board_identity_mismatch"
    text = str(exc_info.value) + json.dumps(exc_info.value.facts)
    assert fakes.FAKE_BOARD_SERIAL not in text
    assert "99:99:99:99:99:99" not in text
    assert console.is_open is False
    assert _state(bench).get("opens", 0) == 0
    assert len(fakes.read_jsonl(bench["ssh_calls"])) == 1


def test_two_boards_stop_the_run_unless_the_expected_serial_names_one(tmp_path: Path) -> None:
    bench = _bench(tmp_path, board={"extra_serials": ["02:11:22:33:44:77"]})

    with pytest.raises(BoardAmbiguousError, match="2 Nucula boards are attached"):
        _console(bench).preflight()
    assert _state(bench).get("opens", 0) == 0

    console = _console(bench, expected_serial=fakes.FAKE_BOARD_SERIAL.lower())
    assert console.preflight()["ok"] is True
    assert console.serial == fakes.FAKE_BOARD_SERIAL
    assert fakes.FAKE_BOARD_SERIAL not in console.port_masked


def test_console_held_by_another_process_names_the_holder_and_opens_nothing(tmp_path: Path) -> None:
    bench = _bench(tmp_path)
    port = next(bench["by_id"].iterdir())
    holder = subprocess.Popen(
        [
            sys.executable,
            "-c",
            textwrap.dedent(
                f"""\
                import ctypes, time
                ctypes.CDLL(None).prctl(15, b"synthconsoleh", 0, 0, 0)
                handle = open({str(port)!r})
                print("held", flush=True)
                assert handle
                time.sleep(60)
                """
            ),
        ],
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        assert holder.stdout is not None and holder.stdout.readline().strip() == "held"
        with pytest.raises(BoardConsoleBusyError, match="synthconsoleh") as exc_info:
            _console(bench).preflight()
    finally:
        holder.kill()
        holder.wait(timeout=5)

    assert f"synthconsoleh (pid {holder.pid})" in str(exc_info.value)
    assert exc_info.value.facts["holders"] == [f"synthconsoleh (pid {holder.pid})"]
    assert _state(bench).get("opens", 0) == 0


def test_missing_board_stops_the_run_before_any_open_and_releases_the_place(tmp_path: Path) -> None:
    bench = _bench(tmp_path, board={"attached": False})
    source = _source(bench)

    with pytest.raises(BoardNotFoundError, match="no Nucula board is attached"):
        source.start()

    assert _state(bench).get("opens", 0) == 0
    assert _holders(bench) == {}
    assert source.health().ok is False


def test_one_session_opens_once_clears_dtr_and_rts_before_the_open_and_closes_once(tmp_path: Path) -> None:
    bench = _bench(tmp_path)
    console = _console(bench)

    assert console.preflight()["ok"] is True
    assert console.port_masked.endswith("_unit_<serial>-if00")
    console.open()
    with pytest.raises(BoardConsoleError, match="already open"):
        console.open()

    assert "nfc: idle" in console.send("nfc", until=_is_status, timeout_s=2)
    answer = console.send(f"nfc url {DEFAULT_BENCH_URL}", until=lambda t: t.startswith("presenting "), timeout_s=2)
    assert answer[:2] == ["nfc <command echo redacted>", f"presenting URL via NFC (80 bytes, 120s): {DEFAULT_BENCH_URL}"]
    assert "nfc stopped" in console.send("nfc stop", until=lambda t: t.startswith("nfc stopped"), timeout_s=2)
    console.close()

    state = _state(bench)
    assert (state["opens"], state["closes"]) == (1, 1)
    assert state["dtr_at_open"] is False
    assert state["rts_at_open"] is False
    assert state["port_is_by_id"] is True
    assert state["baud_at_open"] == 115200
    assert state["commands"] == ["nfc", "nfc url ...", "nfc stop"]
    calls = fakes.read_jsonl(bench["ssh_calls"])
    assert len(calls) == 1, "one ssh process carries the whole session"
    assert calls[0]["remote_argv"] == ["python3", "-c"]
    assert console.is_open is False


def test_the_remote_program_holds_every_command_until_the_board_settled(tmp_path: Path) -> None:
    bench = _bench(tmp_path)
    console = _console(bench, boot_settle_s=0.6)
    console.preflight()
    console.open()

    started = time.monotonic()
    console.send("nfc", until=_is_status, timeout_s=3)
    assert time.monotonic() - started >= 0.5
    console.close()


def test_board_that_does_not_answer_stops_the_run_closes_the_console_and_releases_the_place(tmp_path: Path) -> None:
    bench = _bench(tmp_path, board={"firmware": "silent"})
    source = _source(bench, boot_timeout_s=0.3, probe_wait_s=0.1)

    with pytest.raises(BoardNotAnsweringError, match="did not answer the 'nfc' status query") as exc_info:
        source.start()

    assert exc_info.value.reason == "board_not_answering"
    state = _state(bench)
    assert (state["opens"], state["closes"]) == (1, 1)
    assert _holders(bench) == {}


def test_firmware_without_the_presentation_verb_is_named_not_guessed(tmp_path: Path) -> None:
    bench = _bench(tmp_path, board={"firmware": "old"})
    source = _source(bench)

    with source:
        assert source.health().detail == "board console open, idle"
        with pytest.raises(CardSourceError, match="no presentation verb .*usage: nfc") as exc_info:
            source.present_card()

    assert "update the board firmware" in str(exc_info.value)
    assert _state(bench)["commands"] == ["nfc", "nfc url ..."]


def test_board_with_its_nfc_front_end_off_stops_the_run(tmp_path: Path) -> None:
    bench = _bench(tmp_path, board={"firmware": "no-frontend"})

    with pytest.raises(BoardNotAnsweringError, match="NFC front end is not available"):
        _source(bench).start()


def test_bench_presentation_keeps_a_trace_without_card_data_or_serials(tmp_path: Path) -> None:
    bench = _bench(tmp_path)
    evidence = EvidenceRun(tmp_path / "run", redact_tokens=("SYNTHPHONE01",))
    source = _source(bench, evidence=evidence)

    with source:
        result = source.present_card()

    trace_path = tmp_path / "run" / "nucula-console.txt"
    assert evidence.trace_path(TRACE_NAME) == trace_path
    trace = trace_path.read_text(encoding="utf-8")
    assert (result.presented, result.backend) == (True, "nucula")
    assert result.detail.startswith("presenting URL via NFC")
    assert "board place ccid-nucula held" in trace
    assert "nfc: idle" in trace
    assert "presenting URL via NFC" in trace
    assert "nfc stopped" in trace
    assert CARD_P not in trace
    assert CARD_C not in trace
    assert fakes.FAKE_BOARD_SERIAL not in trace
    assert fakes.DEFAULT_FAKE_BOARD["mac"] not in trace
    assert "p=<REDACTED_CARD_DATA>&c=<REDACTED_CARD_DATA>" in trace
    assert evidence.redact_tokens == ("SYNTHPHONE01", fakes.FAKE_BOARD_SERIAL)


def test_card_message_presents_what_the_reader_reads_fresh_each_time(tmp_path: Path) -> None:
    bench = _bench(tmp_path)
    evidence = EvidenceRun(tmp_path / "run")
    source = _source(bench, evidence=evidence, message="card", card_reader=_reader(bench))
    message_bytes = len(fakes.DEFAULT_FAKE_CARD["message_hex"]) // 2

    with source:
        first = source.present_card()
        second = source.present_card()

    assert first.detail == f"presenting NDEF via NFC ({message_bytes} bytes, 1 record, 120s)"
    assert second.detail == first.detail
    state = _state(bench)
    assert state["connections"] == 3, "one read at start (identifier), one per presentation"
    assert state["commands"] == ["nfc", "nfc ndef ...", "nfc ndef ...", "nfc stop"]
    trace = (tmp_path / "run" / "nucula-console.txt").read_text(encoding="utf-8")
    assert fakes.DEFAULT_FAKE_CARD["message_hex"] not in trace
    assert "04aa..80" in trace and fakes.FAKE_CARD_UID not in trace


def test_card_whose_address_the_page_refuses_is_never_presented(tmp_path: Path) -> None:
    """A card with a plain-http address: the board gets no presentation command; the run gets the cause and the fix."""
    plain_http = fakes.uri_record_hex(f"plain.example/login?p={CARD_P}&c={CARD_C}", code=0x03)
    bench = _bench(tmp_path, card={"message_hex": plain_http})
    evidence = EvidenceRun(tmp_path / "run")
    source = _source(bench, evidence=evidence, message="card", card_reader=_reader(bench))

    with pytest.raises(CardAddressRefusedError) as exc_info:
        with source:
            source.present_card()
            pytest.fail("the card was presented although the page refuses its address")

    assert "carries a plain-http address" in str(exc_info.value)
    assert "reburn the card with an https template" in str(exc_info.value)
    state = _state(bench)
    assert state["commands"] == ["nfc"], "the status query of the start, and no presentation and no stop command"
    assert state["connections"] == 2, "the identifier at start, the stored message for the presentation that was refused"
    assert not source.health().active
    assert _holders(bench) == {}, "the board's place is released"
    trace = (tmp_path / "run" / "nucula-console.txt").read_text(encoding="utf-8")
    assert "card not presented, its address refused: the card's stored message carries a plain-http address" in trace
    assert "p(len=32, sha256=" in trace and "c(len=16, sha256=" in trace
    for value in (CARD_P, CARD_C, plain_http, fakes.FAKE_CARD_UID, fakes.FAKE_BOARD_SERIAL):
        assert value not in trace


def test_card_message_with_no_card_on_the_reader_stops_before_the_board_is_opened(tmp_path: Path) -> None:
    bench = _bench(tmp_path, card={"present": False})
    source = _source(bench, message="card", card_reader=_reader(bench))

    with pytest.raises(NoCardError, match="no card on the ACR1252"):
        source.start()

    assert _state(bench).get("opens", 0) == 0
    assert _holders(bench) == {}


def test_reader_is_chosen_by_name_never_by_position(tmp_path: Path) -> None:
    bench = _bench(tmp_path, card={"readers": ["ACS ACR1252 1S CL Reader SAM 00", "Identiv uTrust 3700F 00"]})

    with pytest.raises(ReaderNotFoundError, match="no ACR1252 contactless reader"):
        _reader(bench).read()

    assert _state(bench).get("card_apdus", []) == []


def test_source_without_the_coordinator_refuses_before_touching_the_board(tmp_path: Path) -> None:
    bench = _bench(tmp_path)
    source = NuculaCardSource(console=_console(bench), labgrid_client=None, sleep_fn=lambda seconds: None)

    with pytest.raises(CardSourceError, match="needs the coordinator"):
        source.start()

    assert not bench["ssh_calls"].exists()


@pytest.mark.parametrize(
    "url",
    ["http://bench.example/", "https://", "https:///login", "https://bench.example/a b", "https://bench.example/\tx"],
)
def test_bench_url_that_the_board_would_refuse_is_refused_here_first(url: str) -> None:
    with pytest.raises(ValueError):
        validate_https_url(url)
    with pytest.raises(ValueError):
        NuculaSettings(bench_url=url).validate()


def test_ssh_that_cannot_start_or_dies_is_a_console_error_not_a_hang(tmp_path: Path) -> None:
    settings = NuculaSettings(by_id_dir=str(tmp_path), boot_settle_s=0.0)
    with pytest.raises(BoardConsoleError, match="cannot start ssh"):
        BoardConsole(settings=settings, host="bench.invalid", ssh_bin=str(tmp_path / "missing-ssh")).preflight()

    broken = fakes.write_executable(
        tmp_path / "broken-ssh",
        f"#!{sys.executable}\nimport sys\nsys.stderr.write('synthetic: connection refused\\n')\nsys.exit(255)\n",
    )
    with pytest.raises(BoardConsoleError, match=r"ssh exit 255") as exc_info:
        BoardConsole(settings=settings, host="bench.invalid", ssh_bin=str(broken)).preflight()
    assert "synthetic: connection refused" in str(exc_info.value)


def test_remote_console_program_is_this_modules_own_code() -> None:
    script = remote_console_script()
    compile(script, "<remote>", "exec")

    opened = script.index("port.open()")
    assert script.index("import serial") < opened
    assert script.index("port.dtr = False") < opened
    assert script.index("port.rts = False") < opened
    assert script.count("port.open()") == 1
    assert "os.listdir(\"/proc\")" in script
    assert "in_waiting" in script
