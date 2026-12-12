#!/usr/bin/env python3
"""Regenerate tests/conformance/fixtures/cross-language.json.

Runs every independent producer on the case list in
tests/conformance/fixtures/cases.json and records, per case, what each one
produced. The vitest suite then asserts that the live Worker agrees with every
recorded producer.

Producers
  python        oracle_cryptography.py  (Python `cryptography`: OpenSSL AES + CMAC)
  sunpy         producer_sunpy.py       (boltcard-rig/sun.py, pycryptodome)
  bolty         bolty-producer/         (the real bolty-rs `bolty-core` crate, Rust)
  go            goref/                  (boltcard/boltcard crypto/crypto.go, verbatim,
                                         + github.com/aead/cmac at the reference's pin)
  worker        tools/workerProducer.test.ts in emit mode (@ntag424/crypto,
                static/js/virtual-card-sim.js, tests/testHelpers.ts, aes-js)

A producer whose toolchain or source checkout is absent on this host is
recorded as null with the reason; it is never silently dropped.

Run (the gate serialises heavy work on the shared host):

    bash <campaign>/bin/gate python3 -B tests/conformance/generators/regenerate.py

Environment (all optional):
    BOLTCARD_RIG_DIR   checkout containing sun.py          (default /root/src/boltcard-rig)
    BOLTY_RS_DIR       bolty-rs checkout                    (default /root/src/bolty-rs)
    GO_REFERENCE_DIR   boltcard/boltcard Go reference       (default /root/src/bolty-rs/spec)
    CARGO_BIN, GO_BIN, RUSTUP_TOOLCHAIN, CARGO_TARGET_DIR
    BCW_SKIP_WORKER=1  do not run vitest (Worker columns come from the existing fixture)

Exit status is 1 when any two producers disagree or a published value is not
reproduced, so a disagreement can never be committed as a green-looking fixture.
"""
import datetime
import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parents[3]
GEN = ROOT / "tests" / "conformance" / "generators"
FIX = ROOT / "tests" / "conformance" / "fixtures"

RIG_DIR = os.environ.get("BOLTCARD_RIG_DIR", "/root/src/boltcard-rig")
BOLTY_DIR = os.environ.get("BOLTY_RS_DIR", "/root/src/bolty-rs")
GO_REF_DIR = os.environ.get("GO_REFERENCE_DIR", "/root/src/bolty-rs/spec")
CARGO_BIN = os.environ.get("CARGO_BIN", "/root/.cargo/bin/cargo")
GO_BIN = os.environ.get("GO_BIN", "/bin/go")
TOOLCHAIN = os.environ.get("RUSTUP_TOOLCHAIN", "1.99.0")
CARGO_TARGET_DIR = os.environ.get("CARGO_TARGET_DIR", "/root/.hermes/cache/scratch/bcw-cargo-target")

spec = importlib.util.spec_from_file_location("oracle", GEN / "oracle_cryptography.py")
oracle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(oracle)

Z16 = "00" * 16
EMPTY_JOBS = {"cmac": [], "subkeys": [], "derive": [], "taps": []}
ALL_TRUE = {"worker": True, "python": True, "sunpy": True, "bolty": True, "go": True}
PYTHON_COMMAND = "python3 -B tests/conformance/generators/oracle_cryptography.py  (one JSON job document on stdin, one JSON result on stdout)"
SUNPY_COMMAND = "python3 -B tests/conformance/generators/producer_sunpy.py  (BOLTCARD_RIG_DIR=<checkout containing sun.py>; job document on stdin)"
BOLTY_COMMAND = "CARGO_NET_OFFLINE=true cargo build --release --offline && bcw-conformance-bolty-producer  (generators/bolty-producer; bolty-core by path from BOLTY_RS_DIR; TAB-separated jobs on stdin)"
GO_COMMAND = "GOPROXY=off go build -o goref.bin . && ./goref.bin  (generators/goref + crypto/crypto.go copied from the reference checkout; job document on stdin)"
WORKER_COMMAND = "BCW_EMIT=1 npx vitest run --maxWorkers=2 tests/conformance/tools/workerProducer.test.ts"


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def tool_version(argv, env=None) -> str:
    try:
        out = subprocess.run(argv, capture_output=True, text=True, timeout=60, env={**os.environ, **env} if env else None)
        return (out.stdout or out.stderr).strip().splitlines()[0]
    except Exception as exc:  # noqa: BLE001 - provenance must never abort generation
        return f"unavailable ({type(exc).__name__})"


