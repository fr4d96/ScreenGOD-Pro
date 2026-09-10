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

// How long to wait for the board to object after the frame is written.
//
// The boards DO reply - see below. A rejection comes back promptly, so this
// only has to be long enough to catch one, not long enough to prove silence.
const DEFAULT_REPLY_GRACE_MS = 400;

// What a board sends when it refuses a command: ASCII "NO", 0x4e 0x4f.
//
// Observed on Jackpot Room 3 (192.168.178.48) on 2026-09-10 in response to
// EVERY input tried - a well-formed frame, a frame with a corrupt checksum,
// a bare header, a single 0x00 byte, and the text "hello". Connecting and
// sending nothing drew no reply at all, so this is a response to input rather
// than a banner.
//
// A blanket "NO" to everything, including a valid frame, points at
// authentication: the vendor app showed "Unlogged", and the board's web UI
// wants HTTP Basic credentials. What a board sends when it ACCEPTS a command
// is still unknown, and cannot be learned without the password.
const REFUSAL = "NO";

// options: { host, port, password, connectTimeoutMs?, replyGraceMs? }
function createTcpRelayTransport(options) {
  const timeout = options.connectTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const replyGrace = options.replyGraceMs ?? DEFAULT_REPLY_GRACE_MS;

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

        // READ THE REPLY. This is not optional politeness.
        //
        // This transport used to resolve the moment the write completed and
        // never look at the socket again - so a board actively answering "NO"
        // was reported to the operator as a successful send. That is precisely
        // the false confidence the rest of this feature is built to avoid, and
        // it sat in the one file that talks to the hardware.
        let replied = Buffer.alloc(0);
        socket.on("data", (chunk) => {
          replied = Buffer.concat([replied, chunk]);
          if (replied.toString("utf8").trim().startsWith(REFUSAL)) {
            finish(
              new Error(
                `Relay board ${options.host}:${options.port} refused the command ("${REFUSAL}"). ` +
                  `The board rejects every command until it is authenticated - check the board password.`,
              ),
            );
          }
        });

        socket.on("connect", () => {
          // Only send a handshake when there is actually a password. An empty
          // one wrote a bare CRLF, which is two junk bytes ahead of every
          // frame - harmless if the board parses commands, actively wrong if
          // 8899 is a transparent serial bridge, which a Ralink module's
          // usually is.
          if (options.password) {
            socket.write(encodeRelayHandshake(options.password));
          }
          socket.write(frame, (err) => {
            if (err) return finish(err);
            // Give the board a moment to object before calling this a success.
            setTimeout(() => finish(undefined), replyGrace);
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
