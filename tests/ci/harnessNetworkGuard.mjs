// The network guard of the harness preloads under tests/ci. A preload answers a script's fetch calls from a list;
// this refuses the other entry points to the network, so that a script under test cannot reach any host, production
// included, whether it asks through `require`, a default import or a named import, and it can start neither a thread
// nor a process.
//
//   guardNetwork(label)   installs the guard. A refused call throws `<label>: a real network call was attempted (<entry point>)`.
//
// Limit: a preload intercepts only Node.js APIs, and `process.binding` with them, so no connection and no listener
// can be made below the modules above. It cannot stop a non-Node binary or a native addon that makes a socket call
// of its own, nor the listener the inspector opens natively; the scripts it guards start none of them.

import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import childProcess from "node:child_process";
import workerThreads from "node:worker_threads";
import dgram from "node:dgram";
import { syncBuiltinESMExports } from "node:module";

/**
 * @param {string} label names the harness in the message, e.g. `live-smoke harness`
 */
export function guardNetwork(label) {
  // A plain function, so that it refuses under `new` as well.
  const refuse = (what) => function refused() {
    throw new Error(`${label}: a real network call was attempted (${what})`);
  };
  // Sockets, in every module that opens one.
  net.Socket.prototype.connect = refuse("net.Socket.connect");
  net.Server.prototype.listen = refuse("net.Server.listen");
  for (const name of ["createConnection", "connect"]) net[name] = refuse(`net.${name}`);
  tls.connect = refuse("tls.connect");
  for (const name of ["request", "get"]) {
    http[name] = refuse(`http.${name}`);
    https[name] = refuse(`https.${name}`);
  }
  // Datagrams.
  dgram.createSocket = refuse("dgram.createSocket");
  // Names: every function both modules hold, the Resolver classes included.
  for (const [name, methods] of [["dns", dns], ["dns.promises", dnsPromises]]) {
    for (const method of Object.keys(methods)) {
      if (typeof methods[method] === "function") methods[method] = refuse(`${name}.${method}`);
    }
  }
  // Another thread or process would have the real modules.
  workerThreads.Worker = refuse("worker_threads.Worker");
  for (const name of ["spawn", "exec", "execFile", "fork", "spawnSync", "execSync", "execFileSync"]) {
    childProcess[name] = refuse(`child_process.${name}`);
  }
  // What a socket is made from, for code that goes below the modules above.
  process.binding = refuse("process.binding");
  // What a named import resolves to follows the modules above.
  syncBuiltinESMExports();
}
