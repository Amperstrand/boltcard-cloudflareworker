"""Conformance and security-invariant tests for tests/hil/card_keys.py."""

from __future__ import annotations

import json
import os
import stat
from pathlib import Path
from typing import Any

import pytest

from .card_keys import (
    FACTORY_BLANK_KEY,
    PUBLIC_DEFAULT_ISSUER_KEY,
    CardKeyError,
    aes128_encrypt_block,
    aes_cmac,
    build_sv2,
    build_synthetic_tap,
    classify_tap,
    compute_sun_mac,
    decrypt_picc,
    derive_issuer_k1,
    derive_keys,
    main,
    mask_uid,
    verify_sdm,
    write_derived_keys_file,
    write_protected_file,
)
from .conftest import REPO_ROOT

VECTORS_PATH = REPO_ROOT / "tests" / "conformance" / "ntag424-vectors" / "vectors.json"
SYNTHETIC_UID = "04b10000000001"


def _load_vectors() -> list[dict[str, Any]]:
    data = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))
    return list(data["vectors"])


ALL_VECTORS = _load_vectors()


@pytest.mark.parametrize("vector", ALL_VECTORS, ids=[v["id"] for v in ALL_VECTORS])
def test_canonical_vectors_oracle(vector: dict[str, Any]) -> None:
    inp = vector["input"]
    exp = vector["expected"]
    op = inp["op"]

    if op == "aes_cmac":
        got = aes_cmac(bytes.fromhex(inp["key"]), bytes.fromhex(inp["message"])).hex()
        assert got == exp["cmac"]
    elif op == "picc_decrypt":
        picc = decrypt_picc(inp["key"], inp["picc_enc_data"])
        assert picc.decrypted_hex == exp["decrypted"]
        assert picc.uid == exp["uid"]
        assert picc.counter_bytes == exp["counter_bytes"]
    elif op == "sv2_build":
        got = build_sv2(bytes.fromhex(inp["uid"]), bytes.fromhex(inp["counter_bytes"])).hex()
        assert got == exp["sv2"]
    elif op == "sun_mac":
        _, _, trunc = compute_sun_mac(inp["key"], inp["uid"], inp["counter_bytes"])
        assert trunc == exp["cmac_truncated"]
    elif op == "derive_keys":
        derived = derive_keys(inp["uid"], inp["issuer_key"], inp["version"])
        for field_name in ("card_key", "k0", "k1", "k2", "k3", "k4", "card_id"):
            if field_name in exp:
                assert getattr(derived, field_name) == exp[field_name]
    elif op == "sdm_full":
        res = verify_sdm(inp["k1"], inp["k2"], inp["p"], inp["c"])
        if vector.get("negative"):
            assert not res.valid
        else:
            assert res.valid
            assert res.decrypted_p == exp["decrypted_p"]
            assert res.uid == exp["uid"]
            assert res.counter_bytes == exp["counter_bytes"]
            assert res.sv2 == exp["sv2"]
            assert res.derived_mac_key == exp["derived_mac_key"]
            assert res.full_cmac == exp["full_cmac"]
    else:
        pytest.fail(f"unhandled vector op {op!r} in {vector['id']}")


def test_every_vector_in_file_is_exercised() -> None:
    assert len(ALL_VECTORS) >= 35
    ops = {v["input"]["op"] for v in ALL_VECTORS}
    assert ops == {"aes_cmac", "picc_decrypt", "sv2_build", "sun_mac", "derive_keys", "sdm_full"}


def test_issuer_k1_is_independent_of_uid_and_version() -> None:
    k1_public = derive_issuer_k1(PUBLIC_DEFAULT_ISSUER_KEY)
    assert k1_public == "55da174c9608993dc27bb3f30a4a7314"
    d1 = derive_keys("04b10000000001", PUBLIC_DEFAULT_ISSUER_KEY, 1)
    d2 = derive_keys("04b1fffffffffe", PUBLIC_DEFAULT_ISSUER_KEY, 7)
    assert d1.k1 == k1_public
    assert d2.k1 == k1_public
    assert d1.k0 != d2.k0
    assert d1.k2 != d2.k2


