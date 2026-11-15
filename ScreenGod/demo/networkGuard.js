// A backstop for "no network request can leave in demo mode".
//
// The fakes (fake*.js) are what actually stand in for Home Assistant, the
// cameras and the relay boards, so the real clients are never constructed.
// This guard is the second line: if any code path - a handler nobody thought
// of, a future change, a library - tries to open a socket to anything but this
// machine, the connection is refused before a packet is sent, and the
// attempt is logged.
//
// It patches net.Socket.prototype.connect, which http, https, tls and the
// `ws` client all go through. Only loopback and unix-socket targets pass.
// Inbound connections to the demo's own server are not affected (they are
// accepted, never connected out).
//
// Main process only. It does not reach Chromium's own networking in a
// renderer window; those windows only load pages from the local server.

const net = require("net");

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?|\[?::ffff:127(\.\d{1,3}){3}\]?|0\.0\.0\.0)$/i;

function isLocalHost(host) {
  return LOOPBACK.test(String(host || "").trim());
}

// net.Socket#connect takes (options), (port[, host]) or (path); returns the
// host it would dial, or null for a unix socket / pipe.
function targetHost(args) {
  const first = args[0];
  if (first && typeof first === "object") {
    if (first.path) return null;
    return first.host || "localhost";
  }
  if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
    return typeof args[1] === "string" ? args[1] : "localhost";
  }
  if (typeof first === "string") return null;
  return "localhost";
}

let original = null;
const blocked = [];

function install({ log = console.warn } = {}) {
  if (original) return false;
  original = net.Socket.prototype.connect;

  net.Socket.prototype.connect = function guardedConnect(...args) {
    const host = targetHost(args);
    if (host !== null && !isLocalHost(host)) {
      const error = new Error(`[demo] Blocked an outbound network connection to ${host}. Demo mode never talks to the network.`);
      error.code = "EDEMOBLOCKED";
      blocked.push(String(host));
      if (blocked.length > 100) blocked.shift();
      log(error.message);
      process.nextTick(() => this.destroy(error));
      return this;
    }
    return original.apply(this, args);
  };
  return true;
}

function uninstall() {
  if (!original) return;
  net.Socket.prototype.connect = original;
  original = null;
}

module.exports = { install, uninstall, isLocalHost, blockedHosts: () => blocked.slice() };