def git_head(path: str) -> str:
    try:
        return subprocess.run(["git", "-C", path, "rev-parse", "HEAD"], capture_output=True, text=True, timeout=30).stdout.strip() or "not a git checkout"
    except Exception:  # noqa: BLE001
        return "not a git checkout"


def load_module(name: str, path: Path):
    mod_spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(mod_spec)
    mod_spec.loader.exec_module(mod)
    return mod


def load_cases():
    return json.loads((FIX / "cases.json").read_text()), json.loads((FIX / "published.json").read_text())


def build_tap_jobs(cases):
    """Concrete per-tap inputs. Keys come from the case or from the oracle's derivation."""
    jobs = {}
    for tap in cases["taps"] + cases["no_uid_taps"]:
        uid = tap.get("uid")
        version = tap.get("version", 1)
        d = oracle.derive(uid, cases["issuer_key"], version) if uid else None
        job = {
            "id": tap["id"],
            "uid": uid,
            "counter": tap["counter"],
            "version": version,
            "issuer_key": cases["issuer_key"] if uid else None,
            "k1": tap.get("k1") or (d["k1"] if d else None),
            "k2": tap.get("k2") or (d["k2"] if d else None),
            "window_hex": tap.get("window_hex", ""),
            "window_text": None,
        }
        if tap.get("window") == "worker-url":
            p = oracle.tap(uid, tap["counter"], job["k1"], job["k2"])["p"]
            job["window_text"] = f"example.com/?p={p}&c="
            job["window_hex"] = job["window_text"].encode().hex()
        elif job["window_hex"]:
            job["window_text"] = bytes.fromhex(job["window_hex"]).decode("ascii")
        jobs[tap["id"]] = job
    return jobs


def present(value: str, mode: str) -> str:
    """Change the case of the hex letters only; the bytes stay the same."""
    if mode == "upper":
        return value.upper()
    if mode == "mixed":
        # upper-case two characters, lower-case two: a mix whatever the digit/letter pattern
        return "".join(ch.upper() if index % 4 < 2 else ch for index, ch in enumerate(value))
    if mode == "lower":
        return value
    raise SystemExit(f"unknown presentation mode: {mode}")


