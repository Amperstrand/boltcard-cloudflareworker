"""Read-only reader of the real card through the bench's ACR1252: reads only, never writes.

The reader sits on the bench host and pyscard runs there. The program sent over ssh is
assembled from functions of this module, so what runs on the bench host is the code under test.

The contactless slot is found by its name (``ACR1252`` and ``PICC`` must occur in it), never
by position. The card's identifier is the UID in its GET VERSION answer. The stored message
is read over ISO-DEP: SELECT the NDEF application, the capability container and the NDEF file,
then READ BINARY in 16-byte chunks. That is the read path of the proven boltwipe driver
(design taken, no text) and of this repository's pcscd bridge. Two other forms were tried by
hand on this reader and rejected: the direct passthrough with a reader-to-tag prefix and the
block read by page. Neither is sent here. The specifications the commands come from are cited
beside the command constants.

Every APDU passes a read-only allow-list before it is transmitted, so a later change cannot
turn this reader into a writer. Nothing here authenticates: only a failed authentication feeds
the card's lockout counter, and no key is ever sent.

Full card identifiers never reach evidence. They are masked by this module; a run that wants
them kept can name a protected file outside the checkout.

This module also carries the login page's rule for a tag's address (``static/js/nfc.js``,
``extractNdefUrl``): the page keeps an address only when it starts with ``https://``,
``lnurlw://`` or ``lnurlp://``. ``check_tap_address`` decodes a stored message with that rule
before the board presents the card, and refuses the card when the page would drop its address.
The rule reads what the page reads: URI records, absolute-URI records (whose TYPE is the
address) and text records.
"""

from __future__ import annotations

import hashlib
import inspect
import json
import os
import re
import shlex
import subprocess
import textwrap
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .bench import DEFAULT_ACR_PLACE, DEFAULT_BENCH_HOST, LabgridClient, PlaceBusyError

READER_NAME_PARTS = ("ACR1252", "PICC")
DEFAULT_IDENTIFIERS_MODE = 0o600
MAX_MESSAGE_BYTES = 4096
CHUNK_BYTES = 16
MAX_UID_HEX = 32
_HEX_RE = re.compile(r"\A(?:[0-9A-Fa-f]{2})+\Z")

