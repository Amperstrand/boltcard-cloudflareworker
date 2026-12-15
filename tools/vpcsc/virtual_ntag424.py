#!/usr/bin/env python3
"""virtual_ntag424.py — thin vsmartcard vpcd transport for the TypeScript NTAG 424 DNA card model.

Relays ISO 7816-4 / NTAG 424 native APDUs between a lane-private pcscd (libifdvpcd.so) and
tools/ntag424/vpcd-bridge.mjs, preserving the vpcd error models for transport fault testing.

The issuer key reaches the bridge as the name of a file (--issuer-key-file, or
VPCSC_ISSUER_KEY_FILE), never as a value on a command line: a command line can be read by every
process on the host. A bench that names no file gets the public development key from a file this
script writes once, .wrangler/vpcsc/issuer-key.txt. --issuer-key and VPCSC_ISSUER_KEY are gone.

Selectable error models via --error-model or VPCSC_ERROR_MODEL:
  none                  Full NTAG 424 DNA card model (default)
  card_removed_mid_read Disconnects vpcd transport after SELECT NDEF AID
  malformed_cc          Corrupts the Capability Container NDEF TLV tag (0x04 -> 0xFF)
  truncated_ndef        Truncates the NDEF file view at 10 bytes
  unexpected_sw         Returns SW=6F00 on SELECT NDEF file
  stale_handle          Resets card selection state on SELECT NDEF so READ BINARY returns SW=6985
  timeout               Blocks on NDEF READ BINARY to simulate an unresponsive card
"""

import argparse
import atexit
import json
import logging
import os
import re
import signal
import subprocess
import sys
import time

from virtualsmartcard.VirtualSmartcard import Iso7816OS, VirtualICC

LOG = logging.getLogger("virtual_ntag424")

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(SCRIPT_DIR, "..", ".."))
BRIDGE_SCRIPT = os.path.join(REPO_ROOT, "tools", "ntag424", "vpcd-bridge.mjs")
STATE_DIR = os.path.join(REPO_ROOT, ".wrangler", "vpcsc")

# The card test keys are public on purpose. The bridge reads the key from a file and from nowhere
# else, so a bench that names no file finds the public development key in one written here.
PUBLIC_DEVELOPMENT_KEY = "00000000000000000000000000000001"
DEFAULT_KEY_FILE = os.path.join(STATE_DIR, "issuer-key.txt")

# The bridge's own rule: a 32-hex run, with or without a 0x prefix.
KEY_SHAPED_RUN = re.compile(r"(?<![0-9a-f])(?:0x)?[0-9a-f]{32}(?![0-9a-f])", re.IGNORECASE)

KEY_AS_ARGUMENT = (
    "an argument carries something shaped like an issuer key: the key is read only from a file, "
    "name it with --issuer-key-file <path> or VPCSC_ISSUER_KEY_FILE"
)
LEGACY_ENV_NOTE = (
    "VPCSC_ISSUER_KEY is no longer read: the key goes into a file, named by --issuer-key-file "
    "or VPCSC_ISSUER_KEY_FILE"
)

NDEF_AID = bytes.fromhex("D2760000850101")
FID_CC = 0xE103
FID_NDEF = 0xE104
FID_PROPRIETARY = 0xE105
SFID_TO_FID = {1: FID_CC, 2: FID_NDEF, 3: FID_PROPRIETARY}

CARD_ERROR_MODELS = (
    "none",
    "card_removed_mid_read",
    "malformed_cc",
    "truncated_ndef",
    "unexpected_sw",
    "stale_handle",
    "timeout",
)