def materialize_negatives(cases, tap_jobs, py_taps):
    """Turn each declared negative into a concrete (k1, k2, p, c) input using the oracle only."""
    out = []

    def keys_of(job):
        return oracle.derive(job["uid"], job["issuer_key"], job["version"])

    for neg in cases["negatives"]:
        job = tap_jobs[neg["base"]]
        base = py_taps[neg["base"]]
        uid, counter = job["uid"], job["counter"]
        k1, k2, p, c = job["k1"], job["k2"], base["p"], base["c"]
        kind = neg["id"]
        if kind == "neg-wrong-k2-k3":
            k2 = keys_of(job)["k3"]
        elif kind == "neg-wrong-k2-zero":
            k2 = Z16
        elif kind == "neg-c-bit0":
            c = f"{int(c[:2], 16) ^ 0x80:02x}" + c[2:]
        elif kind == "neg-c-bit63":
            c = c[:-2] + f"{int(c[-2:], 16) ^ 0x01:02x}"
        elif kind == "neg-c-even-bytes":
            c = bytes.fromhex(base["cm"])[0::2].hex()
        elif kind == "neg-p-bit0":
            p = f"{int(p[:2], 16) ^ 0x80:02x}" + p[2:]
        elif kind == "neg-p-bit127":
            p = p[:-2] + f"{int(p[-2:], 16) ^ 0x01:02x}"
        elif kind == "neg-p-other-uid":
            p = oracle.tap("04b20000000099", counter, k1, k2)["p"]
        elif kind == "neg-p-other-counter":
            p = oracle.tap(uid, counter + 1, k1, k2)["p"]
        elif kind == "neg-p-tag-c6":
            block = bytearray(oracle.picc_block(bytes.fromhex(uid), counter))
            block[0] = 0xC6
            p = oracle.aes_ecb_encrypt(bytes.fromhex(k1), bytes(block)).hex()
        elif kind == "neg-p-issuer2-k1":
            p = oracle.tap(uid, counter, oracle.derive(uid, "00" * 15 + "02", job["version"])["k1"], k2)["p"]
        elif kind == "neg-p-short-31":
            p = p[:-1]
        elif kind == "neg-p-long-33":
            p = p + "0"
        elif kind == "neg-p-nonhex":
            p = "zz" + p[2:]
        elif kind == "neg-c-short-15":
            c = c[:-1]
        elif kind == "neg-c-long-17":
            c = c + "0"
        elif kind == "neg-c-valid-with-suffix":
            c = c + "ab"
        elif kind == "neg-c-nonhex":
            c = "zz" + c[2:]
        elif kind == "neg-c-mixed-mac-window":
            sv2 = bytes.fromhex(base["sv2"])
            c = oracle.sun_mac(bytes.fromhex(k2), sv2, f"other.example/?p={p}&c=".encode())["c"]
        elif kind == "neg-p-c-swapped-ctr-endian":
            c = oracle.tap(uid, int.from_bytes(counter.to_bytes(3, "little"), "big"), k1, k2)["c"]
        elif kind == "neg-windowed-c-empty-window":
            p = oracle.tap(uid, counter + 1, k1, k2)["p"]
        elif kind == "neg-windowed-p-upper":
            p = p.upper()
        else:
            raise SystemExit(f"unhandled negative: {kind}")
        out.append({
            "id": neg["id"], "base": neg["base"], "mutation": neg["mutation"],
            "uid": uid, "counter": counter, "k1": k1, "k2": k2, "p": p, "c": c,
            "window_hex": "", "expected": {name: False for name in ALL_TRUE},
        })
    return out


def run_sunpy(jobs):
    if not (Path(RIG_DIR) / "sun.py").is_file():
        return None, {"status": "unavailable", "reason": f"sun.py not found under BOLTCARD_RIG_DIR={RIG_DIR}"}
    env = {**os.environ, "BOLTCARD_RIG_DIR": RIG_DIR}
    proc = subprocess.run([sys.executable, "-B", str(GEN / "producer_sunpy.py")], input=json.dumps(jobs), capture_output=True, text=True, env=env)
    if proc.returncode != 0:
        return None, {"status": "failed", "reason": proc.stderr.strip()[-400:]}
    provenance = {
        "status": "executed",
        "source": "boltcard-rig/sun.py (pycryptodome AES + CMAC)",
        "command": SUNPY_COMMAND,
        "sun_py_sha256": sha256_file(Path(RIG_DIR) / "sun.py"),
        "git_head": git_head(RIG_DIR),
    }
    try:
        import Cryptodome  # noqa: F401 - version for provenance only

        provenance["pycryptodome"] = Cryptodome.__version__
    except Exception:  # noqa: BLE001
        provenance["pycryptodome"] = "unknown"
    return json.loads(proc.stdout), provenance