# Where the commands below come from:
#
# - NFC Forum, "Type 4 Tag Specification", version 1.2 (Technical Specification Release 2021),
#   https://nfc-forum.org/build/specifications/type-4-tag-specification/ : the NDEF application
#   (AID D2 76 00 00 85 01 01, selected by name), the capability container file (E1 03) and the
#   NDEF file (E1 04), each selected by file identifier, and READ BINARY (00 B0).
# - NXP Semiconductors, "NTAG 424 DNA", data sheet NT4H2421Gx,
#   https://www.nxp.com/docs/en/data-sheet/NT4H2421Gx.pdf : GET VERSION (90 60 00 00 00), whose
#   answer carries the UID this module reports, and MORE DATA (90 AF 00 00 00), the command for
#   the frames of that answer after the first.
#
# The NFC Forum page was read on 2026-12-14; the specification itself is sold from that page and
# was not read here. The NXP address did not answer this host that day (HTTP 404), so the
# document's revision is not stated. Neither document is where these constants were taken from:
# they are what the proven readers send on this bench, and the tests pin them. MORE_DATA is a
# command to the card, not the reader's: the card answers GET VERSION in three frames, with status
# 91 AF while more is to follow, and the reader sends MORE_DATA for each frame after the first
# (`read_identifier`).
NDEF_APPLICATION = (0xD2, 0x76, 0x00, 0x00, 0x85, 0x01, 0x01)
CC_FILE_ID = (0xE1, 0x03)
NDEF_FILE_ID = (0xE1, 0x04)
SW_OK = (0x90, 0x00)
SELECT_APPLICATION = (0x00, 0xA4, 0x04, 0x00, 0x07) + NDEF_APPLICATION + (0x00,)
SELECT_CC = (0x00, 0xA4, 0x00, 0x00, 0x02) + CC_FILE_ID + (0x00,)
SELECT_NDEF = (0x00, 0xA4, 0x00, 0x00, 0x02) + NDEF_FILE_ID + (0x00,)
GET_VERSION = (0x90, 0x60, 0x00, 0x00, 0x00)
MORE_DATA = (0x90, 0xAF, 0x00, 0x00, 0x00)
READ_BINARY = (0x00, 0xB0)
# NFC Forum URI record identifier codes, the table the page decodes with (static/js/nfc.js), as the
# NFC Forum's "URI Record Type Definition" lists them. A code outside it leaves the whole payload as
# the address.
URI_PREFIXES = (
    "",
    "http://www.",
    "https://www.",
    "http://",
    "https://",
    "tel:",
    "mailto:",
    "ftp://anonymous:anonymous@",
    "ftp://ftp.",
    "ftps://",
    "sftp://",
    "smb://",
    "nfs://",
    "ftp://",
    "dav://",
    "news:",
    "telnet://",
    "imap:",
    "rtsp://",
    "urn:",
    "pop:",
    "sip:",
    "sips:",
    "tftp:",
    "btspp://",
    "btl2cap://",
    "btgoep://",
    "tcpobex://",
    "irdaobex://",
    "file://",
    "urn:epc:id:",
    "urn:epc:tag:",
    "urn:epc:pat:",
    "urn:epc:raw:",
    "urn:epc:",
    "urn:nfc:",
)
# What the login page accepts at the start of a tap's address (static/js/login.js, extractNdefUrl), without case.
ACCEPTED_TAP_SCHEMES = ("https://", "lnurlw://", "lnurlp://")
# The same three, as a sentence gives them.
ACCEPTED_TAP_SCHEMES_TEXT = "https://, lnurlw:// and lnurlp://"
# What the page reports to the Worker when no record's address starts with one of them.
PAGE_REFUSAL_MARKER = "NDEF URL extraction failed"
# The fix for a card whose address the page refuses: the burn command of the real-card mode, with its placeholders.
TAP_ADDRESS_FIX = (
    "reburn the card with an https template (bolty-cli burn --issuer-key <key> "
    "--url 'https://<host>/?p={picc:uid+ctr}&c={mac}' --confirm-uid <uid>)"
)
_NAMED_TYPE_RE = re.compile(r"\A[A-Za-z0-9.+-/]{1,32}\Z")

CHECKOUT_ROOT = Path(__file__).resolve().parents[2]


class AcrReadError(RuntimeError):
    """Base error of the card reader; ``reason`` is its stable code."""

    reason = "acr_error"


class ReaderNotFoundError(AcrReadError):
    reason = "reader_not_found"


class ReaderAmbiguousError(AcrReadError):
    reason = "reader_ambiguous"


class NoCardError(AcrReadError):
    reason = "no_card"


class CardReadError(AcrReadError):
    reason = "card_read_failed"


class RefusedApduError(AcrReadError):
    reason = "refused_apdu"


class AcrUnavailableError(AcrReadError):
    reason = "no_pyscard"


class CardAddressRefusedError(AcrReadError):
    """The card's stored message carries an address the page refuses, so no tap can arrive.

    The sentence names the cause and the fix. The address itself is never in it: ``address`` is
    its description for evidence (origin and path kept, every query value a length and a fingerprint).
    """

    reason = "card_address_refused"

    def __init__(self, message: str, *, address: str = "") -> None:
        super().__init__(message)
        self.address = address


_ERROR_CLASSES = {
    cls.reason: cls
    for cls in (ReaderNotFoundError, ReaderAmbiguousError, NoCardError, CardReadError, RefusedApduError, AcrUnavailableError)
}


