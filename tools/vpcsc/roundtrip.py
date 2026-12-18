#!/usr/bin/env python3
"""tools/vpcsc/roundtrip.py — vertical round-trip acceptance harness (card -> pcscd -> bridge -> worker).

Drives:
  CARD   : virtual_ntag424.py over a lane-private pcscd (tools/vpcsc/up.sh)
  READER : scripts/pcscd-bridge.py (real unmodified-by-default bridge)
  WORKER : local boltcard-cloudflareworker (wrangler dev on 127.0.0.1:8896)

Modes:
  Default (--error-model none):
    Runs full acceptance:
      1. Worker health check (/status)
      2. Bridge tap #1 -> GET /?p&c -> HTTP 200 withdrawRequest with k1 == c
      3. Tampered CMAC -> HTTP 403
      4. Bridge tap #2 -> rotating p/c -> HTTP 200 withdrawRequest with k1 == c
      5. All 9 error models -> each produces a characterized failure (unless --skip-error-models)
    Exits 0 only if all assertions pass.

  Single error-model mode (--error-model <model>):
    Runs the specified error model and exits non-zero with the characterized failure reason.

The lane-private pcscd socket defaults to a file inside this checkout
(.wrangler/vpcsc/pcscd.comm), so that nothing is written under /run and one
removal of the checkout removes the rig's files too.
"""

import argparse
import inspect
import json
import os
import signal
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
UP_SH = os.path.join(REPO_ROOT, "tools", "vpcsc", "up.sh")
DOWN_SH = os.path.join(REPO_ROOT, "tools", "vpcsc", "down.sh")
BRIDGE_PY = os.path.join(REPO_ROOT, "scripts", "pcscd-bridge.py")
DEFAULT_VENV_PY = os.path.join(REPO_ROOT, ".wrangler", "vpcsc-venv", "bin", "python3")
STATE_DIR = os.path.join(REPO_ROOT, ".wrangler", "vpcsc")
# An AF_UNIX socket path is limited to 108 bytes on Linux and 104 on BSD/macOS,
# NUL included. A longer one fails inside systemd-socket-activate, with a less
# useful message.
SOCKET_PATH_LIMIT = 100
DEFAULT_CSOCK = os.path.join(STATE_DIR, "pcscd.comm")


def check_socket_path(csock: str):
    """Return a reason to refuse `csock` as the pcscd socket, or None."""
    if not os.path.isabs(csock):
        return f"--csock must be an absolute path: {csock}"
    length = len(os.fsencode(csock))
    if length > SOCKET_PATH_LIMIT:
        return (
            f"--csock is {length} bytes, over the limit of {SOCKET_PATH_LIMIT} for an AF_UNIX socket path: {csock}"
            " (the checkout is too deep; pass --csock with a short path)"
        )
    return None


def release_quietly(conn) -> None:
    """Release a pyscard connection whose pcscd may be gone, without a traceback.

    pyscard's PCSCCardConnection.__del__ calls release(), which raises when the
    daemon went away under an open connection. An exception raised in __del__ is
    printed as "Exception ignored in: <function PCSCCardConnection.__del__ ...>"
    when the process exits: the phase passes and the log reads like a failure.
    Release here, swallow that one expected error, and drop the handles so that
    __del__ has nothing left to fail on.

    A reader's createConnection() hands back a decorator around the connection,
    and every call goes to the connection it keeps in `component`; the handles
    are that connection's, and so is the __del__.
    """
    connection = getattr(conn, "component", conn)
    try:
        connection.release()
    except Exception:
        pass
    connection.hcard = None
    connection.hcontext = None

ALL_ERROR_MODELS = (
    "card_removed_mid_read",
    "reader_disconnected",
    "malformed_cc",
    "truncated_ndef",
    "unexpected_sw",
    "multiple_readers",
    "stale_handle",
    "timeout",
    "pcscd_restart",
)


def http_get_json(url: str, timeout: float = 10.0):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode())
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw.decode())
        except Exception:
            return e.code, {"raw": raw[:200].decode(errors="replace")}


def wait_for_worker(worker_url: str, timeout: float = 30.0) -> dict:
    deadline = time.monotonic() + timeout
    last_err = None
    while time.monotonic() < deadline:
        try:
            code, body = http_get_json(f"{worker_url}/status", timeout=2.0)
            if code == 200 and body.get("status") == "OK":
                return body
            last_err = f"HTTP {code}: {body}"
        except Exception as e:
            last_err = str(e)
        time.sleep(0.5)
    raise RuntimeError(f"Worker at {worker_url} did not become ready: {last_err}")


