// The Home Assistant timeout that used to quit the app.
//
// WHY THIS FILE EXISTS
//   camera/homeAssistantCamera.js's sendOneCommand() opens a real `ws`
//   WebSocket to Home Assistant and always tears it down through cleanup().
//   When the request times out before the handshake ever completes, the
//   socket is still CONNECTING at that point. ws 8.x's close() on a
//   CONNECTING socket does not close quietly - it aborts the handshake and
//   re-emits the failure as an "error" event on a LATER tick, after
//   cleanup() has already called removeAllListeners(). An EventEmitter with
//   no "error" listener throws, and in the main process that throw is an
//   uncaughtException, which this app treats as fatal (quit).
//
//   The fix adds a no-op `ws.on("error", () => {})` back after
//   removeAllListeners(), so that later-tick error has somewhere harmless to
//   land. This test reproduces the exact trigger - a timeout on a socket
//   stuck in CONNECTING - through the module's real public API and real `ws`
//   transport (no options.sendCommand stub), and proves both that the call
//   still rejects with the timeout error AND that nothing escapes as an
//   uncaughtException afterward.

const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");

const homeAssistantCamera = require("../camera/homeAssistantCamera.js");

test("a request that times out while CONNECTING rejects without throwing an uncaughtException", async () => {
  // Accept the TCP connection but never write a byte back. The `ws` client
  // never receives an HTTP Upgrade response, so it sits in CONNECTING for as
  // long as the socket stays open - exactly the state sendOneCommand's
  // cleanup() mishandles.
  const server = net.createServer((socket) => {
    socket.on("error", () => {}); // the client end closing abruptly is expected, not a test failure
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();

  const uncaughtErrors = [];
  const onUncaughtException = (error) => uncaughtErrors.push(error);
  process.on("uncaughtException", onUncaughtException);

  try {
    await assert.rejects(
      homeAssistantCamera.listCameraEntities(
        { host: "127.0.0.1", port, token: "test-token", ssl: false },
        { timeoutMs: 150 }
      ),
      /Home Assistant request timed out\./
    );

    // The bug's throw happens on a tick after the rejection above already
    // settled - ws's abortHandshake() re-emits "error" asynchronously once
    // close() unwinds. Give that tick time to land before checking.
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.deepEqual(uncaughtErrors, []);
  } finally {
    process.removeListener("uncaughtException", onUncaughtException);
    server.close();
  }
});
