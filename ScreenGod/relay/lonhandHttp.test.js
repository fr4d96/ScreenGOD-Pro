// Tests for the HTTP transport that reads a LonHand board's status over its
// port-80 HTTP-to-UART bridge. See lonhandHttp.js for what this does and why
// it must never touch a real board.
//
// EVERY SERVER HERE IS A LOCAL `http.createServer` ON PORT 0 (ephemeral). No
// test in this file may point the client at 192.168.178.123 or any other real
// address - that is the whole point of standing up a fake board in-process.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");

const { createHttpStatusReader, DEFAULT_PORT, DEFAULT_USERNAME, DEFAULT_TIMEOUT_MS } = require("./lonhandHttp.js");

const TEST_PASSWORD = "s3cr3t-board-password";

// Starts a server whose response to every request is decided by `handler`.
// Returns { host, port, close }. Tests are responsible for calling close().
function startServer(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        host: "127.0.0.1",
        port,
        close: () =>
          new Promise((res) => {
            // closeAllConnections drops any request the handler deliberately
            // left hanging (the timeout test) so `close()` doesn't itself
            // hang waiting for a connection that will never finish.
            if (typeof server.closeAllConnections === "function") server.closeAllConnections();
            server.close(() => res());
          }),
      });
    });
  });
}

// Asserts that neither the password nor the word "Basic" (the auth scheme,
// which combined with a leaked header would be enough to replay it) shows up
// anywhere in a result this module returned.
function assertNoCredentialLeak(result) {
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes(TEST_PASSWORD), `result leaked the password: ${serialized}`);
  assert.ok(!serialized.includes("Basic"), `result leaked the auth scheme: ${serialized}`);
}

test("createHttpStatusReader - defaults", () => {
  assert.equal(DEFAULT_PORT, 80);
  assert.equal(DEFAULT_USERNAME, "admin");
  assert.equal(DEFAULT_TIMEOUT_MS, 3000);
});

test("read() - successful read decodes the live-captured sample", async (t) => {
  let sawAuthHeader;
  const server = await startServer((req, res) => {
    sawAuthHeader = req.headers.authorization;
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("INIT::22222122223");
  });
  t.after(() => server.close());

  const reader = createHttpStatusReader({
    host: server.host,
    port: server.port,
    username: "admin",
    password: TEST_PASSWORD,
    timeoutMs: 1000,
  });
  const result = await reader.read();

  assert.equal(result.ok, true);
  assert.deepEqual(result.modes, [2, 2, 2, 2, 2, 1, 2, 2]);
  assert.equal(result.mask, 223);
  // 223 = 0b11011111 - channel 6 (bit 5) is the only clear bit, rest are on.
  assert.deepEqual(result.outputs, {
    1: "on", 2: "on", 3: "on", 4: "on", 5: "on", 6: "off", 7: "on", 8: "on",
  });
  assert.equal(result.raw, "INIT::22222122223");
  assert.equal(typeof result.ms, "number");
  assert.ok(result.ms >= 0);

  // The server DID receive Basic auth (the feature works)...
  assert.ok(sawAuthHeader && sawAuthHeader.startsWith("Basic "));
  // ...but the client's return value never carries it back out.
  assertNoCredentialLeak(result);
});

test("read() - HTTP 401 produces a credential-specific message, not a throw", async (t) => {
  const server = await startServer((req, res) => {
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="DEVICE"' });
    res.end("Unauthorized");
  });
  t.after(() => server.close());

  const reader = createHttpStatusReader({
    host: server.host,
    port: server.port,
    password: TEST_PASSWORD,
    timeoutMs: 1000,
  });
  const result = await reader.read();

  assert.equal(result.ok, false);
  assert.equal(result.status, 401);
  assert.match(result.error, /401/);
  assert.match(result.error, /credentials/i);
  // Must call out that this is the WEB password specifically, distinct from
  // the port-8899 handshake password - that distinction is the whole reason
  // this message needs to be different from the generic non-200 one.
  assert.match(result.error, /web password/i);
  assert.match(result.error, /8899/);
  assertNoCredentialLeak(result);
});

test("read() - other non-200 status (500) produces ok:false", async (t) => {
  const server = await startServer((req, res) => {
    res.writeHead(500);
    res.end("Internal Server Error");
  });
  t.after(() => server.close());

  const reader = createHttpStatusReader({
    host: server.host,
    port: server.port,
    password: TEST_PASSWORD,
    timeoutMs: 1000,
  });
  const result = await reader.read();

  assert.equal(result.ok, false);
  assert.equal(result.status, 500);
  assert.match(result.error, /500/);
  assertNoCredentialLeak(result);
});

test("read() - HTTP 200 with an unparseable body reports ok:false with a body excerpt", async (t) => {
  const server = await startServer((req, res) => {
    res.writeHead(200);
    res.end("<html>this is not a status reply, it's a login page</html>");
  });
  t.after(() => server.close());

  const reader = createHttpStatusReader({
    host: server.host,
    port: server.port,
    password: TEST_PASSWORD,
    timeoutMs: 1000,
  });
  const result = await reader.read();

  assert.equal(result.ok, false);
  assert.equal(result.status, 200);
  // Excerpt is capped - the whole 60-char body must not appear verbatim, only
  // a <=40-char slice of it.
  assert.match(result.error, /<html>this is not a status reply/);
  assert.ok(!result.error.includes("login page"), "excerpt should have been clipped, not the full body");
  assertNoCredentialLeak(result);
});

test("read() - times out against a server that never responds", async (t) => {
  const server = await startServer((req, res) => {
    // Deliberately never call res.end() / res.write() - simulates a board
    // that accepted the TCP connection but never answers.
  });
  t.after(() => server.close());

  const reader = createHttpStatusReader({
    host: server.host,
    port: server.port,
    password: TEST_PASSWORD,
    timeoutMs: 150,
  });

  const startedAt = Date.now();
  const result = await reader.read();
  const elapsed = Date.now() - startedAt;

  assert.equal(result.ok, false);
  assert.match(result.error, /did not answer/i);
  assert.match(result.error, /150ms/);
  // Should resolve close to the configured timeout, not hang indefinitely and
  // not resolve suspiciously fast (which would mean it wasn't the timeout
  // path that fired).
  assert.ok(elapsed >= 140, `resolved too fast to have been the timeout: ${elapsed}ms`);
  assert.ok(elapsed < 5000, `took far longer than the 150ms timeout: ${elapsed}ms`);
  assertNoCredentialLeak(result);
});

test("read() - connection refused (nothing listening) reports ok:false", async () => {
  // Start and immediately close a server to obtain a port nothing is
  // listening on anymore, without hardcoding a port number that might
  // collide with something else on the test machine.
  const server = await startServer((req, res) => res.end("unused"));
  const { host, port } = server;
  await server.close();

  const reader = createHttpStatusReader({ host, port, password: TEST_PASSWORD, timeoutMs: 1000 });
  const result = await reader.read();

  assert.equal(result.ok, false);
  assert.match(result.error, /could not reach/i);
  assertNoCredentialLeak(result);
});