def find_contactless_reader(names, must_contain):
    """The contactless slot among the reader names: by name, never by position."""
    matches = [name for name in names if all(part in name for part in must_contain)]
    if not matches:
        raise ReaderNotFoundError("no contactless reader by name among %d reader(s)" % len(names))
    if len(matches) > 1:
        raise ReaderAmbiguousError("%d readers carry the contactless name" % len(matches))
    return matches[0]


def guard_read_only(apdu):
    """Refuse any APDU that is not one of the read commands this module sends."""
    a = tuple(int(byte) & 0xFF for byte in apdu)
    if a in (SELECT_APPLICATION, SELECT_CC, SELECT_NDEF, GET_VERSION, MORE_DATA):
        return
    if len(a) == 5 and a[:2] == READ_BINARY and 1 <= a[4] <= CHUNK_BYTES:
        return
    raise RefusedApduError("refused an APDU that is not on the read-only allow-list")


def _exchange(conn, apdu):
    guard_read_only(apdu)
    data, sw1, sw2 = conn.transmit(list(apdu))
    return bytes(int(byte) & 0xFF for byte in data), (int(sw1) & 0xFF, int(sw2) & 0xFF)


def read_identifier(conn):
    """UID from the card's GET VERSION answer: three frames, the UID in the last; None if the card does not."""
    frames = []
    for apdu, want in ((GET_VERSION, (0x91, 0xAF)), (MORE_DATA, (0x91, 0xAF)), (MORE_DATA, (0x91, 0x00))):
        data, sw = _exchange(conn, apdu)
        if sw != want:
            return None
        frames.append(data)
    return frames[2][:7].hex() if len(frames[2]) >= 7 else None


def read_stored_message(conn):
    """The NDEF message stored on the card: NDEF application, capability container, NDEF file, READ BINARY."""
    for apdu, label in ((SELECT_APPLICATION, "NDEF application"), (SELECT_CC, "capability container"), (SELECT_NDEF, "NDEF file")):
        _, sw = _exchange(conn, apdu)
        if sw != SW_OK:
            raise CardReadError("the card did not select its %s (SW %02X%02X)" % (label, sw[0], sw[1]))
    header, sw = _exchange(conn, READ_BINARY + (0x00, 0x00, 0x02))
    if sw != SW_OK or len(header) != 2:
        raise CardReadError("the card did not return the length of its NDEF message")
    length = (header[0] << 8) | header[1]
    if length == 0:
        raise CardReadError("the NDEF message on the card is empty")
    if length > MAX_MESSAGE_BYTES:
        raise CardReadError("the NDEF message on the card is longer than %d bytes" % MAX_MESSAGE_BYTES)
    message = bytearray()
    while len(message) < length:
        want = min(CHUNK_BYTES, length - len(message))
        offset = 2 + len(message)
        data, sw = _exchange(conn, READ_BINARY + ((offset >> 8) & 0xFF, offset & 0xFF, want))
        if sw != SW_OK or len(data) != want:
            raise CardReadError("READ BINARY failed at offset %d (SW %02X%02X, %d of %d bytes)" % (offset, sw[0], sw[1], len(data), want))
        message += data
    return bytes(message)


def _ndef_records(raw):
    """(format, type name, identifier, payload) of every record of an NDEF message, in order.

    The list ends at the record marked as the last of the message, or at the first record that is cut short.
    """
    data = bytes(raw)
    records = []
    offset = 0
    while offset + 2 <= len(data):
        header = data[offset]
        type_length = data[offset + 1]
        if header & 0x10:
            if offset + 3 > len(data):
                break
            payload_length = data[offset + 2]
            offset += 3
        else:
            if offset + 6 > len(data):
                break
            payload_length = int.from_bytes(data[offset + 2:offset + 6], "big")
            offset += 6
        id_length = 0
        if header & 0x08:
            if offset >= len(data):
                break
            id_length = data[offset]
            offset += 1
        end = offset + type_length + id_length + payload_length
        if end > len(data):
            break
        start = offset + type_length
        records.append(
            (
                header & 0x07,
                data[offset:offset + type_length],
                data[start:start + id_length],
                data[start + id_length:end],
            )
        )
        offset = end
        if header & 0x40:
            break
    return records


