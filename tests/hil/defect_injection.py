"""Defect injection for the HIL harness: mutate a scratch copy, expect its tests to fail.

Usage (from the checkout root; nothing in the checkout is modified):

    python3 tests/hil/defect_injection.py [--keep]

An unmutated control run must pass first; every mutation below must then be killed by the
suite. A mutation counts as killed only when a test FAILS (pytest exit 1); a mutated copy
that cannot even be imported or collected is reported as invalid, not as a kill.
Exit status 0 means every mutation was killed. The runner only needs pytest and the
standard library: all bench tools are fakes and no network is reachable from the tests.
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HIL_DIR = Path(__file__).resolve().parent

H = "test_harness_fakes.py"
MUTATIONS = [
    ("M01 places never released", "bench.py",
     "                    self.release(place)\n                except CoordinatorError:\n                    pass\n",
     "                    pass\n                except CoordinatorError:\n                    pass\n",
     ["test_bench_fakes.py", H]),
    ("M02 identity mismatch accepted", "bench.py",
     'if not reported or reported.lower() == "unknown" or reported != expected:', "if False:",
     ["test_bench_fakes.py", H]),
    ("M03 post-acquire ownership check removed", "bench.py",
     "if self.username and self.username not in acquired:", "if False:", ["test_bench_fakes.py"]),
    ("M04 logcat window ignored", "phone.py",
     "return filter_logcat_after(out, mark)", "return out", ["test_phone_fakes.py", H]),
    ("M05 serial fallback accepts any attached device", "phone.py",
     'return attached if attached == self.serial else ""', "return attached or self.serial",
     ["test_phone_fakes.py"]),
    ("M06 sloppy start-button pattern", "verdicts.py",
     'START_BUTTON_PATTERN = r"Start NFC"', 'START_BUTTON_PATTERN = r"Start NFC|NFC:|Tap|Hold"', [H]),
    ("M07 permission tap accepts Block", "verdicts.py",
     'PERMISSION_ALLOW_PATTERN = r"^(Allow\\b.*|While using (?:the )?(?:app|site).*)$"',
     'PERMISSION_ALLOW_PATTERN = r"^(Block|Allow).*$"', [H]),
    ("M08 Worker not stopped after failed start", "site.py",
     "        except Exception:\n            self.stop()\n            raise\n        return self.base_url",
     "        except Exception:\n            raise\n        return self.base_url", ["test_site_fakes.py"]),
    ("M09 leak verdict ignores external dispatch", "verdicts.py",
     "    if external:\n        targets = sorted", "    if False and external:\n        targets = sorted", [H]),
    ("M10 hardware tests run without --hil", "conftest.py",
     'if item.get_closest_marker("hil") is not None:', "if False:",
     [f"{H}::test_hardware_tests_skip_by_default_without_hil_flag"]),
    ("M11 network guard removed", "fakes.py",
     "    for name in names:\n        write_executable(guard_dir / name",
     "    for name in []:\n        write_executable(guard_dir / name",
     [f"{H}::test_network_guard_catches_an_unfaked_binary_invocation"]),
    ("M11b logcat window starts at boot, not at the mark", "verdicts.py",
     "        logcat_mark = phone.logcat_mark()\n", "        logcat_mark = 0.0\n", [H]),
    ("M12 serial redaction disabled", "evidence.py",
     '            out = out.replace(clean, "<REDACTED_SERIAL>")', "            pass", [H]),
    ("M13 no tap observed counted as pass", "verdicts.py",
     '        status = "inconclusive"\n        reason = "no tap was observed by the page, the Worker, or Android',
     '        status = "pass"\n        reason = "no tap was observed by the page, the Worker, or Android', [H]),
    ("M14 dragged pytest rootdir accepted", "conftest.py",
     "    if rootdir == REPO_ROOT or REPO_ROOT in rootdir.parents:\n        return\n",
     "    if True:\n        return\n",
     [f"{H}::test_path_option_as_separate_argument_is_refused_before_touching_the_bench"]),
    ("M15 labgrid places acquired before bench lock", "bench.py",
     "    with bench_lock(lock_path, holder_label=holder_label, lg_username=lg_user) as active_lock:\n"
     "        with lg_client.hold_places(clean_places) as acquired:\n",
     "    with lg_client.hold_places(clean_places) as acquired:\n"
     "        with bench_lock(lock_path, holder_label=holder_label, lg_username=lg_user) as active_lock:\n",
     ["test_bench_fakes.py"]),
    ("M16 board console opened with data-terminal-ready asserted", "card_source_nucula.py",
     "    port.dtr = False\n", "    port.dtr = True\n", ["test_nucula_fakes.py"]),
    ("M17 board identity never checked", "card_source_nucula.py",
     '        raise BoardIdentityMismatchError("identity mismatch")', "        return", ["test_nucula_fakes.py"]),
    ("M18 console held by another process not reported", "card_source_nucula.py",
     "    holders = _remote_console_holders(port_path)\n    if holders:\n",
     "    holders = _remote_console_holders(port_path)\n    if False and holders:\n",
     ["test_nucula_fakes.py"]),
    ("M19 board settle skipped", "card_source_nucula.py",
     "            elif time.monotonic() - opened_at < settle_s:\n", "            elif False:\n",
     [f"test_nucula_fakes.py::test_the_remote_program_holds_every_command_until_the_board_settled"]),
    ("M20 card data not redacted in evidence", "evidence.py",
     "    out = _CARD_PARAM_RE.sub(_replace_card_param, text)\n", "    out = text\n",
     ["test_evidence_fakes.py", "test_nucula_fakes.py", H]),
    ("M21 card APDU allow-list disabled", "card_source_acr.py",
     '    raise RefusedApduError("refused an APDU that is not on the read-only allow-list")', "    return",
     ["test_acr_fakes.py"]),
    ("M22 board presents something other than the card's stored message", "card_source_nucula.py",
     '            return f"nfc ndef {message_hex}"', '            return "nfc ndef " + message_hex[:-2]',
     ["test_nucula_fakes.py", H]),
    ("M23 presentation confirmed without the board's answer", "card_source_nucula.py",
     '        answer = next((text for text in lines if text.startswith("presenting ")), None)',
     '        answer = "presenting"', ["test_nucula_fakes.py"]),
    ("M24 board place never held", "card_source_nucula.py",
     "            self._stack.enter_context(self.labgrid_client.hold_places([self.settings.place]))\n", "            pass\n",
     ["test_nucula_fakes.py", H]),
    ("M25 board console never closed", "card_source_nucula.py",
     "                self.console.close()\n", "                pass\n", ["test_nucula_fakes.py", H]),
    ("M26 ACR place held by another lane ignored", "card_source_acr.py",
     '            if holder:\n                raise PlaceBusyError(self.acr_place, holder, "required to read the real card")',
     '            if False:\n                raise PlaceBusyError(self.acr_place, holder, "required to read the real card")',
     ["test_acr_fakes.py"]),
    ("M27 full card identifiers kept inside the checkout", "card_source_acr.py",
     "        if checkout_path(self.identifiers_file):", "        if False:", ["test_acr_fakes.py"]),
]


SCRATCH = Path(tempfile.mkdtemp(prefix="hil-defect-injection-"))


def run(label: str, mutation: tuple | None) -> int:
    work = SCRATCH / label.split()[0]
    if work.exists():
        shutil.rmtree(work)
    (work / "tests").mkdir(parents=True)
    # the one file outside tests/hil a test reads: the pcscd bridge, as the outside encoder of a stored message
    (work / "scripts").mkdir()
    shutil.copy2(HIL_DIR.parents[1] / "scripts" / "pcscd-bridge.py", work / "scripts" / "pcscd-bridge.py")
    shutil.copytree(HIL_DIR, work / "tests" / "hil", ignore=shutil.ignore_patterns("__pycache__"))
    tests = [
        "test_bench_fakes.py", "test_phone_fakes.py", "test_site_fakes.py", "test_card_source_fakes.py",
        "test_acr_fakes.py", "test_nucula_fakes.py", "test_evidence_fakes.py", H,
    ]
    if mutation is not None:
        name, filename, old, new, tests = mutation
        target = work / "tests" / "hil" / filename
        text = target.read_text(encoding="utf-8")
        if text.count(old) != 1:
            print(f"!! {label}: mutation site found {text.count(old)}x in {filename}")
            return 99
        target.write_text(text.replace(old, new), encoding="utf-8")
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1")
    proc = subprocess.run(
        [sys.executable, "-m", "pytest", *(f"tests/hil/{t}" for t in tests), "-q", "-x", "-p", "no:cacheprovider", "--tb=line"],
        cwd=str(work), env=env, capture_output=True, text=True, timeout=900,
    )
    tail = [line for line in proc.stdout.splitlines() if line.strip()][-1:] or ["<no output>"]
    if proc.returncode != 0:
        tail += [line for line in proc.stdout.splitlines() if line.startswith(("FAILED", "ERROR"))][:1]
        tail += [line[:160] for line in proc.stderr.splitlines() if line.startswith("ERROR")][:1]
    print(f"{label}: exit={proc.returncode} {tail[0]}")
    return proc.returncode


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--keep", action="store_true", help="keep the scratch copies for inspection")
    args = parser.parse_args()
    print(f"scratch: {SCRATCH}")
    control = run("CONTROL unmutated copy (must pass)", None)
    if control != 0:
        print("!! control run failed; aborting")
        return 2
    survivors: list[str] = []
    invalid: list[str] = []
    for mutation in MUTATIONS:
        code = run(mutation[0], mutation)
        if code == 0:
            survivors.append(mutation[0])
        elif code != 1:
            invalid.append(f"{mutation[0]} (pytest exit {code})")
    killed = len(MUTATIONS) - len(survivors) - len(invalid)
    print(f"RESULT: {killed}/{len(MUTATIONS)} mutations killed")
    if survivors:
        print("SURVIVED: " + "; ".join(survivors))
    if invalid:
        print("INVALID (not a test failure): " + "; ".join(invalid))
    if not args.keep:
        shutil.rmtree(SCRATCH, ignore_errors=True)
    return 1 if survivors or invalid else 0


if __name__ == "__main__":
    sys.exit(main())