def run_bolty(jobs):
    if not (Path(BOLTY_DIR) / "crates" / "bolty-core" / "Cargo.toml").is_file():
        return None, {"status": "unavailable", "reason": f"bolty-core not found under BOLTY_RS_DIR={BOLTY_DIR}"}
    if not (Path(CARGO_BIN)).is_file():
        return None, {"status": "unavailable", "reason": f"cargo not found at CARGO_BIN={CARGO_BIN}"}
    with tempfile.TemporaryDirectory(prefix="bcw-bolty-producer-") as tmpdir:
        scratch = Path(tmpdir)
        shutil.copytree(GEN / "bolty-producer", scratch / "crate")
        cargo_toml = scratch / "crate" / "Cargo.toml"
        cargo_toml.write_text(cargo_toml.read_text().replace("@BOLTY_CORE_DIR@", str(Path(BOLTY_DIR) / "crates" / "bolty-core")))
        env = {**os.environ, "RUSTUP_TOOLCHAIN": TOOLCHAIN, "CARGO_TARGET_DIR": CARGO_TARGET_DIR, "CARGO_NET_OFFLINE": "true"}
        build = subprocess.run([CARGO_BIN, "build", "--release", "--offline"], cwd=scratch / "crate", capture_output=True, text=True, env=env)
        if build.returncode != 0:
            return None, {"status": "failed", "reason": build.stderr.strip()[-400:]}
        tree = subprocess.run([CARGO_BIN, "tree", "--offline", "--prefix", "none"], cwd=scratch / "crate", capture_output=True, text=True, env=env)
        cargo_deps = sorted({
            line.removesuffix(" (*)").strip()
            for line in tree.stdout.splitlines()
            if line.strip() and not line.strip().startswith("bcw-conformance-bolty-producer ")
        }) if tree.returncode == 0 else []
        binary = Path(CARGO_TARGET_DIR) / "release" / "bcw-conformance-bolty-producer"

        def run_lines(lines):
            proc = subprocess.run([str(binary)], input="\n".join(lines) + "\n", capture_output=True, text=True)
            if proc.returncode != 0:
                raise SystemExit(f"bolty producer failed: {proc.stderr.strip()[-400:]}")
            return [line.split("\t") for line in proc.stdout.strip().splitlines()]

        # X = raw AES-CMAC through bolty-core derivation::aes128_cmac (the known-answer jobs)
        cmac_jobs = [job for job in jobs["cmac"] if "message" in job]
        cmac_results = {job["id"]: row[0] for job, row in zip(cmac_jobs, run_lines([f"X\t{job['key']}\t{job['message']}" for job in cmac_jobs]))}
        lines = []
        for job in jobs["derive"]:
            lines.append(f"D\t{job['issuer_key']}\t{job['uid']}\t{job['version']}")
        for job in jobs["taps"]:
            if job["uid"] is not None:
                lines.append(f"P\t{job['k1']}\t{job['uid']}\t{job['counter']}")
                lines.append(f"C\t{job['k2']}\t{job['uid']}\t{job['counter']}")
            else:
                lines.append(f"N\t{job['k1']}\t{job['counter']}")
                lines.append(f"M\t{job['k2']}\t{job['counter']}")
        # bolty-rs implements no MAC window: it always evaluates the plain SUN.
        for job in jobs["verify"]:
            lines.append(f"V\t{job['k1']}\t{job['k2']}\t{job['p']}\t{job['c']}")
        rows = run_lines(lines)

        out = {"cmac": cmac_results, "derive": {}, "taps": {}, "verify": {}}
        i = 0
        for job in jobs["derive"]:
            row = rows[i]
            i += 1
            out["derive"][job["id"]] = None if row == ["ERR"] else dict(zip(["card_key", "k0", "k1", "k2", "k3", "k4", "card_id"], row))
        for job in jobs["taps"]:
            p_row, c_row = rows[i], rows[i + 1]
            i += 2
            out["taps"][job["id"]] = {"p": p_row[0], "c": None if job["window_hex"] else c_row[0]}
        for job in jobs["verify"]:
            row = rows[i]
            i += 1
            if row[0] == "reject":
                out["verify"][job["id"]] = {"ok": False, "stage": "decrypt" if row[1] == "-" else "cmac", "uid": None if row[1] == "-" else row[1], "ctr": None}
            else:
                out["verify"][job["id"]] = {"ok": row[3] == "true", "stage": "cmac", "uid": row[1], "ctr": int(row[2], 16)}
        provenance = {
            "status": "executed",
            "source": "bolty-rs crates/bolty-core (picc.rs + derivation.rs + crypto.rs); wrapper builds and encrypts p itself with RustCrypto",
            "command": BOLTY_COMMAND,
            "license": "GPL-3.0-or-later - build-time producer only, linked by path from BOLTY_RS_DIR; no bolty-rs source is committed here",
            "bolty_rs_head": git_head(BOLTY_DIR),
            "source_sha256": {name: sha256_file(Path(BOLTY_DIR) / "crates" / "bolty-core" / "src" / name) for name in ("picc.rs", "derivation.rs", "crypto.rs")},
            "rustc": tool_version([str(Path(CARGO_BIN).with_name("rustc")), "--version"], env={"RUSTUP_TOOLCHAIN": TOOLCHAIN}),
            "toolchain": TOOLCHAIN,
            "cargo_tree": cargo_deps,
        }
        return out, provenance


