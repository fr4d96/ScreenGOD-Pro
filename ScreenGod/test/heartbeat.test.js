// The connection heartbeat server/localServer.js
// sends to every WS client every 5s, and the interval it rides on.
//
// WHAT THIS FILE DOES NOT DO: wait out a real 5s tick to see a heartbeat
// message arrive. A real timer racing a real socket is exactly the kind of
// test that has cancelled the suite on Windows CI before (see
// test-on-windows-not-macos). Instead this spies on the global setInterval /
// clearInterval used to create it, so the assertion is "the id startLocalServer
// created was the one it cleared", not "some indeterminate time passed".
//
// startLocalServer's only unconditional setInterval call is the heartbeat
// (grep it) - roomTimer's clock interval and homeAssistantPtz's repeat timer
// both only fire once a game or a held pad button exists, neither of which
// this test creates - so wrapping the globals here does not risk snagging
// some other timer and reporting a false pass.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("the heartbeat interval is cleared when the server stops, and nothing else leaks", async () => {
  const roomRegistry = require("../server/roomRegistry.js");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-heartbeat-"));
  roomRegistry.configure({ getDataFolderPath: () => dataDir });

  const { startLocalServer } = require("../server/localServer.js");

  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  const created = [];
  const cleared = [];

  global.setInterval = (...args) => {
    const id = originalSetInterval(...args);
    created.push(id);
    return id;
  };
  global.clearInterval = (id) => {
    cleared.push(id);
    return originalClearInterval(id);
  };

  let server;
  try {
    server = startLocalServer({
      port: 0,
      host: "127.0.0.1",
      appRootPath: path.join(__dirname, ".."),
      getHaClient: () => null,
      getCameraService: () => null,
      getRelayService: () => null,
      installUpdate: () => {},
    });
    await server.ready;

    assert.equal(created.length, 1, "exactly one interval was started (the heartbeat)");

    await server.stop();
  } finally {
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
  }

  assert.deepEqual(cleared, created, "the interval stop() cleared is the one it created");
});
