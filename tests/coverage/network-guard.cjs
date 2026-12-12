"use strict";
// Preloaded into every child process the coverage tests spawn
// (NODE_OPTIONS=--require=<this file>). Blocks Node.js TCP/IPC (`node:net`),
// UDP (`node:dgram`), and DNS resolver (`node:dns`, `node:dns/promises`) APIs.
// Limit: a preload intercepts only Node.js JS network APIs in processes that
// keep NODE_OPTIONS; it cannot stop a non-Node binary, a native addon making
// direct syscalls, or a child that clears NODE_OPTIONS. Where the host allows
// unprivileged network namespaces, `guardedSpawn.mjs` adds `unshare -rn`
// alongside closed-loopback proxy variables to close the OS network layer too.
const MARKER = "BCW_TEST_NETWORK_GUARD";
const dgram = require("node:dgram");
const dns = require("node:dns");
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

dgram.createSocket = function blockedCreateSocket() {
  return blocked("dgram.createSocket");
};
dgram.Socket.prototype.send = function blockedUdpSend() {
  return blocked("dgram.Socket#send");
};
dgram.Socket.prototype.sendto = function blockedUdpSendto() {
  return blocked("dgram.Socket#sendto");
};
dgram.Socket.prototype.connect = function blockedUdpConnect() {
  return blocked("dgram.Socket#connect");
};
dgram.Socket.prototype.bind = function blockedUdpBind() {
  return blocked("dgram.Socket#bind");
};

const DNS_METHODS = [
  "lookup",
  "lookupService",
  "resolve",
  "resolve4",
  "resolve6",
  "resolveAny",
  "resolveCaa",
  "resolveCname",
  "resolveMx",
  "resolveNaptr",
  "resolveNs",
  "resolvePtr",
  "resolveSoa",
  "resolveSrv",
  "resolveTlsa",
  "resolveTxt",
  "reverse",
];

for (const method of DNS_METHODS) {
  if (typeof dns[method] === "function") {
    dns[method] = function blockedDns() {
      return blocked(`dns.${method}`);
    };
  }
  if (dns.promises && typeof dns.promises[method] === "function") {
    dns.promises[method] = async function blockedDnsPromise() {
      return blocked(`dns.promises.${method}`);
    };
  }
}

for (const name of Object.getOwnPropertyNames(dns.Resolver.prototype)) {
  if (name === "constructor") continue;
  if (typeof dns.Resolver.prototype[name] === "function") {
    dns.Resolver.prototype[name] = function blockedResolverMethod() {
      return blocked(`dns.Resolver#${name}`);
    };
  }
}

if (dns.promises && dns.promises.Resolver) {
  for (const name of Object.getOwnPropertyNames(dns.promises.Resolver.prototype)) {
    if (name === "constructor") continue;
    if (typeof dns.promises.Resolver.prototype[name] === "function") {
      dns.promises.Resolver.prototype[name] = async function blockedPromiseResolverMethod() {
        return blocked(`dns.promises.Resolver#${name}`);
      };
    }
  }
}