def run_go(jobs):
    ref_crypto = Path(GO_REF_DIR) / "crypto" / "crypto.go"
    if not ref_crypto.is_file():
        return None, {"status": "unavailable", "reason": f"crypto/crypto.go not found under GO_REFERENCE_DIR={GO_REF_DIR}"}
    if not Path(GO_BIN).is_file():
        return None, {"status": "unavailable", "reason": f"go not found at GO_BIN={GO_BIN}"}
    with tempfile.TemporaryDirectory(prefix="bcw-goref-") as tmpdir:
        scratch = Path(tmpdir)
        module = scratch / "goref"
        (module / "refcrypto").mkdir(parents=True)
        shutil.copy(GEN / "goref" / "go.mod.template", module / "go.mod")
        shutil.copy(GEN / "goref" / "go.sum.template", module / "go.sum")
        shutil.copy(GEN / "goref" / "main.go", module / "main.go")
        shutil.copy(GEN / "goref" / "aes.go", module / "aes.go")
        shutil.copy(ref_crypto, module / "refcrypto" / "crypto.go")
        env = {**os.environ, "GOFLAGS": "-mod=mod", "GOPROXY": "off"}
        build = subprocess.run([GO_BIN, "build", "-o", str(scratch / "goref.bin"), "."], cwd=module, capture_output=True, text=True, env=env)
        if build.returncode != 0:
            return None, {"status": "failed", "reason": (build.stdout + build.stderr).strip()[-400:]}
        mods = subprocess.run([GO_BIN, "list", "-m", "all"], cwd=module, capture_output=True, text=True, env=env)
        go_mods = [line.strip() for line in mods.stdout.splitlines() if line.strip()] if mods.returncode == 0 else []
        proc = subprocess.run([str(scratch / "goref.bin")], input=json.dumps(jobs), capture_output=True, text=True)
        if proc.returncode != 0:
            return None, {"status": "failed", "reason": proc.stderr.strip()[-400:]}
        out = json.loads(proc.stdout)
        for verify in out["verify"].values():
            if not verify["ok"] and verify["stage"] == "decrypt":
                verify["uid"], verify["ctr"] = None, None
        provenance = {
            "status": "executed",
            "source": "boltcard/boltcard crypto/crypto.go (verbatim copy) + github.com/aead/cmac + transcription of lnurlw_request.go check",
            "command": GO_COMMAND,
            "reference_license": "MIT (boltcard/boltcard, crypto/crypto.go and lnurlw/lnurlw_request.go)",
            "reference_git_head": git_head(GO_REF_DIR),
            "crypto_go_sha256": sha256_file(ref_crypto),
            "go": tool_version([GO_BIN, "version"]),
            "go_modules": go_mods,
        }
        return out, provenance


def run_worker():
    if os.environ.get("BCW_SKIP_WORKER") == "1":
        return None, {"status": "skipped", "reason": "BCW_SKIP_WORKER=1"}
    proc = subprocess.run(
        ["npx", "vitest", "run", "--maxWorkers=2", "--silent=false", "--disableConsoleIntercept", "tests/conformance/tools/workerProducer.test.ts"],
        cwd=ROOT, capture_output=True, text=True, env={**os.environ, "BCW_EMIT": "1"},
    )
    match = re.search(r"@@BCW_WORKER@@(.*?)@@END@@", proc.stdout, re.S)
    if proc.returncode != 0 or not match:
        return None, {"status": "failed", "reason": (proc.stdout + proc.stderr).strip()[-600:]}
    return json.loads(match.group(1)), {
        "status": "executed",
        "source": "@ntag424/crypto (via cryptoutils.ts), keygenerator.ts, tests/testHelpers.ts virtualTap, static/js/virtual-card-sim.js (aes-js), helpers/aesjsCmac.ts",
        "command": WORKER_COMMAND,
        "tree_dirty": bool(subprocess.run(["git", "-C", str(ROOT), "status", "--porcelain"], capture_output=True, text=True).stdout.strip()),
        "worker_git_head": git_head(str(ROOT)),
        "ntag424_crypto": json.loads((ROOT / "node_modules" / "@ntag424" / "crypto" / "package.json").read_text())["version"],
        "virtual_card_sim_sha256": sha256_file(ROOT / "static" / "js" / "virtual-card-sim.js"),
        "node": tool_version(["node", "--version"]),
    }