def _utf8(data):
    """Bytes as the page's TextDecoder gives them: UTF-8 with what cannot be decoded replaced, a leading mark left out."""
    return data.decode("utf-8", "replace").removeprefix("\ufeff")


def _decode_uri_record(payload):
    """A URI record's payload as the page decodes it: the prefix of its identifier code, or all of it for an unknown code."""
    code = payload[0]
    if code < len(URI_PREFIXES):
        return URI_PREFIXES[code] + _utf8(payload[1:])
    return _utf8(payload)


def parse_ndef_uri(raw):
    """Address of the first URI record of an NDEF message, or None when there is none before a record cut short."""
    for tnf, type_name, _record_id, payload in _ndef_records(raw):
        if tnf == 0x01 and type_name == b"U" and payload:
            return _decode_uri_record(payload)
    return None


# An absolute-URI record (type name format 3) carries the address in its TYPE: the NFC Forum's rule for that
# record, so its type is not a type name. Web NFC hands it to the page as recordType "absolute-url" with
# `id` = TYPE, and the page reads `record.id || <payload as text>` (static/js/nfc.js). A card whose address
# is such a record is read by the page, and is read the same way here. The mapping is the Web NFC
# specification's and is what the parity run uses; Chrome itself was not run against it.
def _page_record_text(tnf, type_name, _record_id, payload):
    """What the page makes of one record: a URI record by its code, an absolute-URI record by its type with its
    payload as the fallback, a text record's text."""
    if tnf == 0x01 and type_name == b"U":
        return _decode_uri_record(payload) if payload else ""
    if tnf == 0x03:
        return _utf8(type_name or payload)
    if tnf == 0x01 and type_name == b"T" and payload:
        language_length = payload[0] & 0x3F
        if len(payload) > language_length + 1:
            text = _utf8(payload[language_length + 1 :])
            if "://" in text:
                return text
        return _utf8(payload)
    return ""


def _page_candidates(raw):
    """(kind, text) of every record the login page looks at, decoded as its extractNdefUrl does, in order."""
    found = []
    for tnf, type_name, record_id, payload in _ndef_records(raw):
        if tnf == 0x01 and type_name == b"U" and payload:
            kind = "url"
        elif tnf == 0x03 and (type_name or payload):
            kind = "absolute-url"
        elif tnf == 0x01 and type_name == b"T" and payload:
            kind = "text"
        else:
            continue
        found.append((kind, _page_record_text(tnf, type_name, record_id, payload)))
    return found


def page_tap_addresses(raw):
    """The addresses the login page would look at in an NDEF message, in order."""
    return [text for _kind, text in _page_candidates(raw) if text]


def _record_kinds(raw):
    """The records of a message for a sentence: type names that read as names; nothing else of the card."""
    kinds = []
    for _tnf, type_name, _record_id, payload in _ndef_records(raw):
        name = type_name.decode("ascii", "replace")
        if not type_name:
            name = "no type"
        elif not _NAMED_TYPE_RE.match(name):
            name = "unnamed"
        if not payload:
            name += " (empty)"
        kinds.append(name)
    return ", ".join(kinds) if kinds else "none that could be read"


