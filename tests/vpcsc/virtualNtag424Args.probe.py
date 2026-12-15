#!/usr/bin/env python3
"""Probe of tools/vpcsc/virtual_ntag424.py for tests/vpcsc/virtualNtag424.test.ts.

Prints one JSON document about how the script hands the issuer key to the model
bridge. Neither vpcd nor the real bridge runs: virtualsmartcard is replaced in
sys.modules, and `node` by a stub that records the command line it is given.

  by_option      main(["--issuer-key-file", <file>]): how it ended, what the
                 bridge was given
  by_environment the same with VPCSC_ISSUER_KEY_FILE naming the file
  by_default     the same with nothing naming a file, and what became of the
                 file the script wrote for the bench: does it exist, its mode,
                 does it hold the public development key
  refusals       a key on the script's own command line: as the old option's
                 value, as the key file's name, in upper case with a 0X prefix,
                 and as the url base. How each ended, what was logged, whether
                 the bridge was started. And the key file's name handed straight
                 to the transport (raised, message, bridge_started,
                 echoes_the_value)
  legacy_env     VPCSC_ISSUER_KEY still set and nothing else: what was logged,
                 what the bridge was given

Each run reports: exit (the status main() ended with), raised (when main()
raised instead of returning or exiting), error_lines and warning_lines (what
the script's logger wrote), stderr_lines (what the script itself wrote to
standard error: usage, a traceback), bridge_started, bridge_argv (the command
line the stub bridge was given, every key-shaped token replaced by
"<key-shaped>") and bridge_key_shaped_tokens (how many). The report never
carries a key value. The stand-in it offers the script is synthetic: a
repeated pattern, the key of nothing.

  old_option     --issuer-key naming the file: the removed option is not taken
                 for an abbreviation of --issuer-key-file (exit, bridge_started)
  bridge_refusal a bridge that refused to start (a stub that says one line and
                 exits 2): how the script ended, what it logged, what went to
                 standard error

Usage: python3 tests/vpcsc/virtualNtag424Args.probe.py <path to virtual_ntag424.py> <stub node> <stub node that refuses> <scratch dir>
"""

import contextlib
import importlib.util
import io
import json
import logging
import os
import re
import stat
import sys
import types

SCRIPT, STUB_NODE, STUB_REFUSING, SCRATCH = sys.argv[1:5]

STAND_IN = "5ec12e7a5ec12e7a5ec12e7a5ec12e7a"
PUBLIC_DEVELOPMENT_KEY = "00000000000000000000000000000001"
KEY_SHAPED_RUN = re.compile(r"(?<![0-9a-f])(?:0x)?[0-9a-f]{32}(?![0-9a-f])", re.IGNORECASE)
ENVIRONMENT_KEYS = ("VPCSC_ISSUER_KEY", "VPCSC_ISSUER_KEY_FILE")


def bridge_starts():
    """Every command line the stub bridge was given, oldest first."""
    path = os.path.join(SCRATCH, "bridge-argv.log")
    if not os.path.exists(path):
        return []
    with open(path, encoding="utf-8") as handle:
        return [json.loads(line) for line in handle if line.strip()]


def shown(argv):
    """The command line with every key-shaped token replaced, and how many there were."""
    if argv is None:
        return None, 0
    return [KEY_SHAPED_RUN.sub("<key-shaped>", str(token)) for token in argv], sum(
        1 for token in argv if KEY_SHAPED_RUN.search(str(token))
    )


class Capture(logging.Handler):
    def __init__(self):
        super().__init__()
        self.records = []

    def emit(self, record):
        self.records.append(record)


def load_script():
    package = types.ModuleType("virtualsmartcard")
    module = types.ModuleType("virtualsmartcard.VirtualSmartcard")

    class Iso7816OS:
        @staticmethod
        def makeATR(**_kwargs):
            return b"\x3b"

    class VirtualICC:
        def __init__(self, **_kwargs):
            pass

        def run(self):
            raise SystemExit(0)

    module.Iso7816OS = Iso7816OS
    module.VirtualICC = VirtualICC
    package.__path__ = []  # a package as far as the import system looks
    package.VirtualSmartcard = module
    sys.modules["virtualsmartcard"] = package
    sys.modules["virtualsmartcard.VirtualSmartcard"] = module

    spec = importlib.util.spec_from_file_location("virtual_ntag424_under_test", SCRIPT)
    loaded = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(loaded)
    return loaded