def main() -> int:
    cases, published = load_cases()
    jobs = {"cmac": cases["cmacs"], "subkeys": [cases["cmacs"][0]], "derive": cases["derivations"], "taps": [], "verify": []}
    tap_jobs = build_tap_jobs(cases)
    for job in tap_jobs.values():
        jobs["taps"].append({"id": job["id"], "uid": job["uid"], "counter": job["counter"], "k1": job["k1"], "k2": job["k2"], "window_hex": job["window_hex"]})

    py = oracle.run_jobs(jobs)
    sun, sun_prov = run_sunpy(jobs)
    bolty, bolty_prov = run_bolty(jobs)
    go, go_prov = run_go(jobs)
    worker, worker_prov = run_worker()
    negatives = materialize_negatives(cases, tap_jobs, py["taps"])

    def verify_job(entry):
        return {"id": entry["id"], "k1": entry["k1"], "k2": entry["k2"], "p": entry["p"], "c": entry["c"],
                "window_hex": entry.get("window_hex", "")}

    verdict_inputs = []
    for tap in cases["taps"] + cases["no_uid_taps"]:
        job = tap_jobs[tap["id"]]
        made = dict(py["taps"][tap["id"]])
        if made["c"] is None:
            # UID-less layout: bolty-rs is the only producer of c.
            made["c"] = bolty["taps"][tap["id"]]["c"] if bolty else None
            made.pop("sv2", None)
        verdict_inputs.append({**verify_job({"id": tap["id"], "k1": job["k1"], "k2": job["k2"], "p": made["p"], "c": made["c"], "window_hex": job["window_hex"]}),
                               "uid": job["uid"], "counter": job["counter"], "kind": "no-uid 0x40 layout" if job["uid"] is None else "tap",
                               "mutation": None, "expected": tap.get("expected_verdicts", ALL_TRUE)})
    verdict_inputs += [{**verify_job(neg), "uid": neg["uid"], "counter": neg["counter"], "kind": "negative", "mutation": neg["mutation"],
                        "expected": neg["expected"]} for neg in negatives]
    for pres in cases.get("presentations", []):
        job = tap_jobs[pres["base"]]
        made = py["taps"][pres["base"]]
        presented = verify_job({"id": pres["id"], "k1": job["k1"], "k2": job["k2"], "window_hex": job["window_hex"],
                                "p": present(made["p"], pres.get("p", "lower")), "c": present(made["c"], pres.get("c", "lower"))})
        verdict_inputs.append({**presented, "uid": job["uid"], "counter": job["counter"], "kind": "presentation", "mutation": pres.get("note"),
                               "expected": pres.get("expected_verdicts", ALL_TRUE)})
    verdict_inputs = [v for v in verdict_inputs if v["c"] is not None]

    # bolty-rs and the Go reference implement no MAC window: they evaluate the plain SUN.
    window_jobs = {**EMPTY_JOBS, "verify": verdict_inputs}
    plain_jobs = {**EMPTY_JOBS, "verify": [{**v, "window_hex": ""} for v in verdict_inputs]}
    py_verify = oracle.run_jobs(window_jobs)["verify"]
    def verify_pass(current, runner, job_doc):
        # second pass of an already-successful producer: verdicts only
        if current is None:
            return {}
        again = runner(job_doc)
        return again[0]["verify"] if again[0] else {}

    sun_v = verify_pass(sun, run_sunpy, window_jobs)
    bolty_v = verify_pass(bolty, run_bolty, plain_jobs)
    go_v = verify_pass(go, run_go, plain_jobs)

    disagreements = []

    def same(name, values):
        present = {k: v for k, v in values.items() if v is not None}
        if present and len({json.dumps(v, sort_keys=True) for v in present.values()}) > 1:
            disagreements.append({"case": name, "values": present})

    pub = published["rfc4493"]
    published_cmac = {f"rfc4493-ex{idx + 1}-len{ex['len']}": ex["cmac"] for idx, ex in enumerate(pub["examples"])}
    published_cmac.update({
        "an12196-t2-sv1-session-enc-key": published["an12196"]["table2_sdm_session_keys"]["kses_sdm_file_read_enc"],
        "an12196-t2-sv2-session-mac-key": published["an12196"]["table2_sdm_session_keys"]["kses_sdm_file_read_mac"],
        "an12196-t5-sv2-session-mac-key": published["an12196"]["table5_sun_mac"]["kses_sdm_file_read_mac"],
        "an12196-t6-sv2-session-mac-key": published["an12196"]["table6_windowed_mac"]["kses_sdm_file_read_mac"],
        "an12196-t6-windowed-mac": published["an12196"]["table6_windowed_mac"]["sdm_mac_full"],
    })
    cmac_rows = []
    for job in cases["cmacs"]:
        row = {"id": job["id"], "key": job["key"], "message": job.get("message", ""), "published": published_cmac.get(job["id"])}
        if "message" in job:
            same(f"cmac:{job['id']}", {"python": py["cmac"][job["id"]], "sunpy": sun and sun["cmac"].get(job["id"]), "bolty": bolty and bolty["cmac"].get(job["id"]),
                                       "go": go and go["cmac"].get(job["id"]), "worker": worker and worker["cmac"].get(job["id"]),
                                       "worker_aesjs": worker and worker["aesjs_cmac"].get(job["id"])})
            row["results"] = {"python": py["cmac"][job["id"]], "sunpy": sun and sun["cmac"].get(job["id"]), "bolty": bolty and bolty["cmac"].get(job["id"]),
                              "go": go and go["cmac"].get(job["id"]), "worker": worker and worker["cmac"].get(job["id"]),
                              "worker_aesjs": worker and worker["aesjs_cmac"].get(job["id"])}
            if row["published"] and py["cmac"][job["id"]] != row["published"]:
                disagreements.append({"case": f"published cmac:{job['id']}", "values": {"python": py["cmac"][job["id"]], "published": row["published"]}})
        else:
            published_subkeys = {"l": pub["aes_of_zero"], "k1": pub["subkey_k1"], "k2": pub["subkey_k2"]}
            py_subkeys = {name.lower(): value for name, value in py["subkeys"][job["id"]].items()}
            same(f"subkeys:{job['id']}", {"python": py_subkeys, "worker": worker and worker["subkeys"].get(job["id"]), "published": published_subkeys})
            row["published"] = published_subkeys
            row["results"] = {"python": py_subkeys, "worker": worker and worker["subkeys"].get(job["id"])}
        cmac_rows.append(row)

    det_pub = published["deterministic_md"]
    derive_rows = []
    for job in cases["derivations"]:
        values = {"python": py["derive"][job["id"]], "sunpy": sun and sun["derive"].get(job["id"]), "bolty": bolty and bolty["derive"].get(job["id"]),
                  "worker": worker and worker["derive"].get(job["id"])}
        same(f"derive:{job['id']}", values)
        exp = None
        if job["uid"] == det_pub["uid"] and job["issuer_key"] == det_pub["issuer_key"] and job["version"] == det_pub["version"]:
            exp = {"card_key": det_pub["card_key"], "k0": det_pub["k0"], "k1": det_pub["k1"], "k2": det_pub["k2"], "k3": det_pub["k3"], "k4": det_pub["k4"], "card_id": det_pub["id"]}
            if values["python"] != exp:
                disagreements.append({"case": f"published derive:{job['id']}", "values": {"python": values["python"], "published": exp}})
        derive_rows.append({"id": job["id"], "issuer_key": job["issuer_key"], "uid": job["uid"], "version": job["version"], "published": exp, "results": values})

    published_tap_c = {"tap-an12196-t5": published["an12196"]["table5_sun_mac"]["sdm_mac"], "tap-an12196-t6": published["an12196"]["table6_windowed_mac"]["sdm_mac"]}
    tap_rows = []
    for tap in cases["taps"] + cases["no_uid_taps"]:
        job = tap_jobs[tap["id"]]
        values = {"python": py["taps"][tap["id"]], "sunpy": sun and sun["taps"].get(tap["id"]), "bolty": bolty and bolty["taps"].get(tap["id"]),
                  "go": go and go["taps"].get(tap["id"]), "worker": worker and worker["taps"][tap["id"]]["lib"],
                  "worker_browser_sim": worker and worker["taps"][tap["id"]]["browser_sim"], "worker_test_helper": worker and worker["taps"][tap["id"]]["test_helper"]}
        same(f"tap:{tap['id']}:p", {k: v and v["p"] for k, v in values.items() if k != "go"})
        same(f"tap:{tap['id']}:c", {k: v and v["c"] for k, v in values.items()})
        row = {"id": tap["id"], "uid": job["uid"], "counter": job["counter"], "version": job["version"], "issuer_key": job["issuer_key"],
               "k1": job["k1"], "k2": job["k2"], "window_text": job["window_text"], "note": tap.get("note"),
               "published_c": published_tap_c.get(tap["id"]), "results": values}
        if row["published_c"] and values["python"]["c"] != row["published_c"]:
            disagreements.append({"case": f"published tap:{tap['id']}", "values": {"python": values["python"]["c"], "published": row["published_c"]}})
        tap_rows.append(row)

    verdict_rows = []
    for entry in verdict_inputs:
        made = py_verify[entry["id"]]
        row = {k: entry[k] for k in ("id", "uid", "counter", "k1", "k2", "p", "c", "window_hex", "kind", "mutation", "expected")}
        row["results"] = {"python": None if made.get("unsupported") else made, "sunpy": sun_v.get(entry["id"]), "bolty": bolty_v.get(entry["id"]),
                          "go": go_v.get(entry["id"])}
        for name in ("python", "sunpy", "bolty", "go"):
            if entry["expected"][name] is None:
                row["results"][name] = None
        for name, verdict in row["results"].items():
            if verdict is not None and verdict["ok"] != entry["expected"][name]:
                disagreements.append({"case": f"expected verdict:{entry['id']}:{name}", "values": {"got": verdict["ok"], "expected": entry["expected"][name]}})
        verdict_rows.append(row)

    import cryptography  # provenance only

    fixture = {
        "schema": "bcw-cross-language/1",
        "generated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
        "notes": [
            "Recorded output of independent producers for every case in cases.json. consumers: tests/conformance/crossLanguage.test.ts and tests/conformance/sunNegatives.test.ts.",
            "Producer columns may be null when the producer has no such capability (the Go reference derives no keys; bolty-rs and the Go reference build no MAC window) or was unavailable on the generating host - see provenance.<name>.status.",
            "published values are constants lifted from primary documents (fixtures/published.json); everything else was produced by running the named implementation.",
        ],
        "provenance": {
            "python": {"status": "executed", "source": "tests/conformance/generators/oracle_cryptography.py (Python cryptography)", "command": PYTHON_COMMAND,
                       "python": sys.version.split()[0], "cryptography": cryptography.__version__},
            "sunpy": sun_prov,
            "bolty": bolty_prov,
            "go": go_prov,
            "worker": worker_prov,
            "cases_sha256": sha256_file(FIX / "cases.json"),
            "published_sha256": sha256_file(FIX / "published.json"),
        },
        "disagreements": disagreements,
        "cmacs": cmac_rows,
        "derivations": derive_rows,
        "taps": tap_rows,
        "verdicts": verdict_rows,
    }
    (FIX / "cross-language.json").write_text(json.dumps(fixture, indent=2) + "\n")
    print(f"wrote {FIX / 'cross-language.json'}: {len(cmac_rows)} cmac, {len(derive_rows)} derive, {len(tap_rows)} taps, {len(verdict_rows)} verdicts")
    print("producers:", {k: v["status"] for k, v in fixture["provenance"].items() if isinstance(v, dict)})
    for d in disagreements:
        print("DISAGREEMENT", json.dumps(d)[:400])
    return 1 if disagreements else 0


if __name__ == "__main__":
    raise SystemExit(main())
