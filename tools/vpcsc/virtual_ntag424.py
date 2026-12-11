#!/usr/bin/env python3
"""virtual_ntag424.py — NTAG 424 DNA Type-4-Tag NDEF emulator over vsmartcard vpcd.

Serves the NFC Forum Type-4-Tag NDEF application (SELECT NDEF AID D2760000850101 ->
SELECT CC E103 -> READ BINARY -> SELECT NDEF E104 -> READ BINARY) to a real pcscd
instance via libifdvpcd.so. On every SELECT of the NDEF file, regenerates the
boltcard SUN p=/c= parameters with an incrementing counter (mimicking SDMReadCtr).

Supports selectable error models via --error-model or VPCSC_ERROR_MODEL:
  none                  Normal T4T NDEF card (default)
  card_removed_mid_read Disconnects vpcd transport after SELECT NDEF AID
  malformed_cc          Serves a Capability Container without a 0x04 NDEF TLV
  truncated_ndef        Serves an NDEF file truncated before NLEN bytes
  unexpected_sw         Returns SW=6F00 on SELECT NDEF file
  stale_handle          Resets selected file state so READ BINARY returns SW=6985
  timeout               Blocks on NDEF READ BINARY to simulate an unresponsive card
"""

import argparse
import logging
import os
import signal
import sys
import time

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

import sun  # noqa: E402
from virtualsmartcard.VirtualSmartcard import Iso7816OS, VirtualICC  # noqa: E402

LOG = logging.getLogger("virtual_ntag424")

NDEF_AID = bytes.fromhex("D2760000850101")
FID_CC = 0xE103
FID_NDEF = 0xE104

# Standard T4T Capability Container (15 bytes):
# CCLEN=0x000F, Mapping v2.0 (0x20), MLe=0x003B, MLc=0x0034,
# NDEF File Control TLV: T=0x04, L=0x06, FID=0xE104, MaxSize=0x00FF, Read=0x00, Write=0xFF
CC_VALID = bytes.fromhex("000F20003B00340406E10400FF00FF")
assert CC_VALID[7] == 0x04 and ((CC_VALID[9] << 8) | CC_VALID[10]) == FID_NDEF and len(CC_VALID) == 15

# Malformed CC: TLV tag 0xFF instead of 0x04
CC_MALFORMED = bytes.fromhex("000F20003B0034FF06E10400FF00FF")

CARD_ERROR_MODELS = (
    "none",
    "card_removed_mid_read",
    "malformed_cc",
    "truncated_ndef",
    "unexpected_sw",
    "stale_handle",
    "timeout",
)


