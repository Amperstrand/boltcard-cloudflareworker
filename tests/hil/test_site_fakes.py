"""Fake-based unit tests for LocalWorkerSite, adb reverse lifecycle, and Worker log parsing."""

from __future__ import annotations

import json
import re
import socket
import stat
import sys
import textwrap
import threading
from collections.abc import Mapping, Sequence
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

import pytest

from .bench import RESERVED_HOST_PORTS
from .conftest import REPO_ROOT
from .phone import CommandResult, Phone, ScriptedPhoneTransport
from .site import (
    PINNED_WORKER_PORT,
    LocalSiteRunner,
    LocalWorkerSite,
    SiteCommandRunner,
    SiteError,
    SshSiteRunner,
    extract_log_delta,
    find_card_requests,
    find_client_messages,
    parse_worker_requests,
)


def _free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


class _FakeStatusHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path == "/status":
            body = json.dumps({"status": "ok", "kv_status": "working"}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()

    def log_message(self, format: str, *args: object) -> None:
        del format, args


def _write_fake_node_worker(
    tmp_path: Path,
    *,
    fail_start: bool = False,
    log_lines: list[str] | None = None,
    auto_port: int = 8893,
    print_url: bool = True,
    ignore_port: bool = False,
) -> tuple[Path, Path]:
    calls_file = tmp_path / "worker_calls.jsonl"
    log_payload = "\n".join(log_lines or [])
    fake_node = tmp_path / "fake-node"
    fake_node.write_text(
        textwrap.dedent(
            f"""\
            #!/usr/bin/env python3
            import json, os, sys
            from pathlib import Path

            calls_path = Path({str(calls_file)!r})
            args = sys.argv[1:]
            sub = args[1] if len(args) > 1 else ""
            with calls_path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps({{
                    "args": args,
                    "DEV_ENV": os.environ.get("DEV_ENV", ""),
                    "PORT": os.environ.get("PORT", ""),
                    "DEV_PORTS": os.environ.get("DEV_PORTS", ""),
                    "DEV_PERSIST": os.environ.get("DEV_PERSIST", ""),
                }}) + "\\n")

            if sub == "start":
                if {fail_start!r}:
                    sys.stderr.write("dev: start failed\\n")
                    sys.exit(1)
                port = {auto_port!r} if {ignore_port!r} else (os.environ.get("PORT") or {auto_port!r})
                if {print_url!r}:
                    print(f"WORKER_URL=http://127.0.0.1:{{port}}")
                print(json.dumps({{"status": "ok"}}))
                sys.exit(0)
            if sub == "logs":
                print({log_payload!r})
                sys.exit(0)
            if sub == "stop":
                print("dev: stopped")
                sys.exit(0)
            sys.exit(1)
            """
        ),
        encoding="utf-8",
    )
    fake_node.chmod(fake_node.stat().st_mode | stat.S_IXUSR)
    return fake_node, calls_file


def _read_calls(calls_file: Path) -> list[dict[str, object]]:
    return [json.loads(line) for line in calls_file.read_text(encoding="utf-8").splitlines()]


def test_site_start_reverse_logs_and_stop(tmp_path: Path) -> None:
    port = _free_loopback_port()
    server = HTTPServer(("127.0.0.1", port), _FakeStatusHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    sample_logs = [
        "[wrangler:info] GET /status 200 OK (2ms)",
        "[wrangler:info] GET /login 200 OK (6ms)",
        "[wrangler:info] POST /login 200 OK (18ms)",
    ]
    fake_node, calls_file = _write_fake_node_worker(tmp_path, log_lines=sample_logs)
    transport = ScriptedPhoneTransport(lambda _s, _a, _b: CommandResult(0, "", ""))
    phone = Phone("SYNTH000001", transport)

    try:
        site = LocalWorkerSite(
            repo_root=tmp_path,
            port=port,
            dev_env="hil-test",
            phone=phone,
            runner=LocalSiteRunner(),
            node_bin=str(fake_node),
        )
        with site:
            assert site.base_url == f"http://127.0.0.1:{port}"
            assert site.status_payload == {"status": "ok", "kv_status": "working"}
            raw_log = site.read_request_log()
            card_reqs = find_card_requests(raw_log)
            assert len(card_reqs) == 1
            assert card_reqs[0].method == "POST"
            assert card_reqs[0].path == "/login"
            assert card_reqs[0].status == 200
    finally:
        server.shutdown()
        server.server_close()

    worker_calls = [json.loads(line) for line in calls_file.read_text(encoding="utf-8").splitlines()]
    assert [c["args"][1] for c in worker_calls] == ["start", "logs", "stop"]
    assert worker_calls[0]["DEV_PERSIST"] == "ephemeral"
    assert worker_calls[0]["DEV_PORTS"] == str(port)
    assert all("deploy" not in " ".join(c["args"]) for c in worker_calls)
    assert transport.adb_calls == [
        ("SYNTH000001", ("reverse", f"tcp:{port}", f"tcp:{port}")),
        ("SYNTH000001", ("reverse", "--remove", f"tcp:{port}")),
    ]


def test_a_request_log_the_dev_script_does_not_give_is_an_error_not_an_empty_log(tmp_path: Path) -> None:
    """Finding 1. An empty log in place of one that was not read makes every older card request count as new."""
    answers = {"logs": CommandResult(1, "", "dev: cannot read the log file: permission denied\n")}

    class AnsweringRunner(SiteCommandRunner):
        def run(
            self,
            cmd: Sequence[str],
            *,
            cwd: str | None = None,
            env: Mapping[str, str] | None = None,
            timeout: float = 90.0,
        ) -> CommandResult:
            del cwd, env, timeout
            return answers[cmd[2]]

        def check_status(self, port: int, *, timeout: float = 5.0) -> tuple[int, dict[str, Any] | None]:
            del port, timeout
            return (200, {"status": "ok"})

    site = LocalWorkerSite(repo_root=tmp_path, port=8895, runner=AnsweringRunner())
    with pytest.raises(
        SiteError,
        match=r"the Worker's request log could not be read \(exit 1\): dev: cannot read the log file: permission denied",
    ):
        site.read_request_log()

    # a Worker that served nothing yet has an empty log, and that is not an error
    answers["logs"] = CommandResult(0, "", "")
    assert site.read_request_log() == ""


def test_site_stops_worker_when_adb_reverse_fails(tmp_path: Path) -> None:
    port = _free_loopback_port()
    server = HTTPServer(("127.0.0.1", port), _FakeStatusHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    fake_node, calls_file = _write_fake_node_worker(tmp_path)

    def fail_reverse(_s: str, args: tuple[str, ...], _b: bool) -> CommandResult:
        if args and args[0] == "reverse":
            return CommandResult(1, "", "adb reverse closed")
        return CommandResult(0, "", "")

    phone = Phone("SYNTH000001", ScriptedPhoneTransport(fail_reverse))

    try:
        site = LocalWorkerSite(
            repo_root=tmp_path,
            port=port,
            dev_env="hil-failrev",
            phone=phone,
            runner=LocalSiteRunner(),
            node_bin=str(fake_node),
        )
        with pytest.raises(Exception, match="adb reverse closed"):
            site.start()
    finally:
        server.shutdown()
        server.server_close()

    worker_calls = [json.loads(line) for line in calls_file.read_text(encoding="utf-8").splitlines()]
    assert [c["args"][1] for c in worker_calls] == ["start", "stop"]


def test_site_rejects_reserved_ports_and_bad_env(tmp_path: Path) -> None:
    with pytest.raises(ValueError, match="reserved"):
        LocalWorkerSite(repo_root=tmp_path, port=8787)
    with pytest.raises(ValueError, match="reserved"):
        LocalWorkerSite(repo_root=tmp_path, port=8899)
    with pytest.raises(ValueError, match="invalid Worker port"):
        LocalWorkerSite(repo_root=tmp_path, port=70000)
    with pytest.raises(ValueError, match="invalid DEV_ENV"):
        LocalWorkerSite(repo_root=tmp_path, port=8895, dev_env="../escape")


def test_the_pinned_port_is_the_first_of_the_dev_scripts_pool_and_is_not_reserved() -> None:
    dev_lib = (REPO_ROOT / "scripts" / "dev" / "lib.mjs").read_text(encoding="utf-8")
    pool = re.search(r"DEFAULT_PORT_RANGE = Object\.freeze\(\{ start: (\d+), end: (\d+) \}\)", dev_lib)

    assert pool is not None
    assert int(pool.group(1)) == PINNED_WORKER_PORT == 8890
    assert PINNED_WORKER_PORT not in RESERVED_HOST_PORTS


def test_site_auto_port_lets_dev_script_choose_and_reads_it_back(tmp_path: Path) -> None:
    port = _free_loopback_port()
    server = HTTPServer(("127.0.0.1", port), _FakeStatusHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    fake_node, calls_file = _write_fake_node_worker(tmp_path, auto_port=port)
    transport = ScriptedPhoneTransport(lambda _s, _a, _b: CommandResult(0, "", ""))
    site = LocalWorkerSite(
        repo_root=tmp_path,
        dev_env="hil-auto",
        phone=Phone("SYNTH000001", transport),
        runner=LocalSiteRunner(),
        node_bin=str(fake_node),
    )
    try:
        with pytest.raises(SiteError, match="no port yet"):
            _ = site.base_url
        with site:
            assert site.port == port
            assert site.base_url == f"http://127.0.0.1:{port}"
    finally:
        server.shutdown()
        server.server_close()

    worker_calls = _read_calls(calls_file)
    assert worker_calls[0]["PORT"] == ""
    assert worker_calls[0]["DEV_PORTS"] == ""
    assert worker_calls[0]["DEV_PERSIST"] == "ephemeral"
    assert worker_calls[0]["DEV_ENV"] == "hil-auto"
    assert transport.adb_calls[0] == ("SYNTH000001", ("reverse", f"tcp:{port}", f"tcp:{port}"))
    assert ("SYNTH000001", ("reverse", "--remove", f"tcp:{port}")) in transport.adb_calls


def test_site_auto_port_failures_stop_the_worker(tmp_path: Path) -> None:
    cases: list[tuple[dict[str, object], str]] = [
        ({"auto_port": 8787}, "reserved"),
        ({"print_url": False}, "WORKER_URL"),
    ]
    for index, (kwargs, message) in enumerate(cases):
        workdir = tmp_path / f"case-{index}"
        workdir.mkdir()
        fake_node, calls_file = _write_fake_node_worker(workdir, **kwargs)  # type: ignore[arg-type]
        site = LocalWorkerSite(repo_root=workdir, node_bin=str(fake_node))
        with pytest.raises(SiteError, match=message):
            site.start()
        assert [str(c["args"][1]) for c in _read_calls(calls_file)] == ["start", "stop"]
        assert site.port is None


def test_site_explicit_port_mismatch_stops_the_worker(tmp_path: Path) -> None:
    fake_node, calls_file = _write_fake_node_worker(tmp_path, auto_port=8894, ignore_port=True)
    site = LocalWorkerSite(repo_root=tmp_path, port=8893, node_bin=str(fake_node))
    with pytest.raises(SiteError, match="instead of the requested"):
        site.start()
    assert [str(c["args"][1]) for c in _read_calls(calls_file)] == ["start", "stop"]
    assert site.port == 8893


def test_site_start_failure_raises_site_error(tmp_path: Path) -> None:
    fake_node, _ = _write_fake_node_worker(tmp_path, fail_start=True)
    site = LocalWorkerSite(repo_root=tmp_path, port=8895, node_bin=str(fake_node))
    with pytest.raises(SiteError, match="failed to start"):
        site.start()


def test_ssh_site_runner_uses_fake_ssh_and_checks_status(tmp_path: Path) -> None:
    port = _free_loopback_port()
    server = HTTPServer(("127.0.0.1", port), _FakeStatusHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    fake_ssh = tmp_path / "fake-ssh"
    fake_ssh.write_text(
        textwrap.dedent(
            """\
            #!/usr/bin/env python3
            import subprocess, sys
            cmd = sys.argv[-1]
            proc = subprocess.run(["bash", "-c", cmd], capture_output=True, text=True)
            sys.stdout.write(proc.stdout)
            sys.stderr.write(proc.stderr)
            sys.exit(proc.returncode)
            """
        ),
        encoding="utf-8",
    )
    fake_ssh.chmod(fake_ssh.stat().st_mode | stat.S_IXUSR)

    try:
        runner = SshSiteRunner(host="bench-small.example", user="root", ssh_bin=str(fake_ssh))
        status, payload = runner.check_status(port)
        assert status == 200
        assert payload == {"status": "ok", "kv_status": "working"}
    finally:
        server.shutdown()
        server.server_close()


def test_site_command_output_that_is_not_utf8_is_decoded_with_replacement(tmp_path: Path) -> None:
    """As the `adb` reads already do: a byte that is not UTF-8 never stops a command's output from being read."""
    fake_ssh = tmp_path / "fake-ssh-nonutf8"
    fake_ssh.write_text(
        r"""#!/usr/bin/env python3
import sys
sys.stdout.buffer.write(b"out \xff\xfe\n")
sys.stderr.buffer.write(b"err \x80\n")
sys.exit(0)
""",
        encoding="utf-8",
    )
    fake_ssh.chmod(fake_ssh.stat().st_mode | stat.S_IXUSR)
    local_cmd = [
        sys.executable,
        "-c",
        r"import sys; sys.stdout.buffer.write(b'out \xff\xfe\n'); sys.stderr.buffer.write(b'err \x80\n')",
    ]

    over_ssh = SshSiteRunner(host="bench-small.example", user="root", ssh_bin=str(fake_ssh)).run(["echo", "x"])
    local = LocalSiteRunner().run(local_cmd)

    for result in (over_ssh, local):
        assert result.returncode == 0
        assert result.stdout == "out \ufffd\ufffd\n", "decoded with a replacement character, never a crash"
        assert result.stderr == "err \ufffd\n"


def test_worker_request_parsing_and_delta() -> None:
    before = "[wrangler:info] GET /status 200 OK\n[wrangler:info] GET /login 200 OK\n"
    after = (
        before
        + "[wrangler:info] POST /login 200 OK (14ms)\n"
        + "[wrangler:info] GET /?p=AABBCC&c=112233 200 OK (9ms)\n"
    )
    delta = extract_log_delta(before, after)
    reqs = parse_worker_requests(delta)
    assert len(reqs) == 2
    assert all(r.is_card_submission() for r in reqs)
    assert reqs[0].method == "POST" and reqs[0].path == "/login"
    assert reqs[1].method == "GET" and "p=AABBCC" in reqs[1].path


def _client_error_report(message: str, *, stack_newlines: str) -> str:
    """A report of the login page as the Worker logs it (handlers/clientErrorHandler.ts): a coloured WARNING
    line, then one JSON object whose clientStack runs over several lines. Values are invented for this test."""
    return (
        "\x1b[90m2026-12-14T17:18:42.123Z\x1b[0m \x1b[33mWARNING\x1b[0m: {\n"
        '  "level": "warn",\n  "message": "client-error",\n'
        f'  "clientMessage": "{message}",\n'
        '  "clientStack": "reportClientError@https://127.0.0.1:8890/static/js/client-error.js:1:1'
        + stack_newlines
        + 'extractNdefUrl@https://127.0.0.1:8890/static/js/nfc.js:79:9'
        + stack_newlines
        + 'async*",\n'
        '  "clientSource": "nfc.js:extractNdefUrl",\n  "clientUrl": "/login"\n}\n'
    )


def test_client_messages_are_the_pages_reports_of_the_tap_window_in_order() -> None:
    refusal = "NDEF URL extraction failed: url: (prefixes: lnurlw://,lnurlp://,https://)"
    other = 'a "quoted" word, a backslash \\ and a line\nbreak'
    before = "[wrangler:info] GET /status 200 OK (1ms)\n"
    after = (
        before
        + _client_error_report(refusal, stack_newlines="\n")
        + "[wrangler:info] POST /api/client-error 204 No Content (2ms)\n"
        + _client_error_report(json.dumps(other)[1:-1], stack_newlines="\\n")
    )

    assert find_client_messages(extract_log_delta(before, after)) == [refusal, other]
    assert find_card_requests(after) == [], "a report is not a card request"
    assert find_client_messages(extract_log_delta(after, after)) == []
    assert find_client_messages("") == []


@pytest.mark.parametrize("log_text", ['{"clientMessage": "cut off', '{"clientMessage": "bad escape \\q"}', '{"clientMessage": 7}'])
def test_a_report_that_is_not_complete_in_the_log_yields_nothing(log_text: str) -> None:
    assert find_client_messages(log_text) == []