def run_main(script, argv, env=None):
    """Runs script.main(argv) and reports how it ended, without ending the probe."""
    saved_env = {name: os.environ.get(name) for name in ENVIRONMENT_KEYS}
    for name in ENVIRONMENT_KEYS:
        os.environ.pop(name, None)
    for name, value in (env or {}).items():
        os.environ[name] = value
    # Where the script has a default key file, it is one inside the scratch directory.
    saved_default = getattr(script, "DEFAULT_KEY_FILE", None)
    if saved_default is not None:
        script.DEFAULT_KEY_FILE = os.path.join(SCRATCH, "default", "issuer-key.txt")

    captured = []  # every record the script's logger and the root logger emit
    capture = Capture()
    root_capture = Capture()
    script.LOG.addHandler(capture)
    logging.getLogger().addHandler(root_capture)
    before = len(bridge_starts())

    report = {"exit": 0, "raised": None}
    printed = io.StringIO()
    try:
        with contextlib.redirect_stderr(printed):
            script.main(argv)
    except SystemExit as exc:
        report["exit"] = exc.code if isinstance(exc.code, int) else 0
    except Exception as exc:  # reported, so that the document still comes out
        report["raised"] = type(exc).__name__
    finally:
        script.LOG.removeHandler(capture)
        logging.getLogger().removeHandler(root_capture)
        for name, value in saved_env.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value
        if saved_default is not None:
            script.DEFAULT_KEY_FILE = saved_default

    records = capture.records + [r for r in root_capture.records if r not in capture.records]
    messages = [record.getMessage() for record in records]
    argv_shown, key_shaped = shown(bridge_starts()[-1] if len(bridge_starts()) > before else None)
    report.update(
        {
            "error_lines": [m for m, record in zip(messages, records) if record.levelno >= logging.ERROR],
            "warning_lines": [m for m, record in zip(messages, records) if record.levelno == logging.WARNING],
            "stderr_lines": KEY_SHAPED_RUN.sub("<key-shaped>", printed.getvalue()).splitlines(),
            "echoes_the_value": any(STAND_IN in line for line in messages),
            "bridge_started": len(bridge_starts()) > before,
            "bridge_argv": argv_shown,
            "bridge_key_shaped_tokens": key_shaped,
        }
    )
    return report


def run_transport(script):
    """Hands the transport a key-shaped key file name directly, below main()."""
    saved = {name: os.environ.get(name) for name in ENVIRONMENT_KEYS}
    try:
        for name in ENVIRONMENT_KEYS:
            os.environ.pop(name, None)
        before = len(bridge_starts())
        capture = Capture()
        script.LOG.addHandler(capture)
        transport = None
        report = {"raised": None, "exit": 0, "message": None}
        try:
            transport = script.VirtualNtag424Transport(
                uid_hex="04B10000000001",
                url_base="http://127.0.0.1:8896",
                issuer_key_file=STAND_IN,
                node_bin=STUB_NODE,
            )
        except SystemExit as exc:
            report["raised"] = "SystemExit"
            report["exit"] = exc.code if isinstance(exc.code, int) else 0
        except Exception as exc:  # reported, so that the document still comes out
            report["raised"] = type(exc).__name__
            report["message"] = KEY_SHAPED_RUN.sub("<key-shaped>", str(exc))
        finally:
            script.LOG.removeHandler(capture)
            if transport is not None:
                transport.close()
        report.update(
            {
                "bridge_started": len(bridge_starts()) > before,
                "echoes_the_value": any(STAND_IN in record.getMessage() for record in capture.records)
                or STAND_IN in str(report["message"]),
            }
        )
        return report
    finally:
        for name, value in saved.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value


def describe_file(path):
    if not path or not os.path.exists(path):
        return {"exists": False}
    with open(path, encoding="utf-8") as handle:
        text = handle.read()
    return {
        "exists": True,
        "mode": oct(stat.S_IMODE(os.stat(path).st_mode)),
        "holds_the_public_development_key": text.strip() == PUBLIC_DEVELOPMENT_KEY,
    }


def main():
    script = load_script()
    env = {"VPCSC_NODE": STUB_NODE}
    for name in ENVIRONMENT_KEYS:
        os.environ.pop(name, None)
    key_file = os.path.join(SCRATCH, "a-key-file.txt")

    document = {"by_option": run_main(script, ["--issuer-key-file", key_file], env)}
    document["by_environment"] = run_main(script, [], dict(env, VPCSC_ISSUER_KEY_FILE=key_file))
    by_default = run_main(script, [], env)
    by_default["file"] = describe_file(os.path.join(SCRATCH, "default", "issuer-key.txt"))
    document["by_default"] = by_default
    document["refusals"] = {
        "old_option": run_main(script, ["--issuer-key", STAND_IN], env),
        "key_file_name": run_main(script, ["--issuer-key-file", STAND_IN], env),
        "upper_case_0x": run_main(script, ["--issuer-key", "0X" + STAND_IN.upper()], env),
        "url_base": run_main(script, ["--url-base", STAND_IN], env),
    }
    document["refusals"]["transport"] = run_transport(script)
    document["old_option"] = run_main(script, ["--issuer-key", key_file], env)
    document["bridge_refusal"] = run_main(script, [], dict(env, VPCSC_NODE=STUB_REFUSING))
    document["legacy_env"] = run_main(script, [], dict(env, VPCSC_ISSUER_KEY=STAND_IN))
    document["stand_in_echoed"] = STAND_IN in json.dumps(document)
    print(json.dumps(document))


if __name__ == "__main__":
    main()
