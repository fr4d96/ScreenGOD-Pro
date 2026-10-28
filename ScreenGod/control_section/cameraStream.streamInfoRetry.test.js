// How often a camera tile with nothing playable asks for its stream info
// again (streamInfoRetryDelay), and that a Home Assistant answer which is
// playable is recognised as such - the two halves of the fix for HA tiles
// that sat on "Error" after HA was briefly unreachable (2026-10-28).
// Same approach as cameraStream.reconnect.test.js: cameraStream.js runs in a
// vm context with a fake window.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "cameraStream.js"), "utf8");

function loadKit() {
  const window = {
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
  };
  const context = vm.createContext({ window, document: {}, console: { warn() {}, log() {}, error() {} } });
  vm.runInContext(SOURCE, context);
  return window.ScreenGodCameraKit;
}

const kit = loadKit();

test("the first retry waits 5s, then backs off to a 30s ceiling", () => {
  assert.deepEqual(
    [0, 1, 2, 3].map((attempt) => kit.streamInfoRetryDelay(attempt)),
    [5000, 10000, 20000, 30000]
  );
});

test("a tile that keeps failing keeps retrying every 30s - it never gives up", () => {
  assert.equal(kit.streamInfoRetryDelay(4), 30000);
  assert.equal(kit.streamInfoRetryDelay(500), 30000);
});

test("a nonsense attempt count is treated as the first", () => {
  assert.equal(kit.streamInfoRetryDelay(-1), 5000);
  assert.equal(kit.streamInfoRetryDelay(undefined), 5000);
  assert.equal(kit.streamInfoRetryDelay(NaN), 5000);
});

test("what getStreamInfo returns when HA did not answer is NOT playable - so the tile retries", () => {
  // The shape ipc/cameraHandlers.js returns from its Home Assistant catch.
  const unreachable = {
    source: "homeassistant",
    streamKind: null,
    streamUrl: null,
    subWhepUrl: null,
    mainWhepUrl: null,
    state: "offline",
    lastError: "Timed out waiting for Home Assistant",
  };
  assert.equal(kit.hasPlayableStream(unreachable), false);
});

test("the answer once HA is back IS playable - so the retry starts the stream", () => {
  const back = {
    source: "homeassistant",
    streamKind: "webrtc",
    haEntityId: "camera.fi9900e",
    subWhepUrl: null,
    mainWhepUrl: null,
  };
  assert.equal(kit.hasPlayableStream(back), true);
});
