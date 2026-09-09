// Production transport for a LonHand board. THE ONLY FILE HERE THAT TOUCHES
// THE NETWORK.
//
// Ported from packages/shared/src/hardware/lonhand-tcp.ts.
//
// "Hit and run": one short-lived connection per command - connect, send the
// plaintext password, send the frame, close. That is what the board's command
// set allows, and it avoids two clients fighting over a single persistent
// socket. A persistent connection only becomes worth the trouble if we later
// move to Modbus firmware, which does support status reads.
//
// Confirmed reasonable by observation, 2026-09-10: with the vendor app closed,
// the venue's maglocks stay energised. The boards latch their own state, so
// nothing needs to hold a connection open to keep a channel closed.
//
// NOTHING IN THE TEST SUITE MAY CONSTRUCT THIS. Unit tests inject the recording
// transport from lonhandDriver.js instead. This file exists so that the one
// place touching the network is small, obvious and isolated - and so that if
// the Phase R2 capture proves these boards speak UDP, exactly one file is wrong.

const net = require("net");

const { encodeRelayHandshake } = require("./lonhandProtocol.js");

const DEFAULT_TIMEOUT_MS = 2000;

// options: { host, port, password, connectTimeoutMs? }
function createTcpRelayTransport(options) {
  const timeout = options.connectTimeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    async send(frame) {
      await new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: options.host, port: options.port });
        let settled = false;

        const finish = (err) => {
          if (settled) return;
          settled = true;
          socket.destroy();
          if (err) reject(err);
          else resolve();
        };

        socket.setTimeout(timeout, () => {
          finish(
            new Error(
              `Relay board ${options.host}:${options.port} timed out after ${timeout}ms`,
            ),
          );
        });
        socket.on("error", finish);
        socket.on("connect", () => {
          socket.write(encodeRelayHandshake(options.password));
          socket.write(frame, (err) => {
            finish(err ?? undefined);
          });
        });
      });
    },

    async close() {
      // Nothing to do: connections are per-command and already destroyed.
    },
  };
}

module.exports = { createTcpRelayTransport, DEFAULT_TIMEOUT_MS };
