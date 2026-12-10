#!/usr/bin/env python3
"""Producer wrapper around boltcard-rig/sun.py (pycryptodome AES + CMAC).

sun.py is loaded from the read-only boltcard-rig checkout given by the
BOLTCARD_RIG_DIR environment variable; nothing in that checkout is written
(bytecode caching is disabled). Only sun.py's own public functions are called:
derive_keys / make_p / make_c / decrypt_p / verify_c (and the module-level
_cmac for the raw AES-CMAC known-answer jobs). sun.py returns UPPER-case hex;
it is normalised to lower case here.

CLI: one JSON job document on stdin, one JSON result document on stdout.
"""
import importlib.util
import json
import os
import sys

sys.dont_write_bytecode = True


def load_sun(rig_dir: str):
    path = os.path.join(rig_dir, "sun.py")
    spec = importlib.util.spec_from_file_location("boltcard_rig_sun", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def run_jobs(sun, jobs: dict) -> dict:
    out = {"cmac": {}, "derive": {}, "taps": {}, "verify": {}}
    for job in jobs.get("cmac", []):
        if "message" in job:
            out["cmac"][job["id"]] = sun._cmac(bytes.fromhex(job["key"]), bytes.fromhex(job["message"])).hex()
    for job in jobs.get("derive", []):
        out["derive"][job["id"]] = sun.derive_keys(job["uid"], job["issuer_key"], job["version"])
    for job in jobs.get("taps", []):
        if job.get("uid") is None:
            out["taps"][job["id"]] = None  # sun.py models the 0xC7 layout only
            continue
        uid = bytes.fromhex(job["uid"])
        window = bytes.fromhex(job["window_hex"]) if job.get("window_hex") else b""
        out["taps"][job["id"]] = {
            "p": sun.make_p(bytes.fromhex(job["k1"]), uid, job["counter"]).lower(),
            "c": sun.make_c(bytes.fromhex(job["k2"]), uid, job["counter"], window).lower(),
        }
    for job in jobs.get("verify", []):
        window = bytes.fromhex(job["window_hex"]) if job.get("window_hex") else b""
        try:
            uid, ctr = sun.decrypt_p(bytes.fromhex(job["k1"]), job["p"])
        except Exception:
            out["verify"][job["id"]] = {"ok": False, "stage": "decrypt"}
            continue
        out["verify"][job["id"]] = {
            "ok": bool(sun.verify_c(bytes.fromhex(job["k2"]), uid, ctr, job["c"], window)),
            "stage": "cmac", "uid": uid.hex(), "ctr": ctr,
        }
    return out


if __name__ == "__main__":
    sun = load_sun(os.environ.get("BOLTCARD_RIG_DIR", ""))
    json.dump(run_jobs(sun, json.load(sys.stdin)), sys.stdout)
    sys.stdout.write("\n")