def test_derived_keys_repr_never_leaks_key_material() -> None:
    derived = derive_keys(SYNTHETIC_UID, PUBLIC_DEFAULT_ISSUER_KEY, 1)
    text = repr(derived)
    assert mask_uid(SYNTHETIC_UID) in text
    assert SYNTHETIC_UID not in text
    for secret in (derived.k0, derived.k1, derived.k2, derived.k3, derived.k4, derived.card_key, derived.card_id):
        assert secret not in text


def test_protected_file_enforces_0600_refuses_overwrite_and_refuses_git_checkout(tmp_path: Path) -> None:
    out_file = tmp_path / "keys-protected.json"
    old_umask = os.umask(0o000)
    try:
        summary = write_derived_keys_file(SYNTHETIC_UID, out_file)
    finally:
        os.umask(old_umask)

    assert summary["status"] == "written"
    assert summary["mode"] == "0600"
    assert summary["masked_uid"] == "04b1..01"
    assert stat.S_IMODE(out_file.stat().st_mode) == 0o600

    with pytest.raises(CardKeyError, match="overwrite"):
        write_derived_keys_file(SYNTHETIC_UID, out_file)

    in_repo = REPO_ROOT / "tests" / "hil" / ".should-never-be-created-k1.json"
    with pytest.raises(CardKeyError, match="git"):
        write_derived_keys_file(SYNTHETIC_UID, in_repo)
    assert not in_repo.exists()


