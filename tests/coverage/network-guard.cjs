"use strict";
// Preloaded into every child process the coverage tests spawn
// (NODE_OPTIONS=--require=<this file>). Makes a real network call impossible
// from that child whatever the host's network allows. The tests also run their
// children under `unshare -rn` and closed-loopback proxy variables when the
// host has unprivileged network namespaces.
const MARKER = "BCW_TEST_NETWORK_GUARD";
const net = require("node:net");

function blocked(what) {
  const err = new Error(`${MARKER}: ${what} is disabled by the coverage test network guard`);
  err.code = "ETESTNETGUARD";
  throw err;
}

net.Socket.prototype.connect = function blockedConnect() {
  return blocked("net.Socket#connect");
};
net.connect = function blockedConnect() {
  return blocked("net.connect");
};
net.createConnection = function blockedCreateConnection() {
  return blocked("net.createConnection");
};