def check_tap_address(raw):
    """The address the login page would act on, or ``CardAddressRefusedError``: the cause and the fix, never the address.

    A card whose address starts with anything but https://, lnurlw:// or lnurlp:// reaches the page, which
    reports "NDEF URL extraction failed" and sends no tap; such a run can only end "no tap observed". It is
    stopped here instead, before the card is presented.
    """
    candidates = _page_candidates(raw)
    for _kind, address in candidates:
        if address.lower().startswith(ACCEPTED_TAP_SCHEMES):
            return address
    rule = f"it accepts {ACCEPTED_TAP_SCHEMES_TEXT} only, reports '{PAGE_REFUSAL_MARKER}' and sends no tap"
    if not candidates:
        raise CardAddressRefusedError(
            "the card's stored message carries no address the login page could read "
            f"(records: {_record_kinds(raw)}); {TAP_ADDRESS_FIX}"
        )
    kind, first = candidates[0]
    if kind == "text":
        raise CardAddressRefusedError(
            "the card's stored message carries a text record without an address the login page accepts "
            f"({rule}); {TAP_ADDRESS_FIX}"
        )
    described = describe_url(first)
    cause = "a plain-http address" if first.lower().startswith("http://") else "an address the login page does not accept"
    raise CardAddressRefusedError(
        f"the card's stored message carries {cause} ({described}), which the login page refuses: {rule}; {TAP_ADDRESS_FIX}",
        address=described,
    )


def mask_identifier(uid_hex):
    """First and last bytes of a UID for evidence, the middle left out."""
    clean = re.sub(r"[^0-9A-Fa-f]", "", uid_hex)
    if len(clean) < 8:
        return ".."
    return clean[:4] + ".." + clean[-2:]


def describe_url(url):
    """An address for evidence: origin and path kept, every query value replaced by its length and a fingerprint."""
    base, sep, query = url.partition("?")
    if not sep:
        return base
    parts = []
    for pair in query.split("&"):
        name, eq, value = pair.partition("=")
        if not eq:
            parts.append(name)
        else:
            digest = hashlib.sha256(value.encode("utf-8")).hexdigest()[:8]
            parts.append(name + "(len=" + str(len(value)) + ", sha256=" + digest + ")")
    return base + "?" + "&".join(parts)


def _remote_acr_main():
    """Runs on the bench host: find the contactless slot, report the card, read its stored message when asked."""
    try:
        req = json.loads(sys.stdin.readline() or "{}")
    except ValueError:
        req = {}
    if not isinstance(req, dict):
        req = {}
    must_contain = list(req.get("must_contain") or READER_NAME_PARTS)
    try:
        from smartcard.Exceptions import CardConnectionException
        from smartcard.System import readers
    except Exception as exc:
        print(json.dumps({"ok": False, "reason": AcrUnavailableError.reason, "detail": type(exc).__name__}))
        return
    try:
        name = find_contactless_reader([str(reader) for reader in readers()], must_contain)
        reader = next(reader for reader in readers() if str(reader) == name)
        conn = reader.createConnection()
        try:
            conn.connect()
        except CardConnectionException:
            print(json.dumps({"ok": False, "reason": NoCardError.reason, "reader": name}))
            return
        try:
            result = {"ok": True, "reader": name, "uid_hex": read_identifier(conn) or ""}
            if req.get("message"):
                try:
                    result["message_hex"] = read_stored_message(conn).hex()
                except AcrReadError as exc:
                    result["message_error"] = str(exc)
            print(json.dumps(result))
        finally:
            conn.disconnect()
    except AcrReadError as exc:
        print(json.dumps({"ok": False, "reason": exc.reason, "detail": str(exc)}))
    except Exception as exc:
        print(json.dumps({"ok": False, "reason": "acr_error", "detail": type(exc).__name__}))


_REMOTE_HEADER = (
    "import hashlib, json, re, sys\n\n\n"
    + "\n".join(
        f"{name} = {globals()[name]!r}"
        for name in (
            "NDEF_APPLICATION",
            "CC_FILE_ID",
            "NDEF_FILE_ID",
            "SW_OK",
            "SELECT_APPLICATION",
            "SELECT_CC",
            "SELECT_NDEF",
            "GET_VERSION",
            "MORE_DATA",
            "READ_BINARY",
            "URI_PREFIXES",
            "MAX_MESSAGE_BYTES",
            "CHUNK_BYTES",
            "READER_NAME_PARTS",
        )
    )
    + "\n\n\n"
)
_SHIPPED = (
    AcrReadError,
    ReaderNotFoundError,
    ReaderAmbiguousError,
    NoCardError,
    CardReadError,
    RefusedApduError,
    AcrUnavailableError,
    find_contactless_reader,
    guard_read_only,
    _exchange,
    read_identifier,
    read_stored_message,
    _ndef_records,
    _decode_uri_record,
    parse_ndef_uri,
    _remote_acr_main,
)


