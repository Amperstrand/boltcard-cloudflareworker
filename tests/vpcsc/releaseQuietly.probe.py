#!/usr/bin/env python3
"""Probe of tools/vpcsc/roundtrip.py for tests/vpcsc/roundtripScript.test.ts.

Prints one JSON document: what Python would report as "Exception ignored" when
a connection to a pcscd that is gone is dropped, as pyscard leaves it and after
release_quietly(). Two connections are tried, each bare and as a reader hands
it back:

  double        ConnectionWhoseDaemonIsGone, which follows the three methods of
                pyscard's PCSCCardConnection that are on this path (__del__,
                release, disconnect)
  real_pyscard  the pyscard class itself, when this interpreter can import it;
                null otherwise

A reader's createConnection() does not hand back that class. It hands back a
decorator with no __del__ whose calls go to a component (pyscard 2.3.1,
PCSCReader.py:123 and CardConnectionDecorator.py). The "_decorated" outcomes
wrap each connection the same way: releasing the decorator is not releasing
what its __del__ will speak for.

The real class is built without a pcscd: its context call is replaced and its
card handle is a number no daemon ever issued. No reader stack is contacted;
PCSCLITE_CSOCK_NAME names a socket that does not exist, so that the client
library cannot reach the host's own pcscd either.

Usage: python3 tests/vpcsc/releaseQuietly.probe.py <path to roundtrip.py>
"""

import gc
import importlib.util
import importlib.metadata
import json
import os
import sys
import tempfile


def load_roundtrip(path):
    spec = importlib.util.spec_from_file_location("roundtrip_under_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def unraisable_during(action):
    """The exceptions Python would report as "Exception ignored" while `action` runs."""
    seen = []
    previous = sys.unraisablehook

    def hook(unraisable):
        seen.append(f"{unraisable.exc_type.__name__}: {unraisable.exc_value}")

    sys.unraisablehook = hook
    try:
        action()
        gc.collect()
    finally:
        sys.unraisablehook = previous
    return seen


class ConnectionWhoseDaemonIsGone:
    """PCSCCardConnection after its pcscd stopped, reduced to the path __del__ takes.

    Mirrors pyscard 2.3.1 (PCSCCardConnection.py): __del__ calls release();
    release() calls disconnect() while the context is set and then asks the
    daemon to release the context; disconnect() drops the card handle and raises
    when the daemon did not answer. pyscard clears the context only once its
    release answered, so with the daemon gone it stays set for the next call.
    """

    def __init__(self):
        self.hcard = 1
        self.hcontext = 1

    def release(self):
        if self.hcontext is not None:
            self.disconnect()
            raise RuntimeError("Failed to release context: Service not available.")

    def disconnect(self):
        if self.hcard is not None:
            self.hcard = None
            raise RuntimeError("Failed to disconnect: Service not available.")

    def __del__(self):
        self.release()


class DecoratedConnection:
    """What a reader's createConnection() hands back, reduced to what this path touches.

    Mirrors pyscard 2.3.1 CardConnectionDecorator: it keeps the connection in
    `component` and has no __del__ of its own.
    """

    def __init__(self, component):
        self.component = component

    def release(self):
        self.component.release()

    def disconnect(self):
        self.component.disconnect()


def outcomes(module, make):
    def dropped_as_is():
        connection = make()
        del connection

    def dropped_after_quiet_release():
        connection = make()
        module.release_quietly(connection)
        del connection

    return {
        "dropped_as_is": unraisable_during(dropped_as_is),
        "dropped_after_quiet_release": unraisable_during(dropped_after_quiet_release),
    }


def real_pyscard_outcome(module):
    try:
        import smartcard.pcsc.PCSCCardConnection as pcsc
    except ImportError:
        return None

    def make():
        pcsc.SCardEstablishContext = lambda scope: (0, 1)
        connection = pcsc.PCSCCardConnection(None)
        connection.hcard = 1
        connection.disposition = pcsc.SCARD_RESET_CARD
        return connection

    try:
        from smartcard.CardConnectionDecorator import CardConnectionDecorator
    except ImportError:
        return None

    def make_decorated():
        return CardConnectionDecorator(make())

    result = outcomes(module, make)
    result["decorated"] = outcomes(module, make_decorated)
    try:
        result["version"] = importlib.metadata.version("pyscard")
    except importlib.metadata.PackageNotFoundError:
        result["version"] = None
    return result


def main():
    roundtrip_path = os.path.abspath(sys.argv[1])
    scratch = tempfile.mkdtemp(prefix="bcw-vpcsc-release-")
    os.environ["PCSCLITE_CSOCK_NAME"] = os.path.join(scratch, "no-pcscd", "pcscd.comm")
    module = load_roundtrip(roundtrip_path)

    document = {
        "roundtrip": roundtrip_path,
        "double": outcomes(module, ConnectionWhoseDaemonIsGone),
        "decorated_double": outcomes(module, lambda: DecoratedConnection(ConnectionWhoseDaemonIsGone())),
        "real_pyscard": real_pyscard_outcome(module),
    }
    print(json.dumps(document))


if __name__ == "__main__":
    main()