def test_cli_derive_writes_protected_file_and_prints_no_keys(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    out_file = tmp_path / "derived.json"
    rc = main(["derive", "--uid", SYNTHETIC_UID, "--out", str(out_file), "--version", "1"])
    captured = capsys.readouterr()

    assert rc == 0
    assert captured.err == ""
    assert stat.S_IMODE(out_file.stat().st_mode) == 0o600

    payload = json.loads(out_file.read_text(encoding="utf-8"))
    derived = derive_keys(SYNTHETIC_UID, PUBLIC_DEFAULT_ISSUER_KEY, 1)
    assert payload["keys"]["k0"] == derived.k0
    assert payload["keys"]["k1"] == derived.k1
    assert payload["keys"]["k2"] == derived.k2
    assert payload["keys"]["k3"] == derived.k3
    assert payload["keys"]["k4"] == derived.k4
    assert payload["keys"]["card_key"] == derived.card_key
    assert payload["keys"]["card_id"] == derived.card_id

    combined_output = captured.out + captured.err
    assert SYNTHETIC_UID not in combined_output.lower()
    for secret in payload["keys"].values():
        assert str(secret).lower() not in combined_output.lower()

    summary = json.loads(captured.out)
    assert summary["masked_uid"] == "04b1..01"
    assert summary["mode"] == "0600"
    assert summary["is_public_default_issuer"] is True


def test_cli_verify_classifies_keys_file_default_blank_and_no_match(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    keys_file = tmp_path / "derived.json"
    assert main(["derive", "--uid", SYNTHETIC_UID, "--out", str(keys_file), "--version", "1"]) == 0
    capsys.readouterr()

    p_hex, c_hex = build_synthetic_tap(SYNTHETIC_UID, 42, version=1)

    rc_file = main(["verify", "--p", p_hex, "--c", c_hex, "--keys-file", str(keys_file)])
    out_file = capsys.readouterr()
    assert rc_file == 0
    verdict_file = json.loads(out_file.out)
    assert verdict_file["matched"] is True
    assert verdict_file["verdict"] == "keys_file"
    assert verdict_file["masked_uid"] == "04b1..01"
    assert verdict_file["counter"] == 42
    assert SYNTHETIC_UID not in out_file.out.lower()

    ident_file = tmp_path / "identifiers.json"
    write_protected_file(ident_file, {"uid": SYNTHETIC_UID, "p": p_hex, "c": c_hex})
    rc_default = main(["verify", "--identifiers-file", str(ident_file)])
    out_default = capsys.readouterr()
    assert rc_default == 0
    verdict_default = json.loads(out_default.out)
    assert verdict_default["matched"] is True
    assert verdict_default["verdict"] == "default_burn"
    assert verdict_default["version"] == 1
    assert verdict_default["counter"] == 42
    assert p_hex.lower() not in out_default.out.lower()
    assert c_hex.lower() not in out_default.out.lower()

    ctr_bytes = (7).to_bytes(3, "little")
    blank_plain = bytes([0xC7]) + bytes.fromhex(SYNTHETIC_UID) + ctr_bytes + b"\x00" * 5
    blank_p = aes128_encrypt_block(bytes.fromhex(FACTORY_BLANK_KEY), blank_plain).hex()
    _, _, blank_c = compute_sun_mac(FACTORY_BLANK_KEY, SYNTHETIC_UID, ctr_bytes.hex())
    rc_blank = main(["verify", "--p", blank_p, "--c", blank_c])
    out_blank = capsys.readouterr()
    assert rc_blank == 0
    assert json.loads(out_blank.out)["verdict"] == "factory_blank"

    bad_c = ("00" if c_hex[:2].lower() != "00" else "ff") + c_hex[2:]
    rc_bad = main(["verify", "--p", p_hex, "--c", bad_c])
    out_bad = capsys.readouterr()
    assert rc_bad == 2
    assert json.loads(out_bad.out)["verdict"] == "no_match"


def test_build_synthetic_tap_refuses_non_synthetic_uid() -> None:
    with pytest.raises(CardKeyError, match="non-synthetic"):
        build_synthetic_tap("04a39493cc8680", 1)
    with pytest.raises(CardKeyError, match="non-synthetic"):
        build_synthetic_tap("0425607a8f6980", 1)

    p_hex, c_hex = build_synthetic_tap("04b10000000099", 5)
    res = classify_tap(p_hex, c_hex)
    assert res.matched is True
    assert res.verdict == "default_burn"
    assert res.counter == 5
    assert res.masked_uid == "04b1..99"


def test_issuer_key_file_rejects_world_readable_mode(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    loose = tmp_path / "loose-issuer.txt"
    loose.write_text("00000000000000000000000000000002\n", encoding="utf-8")
    loose.chmod(0o644)

    rc = main(["derive", "--uid", SYNTHETIC_UID, "--out", str(tmp_path / "k1.json"), "--issuer-key-file", str(loose)])
    captured = capsys.readouterr()
    assert rc == 1
    assert "group/world readable" in captured.err

    loose.chmod(0o600)
    out_ok = tmp_path / "k2.json"
    rc_ok = main(["derive", "--uid", SYNTHETIC_UID, "--out", str(out_ok), "--issuer-key-file", str(loose)])
    assert rc_ok == 0
    assert json.loads(out_ok.read_text(encoding="utf-8"))["is_public_default_issuer"] is False


def test_cli_verify_with_a_malformed_versions_value_ends_in_one_clean_error_line(
    capsys: pytest.CaptureFixture[str],
) -> None:
    p_hex, c_hex = build_synthetic_tap(SYNTHETIC_UID, 3, version=1)
    pasted_key = derive_keys(SYNTHETIC_UID).k1
    assert not pasted_key.isdigit()
    malformed = ["abc", pasted_key, "1,0,x", "0x10", " 7 ,abc", f"{pasted_key},1"]
    positions = [1, 1, 3, 1, 2, 1]

    for index, (spec, position) in enumerate(zip(malformed, positions)):
        rc = main(["verify", "--p", p_hex, "--c", c_hex, "--versions", spec])
        captured = capsys.readouterr()

        assert rc == 1, f"case {index}"
        assert captured.out == "", f"case {index}"
        assert captured.err.startswith("error:"), f"case {index}"
        assert captured.err.endswith("\n") and captured.err.count("\n") == 1, f"case {index}"
        assert "Traceback" not in captured.err, f"case {index}"
        assert "malformed --versions value" in captured.err, f"case {index}"
        assert f"item {position} is not a decimal integer" in captured.err, f"case {index}"
        for value in (spec, pasted_key, p_hex, c_hex):
            assert value not in captured.err, f"case {index}"

    for spec in (" 1 , 0 ", "1,,2"):
        rc = main(["verify", "--p", p_hex, "--c", c_hex, "--versions", spec])
        captured = capsys.readouterr()
        assert rc == 0
        assert json.loads(captured.out)["version"] == 1
        assert captured.err == ""
