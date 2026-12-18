import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
from unittest import mock

UNIT = "pcscd-lane-stub"
SERVICE = f"{UNIT}.service"

FAKE_BRIDGE = '''
import os


class _Connection:
    def connect(self):
        pass


class _Reader:
    def createConnection(self):
        return _Connection()


def _select_reader():
    return _Reader()


def _select_ndef_app(conn):
    pass


def _read_cc_get_ndef_file_id(conn):
    if os.environ.get("STUB_READ_SUCCEEDS") == "1":
        return 0xE104
    raise RuntimeError("Failed to transmit with protocol T1. Service not available. (0x8010001D)")
'''


def load_roundtrip(path):
    spec = importlib.util.spec_from_file_location("roundtrip_under_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def stop_command_for(module, euid, sudo_exit):
    chooser = getattr(module, "pcscd_stop_command", None)
    if chooser is None:
        return None
    os.environ["STUB_SUDO_EXIT"] = str(sudo_exit)
    with mock.patch.object(module.os, "geteuid", return_value=euid):
        return chooser(UNIT)


def stop_command_without_sudo_binary(module):
    chooser = getattr(module, "pcscd_stop_command", None)
    if chooser is None:
        return None
    os.environ["STUB_SUDO_EXIT"] = "0"
    with mock.patch.object(module.os, "geteuid", return_value=1001), mock.patch.object(shutil, "which", return_value=None):
        return chooser(UNIT)


def build_probe(module, stop_command):
    builder = getattr(module, "build_pcscd_restart_probe")
    try:
        return builder(UNIT, stop_command)
    except TypeError:
        return builder(UNIT)


def child_environment(stop_exit, read_succeeds):
    environment = dict(os.environ)
    environment["PCSCLITE_CSOCK_NAME"] = os.path.join(os.environ["STUB_VPCSC_STATE_DIR"], "no-pcscd", "pcscd.comm")
    environment["STUB_STOP_EXIT"] = str(stop_exit)
    environment["STUB_READ_SUCCEEDS"] = "1" if read_succeeds else "0"
    return environment


def run_probe_source(module, stop_exit, read_succeeds):
    source = build_probe(module, ["systemctl", "stop", SERVICE])
    proc = subprocess.run(
        [sys.executable, "-c", source],
        env=child_environment(stop_exit, read_succeeds),
        capture_output=True,
        text=True,
        timeout=60,
    )
    return {"rc": proc.returncode, "stdout": proc.stdout, "stderr": proc.stderr}


def run_phase(module, euid, sudo_exit, stop_exit):
    os.environ["STUB_SUDO_EXIT"] = str(sudo_exit)
    os.environ["STUB_STOP_EXIT"] = str(stop_exit)
    os.environ["STUB_READ_SUCCEEDS"] = "0"
    with mock.patch.object(module.os, "geteuid", return_value=euid):
        return module.run_error_model("pcscd_restart", {"VPCSC_UNIT": UNIT}, sys.executable, "unused-socket")


def sudo_calls():
    path = os.path.join(os.environ["STUB_VPCSC_STATE_DIR"], "sudo.log")
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as log:
        return [json.loads(line) for line in log if line.strip()]


def main():
    roundtrip_path = os.path.abspath(sys.argv[1])
    module = load_roundtrip(roundtrip_path)
    with tempfile.TemporaryDirectory(prefix="bcw-vpcsc-restart-") as scratch:
        bridge = os.path.join(scratch, "fake_pcscd_bridge.py")
        with open(bridge, "w", encoding="utf-8") as handle:
            handle.write(FAKE_BRIDGE)
        module.BRIDGE_PY = bridge
        module.vpcsc_up = lambda env: None
        module.vpcsc_down = lambda env: None

        refused_root = run_phase(module, 0, 0, 1)
        stopped_root = run_phase(module, 0, 0, 0)
        stopped_user = run_phase(module, 1001, 0, 0)

        document = {
            "stop_command": {
                "root": stop_command_for(module, 0, 0),
                "user_with_sudo": stop_command_for(module, 1001, 0),
                "user_without_sudo": stop_command_for(module, 1001, 1),
                "no_sudo_binary": stop_command_without_sudo_binary(module),
            },
            "probe": {
                "stop_refused": run_probe_source(module, 1, False),
                "stop_ok_read_fails": run_probe_source(module, 0, False),
                "stop_ok_read_succeeds": run_probe_source(module, 0, True),
            },
            "phase": {
                "root_stop_refused": {"ok": refused_root[0], "detail": refused_root[1]},
                "root_stop_ok": {"ok": stopped_root[0], "detail": stopped_root[1]},
                "user_with_sudo_stop_ok": {"ok": stopped_user[0], "detail": stopped_user[1]},
            },
            "sudo_calls": sudo_calls(),
        }
    print(json.dumps(document))


if __name__ == "__main__":
    main()