def ensure_worker(worker_url: str, port: int, start_if_missing: bool):
    """Return (status_dict, proc_or_None)."""
    try:
        code, body = http_get_json(f"{worker_url}/status", timeout=2.0)
        if code == 200 and body.get("status") == "OK":
            return body, None
    except Exception:
        pass

    if not start_if_missing:
        raise RuntimeError(f"Worker not reachable at {worker_url} (and --no-start-worker set)")

    persist_dir = os.path.join(REPO_ROOT, ".wrangler", "vpcsc-worker")
    os.makedirs(persist_dir, exist_ok=True)
    log_path = os.path.join(REPO_ROOT, ".wrangler", "vpcsc", "worker.log")
    os.makedirs(os.path.dirname(log_path), exist_ok=True)
    log_f = open(log_path, "wb")
    proc = subprocess.Popen(
        [
            "npx", "wrangler", "dev",
            "--ip", "127.0.0.1",
            "--port", str(port),
            # The host the Worker sees in request.url. Without it wrangler infers
            # the host from the first route in wrangler.toml (the production
            # route) and every page hands out links that name production
            # (boltcard issue #157).
            "--host", f"127.0.0.1:{port}",
            "--persist-to", persist_dir,
            "--show-interactive-dev-session", "false",
        ],
        cwd=REPO_ROOT,
        stdout=log_f,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    try:
        status = wait_for_worker(worker_url, timeout=45.0)
        return status, (proc, log_f)
    except Exception:
        stop_worker((proc, log_f))
        raise


def stop_worker(handle):
    if not handle:
        return
    proc, log_f = handle
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass
    try:
        proc.wait(timeout=10)
    except Exception:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            pass
    try:
        log_f.close()
    except Exception:
        pass


def vpcsc_up(env: dict):
    res = subprocess.run(["bash", UP_SH], env=env, capture_output=True, text=True, timeout=30)
    if res.returncode != 0:
        raise RuntimeError(f"up.sh failed (rc={res.returncode}): {res.stderr.strip() or res.stdout.strip()}")


def vpcsc_down(env: dict):
    subprocess.run(["bash", DOWN_SH], env=env, capture_output=True, text=True, timeout=30)


def bridge_read_subprocess(venv_py: str, csock: str, timeout: float = 8.0) -> tuple[int, str, str]:
    """Run scripts/pcscd-bridge.py read_card() in an isolated subprocess."""
    code = f"""
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("pcscd_bridge", {BRIDGE_PY!r})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
try:
    res = mod.read_card()
    print(json.dumps(res))
except Exception as e:
    print(f"{{type(e).__name__}}: {{e}}", file=sys.stderr)
    sys.exit(2)
"""
    env = os.environ.copy()
    env["PCSCLITE_CSOCK_NAME"] = csock
    try:
        proc = subprocess.run(
            [venv_py, "-c", code],
            env=env,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        return proc.returncode, proc.stdout.strip(), proc.stderr.strip()
    except subprocess.TimeoutExpired:
        return 124, "", f"TimeoutExpired: bridge read exceeded {timeout}s"


def pcscd_stop_command(unit: str) -> list[str]:
    command = ["systemctl", "stop", f"{unit}.service"]
    if os.geteuid() != 0 and shutil.which("sudo") is not None:
        if subprocess.run(["sudo", "-n", "true"], capture_output=True).returncode == 0:
            command = ["sudo", "-n", *command]
    return command


def build_pcscd_restart_probe(unit: str, stop_command: list[str]) -> str:
    """Python source of the pcscd_restart model's probe.

    It opens a session, stops the lane-private pcscd under it and reads once
    more. The read must fail, and the connection must be released before the
    process exits: see release_quietly. A stop that is refused ends the probe
    with exit code 4, which is not the characterized failure.
    """
    return f"""
import importlib.util, subprocess, sys
{inspect.getsource(release_quietly)}
spec = importlib.util.spec_from_file_location("pcscd_bridge", {BRIDGE_PY!r})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
r = mod._select_reader()
conn = r.createConnection()
try:
    conn.connect()
    mod._select_ndef_app(conn)
    # Stop lane-private pcscd mid-session
    try:
        subprocess.run({stop_command!r}, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as e:
        print("pcscd was not stopped: " + " ".join(part.strip() for part in (e.stderr, str(e)) if part), file=sys.stderr)
        sys.exit(4)
    try:
        mod._read_cc_get_ndef_file_id(conn)
        print("UNEXPECTED_SUCCESS")
        sys.exit(0)
    except Exception as e:
        print(f"{{type(e).__name__}}: {{e}}", file=sys.stderr)
        sys.exit(2)
finally:
    # pcscd is gone: the connection is released here, where its error is
    # expected, and not by __del__ at exit.
    release_quietly(conn)
"""


def run_error_model(model: str, base_env: dict, venv_py: str, csock: str) -> tuple[bool, str]:
    """Exercise a single error model. Returns (characterized_failure_ok, detail)."""
    env = base_env.copy()
    env["VPCSC_ERROR_MODEL"] = model
    if model == "timeout":
        env["VPCSC_TIMEOUT_SECONDS"] = "12"

    try:
        if model == "multiple_readers":
            # Multiple PC/SC reader slots present; card is only in slot 0.
            # Verify >= 2 readers are enumerated and connecting to the empty
            # secondary slot fails cleanly with NoCardException.
            vpcsc_up(env)
            probe = f"""
import importlib.util, sys
spec = importlib.util.spec_from_file_location("pcscd_bridge", {BRIDGE_PY!r})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
rlist = mod.readers()
names = [str(r) for r in rlist]
if len(names) < 2:
    print(f"expected >=2 readers, got {{names}}", file=sys.stderr)
    sys.exit(3)
try:
    conn = rlist[1].createConnection()
    conn.connect()
    print("UNEXPECTED_SUCCESS")
    sys.exit(0)
except Exception as e:
    print(f"readers={{len(names)}} secondary_err={{type(e).__name__}}: {{e}}", file=sys.stderr)
    sys.exit(2)
"""
            sub_env = os.environ.copy()
            sub_env["PCSCLITE_CSOCK_NAME"] = csock
            proc = subprocess.run([venv_py, "-c", probe], env=sub_env, capture_output=True, text=True, timeout=10)
            ok = proc.returncode == 2 and "UNEXPECTED_SUCCESS" not in proc.stdout
            return ok, f"rc={proc.returncode} err={proc.stderr.strip()}"

        if model == "pcscd_restart":
            vpcsc_up(env)
            unit = env.get("VPCSC_UNIT", "pcscd-lane-bcw")
            probe = build_pcscd_restart_probe(unit, pcscd_stop_command(unit))
            sub_env = os.environ.copy()
            sub_env["PCSCLITE_CSOCK_NAME"] = csock
            proc = subprocess.run([venv_py, "-c", probe], env=sub_env, capture_output=True, text=True, timeout=15)
            ok = proc.returncode == 2 and "UNEXPECTED_SUCCESS" not in proc.stdout
            return ok, f"rc={proc.returncode} err={proc.stderr.strip()}"

        vpcsc_up(env)
        read_timeout = 4.0 if model == "timeout" else 8.0
        rc, out, err = bridge_read_subprocess(venv_py, csock, timeout=read_timeout)
        ok = rc != 0 and bool(err) and '"p"' not in out
        return ok, f"rc={rc} err={err}"
    finally:
        vpcsc_down(env)


def build_parser():
    parser = argparse.ArgumentParser(description="Virtual PC/SC vertical round-trip harness")
    parser.add_argument("--worker-port", type=int, default=8896)
    parser.add_argument("--vpcd-port", type=int, default=35990)
    parser.add_argument("--csock", default=DEFAULT_CSOCK)
    parser.add_argument("--unit", default="pcscd-lane-bcw")
    parser.add_argument("--venv-python", default=DEFAULT_VENV_PY)
    parser.add_argument("--error-model", default="none", choices=("none",) + ALL_ERROR_MODELS)
    parser.add_argument("--skip-error-models", action="store_true")
    parser.add_argument("--no-start-worker", action="store_true")
    parser.add_argument("--transcript", default=os.path.join(STATE_DIR, "transcript.json"))
    return parser


def main(argv=None):
    args = build_parser().parse_args(argv)
    reason = check_socket_path(args.csock)
    if reason is not None:
        print(f"roundtrip.py: {reason}", file=sys.stderr)
        sys.exit(2)

    worker_url = f"http://127.0.0.1:{args.worker_port}"
    base_env = os.environ.copy()
    base_env["PCSCLITE_CSOCK_NAME"] = args.csock
    base_env["VPCSC_UNIT"] = args.unit
    base_env["VPCSC_PORT"] = str(args.vpcd_port)
    base_env["VPCSC_URL_BASE"] = worker_url

    transcript = {
        "worker_url": worker_url,
        "vpcd_port": args.vpcd_port,
        "csock": args.csock,
        "error_model": args.error_model,
        "phases": [],
    }

    def record(name: str, ok: bool, detail: str):
        transcript["phases"].append({"phase": name, "ok": bool(ok), "detail": detail})
        mark = "PASS" if ok else "FAIL"
        print(f"[{mark}] {name}: {detail}")
        return bool(ok)

    # Single error-model mode: run it and exit non-zero with clear reason
    if args.error_model != "none":
        ok, detail = run_error_model(args.error_model, base_env, args.venv_python, args.csock)
        record(f"error-model:{args.error_model}", ok, detail)
        transcript["result"] = "ERROR_MODEL_TRIGGERED" if ok else "UNEXPECTED_SUCCESS"
        os.makedirs(os.path.dirname(os.path.abspath(args.transcript)), exist_ok=True)
        with open(args.transcript, "w") as f:
            json.dump(transcript, f, indent=2)
        print(f"ERROR MODEL {args.error_model}: {detail}", file=sys.stderr)
        sys.exit(2 if ok else 3)

    all_ok = True
    worker_handle = None
    try:
        # Phase 0: Worker up
        status, worker_handle = ensure_worker(worker_url, args.worker_port, not args.no_start_worker)
        all_ok &= record(
            "worker-up",
            status.get("status") == "OK",
            f"{worker_url} kv={status.get('kv_status')} started={worker_handle is not None}",
        )

        # Phase 1: Virtual card up + bridge tap #1
        vpcsc_up(base_env)
        try:
            rc1, out1, err1 = bridge_read_subprocess(args.venv_python, args.csock)
            tap1 = json.loads(out1) if rc1 == 0 and out1 else {}
            all_ok &= record(
                "bridge-tap-1",
                rc1 == 0 and bool(tap1.get("p")) and bool(tap1.get("c")),
                f"rc={rc1} p={str(tap1.get('p', ''))[:12]}.. c={tap1.get('c', '')} err={err1}",
            )

            # Phase 2: Worker LNURL-withdraw step 1 -> 200 withdrawRequest with k1 == c
            if tap1.get("p") and tap1.get("c"):
                code, resp = http_get_json(f"{worker_url}/?p={tap1['p']}&c={tap1['c']}")
                pos_ok = (
                    code == 200
                    and resp.get("tag") == "withdrawRequest"
                    and resp.get("k1") == tap1["c"]
                    and "callback" in resp
                )
                all_ok &= record(
                    "worker-lnurlw-step1",
                    pos_ok,
                    f"HTTP {code} tag={resp.get('tag')} k1==c:{resp.get('k1') == tap1['c']}",
                )

                # Phase 3: Tampered CMAC -> 403
                bad_c = ("0" if tap1["c"][0] != "0" else "1") + tap1["c"][1:]
                code2, resp2 = http_get_json(f"{worker_url}/?p={tap1['p']}&c={bad_c}")
                tamper_ok = code2 == 403 and resp2.get("tag") != "withdrawRequest"
                all_ok &= record(
                    "worker-rejects-tamper",
                    tamper_ok,
                    f"HTTP {code2} resp={str(resp2)[:120]}",
                )

            # Phase 4: Bridge tap #2 -> counter rotation
            rc2, out2, err2 = bridge_read_subprocess(args.venv_python, args.csock)
            tap2 = json.loads(out2) if rc2 == 0 and out2 else {}
            rot_ok = (
                rc2 == 0
                and bool(tap2.get("p"))
                and tap2.get("p") != tap1.get("p")
                and tap2.get("c") != tap1.get("c")
            )
            all_ok &= record(
                "bridge-tap-2-rotation",
                rot_ok,
                f"rc={rc2} p_changed={tap2.get('p') != tap1.get('p')} c_changed={tap2.get('c') != tap1.get('c')}",
            )
            if rot_ok:
                code3, resp3 = http_get_json(f"{worker_url}/?p={tap2['p']}&c={tap2['c']}")
                all_ok &= record(
                    "worker-lnurlw-step1-tap2",
                    code3 == 200 and resp3.get("tag") == "withdrawRequest" and resp3.get("k1") == tap2["c"],
                    f"HTTP {code3} tag={resp3.get('tag')} k1==c:{resp3.get('k1') == tap2['c']}",
                )
        finally:
            vpcsc_down(base_env)

        # Phase 5: All 9 error models
        if not args.skip_error_models:
            for model in ALL_ERROR_MODELS:
                em_ok, detail = run_error_model(model, base_env, args.venv_python, args.csock)
                all_ok &= record(f"error-model:{model}", em_ok, detail)
    finally:
        vpcsc_down(base_env)
        stop_worker(worker_handle)

    transcript["result"] = "PASS" if all_ok else "FAIL"
    os.makedirs(os.path.dirname(os.path.abspath(args.transcript)), exist_ok=True)
    with open(args.transcript, "w") as f:
        json.dump(transcript, f, indent=2)
    print(f"\nROUND-TRIP RESULT: {transcript['result']} (transcript: {args.transcript})")
    sys.exit(0 if all_ok else 1)


if __name__ == "__main__":
    main()
