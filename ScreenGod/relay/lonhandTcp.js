// Production transport for a LonHand board. THE ONLY FILE HERE THAT TOUCHES
// THE NETWORK.
//
// THE EXCHANGE, as verified against Jackpot Room 3 (192.168.178.48) on
// 2026-09-10:
//
//   connect
//   -> "<password>\r\n"                        CRLF specifically
//   <- "OK"                                    or "NO", and then nothing works
//   -> 55 aa 00 03 00 [STATE] [CH] [SUM]
//   <- aa 55 00 04 00 [0x80|STATE] [CH] [RESULTING STATE] [SUM]
//
// "Hit and run": one short-lived connection per command. That is what the
// board's command set allows, it avoids two clients fighting over a single
// socket, and the boards latch their own state so nothing needs holding open.
//
// THIS FILE USED TO LIE
//
// It wrote the frame, resolved as soon as the write completed, and never read
// the socket. So a board answering "NO" to every command - which is exactly
// what it does before authentication - was reported to the operator as a
// successful send. Reading the reply is not politeness; it is the difference
// between reporting what happened and reporting what we hoped.
//
// NOTHING IN THE TEST SUITE MAY CONSTRUCT THIS. Unit tests inject the recording
// transport from lonhandDriver.js instead.

const net = require("net");

const {
  encodeRelayHandshake,
  decodeRelayResponse,
  formatFrameHex,
  HANDSHAKE_ACCEPTED,
  HANDSHAKE_REFUSED,
  RESPONSE_LENGTH,
} = require("./lonhandProtocol.js");

const DEFAULT_TIMEOUT_MS = 2000;

// How long to wait for each of the two replies. Both come back promptly on a
// healthy board; this only has to be long enough to catch one.
const DEFAULT_REPLY_TIMEOUT_MS = 1500;

// options: { host, port, password, connectTimeoutMs?, replyTimeoutMs? }
function createTcpRelayTransport(options) {
  const timeout = options.connectTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const replyTimeout = options.replyTimeoutMs ?? DEFAULT_REPLY_TIMEOUT_MS;
  const where = `${options.host}:${options.port}`;

  return {
    // Resolves with { channel, state } - what the BOARD says the channel is
    // now. Rejects if it refuses, stays silent, or answers something we cannot
    // parse. A caller that gets a resolution has an acknowledgement, not a
    // hope.
    async send(frame) {
      return new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: options.host, port: options.port });
        let buffer = Buffer.alloc(0);
        let settled = false;
        let waiting = null; // { need, resolve, reject, timer }

        const finish = (err, value) => {
          if (settled) return;
          settled = true;
          if (waiting && waiting.timer) clearTimeout(waiting.timer);
          socket.destroy();
          if (err) reject(err);
          else resolve(value);
        };

        // Wait until `test(buffer)` returns a value, or give up.
        const expect = (label, test) =>
          new Promise((res, rej) => {
            const attempt = () => {
              const got = test(buffer);
              if (got === undefined) return false;
              clearTimeout(waiting.timer);
              waiting = null;
              res(got);
              return true;
            };
            waiting = {
              attempt,
              timer: setTimeout(() => {
                waiting = null;
                rej(
                  new Error(
                    `Relay board ${where} did not answer the ${label} within ${replyTimeout}ms` +
                      (buffer.length ? ` (got ${formatFrameHex(buffer)})` : " (silence)"),
                  ),
                );
              }, replyTimeout),
            };
            attempt();
          });

        socket.setTimeout(timeout, () => finish(new Error(`Relay board ${where} timed out after ${timeout}ms`)));
        socket.on("error", (err) => finish(err));
        socket.on("data", (chunk) => {
          buffer = Buffer.concat([buffer, chunk]);
          if (waiting) waiting.attempt();
        });

        socket.on("connect", async () => {
          try {
            if (options.password) {
              socket.write(encodeRelayHandshake(options.password));
              const verdict = await expect("handshake", (buf) => {
                const text = buf.toString("utf8");
                if (text.startsWith(HANDSHAKE_ACCEPTED)) return HANDSHAKE_ACCEPTED;
                if (text.startsWith(HANDSHAKE_REFUSED)) return HANDSHAKE_REFUSED;
                return undefined;
              });
              if (verdict === HANDSHAKE_REFUSED) {
                return finish(
                  new Error(`Relay board ${where} rejected the password. Check it in relay settings.`),
                );
              }
              // Consume the verdict so the frame's reply starts clean.
              buffer = buffer.subarray(HANDSHAKE_ACCEPTED.length);
            }

            socket.write(frame);

            const raw = await expect("command", (buf) =>
              buf.length >= RESPONSE_LENGTH ? buf.subarray(0, RESPONSE_LENGTH) : undefined,
            );

            // A board that answers "NO" here was never authenticated - the
            // likeliest cause by far is a missing or wrong password.
            if (raw.toString("utf8").startsWith(HANDSHAKE_REFUSED)) {
              return finish(
                new Error(
                  `Relay board ${where} refused the command ("${HANDSHAKE_REFUSED}"). It refuses everything until authenticated - check the board password.`,
                ),
              );
            }

            finish(undefined, decodeRelayResponse(raw));
          } catch (error) {
            finish(error);
          }
        });
      });
    },

    async close() {
      // Nothing to do: connections are per-command and already destroyed.
    },
  };
}

module.exports = { createTcpRelayTransport, DEFAULT_TIMEOUT_MS, DEFAULT_REPLY_TIMEOUT_MS };