def remote_acr_script() -> str:
    """The reader program for the bench host, assembled from this module's own functions."""
    parts = [_REMOTE_HEADER]
    for member in _SHIPPED:
        parts.append(textwrap.dedent(inspect.getsource(member)).rstrip() + "\n\n")
    parts.append("_remote_acr_main()\n")
    return "".join(parts)


@dataclass(frozen=True)
class CardRead:
    """One read of the real card: masked for evidence, the stored message kept for the board."""

    reader: str
    uid_hex: str
    message_hex: str = ""
    message_error: str = ""

    @property
    def masked_uid(self) -> str:
        return mask_identifier(self.uid_hex) if self.uid_hex else "not read"

    @property
    def message_bytes(self) -> int:
        return len(self.message_hex) // 2

    @property
    def report(self) -> str:
        text = f"card on {self.reader}: identifier {self.masked_uid}"
        if self.message_hex:
            uri = parse_ndef_uri(bytes.fromhex(self.message_hex))
            text += f"; stored message {self.message_bytes} bytes"
            text += f" ({describe_url(uri)})" if uri else " (no URI record)"
        elif self.message_error:
            text += f"; stored message not read ({self.message_error})"
        return text


def acr_error_from(event: Mapping[str, Any]) -> AcrReadError:
    """The error class a reader failure maps to, with its sentence."""
    reason = str(event.get("reason") or "acr_error")
    detail = str(event.get("detail") or "")
    messages = {
        ReaderNotFoundError.reason: "no ACR1252 contactless reader on the bench host (reader name containing "
        + " and ".join(READER_NAME_PARTS)
        + ")",
        ReaderAmbiguousError.reason: "two contactless readers match; pass --acr-reader-match to name one",
        NoCardError.reason: "no card on the ACR1252 contactless field",
        AcrUnavailableError.reason: "pyscard is not installed on the bench host",
    }
    if reason in messages:
        suffix = f" ({detail})" if detail else ""
        return _ERROR_CLASSES[reason](messages[reason] + suffix)
    return _ERROR_CLASSES.get(reason, AcrReadError)(detail or reason)


def checkout_path(path: str | Path) -> bool:
    """True when a path lies inside this checkout (full identifiers are never written there)."""
    try:
        resolved = Path(path).resolve()
    except OSError:
        return True
    return resolved == CHECKOUT_ROOT or CHECKOUT_ROOT in resolved.parents


