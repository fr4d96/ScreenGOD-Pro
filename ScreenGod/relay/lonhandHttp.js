// HTTP transport for the LonHand / USR-R16-T status query - see
// lonhandStatus.js for the PURE path/parse logic this file drives. THIS FILE
// IS WHERE THE NETWORK GETS TOUCHED for the HTTP-to-UART bridge, the same way
// lonhandTcp.js is where the network gets touched for the binary `55 aa` path.
//
// NO TLS. The board's web UI is served over plain HTTP, port 80, with no
// certificate and no option to add one - it is a small embedded HTTP server,
// not a real web stack. That means the `Authorization: Basic ...` header this
// module sends is base64, not encryption: anyone on the same LAN segment (or
// on a switch doing port mirroring, or on the same Wi-Fi in a bad AP config)
// can read the board's web password off the wire in the time it takes to
// decode base64 by hand. This is a known limitation of the hardware, not an
// oversight in this file - it is recorded here so nobody later assumes this
// channel is private because it "uses auth".
//
// UWHEXVAL IS A WRITE CHANNEL - see lonhandStatus.js (b). "0" is a read.
// "1".."8" switch that output channel, "17" is All Off, "18" is All On. This
// module calls statusQueryPath(), which only ever builds the "0" query, and
// this module must NEVER grow a code path that sends "1".."8", "17" or "18".
// If a future caller wants to switch a channel over HTTP instead of reading
// it, that is a different module, not an extra option bolted onto this one.
//
// NEVER LOG THE PASSWORD OR THE AUTHORIZATION HEADER. Every error path below
// is built from information that is already public on the wire (host, port,
// path, HTTP status, a short excerpt of a body) - never from `options`
// directly. Do not add a `console.log(options)` or similar while debugging
// this file; it will print the board's web password.

const http = require("http");

const { statusQueryPath, parseStatusResponse, RelayProtocolError } = require("./lonhandStatus.js");

const DEFAULT_PORT = 80;
const DEFAULT_USERNAME = "admin";
const DEFAULT_PASSWORD = "";
const DEFAULT_TIMEOUT_MS = 3000;

// Cache-buster for the query string - see lonhandStatus.js's statusQueryPath
// doc comment for why generating this is this (impure) layer's job and not
// lonhandStatus.js's. Math.random() alone is what the vendor page itself
// uses; there is no protocol reason to want anything stronger than "does not
// collide with the last request".
function makeNonce() {
  return Math.random();
}

// How much of a bad body to quote back in an error - enough to recognise it,
// short enough that a body full of garbage (or, worst case, something that
// looks like a credential prompt from a captive portal) doesn't get dumped in
// full into a log.
const BODY_EXCERPT_LENGTH = 40;

function excerpt(text) {
  const clipped = text.length > BODY_EXCERPT_LENGTH;
  return JSON.stringify(text.slice(0, BODY_EXCERPT_LENGTH)) + (clipped ? "..." : "");
}

// options: { host, port = 80, username = "admin", password = "", timeoutMs = 3000 }
//
// Returns an object with one async method, `read()`, mirroring the shape of
// lonhandTcp.js's createTcpRelayTransport(): a factory that closes over the
// connection details once, so a caller polling on a timer isn't rebuilding
// `options` on every tick.
function createHttpStatusReader(options) {
  const host = options.host;
  const port = options.port ?? DEFAULT_PORT;
  const username = options.username ?? DEFAULT_USERNAME;
  const password = options.password ?? DEFAULT_PASSWORD;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const where = `${host}:${port}`;

  return {
    // Resolves with { ok: true, modes, mask, outputs, raw, ms } on success, or
    // { ok: false, error, status?, ms } on any failure. NEVER REJECTS and
    // NEVER includes the password or the Authorization header in what it
    // resolves with - see the file header.
    async read() {
      const startedAt = Date.now();
      const ms = () => Date.now() - startedAt;
      const path = statusQueryPath(makeNonce());

      // Built once, used once, never attached to anything this function
      // returns or throws.
      const authorization =
        "Basic " + Buffer.from(`${username}:${password}`, "utf8").toString("base64");

      return new Promise((resolve) => {
        let settled = false;
        let timedOut = false;

        const settle = (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        };

        const request = http.request(
          {
            host,
            port,
            path,
            method: "GET",
            headers: { Authorization: authorization },
            timeout: timeoutMs,
          },
          (response) => {
            const chunks = [];
            response.on("data", (chunk) => chunks.push(chunk));
            response.on("end", () => {
              const body = Buffer.concat(chunks).toString("utf8");
              const status = response.statusCode;

              if (status === 401) {
                return settle({
                  ok: false,
                  error:
                    `Relay board ${where} rejected the credentials (HTTP 401). This is the ` +
                    `board's WEB password (its httpapi.json HTTP auth), which may be different ` +
                    `from the password used for the port-8899 handshake - check the board's web ` +
                    `UI login, not the relay-settings TCP password.`,
                  status,
                  ms: ms(),
                });
              }

              if (status !== 200) {
                return settle({
                  ok: false,
                  error: `Relay board ${where} answered with unexpected HTTP status ${status}.`,
                  status,
                  ms: ms(),
                });
              }

              let parsed;
              try {
                parsed = parseStatusResponse(body);
              } catch (error) {
                if (error instanceof RelayProtocolError) {
                  return settle({
                    ok: false,
                    error:
                      `Relay board ${where} returned HTTP 200 but the body did not parse as a ` +
                      `status reply (${excerpt(body)}).`,
                    status,
                    ms: ms(),
                  });
                }
                throw error;
              }

              settle({ ok: true, ...parsed, raw: body, ms: ms() });
            });
          },
        );

        // `timeout` fires on the underlying socket's inactivity timer; it does
        // not itself abort anything, so destroy the request ourselves. The
        // 'error' handler below will also fire once destroy() aborts the
        // in-flight request - `timedOut` lets that handler report this as a
        // timeout instead of a generic connection error.
        request.on("timeout", () => {
          timedOut = true;
          request.destroy();
        });

        request.on("error", (error) => {
          if (timedOut) {
            return settle({
              ok: false,
              error: `Relay board ${where} did not answer within ${timeoutMs}ms.`,
              ms: ms(),
            });
          }

          // error.code covers the common cases: ECONNREFUSED (nothing
          // listening on that port), EHOSTUNREACH / ENETUNREACH (bad
          // route - e.g. the subnet-collision trap where a matching IP
          // isn't actually this board), ENOTFOUND (bad host/DNS).
          const code = error.code ? ` (${error.code})` : "";
          return settle({
            ok: false,
            error: `Could not reach relay board ${where}${code}.`,
            ms: ms(),
          });
        });

        request.end();
      });
    },
  };
}

module.exports = { createHttpStatusReader, DEFAULT_PORT, DEFAULT_USERNAME, DEFAULT_TIMEOUT_MS };