def _env_flag(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes")


def refuse_key_as_argument(tokens):
    """Raises ValueError, naming no token, when one of `tokens` carries something shaped like a key.

    argparse is not reached with such a token: its error for an unknown argument repeats it.
    """
    for token in tokens:
        if KEY_SHAPED_RUN.search(str(token)):
            raise ValueError(KEY_AS_ARGUMENT)


def ensure_default_key_file():
    """The path of the default key file, after writing it if it does not exist.

    Written once, with the public development key and mode 0600, which is what the bridge
    accepts. A file already there is left as it is.
    """
    path = DEFAULT_KEY_FILE
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        except FileExistsError:
            return path
        try:
            os.fchmod(fd, 0o600)
            os.write(fd, (PUBLIC_DEVELOPMENT_KEY + "\n").encode("ascii"))
        finally:
            os.close(fd)
    except OSError as exc:
        raise RuntimeError(f"cannot write the default issuer key file {path}: {exc.strerror or exc}") from None
    return path


class VirtualNtag424Transport:
    """Thin vpcd card OS adapter delegating APDU execution to tools/ntag424/vpcd-bridge.mjs."""

    def __init__(
        self,
        uid_hex: str,
        url_base: str,
        version: int = 1,
        start_counter: int = 1,
        error_model: str = "none",
        timeout_seconds: float = 15.0,
        fresh: bool = False,
        mac_input_offset: str | int | None = None,
        state_file: str | None = None,
        issuer_key_file: str | None = None,
        node_bin: str = "node",
    ):
        if error_model not in CARD_ERROR_MODELS:
            raise ValueError(f"Unknown card error model: {error_model!r}")
        self.uid_hex = uid_hex.upper()
        self.issuer_key_file = issuer_key_file
        self.version = version
        self.url_base = url_base
        self.error_model = error_model
        self.timeout_seconds = timeout_seconds
        self.atr = Iso7816OS.makeATR(T=1, directConvention=True, TA1=0x13)
        self.current_fid = None
        self.vicc = None
        self._proc = None

        # The key itself is never on this command line: only the name of the file that holds it.
        cmd = [
            node_bin,
            BRIDGE_SCRIPT,
            "--uid",
            self.uid_hex,
            "--url-base",
            self.url_base,
            "--version",
            str(self.version),
            "--start-counter",
            str(start_counter),
        ]
        if fresh:
            cmd.append("--fresh")
        if mac_input_offset is not None:
            cmd.extend(["--mac-input-offset", str(mac_input_offset)])
        if state_file:
            cmd.extend(["--state-file", state_file])
        if issuer_key_file:
            cmd.extend(["--issuer-key-file", issuer_key_file])
        refuse_key_as_argument(cmd)

        self._proc = subprocess.Popen(
            cmd,
            cwd=REPO_ROOT,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        atexit.register(self.close)
        ready = self._rpc({"op": "uid"})
        LOG.info("ntag424 model bridge ready (anticollision_uid=%s)", ready["hex"])

    def close(self):
        proc = self._proc
        if proc is None:
            return
        self._proc = None
        try:
            if proc.stdin and not proc.stdin.closed:
                proc.stdin.close()
        except Exception:
            pass
        try:
            proc.wait(timeout=2.0)
        except subprocess.TimeoutExpired:
            proc.terminate()
            try:
                proc.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=1.0)
        except Exception:
            pass

    def _rpc(self, payload: dict) -> dict:
        proc = self._proc
        if proc is None or proc.stdin is None or proc.stdout is None:
            raise RuntimeError("ntag424 model bridge is not running")
        proc.stdin.write(json.dumps(payload) + "\n")
        proc.stdin.flush()
        line = proc.stdout.readline()
        if not line:
            rc = proc.poll()
            raise RuntimeError(f"ntag424 model bridge exited unexpectedly (rc={rc})")
        resp = json.loads(line)
        if not resp.get("ok"):
            raise RuntimeError(f"ntag424 model bridge error: {resp.get('error')}")
        return resp

    def _transceive(self, apdu: bytes) -> bytes:
        res = self._rpc({"op": "apdu", "hex": apdu.hex().upper()})
        return bytes.fromhex(res["hex"])

    def getATR(self):
        return self.atr

    def powerUp(self):
        self.current_fid = None
        if self._proc is not None:
            self._rpc({"op": "reset"})

    powerDown = reset = powerUp

    def execute(self, msg):
        apdu = bytes(msg)
        if len(apdu) < 4:
            return b"\x67\x00"

        cla, ins, p1, p2 = apdu[:4]

        if cla in (0x00, 0xFF) and ins == 0xCA and p1 == 0x00 and p2 == 0x00:
            res = self._rpc({"op": "uid"})
            return bytes.fromhex(res["hex"]) + b"\x90\x00"

        if cla == 0x00 and ins == 0xA4:
            return self._handle_iso_select(apdu, p1, p2)

        if cla == 0x00 and ins == 0xB0 and self.error_model != "none":
            return self._handle_iso_read_with_fault(apdu, p1, p2)

        return self._transceive(apdu)

    def _handle_iso_select(self, apdu: bytes, p1: int, p2: int) -> bytes:
        lc = apdu[4] if len(apdu) > 4 else 0
        data = apdu[5:5 + lc] if len(apdu) >= 5 + lc else b""

        if p1 == 0x04:
            self.current_fid = None
            if (
                self.error_model == "card_removed_mid_read"
                and data[:len(NDEF_AID)] == NDEF_AID
            ):
                LOG.warning("error_model=card_removed_mid_read: dropping vpcd connection after SELECT AID")
                if self.vicc is not None and getattr(self.vicc, "sock", None) is not None:
                    try:
                        self.vicc.sock.close()
                    except Exception:
                        pass
                raise ConnectionResetError("Simulated card removal mid-read")
            return self._transceive(apdu)

        if p1 in (0x00, 0x01, 0x02) and len(data) == 2:
            fid = (data[0] << 8) | data[1]
            if fid == FID_NDEF and self.error_model == "unexpected_sw":
                LOG.warning("error_model=unexpected_sw: returning SW=6F00 on SELECT NDEF")
                return b"\x6f\x00"
            if fid == FID_NDEF and self.error_model == "stale_handle":
                LOG.warning("error_model=stale_handle: resetting card selection state after SELECT NDEF")
                self.current_fid = None
                self._rpc({"op": "reset"})
                return b"\x90\x00"
            resp = self._transceive(apdu)
            if resp[-2:] == b"\x90\x00":
                self.current_fid = fid if fid in (FID_CC, FID_NDEF, FID_PROPRIETARY) else None
            return resp

        if p1 == 0x03 or (p1 == 0x00 and len(data) == 0):
            self.current_fid = None
        return self._transceive(apdu)

    def _handle_iso_read_with_fault(self, apdu: bytes, p1: int, p2: int) -> bytes:
        if (p1 & 0x80) != 0:
            sfid = p1 & 0x1F
            target_fid = SFID_TO_FID.get(sfid, self.current_fid)
            offset = p2
        else:
            target_fid = self.current_fid
            offset = (p1 << 8) | p2

        if self.error_model == "timeout" and target_fid == FID_NDEF:
            LOG.warning("error_model=timeout: sleeping %.1fs on NDEF READ BINARY", self.timeout_seconds)
            time.sleep(self.timeout_seconds)
            return b"\x6f\x00"

        if self.error_model == "truncated_ndef" and target_fid == FID_NDEF:
            if offset >= 10:
                return b"\x6b\x00"
            resp = self._transceive(apdu)
            if len(resp) >= 2 and resp[-2:] == b"\x90\x00":
                body = resp[:-2][: max(0, 10 - offset)]
                LOG.warning("error_model=truncated_ndef: truncating NDEF read at offset=%d to %d bytes", offset, len(body))
                return body + b"\x90\x00"
            return resp

        if self.error_model == "malformed_cc" and target_fid == FID_CC:
            resp = self._transceive(apdu)
            if len(resp) >= 2 and resp[-2:] == b"\x90\x00":
                body = bytearray(resp[:-2])
                if offset <= 7 < offset + len(body):
                    body[7 - offset] = 0xFF
                return bytes(body) + b"\x90\x00"
            return resp

        return self._transceive(apdu)


BoltNdefCard = VirtualNtag424Transport


def parse_args(argv=None):
    # No abbreviated options: --issuer-key-file begins with the removed --issuer-key, and an
    # abbreviation would take the old option for the new one.
    parser = argparse.ArgumentParser(description="Virtual NTAG 424 DNA card over vpcd", allow_abbrev=False)
    parser.add_argument("--uid", default=os.environ.get("VPCSC_UID", "04A39493CC8680"))
    parser.add_argument(
        "--issuer-key-file",
        default=os.environ.get("VPCSC_ISSUER_KEY_FILE") or None,
        help="a file holding the issuer key and nothing else, readable by its owner alone "
        "(default VPCSC_ISSUER_KEY_FILE, else the public development key from a file this script "
        "writes once under .wrangler/vpcsc)",
    )
    parser.add_argument("--url-base", default=os.environ.get("VPCSC_URL_BASE", "http://127.0.0.1:8896"))
    parser.add_argument("--version", type=int, default=int(os.environ.get("VPCSC_KEY_VERSION", "1")))
    parser.add_argument("--start-counter", type=int, default=int(os.environ.get("VPCSC_START_COUNTER", "1")))
    parser.add_argument("--fresh", action="store_true", default=_env_flag("VPCSC_FRESH"))
    parser.add_argument(
        "--mac-input-offset",
        default=os.environ.get("VPCSC_MAC_INPUT_OFFSET") or None,
    )
    parser.add_argument("--state-file", default=os.environ.get("VPCSC_STATE_FILE") or None)
    parser.add_argument("--node", default=os.environ.get("VPCSC_NODE", "node"))
    parser.add_argument("--host", default=os.environ.get("VPCSC_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("VPCSC_PORT", "35990")))
    parser.add_argument("--error-model", default=os.environ.get("VPCSC_ERROR_MODEL", "none"), choices=CARD_ERROR_MODELS)
    parser.add_argument("--timeout-seconds", type=float, default=float(os.environ.get("VPCSC_TIMEOUT_SECONDS", "15.0")))
    return parser.parse_args(argv)


def main(argv=None):
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    raw_argv = list(sys.argv[1:]) if argv is None else list(argv)
    try:
        refuse_key_as_argument(raw_argv)
    except ValueError as exc:
        LOG.error("%s", exc)
        sys.exit(2)
    if os.environ.get("VPCSC_ISSUER_KEY"):
        LOG.warning("%s", LEGACY_ENV_NOTE)
    args = parse_args(raw_argv)

    try:
        issuer_key_file = args.issuer_key_file or ensure_default_key_file()
    except RuntimeError as exc:
        LOG.error("%s", exc)
        sys.exit(2)

    def _stop(_signum, _frame):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)

    try:
        card = VirtualNtag424Transport(
            uid_hex=args.uid,
            url_base=args.url_base,
            version=args.version,
            start_counter=args.start_counter,
            error_model=args.error_model,
            timeout_seconds=args.timeout_seconds,
            fresh=args.fresh,
            mac_input_offset=args.mac_input_offset,
            state_file=args.state_file,
            issuer_key_file=issuer_key_file,
            node_bin=args.node,
        )
    except (RuntimeError, ValueError) as exc:
        # The bridge has said why, in one line on this process's standard error.
        LOG.error("the model bridge could not be started: %s", exc)
        sys.exit(2)
    try:
        vicc = VirtualICC(datasetfile=None, card_type="cryptoflex", host=args.host, port=args.port)
        card.vicc = vicc
        vicc.os = card
        LOG.info(
            "virtual_ntag424 serving UID=%s port=%d (0x%04X) fresh=%s error_model=%s url_base=%s",
            args.uid, args.port, args.port, args.fresh, args.error_model, args.url_base,
        )
        vicc.run()
    except (KeyboardInterrupt, SystemExit, ConnectionResetError, BrokenPipeError):
        pass
    finally:
        card.close()


if __name__ == "__main__":
    main()