class AcrCardReader:
    """Coordinator side: runs the read program on the bench host and keeps identifiers out of evidence.

    The ACR labgrid place is only ever looked at, read-only: the reader is shared and this
    class never acquires it. A holder of the place stops the run, naming the holder.
    """

    def __init__(
        self,
        *,
        host: str | None = None,
        user: str | None = None,
        ssh_bin: str = "ssh",
        python_bin: str = "python3",
        labgrid_client: LabgridClient | None = None,
        acr_place: str = DEFAULT_ACR_PLACE,
        must_contain: Sequence[str] = READER_NAME_PARTS,
        identifiers_file: str | Path | None = None,
        timeout_s: float = 30.0,
        env: Mapping[str, str] | None = None,
    ) -> None:
        self.host = host or os.environ.get("HIL_BENCH_HOST") or DEFAULT_BENCH_HOST
        self.user = user or os.environ.get("HIL_SSH_USER") or "root"
        self.ssh_bin = ssh_bin
        self.python_bin = python_bin
        self.labgrid_client = labgrid_client
        self.acr_place = acr_place
        self.must_contain = tuple(must_contain) or READER_NAME_PARTS
        self.identifiers_file = Path(identifiers_file) if identifiers_file else None
        self.timeout_s = timeout_s
        self._env = dict(env) if env is not None else None
        self.last_read: CardRead | None = None

    @property
    def target(self) -> str:
        return f"{self.user}@{self.host}"

    def _argv(self) -> list[str]:
        remote = shlex.join([self.python_bin, "-c", remote_acr_script()])
        return [self.ssh_bin, "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", self.target, remote]

    def check_available(self) -> None:
        """Read-only: the reader's place must be free; a holder of it stops the run."""
        if self.labgrid_client is not None and self.acr_place:
            holder = self.labgrid_client.place_holder(self.acr_place)
            if holder:
                raise PlaceBusyError(self.acr_place, holder, "required to read the real card")

    def read(self, *, message: bool = False) -> CardRead:
        """One read of the card on the reader: the identifier, and the stored message when asked."""
        self.check_available()
        request = {"must_contain": list(self.must_contain), "message": bool(message)}
        run_env = os.environ.copy()
        if self._env:
            run_env.update(self._env)
        try:
            proc = subprocess.run(
                self._argv(),
                input=json.dumps(request) + "\n",
                capture_output=True,
                encoding="utf-8",
                errors="replace",
                timeout=self.timeout_s,
                check=False,
                env=run_env,
            )
        except OSError as exc:
            raise AcrReadError(f"cannot start {self.ssh_bin} ({type(exc).__name__})") from exc
        except subprocess.TimeoutExpired as exc:
            raise AcrReadError(f"the reader program on {self.target} did not answer within {self.timeout_s:.0f}s") from exc
        event = _last_json(proc.stdout)
        if event is None:
            raise AcrReadError(f"no answer from the reader program on the bench host (ssh exit {proc.returncode})")
        if not event.get("ok"):
            raise acr_error_from(event)
        read = CardRead(
            reader=str(event.get("reader") or ""),
            uid_hex=str(event.get("uid_hex") or "").lower(),
            message_hex=str(event.get("message_hex") or "").lower(),
            message_error=str(event.get("message_error") or ""),
        )
        if (
            len(read.uid_hex) > MAX_UID_HEX
            or (read.uid_hex and not _HEX_RE.match(read.uid_hex))
            or (read.message_hex and not _HEX_RE.match(read.message_hex))
        ):

            raise AcrReadError("the reader program returned something that is not a card identifier and message")
        if message and not read.message_hex:
            raise CardReadError(f"the card's stored message was not read ({read.message_error or 'empty answer'})")
        self.last_read = read
        self._record_identifier(read)
        return read

    def read_stored_message_hex(self) -> str:
        """The stored message as hex for ``nfc ndef``; the card is read again for every presentation."""
        return self.read(message=True).message_hex

    def _record_identifier(self, read: CardRead) -> None:
        """Append the full identifier to the protected file a run named, never inside the checkout."""
        if self.identifiers_file is None or not read.uid_hex:
            return
        if checkout_path(self.identifiers_file):
            raise AcrReadError("the card identifiers file must lie outside the checkout")
        self.identifiers_file.parent.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        fd = os.open(self.identifiers_file, os.O_APPEND | os.O_CREAT | os.O_WRONLY, DEFAULT_IDENTIFIERS_MODE)
        try:
            os.write(fd, f"{stamp}  {read.uid_hex}  {read.masked_uid}\n".encode("utf-8"))
        finally:
            os.close(fd)


def _last_json(text: str) -> dict[str, Any] | None:
    """The last JSON object printed by the reader program (pyscard may print before it)."""
    found: dict[str, Any] | None = None
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict):
            found = event
    return found
