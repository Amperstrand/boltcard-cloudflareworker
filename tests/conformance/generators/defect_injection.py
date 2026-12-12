#!/usr/bin/env python3
"""Defect-injection record for tests/conformance.

Injects one deliberate defect at a time into the Worker's crypto dependency
(node_modules/@ntag424/crypto/dist, git-ignored) and reports whether the
conformance suite fails, and - for comparison - whether the pre-existing crypto
tests fail. Every mutant is restored byte-for-byte and the restore is verified
by SHA-256; nothing tracked by git is touched.

Run under the campaign gate:

    bash <campaign>/bin/gate python3 -B tests/conformance/generators/defect_injection.py [--out record.json]

A mutant that no suite kills is printed as SURVIVED and sets exit status 1.
"""
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[3]
DIST = ROOT / "node_modules" / "@ntag424" / "crypto" / "dist"
CONFORMANCE = ["tests/conformance"]
LEGACY = [
    "tests/cryptoutils.test.ts",
    "tests/ntag424Vectors.test.ts",
    "tests/keyDerivationSpec.conformance.test.ts",
    "tests/crypto-fuzz.test.ts",
    "tests/sdm-simulator.test.ts",
]

V = "verify.js"
D = "decrypt.js"
K = "keys.js"
A = "aes-cmac.js"
H = "hex.js"
MAX_WORKERS = "--maxWorkers=2"
MUTANTS = [
    {"id": "M01", "file": V, "defect": "SV2 mirroring flags byte 0x80 -> 0x00",
     "find": "sv2.set([0x3c, 0xc3, 0x00, 0x01, 0x00, 0x80]);", "replace": "sv2.set([0x3c, 0xc3, 0x00, 0x01, 0x00, 0x00]);"},
    {"id": "M02", "file": V, "defect": "counter copied big-endian into SV2",
     "find": "sv2[13] = ctr[2];\n    sv2[14] = ctr[1];\n    sv2[15] = ctr[0];", "replace": "sv2[13] = ctr[0];\n    sv2[14] = ctr[1];\n    sv2[15] = ctr[2];"},
    {"id": "M03", "file": V, "defect": "SDMMAC truncated to the even-index bytes",
     "find": "cm[1],\n        cm[3],\n        cm[5],\n        cm[7],\n        cm[9],\n        cm[11],\n        cm[13],\n        cm[15],",
     "replace": "cm[0],\n        cm[2],\n        cm[4],\n        cm[6],\n        cm[8],\n        cm[10],\n        cm[12],\n        cm[14],"},
    {"id": "M04", "file": V, "defect": "MAC window ignored",
     "find": "const cm = _computeCm(ks, windowData);", "replace": "const cm = _computeCm(ks, undefined);"},
    {"id": "M05", "file": V, "defect": "c length check removed",
     "find": "if (!cHex || cHex.length !== 16) {", "replace": "if (!cHex) {"},
    {"id": "M06", "file": V, "defect": "UID written one byte early in SV2",
     "find": "sv2.set(uidBytes, 6);", "replace": "sv2.set(uidBytes, 5);"},
    {"id": "M07", "file": D, "defect": "PICCDataTag 0xC7 -> 0xC6",
     "find": "const EXPECTED_PICC_DATA_TAG = 0xc7;", "replace": "const EXPECTED_PICC_DATA_TAG = 0xc6;"},
    {"id": "M08", "file": D, "defect": "counter read big-endian from the PICC block",
     "find": "const ctr = new Uint8Array([decrypted[10], decrypted[9], decrypted[8]]);", "replace": "const ctr = new Uint8Array([decrypted[8], decrypted[9], decrypted[10]]);"},
    {"id": "M09", "file": D, "defect": "null-PICC guard removed",
     "find": "if (uidBytes.every(b => b === 0) && ctrLo === 0)\n                continue;\n", "replace": ""},
    {"id": "M10", "file": K, "defect": "version encoded big-endian in the CardKey input",
     "find": "setUint32(0, version, true);", "replace": "setUint32(0, version, false);"},
    {"id": "M11", "file": K, "defect": "K1 keyed by the CardKey instead of the issuer key",
     "find": 'k1: bytesToHex(computeAesCmac(hexToBytes("2d003f77"), issuerKey)),', "replace": 'k1: bytesToHex(computeAesCmac(hexToBytes("2d003f77"), cardKey)),'},
    {"id": "M12", "file": A, "defect": "CMAC subkey constant Rb 0x87 -> 0x85",
     "find": "subkey[subkey.length - 1] ^= 0x87;", "replace": "subkey[subkey.length - 1] ^= 0x85;"},
    {"id": "M13", "file": A, "defect": "0x80 padding byte written to the wrong position",
     "find": "padded[tail.length] = 0x80;", "replace": "padded[0] = 0x80;"},
    {"id": "M14", "file": K, "defect": "K1 diversified with the UID instead of issuer-wide",
     "find": 'k1: bytesToHex(computeAesCmac(hexToBytes("2d003f77"), issuerKey)),',
     "replace": 'k1: bytesToHex(computeAesCmac(new Uint8Array([...hexToBytes("2d003f77"), ...uid]), issuerKey)),'},
    {"id": "M15", "file": K, "defect": "K0 computed with K2's domain tag",
     "find": 'k0: bytesToHex(computeAesCmac(hexToBytes("2d003f76"), cardKey)),',
     "replace": 'k0: bytesToHex(computeAesCmac(hexToBytes("2d003f78"), cardKey)),'},
    {"id": "M16", "file": V, "defect": "UID written one byte late in SV2",
     "find": "sv2.set(uidBytes, 6);", "replace": "sv2.set(uidBytes, 7);"},
    {"id": "M17", "file": D, "defect": "UID read from the PICCDataTag byte onwards",
     "find": "const uidBytes = decrypted.slice(1, 8);", "replace": "const uidBytes = decrypted.slice(0, 7);"},
    {"id": "M18", "file": A, "defect": "CMAC subkey K2 derived from L instead of K1",
     "find": "const K2 = _generateSubkeyGo(K1);", "replace": "const K2 = _generateSubkeyGo(L);"},
    {"id": "M19", "file": H, "defect": "hex decoder refuses upper-case letters",
     "find": "if (!/^[0-9a-fA-F]+$/.test(hex)) {", "replace": "if (!/^[0-9a-f]+$/.test(hex)) {"},
    {"id": "N05", "file": V, "defect": "verifyCmac accepts odd- OR even-index bytes of full CMAC",
     "find": "const { ct } = buildVerificationData(uidBytes, ctr, k2Bytes, windowData);\n    const providedBytes = hexToBytes(cHex);\n    let diff = 0;\n    for (let i = 0; i < ct.length; i++) {\n        diff |= ct[i] ^ providedBytes[i];\n    }\n    const cmac_validated = diff === 0;",
     "replace": "const { cm, ct } = buildVerificationData(uidBytes, ctr, k2Bytes, windowData);\n    const providedBytes = hexToBytes(cHex);\n    let diff = 0;\n    let diffEven = 0;\n    for (let i = 0; i < ct.length; i++) {\n        diff |= ct[i] ^ providedBytes[i];\n        diffEven |= cm[i * 2] ^ providedBytes[i];\n    }\n    const cmac_validated = diff === 0 || diffEven === 0;"},
    {"id": "N08", "file": V, "defect": "verifyCmac accepts a missing c (fail-open)",
     "find": "if (!cHex || cHex.length !== 16) {\n        return { cmac_validated: false, cmac_error: 'CMAC validation failed' };\n    }",
     "replace": "if (!cHex) {\n        return { cmac_validated: true, cmac_error: null };\n    }\n    if (cHex.length !== 16) {\n        return { cmac_validated: false, cmac_error: 'CMAC validation failed' };\n    }"},
]


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def replace_file(path: Path, data: bytes) -> None:
    """Replace `path`'s directory entry with `data` WITHOUT touching the shared inode.

    The files under node_modules/@ntag424/crypto/dist are pnpm hard links into the content store
    and into every other checkout on the machine (the owner's main checkout included). Writing to
    the path in place would swap the crypto code of every worktree at once, and an interrupted run
    would leave a mutant live everywhere. Writing a sibling file and renaming it over the path
    changes only THIS worktree's directory entry.
    """
    tmp = path.with_name(path.name + ".bcw-mutant-tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def suite_fails(files) -> bool:
    proc = subprocess.run(["npx", "vitest", "run", MAX_WORKERS, *files], cwd=ROOT, capture_output=True, text=True, env={**os.environ, "NO_COLOR": "1"})
    return proc.returncode != 0


def main() -> int:
    out_path = Path(sys.argv[sys.argv.index("--out") + 1]) if "--out" in sys.argv else None
    names = sorted({mutant["file"] for mutant in MUTANTS})
    originals = {name: (DIST / name).read_bytes() for name in names}
    before = {name: sha256(data) for name, data in originals.items()}
    if suite_fails(CONFORMANCE):
        print("baseline: the conformance suite already fails; aborting without injecting anything")
        return 2
    rows = []
    try:
        for mutant in MUTANTS:
            path = DIST / mutant["file"]
            text = originals[mutant["file"]].decode()
            if text.count(mutant["find"]) != 1:
                raise SystemExit(f"{mutant['id']}: anchor found {text.count(mutant['find'])} times in {mutant['file']}")
            replace_file(path, text.replace(mutant["find"], mutant["replace"]).encode())
            try:
                killed_conformance = suite_fails(CONFORMANCE)
                killed_legacy = suite_fails(LEGACY)
            finally:
                replace_file(path, originals[mutant["file"]])
            row = {key: mutant[key] for key in ("id", "file", "defect")} | {
                "killed_by_conformance": killed_conformance,
                "killed_by_legacy_crypto_tests": killed_legacy,
            }
            rows.append(row)
            print(f"{row['id']} {row['defect']:<58} conformance={'KILLED' if killed_conformance else 'SURVIVED'} legacy={'killed' if killed_legacy else 'survived'}")
    finally:
        for name, data in originals.items():
            replace_file(DIST / name, data)
    restored = {name: sha256((DIST / name).read_bytes()) for name in names}
    if restored != before:
        print("RESTORE MISMATCH", restored, before)
        return 3
    survivors = [row["id"] for row in rows if not row["killed_by_conformance"]]
    record = {
        "schema": "bcw-defect-injection/1",
        "target": "node_modules/@ntag424/crypto/dist",
        "package_version": json.loads((ROOT / "node_modules" / "@ntag424" / "crypto" / "package.json").read_text())["version"],
        "files_sha256": before,
        "restore_verified": True,
        "apply_method": "os.replace of a sibling file (directory entry only; the shared store inode is never modified)",
        "conformance_command": "npx vitest run " + MAX_WORKERS + " tests/conformance",
        "legacy_command": "npx vitest run " + MAX_WORKERS + " " + " ".join(LEGACY),
        "mutants": rows,
        "summary": {"mutants": len(rows), "killed_by_conformance": len(rows) - len(survivors), "survivors": survivors,
                    "killed_by_conformance_only": [row["id"] for row in rows if row["killed_by_conformance"] and not row["killed_by_legacy_crypto_tests"]],
                    "killed_by_legacy_only": [row["id"] for row in rows if row["killed_by_legacy_crypto_tests"] and not row["killed_by_conformance"]]},
    }
    if out_path:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(record, indent=2) + "\n")
    print("summary", json.dumps(record["summary"]))
    print("restore verified for", ", ".join(names))
    return 1 if survivors else 0


if __name__ == "__main__":
    raise SystemExit(main())