class BoltNdefCard:
    """Minimal ISO 7816-4 / NFC Forum Type-4-Tag NDEF card served over vpcd."""

    def __init__(
        self,
        uid_hex: str,
        issuer_key_hex: str,
        url_base: str,
        version: int = 1,
        start_counter: int = 1,
        error_model: str = "none",
        timeout_seconds: float = 15.0,
    ):
        if error_model not in CARD_ERROR_MODELS:
            raise ValueError(f"Unknown card error model: {error_model!r}")
        self.uid_hex = uid_hex.upper()
        self.issuer_key_hex = issuer_key_hex
        self.version = version
        self.counter = start_counter
        self.url_base = url_base.rstrip("/") + "/"
        self.error_model = error_model
        self.timeout_seconds = timeout_seconds
        self.atr = Iso7816OS.makeATR(T=1, directConvention=True, TA1=0x13)
        self.app_selected = False
        self.current_file = None
        self.current_fid = None
        self.ndef_image = b""
        self.vicc = None

    def getATR(self):
        return self.atr

    def powerUp(self):
        self.app_selected = False
        self.current_file = None
        self.current_fid = None

    powerDown = reset = powerUp

    def execute(self, msg):
        apdu = bytes(msg)
        if len(apdu) < 4:
            return b"\x67\x00"  # wrong length
        cla, ins, p1, p2 = apdu[:4]
        if cla != 0x00:
            return b"\x6e\x00"  # CLA not supported
        if ins == 0xA4:  # SELECT
            lc = apdu[4] if len(apdu) > 4 else 0
            data = apdu[5:5 + lc] if len(apdu) >= 5 + lc else b""
            return self._select(p1, p2, data)
        if ins == 0xB0:  # READ BINARY
            le = apdu[4] if len(apdu) > 4 else 0
            return self._read_binary((p1 << 8) | p2, le)
        return b"\x6d\x00"  # INS not supported

    def _select(self, p1, p2, data):
        if p1 == 0x04:  # SELECT by AID
            if data[:len(NDEF_AID)] == NDEF_AID:
                self.app_selected = True
                self.current_file = None
                self.current_fid = None
                if self.error_model == "card_removed_mid_read":
                    LOG.warning("error_model=card_removed_mid_read: dropping vpcd connection after SELECT AID")
                    if self.vicc is not None and getattr(self.vicc, "sock", None) is not None:
                        try:
                            self.vicc.sock.close()
                        except Exception:
                            pass
                    raise ConnectionResetError("Simulated card removal mid-read")
                return b"\x90\x00"
            return b"\x6a\x82"  # application not found

        if p1 == 0x00 and p2 in (0x0C, 0x00) and len(data) == 2:  # SELECT FILE
            if not self.app_selected:
                return b"\x69\x85"  # conditions of use not satisfied
            fid = (data[0] << 8) | data[1]
            if fid == FID_CC:
                self.current_fid = FID_CC
                self.current_file = CC_MALFORMED if self.error_model == "malformed_cc" else CC_VALID
                return b"\x90\x00"
            if fid == FID_NDEF:
                if self.error_model == "unexpected_sw":
                    LOG.warning("error_model=unexpected_sw: returning SW=6F00 on SELECT NDEF")
                    return b"\x6f\x00"
                if self.error_model == "stale_handle":
                    LOG.warning("error_model=stale_handle: invalidating file state after SELECT NDEF")
                    self.app_selected = False
                    self.current_file = None
                    self.current_fid = None
                    return b"\x90\x00"
                self._regenerate_sdm()
                self.current_fid = FID_NDEF
                self.current_file = self.ndef_image
                return b"\x90\x00"
            return b"\x6a\x82"  # file not found

        return b"\x6a\x86"  # incorrect P1/P2

    def _regenerate_sdm(self):
        keys = sun.derive_keys(self.uid_hex, self.issuer_key_hex, self.version)
        k1, k2 = bytes.fromhex(keys["k1"]), bytes.fromhex(keys["k2"])
        uid = bytes.fromhex(self.uid_hex)
        p = sun.make_p(k1, uid, self.counter)
        c = sun.make_c(k2, uid, self.counter)
        url = f"{self.url_base}?p={p}&c={c}"
        img = sun.build_ndef_uri(url)
        if self.error_model == "truncated_ndef":
            LOG.warning("error_model=truncated_ndef: truncating NDEF image from %d to 10 bytes", len(img))
            img = img[:10]
        self.ndef_image = img
        LOG.info("SDM read ctr=%d p=%s.. c=%s", self.counter, p[:12], c)
        self.counter += 1

    def _read_binary(self, offset, le):
        if not self.app_selected or self.current_file is None:
            return b"\x69\x85"  # conditions of use not satisfied
        if self.error_model == "timeout" and self.current_fid == FID_NDEF:
            LOG.warning("error_model=timeout: sleeping %.1fs on NDEF READ BINARY", self.timeout_seconds)
            time.sleep(self.timeout_seconds)
            return b"\x6f\x00"
        length = le if le else 0xFF
        data = self.current_file[offset:offset + length]
        if not data:
            return b"\x6b\x00"  # wrong parameters (offset beyond EOF)
        return data + b"\x90\x00"


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description="Virtual NTAG 424 T4T NDEF card over vpcd")
    parser.add_argument("--uid", default=os.environ.get("VPCSC_UID", "04A39493CC8680"))
    parser.add_argument("--issuer-key", default=os.environ.get("VPCSC_ISSUER_KEY", "00000000000000000000000000000001"))
    parser.add_argument("--url-base", default=os.environ.get("VPCSC_URL_BASE", "http://127.0.0.1:8896"))
    parser.add_argument("--version", type=int, default=int(os.environ.get("VPCSC_KEY_VERSION", "1")))
    parser.add_argument("--start-counter", type=int, default=int(os.environ.get("VPCSC_START_COUNTER", "1")))
    parser.add_argument("--host", default=os.environ.get("VPCSC_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("VPCSC_PORT", "35990")))
    parser.add_argument("--error-model", default=os.environ.get("VPCSC_ERROR_MODEL", "none"), choices=CARD_ERROR_MODELS)
    parser.add_argument("--timeout-seconds", type=float, default=float(os.environ.get("VPCSC_TIMEOUT_SECONDS", "15.0")))
    return parser.parse_args(argv)


def main(argv=None):
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    args = parse_args(argv)

    def _stop(_signum, _frame):
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)

    card = BoltNdefCard(
        uid_hex=args.uid,
        issuer_key_hex=args.issuer_key,
        url_base=args.url_base,
        version=args.version,
        start_counter=args.start_counter,
        error_model=args.error_model,
        timeout_seconds=args.timeout_seconds,
    )
    vicc = VirtualICC(datasetfile=None, card_type="cryptoflex", host=args.host, port=args.port)
    card.vicc = vicc
    vicc.os = card
    LOG.info(
        "virtual_ntag424 serving UID=%s port=%d (0x%04X) error_model=%s url_base=%s",
        args.uid, args.port, args.port, args.error_model, args.url_base,
    )
    try:
        vicc.run()
    except (KeyboardInterrupt, SystemExit, ConnectionResetError, BrokenPipeError):
        pass


if __name__ == "__main__":
    main()
