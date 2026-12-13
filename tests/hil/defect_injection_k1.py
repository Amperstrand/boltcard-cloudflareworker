"""Defect injection for K1 tools (`card_keys.py` and `acr_capture.py`).

Usage (from the checkout root; nothing in the checkout is modified):

    python3 tests/hil/defect_injection_k1.py [--keep]

Mutates a scratch copy and expects `test_card_keys.py` / `test_acr_capture.py` to fail
(pytest exit 1) on every mutation after an unmutated control run passes.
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
REPO_ROOT = HIL_DIR.parents[1]
VECTORS_SRC = REPO_ROOT / "tests" / "conformance" / "ntag424-vectors" / "vectors.json"

MUTATIONS = [
    (
        "K1-M01 read-only APDU guard bypassed",
        "acr_capture.py",
        "    if cmd in EXACT_READ_ONLY_APDUS:\n        return cmd",
        "    return cmd\n    if cmd in EXACT_READ_ONLY_APDUS:\n        return cmd",
        ["test_acr_capture.py"],
    ),
    (
        "K1-M02 identifiers file created world-readable (0o644)",
        "acr_capture.py",
        "IDENTIFIERS_FILE_MODE = 0o600",
        "IDENTIFIERS_FILE_MODE = 0o644",
        ["test_acr_capture.py"],
    ),
    (
        "K1-M03 labgrid ACR place never released",
        "acr_capture.py",
        '                _run_labgrid(labgrid_bin, ("-p", place, "release"), env=lg_env)',
        "                pass",
        ["test_acr_capture.py"],
    ),
    (
        "K1-M04 public capture report leaks bearer bytes",
        "acr_capture.py",
        '            "data_hex": None if form.contains_bearer_data else data_hex,',
        '            "data_hex": data_hex,',
        ["test_acr_capture.py"],
    ),
    (
        "K1-M05 derived keys file created world-readable (0o644)",
        "card_keys.py",
        "PROTECTED_FILE_MODE = 0o600",
        "PROTECTED_FILE_MODE = 0o644",
        ["test_card_keys.py"],
    ),
    (
        "K1-M06 synthetic UID guard disabled in build_synthetic_tap",
        "card_keys.py",
        "    if not uid_clean.startswith(SYNTHETIC_UID_PREFIX):",
        "    if False:",
        ["test_card_keys.py"],
    ),
    (
        "K1-M07 CLI derive leaks derived k0 to stdout",
        "card_keys.py",
        '            print(json.dumps(summary, sort_keys=True))',
        '            print(json.dumps({**summary, "leaked_k0": derive_keys(args.uid, issuer_hex, args.version).k0}, sort_keys=True))',
        ["test_card_keys.py"],
    ),
    (
        "K1-M08 SUN MAC mismatch accepted as valid",
        "card_keys.py",
        "    if not hmac.compare_digest(truncated, c_clean):",
        "    if False:",
        ["test_card_keys.py"],
    ),
]

SCRATCH = Path(tempfile.mkdtemp(prefix="hil-k1-defect-injection-"))


def _prepare_scratch(work: Path) -> None:
    if work.exists():
        shutil.rmtree(work)
    (work / "tests").mkdir(parents=True)
    shutil.copytree(HIL_DIR, work / "tests" / "hil", ignore=shutil.ignore_patterns("__pycache__"))
    vec_dst = work / "tests" / "conformance" / "ntag424-vectors"
    vec_dst.mkdir(parents=True)
    shutil.copy2(VECTORS_SRC, vec_dst / "vectors.json")
    (work / ".git").mkdir()


def run(label: str, mutation: tuple[str, str, str, str, list[str]] | None) -> int:
    work = SCRATCH / label.split()[0]
    _prepare_scratch(work)
    tests = ["test_card_keys.py", "test_acr_capture.py"]
    if mutation is not None:
        _, filename, old, new, tests = mutation
        target = work / "tests" / "hil" / filename
        text = target.read_text(encoding="utf-8")
        if text.count(old) != 1:
            print(f"!! {label}: mutation site found {text.count(old)}x in {filename}")
            return 99
        target.write_text(text.replace(old, new), encoding="utf-8")
    env = dict(
        os.environ,
        PYTHONDONTWRITEBYTECODE="1",
        HTTP_PROXY="http://127.0.0.1:1",
        HTTPS_PROXY="http://127.0.0.1:1",
    )
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            *(f"tests/hil/{t}" for t in tests),
            "-q",
            "-x",
            "-p",
            "no:cacheprovider",
            "--tb=line",
        ],
        cwd=str(work),
        env=env,
        capture_output=True,
        text=True,
        timeout=300,
        check=False,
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
