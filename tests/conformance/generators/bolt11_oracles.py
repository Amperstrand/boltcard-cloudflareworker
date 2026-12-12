#!/usr/bin/env python3
"""Record independent BOLT 11 decoders on invoice feature vectors (tag 5).

Outside implementations, none of them in this repository:

  - Core Lightning ``devtools/bolt11-cli``: encodes every invoice and decodes it
  - ``python-bolt11``: decodes every invoice
  - LDK ``lightning-invoice/src/de.rs``: a unit test that states the feature
    bits of its own invoice

Writes ``tests/conformance/fixtures/bolt11-oracles.json``. Nothing from the
Worker is read or written here.

Usage::

    python3 -B tests/conformance/generators/bolt11_oracles.py

Tool locations are environment variables: ``BOLT11_CLI``, ``PY_BOLT11``,
``LDK_DE_RS``.
"""

import importlib.metadata
import json
import os
import re
import subprocess
import sys
from pathlib import Path

CLN = os.environ.get("BOLT11_CLI", "bolt11-cli")
PY_BOLT11 = os.environ.get("PY_BOLT11", "bolt11")
LDK_DE_RS = os.environ.get("LDK_DE_RS", "lightning-invoice/src/de.rs")
OUT = Path(__file__).resolve().parents[1] / "fixtures" / "bolt11-oracles.json"

# The signer of the BOLT 11 "Examples" section, printed in the spec.
PRIVKEY = "e126f68f7eafcc8b74f54d269fe206be715000f94dac067d1c04a8ca3b2db734"
FIELDS = [
    "currency=bc",
    "amount=50000msat",
    "timestamp=1496314658",
    "p=0001020304050607080900010203040506070809000102030405060708090102",
    "s=" + "11" * 32,
]

# (byte length of the feature vector, bits set by BOLT 9 numbering).
VECTORS = [
    (2, [8, 14]),
    (2, [9, 15]),
    (3, [16, 17]),
    (3, [9, 15, 17]),
    (4, [9, 15, 25]),
    (5, [9, 15, 17, 39]),
    (6, [9, 15, 17, 47]),
]


def vector_hex(length, bits):
    vec = bytearray(length)
    for bit in bits:
        vec[length - 1 - bit // 8] |= 1 << (bit % 8)
    return vec.hex()


def run(*args):
    return subprocess.run(args, capture_output=True, text=True, check=True).stdout


def git_head(path):
    try:
        return subprocess.run(
            ["git", "-C", os.path.dirname(path) or ".", "rev-parse", "HEAD"],
            capture_output=True, text=True, check=True,
        ).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def cln_encode(features_hex, description):
    return run(CLN, "encode", PRIVKEY, *FIELDS, f"d={description}", f"9={features_hex}").strip()


def cln_decode(invoice):
    out = {}
    for line in run(CLN, "decode", invoice).splitlines():
        if line.startswith("features:"):
            out["features"] = [int(b) for b in line.split(":")[1].split()]
        elif line.startswith("payee:"):
            out["payee"] = line.split(":")[1].strip()
        elif line.startswith("msatoshi:"):
            out["amount_msat"] = int(line.split(":")[1])
        elif line.startswith("expiry:"):
            out["expiry"] = int(line.split(":")[1].split()[0])
        elif line.startswith("timestamp:"):
            out["timestamp"] = int(line.split(":")[1].split()[0])
    return out


def python_decode(invoice):
    return json.loads(run(PY_BOLT11, "decode", invoice))


def record(n, bits):
    features_hex = vector_hex(n, bits)
    invoice = cln_encode(features_hex, f"features {n} bytes")
    return {
        "id": f"feat-{n}b-{features_hex}",
        "bytes_hex": features_hex,
        "set_bits": bits,
        "invoice": invoice,
        "cln": cln_decode(invoice),
        "python_features": python_decode(invoice)["features"],
    }


def main():
    src = Path(LDK_DE_RS).read_text(encoding="utf-8")
    match = re.search(
        r"// Feature bits ([0-9, and]+) are set\.\s*"
        r"let expected_features =\s*Bolt11InvoiceFeatures::from_le_bytes\(vec\s*!\s*\[([\s\S]*?)\]\);\s*"
        r'let invoice_str = "(lnbc[0-9a-z]+)";',
        src,
    )
    if not match:
        sys.exit(f"LDK feature-bits test not found in {LDK_DE_RS}")

    comment_bits = [int(b) for b in re.findall(r"\d+", match.group(1))]
    le_bytes = [int(b) for b in re.findall(r"\d+", match.group(2))]
    ldk_invoice = match.group(3)

    vectors = [record(n, bits) for n, bits in VECTORS]

    fixture = {
        "schema": "bcw-conformance-bolt11-oracles/1",
        "notes": [
            "Every invoice was encoded by Core Lightning bolt11-cli; bit numbers are that tool's own decode.",
            "set_bits numbers the byte vector as BOLT 9 does: bit 0 is the least-significant bit of the last byte.",
            "LDK's invoice and bit list are lifted from its unit test, which states them in a comment.",
        ],
        "signing_private_key": PRIVKEY,
        "provenance": {
            "cln_bolt11_cli": {"version": run(CLN, "--version").strip(), "checkout_commit": git_head(CLN)},
            "python_bolt11": {"version": importlib.metadata.version("bolt11")},
            "ldk": {"checkout_commit": git_head(LDK_DE_RS), "file": "lightning-invoice/src/de.rs"},
        },
        "feature_vectors": vectors,
        "ldk_invoice": {
            "invoice": ldk_invoice,
            "comment_bits": comment_bits,
            "from_le_bytes": le_bytes,
            "cln": cln_decode(ldk_invoice),
            "python_features": python_decode(ldk_invoice)["features"],
        },
    }
    OUT.write_text(json.dumps(fixture, indent=2, sort_keys=False) + "\n", encoding="utf-8")
    for vec in vectors:
        print(vec["id"], vec["bytes_hex"], "cln", vec["cln"].get("features"), "python", vec["python_features"])
    print("ldk", comment_bits, "cln", fixture["ldk_invoice"]["cln"].get("features"), fixture["ldk_invoice"]["python_features"])
    print("wrote", OUT)


if __name__ == "__main__":
    main()
