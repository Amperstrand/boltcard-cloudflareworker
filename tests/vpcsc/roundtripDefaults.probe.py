#!/usr/bin/env python3
"""Probe of tools/vpcsc/roundtrip.py for tests/vpcsc/roundtripScript.test.ts.

Prints one JSON document, without starting anything:

  socket        where the lane-private pcscd socket goes by default, and what
                check_socket_path says about four paths
  restart_probe the shape of the pcscd_restart model's probe: whether the
                session it opens is inside a block whose finally releases the
                connection

Usage: python3 tests/vpcsc/roundtripDefaults.probe.py <path to roundtrip.py>
"""

import ast
import importlib.util
import json
import os
import sys


def load_roundtrip(path):
    spec = importlib.util.spec_from_file_location("roundtrip_under_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def call_name(call):
    func = call.func
    if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name):
        return f"{func.value.id}.{func.attr}"
    if isinstance(func, ast.Attribute):
        return func.attr
    if isinstance(func, ast.Name):
        return func.id
    return "?"


def restart_probe_shape(source):
    tree = ast.parse(source)
    defined = {node.name for node in tree.body if isinstance(node, ast.FunctionDef)}

    def releases_connection(statement):
        return (
            isinstance(statement, ast.Expr)
            and isinstance(statement.value, ast.Call)
            and call_name(statement.value) == "release_quietly"
            and len(statement.value.args) == 1
            and isinstance(statement.value.args[0], ast.Name)
            and statement.value.args[0].id == "conn"
        )

    guarded = [
        node for node in ast.walk(tree)
        if isinstance(node, ast.Try) and any(releases_connection(s) for s in node.finalbody)
    ]
    calls_in_guard = [call_name(n) for g in guarded for n in ast.walk(g) if isinstance(n, ast.Call)]
    strings_in_guard = [
        n.value for g in guarded for n in ast.walk(g)
        if isinstance(n, ast.Constant) and isinstance(n.value, str)
    ]
    return {
        "defines_release_quietly": "release_quietly" in defined,
        "guarded_blocks": len(guarded),
        "guard_sees_connect": "conn.connect" in calls_in_guard,
        "guard_sees_stop": "systemctl" in strings_in_guard and "stop" in strings_in_guard,
        "guard_sees_the_read": "mod._read_cc_get_ndef_file_id" in calls_in_guard,
        "guard_sees_exit": sum(1 for name in calls_in_guard if name in ("sys.exit", "exit")),
    }


def main():
    roundtrip_path = os.path.abspath(sys.argv[1])
    module = load_roundtrip(roundtrip_path)
    args = module.build_parser().parse_args([])
    limit = module.SOCKET_PATH_LIMIT
    document = {
        "repo_root": module.REPO_ROOT,
        "socket": {
            "parsed_csock": args.csock,
            "parsed_transcript": args.transcript,
            "limit": limit,
            "checks": {
                "default": module.check_socket_path(args.csock),
                "relative": module.check_socket_path("pcscd.comm"),
                "over_limit": module.check_socket_path("/" + "x" * limit),
                "at_limit": module.check_socket_path("/" + "x" * (limit - 1)),
            },
        },
        "restart_probe": restart_probe_shape(
            module.build_pcscd_restart_probe("pcscd-lane-test", ["systemctl", "stop", "pcscd-lane-test.service"])
        ),
    }
    print(json.dumps(document))


if __name__ == "__main__":
    main()
