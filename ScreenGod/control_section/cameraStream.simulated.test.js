// Demo mode's simulated camera: a canvas drawn in the page and captured as a
// MediaStream, fed to CameraStream like any other reader's track. cameraStream.js
// runs in a vm context with a fake window, as in the other cameraStream tests.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "cameraStream.js"), "utf8");

function harness({ captureStream = true } = {}) {
  const timers = [];
  const intervals = [];
  const texts = [];
  const track = { kind: "video" };
  const stream = { getVideoTracks: () => [track], getAudioTracks: () => [] };

  // Any 2d-context method is a no-op; fillText is recorded.
  const ctx = new Proxy(
    { fillText: (text) => texts.push(text), createLinearGradient: () => ({ addColorStop() {} }) },
    { get: (target, key) => (key in target ? target[key] : () => {}), set: () => true }
  );
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ctx,
    ...(captureStream ? { captureStream: () => stream } : {}),
  };

  const window = {
    setTimeout: (fn) => timers.push(fn) && timers.length,
    clearTimeout() {},
    setInterval: (fn) => intervals.push(fn) && intervals.length,
    clearInterval: () => {},
    cameraAPI: { logCameraDisconnect: () => Promise.resolve({ ok: true }) },
  };
  const context = vm.createContext({
    window,
    document: { createElement: () => canvas },
    console: { warn() {}, log() {}, error() {} },
  });
  vm.runInContext(SOURCE, context);
  return { kit: window.ScreenGodCameraKit, timers, intervals, texts, stream, canvas, track };
}

test("a simulated stream counts as playable, with no url", () => {
  const { kit } = harness();
  assert.equal(kit.hasPlayableStream({ streamKind: "simulated", subWhepUrl: null, mainWhepUrl: null }), true);
  assert.equal(kit.hasPlayableStream({ streamKind: "whep", subWhepUrl: null, mainWhepUrl: null }), false);
});

test("the reader draws a labelled picture and hands its stream over", () => {
  const { kit, timers, intervals, texts, stream } = harness();
  const tracks = [];
  const reader = new kit.SimulatedCameraReader({
    label: "greenhouse",
    onTrack: (event) => tracks.push(event),
    onError: (error) => assert.fail(error),
  });

  assert.ok(texts.includes("Simulated camera"));
  assert.ok(texts.includes("Greenhouse"));
  assert.equal(intervals.length, 1, "it animates on a timer");

  timers.shift()();
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].streams[0], stream);

  intervals[0]();
  assert.ok(texts.filter((t) => t === "Simulated camera").length >= 2, "each frame is labelled");
  reader.close();
});

test("a closed reader never delivers its stream", () => {
  const { kit, timers } = harness();
  const tracks = [];
  const reader = new kit.SimulatedCameraReader({ label: "x", onTrack: (e) => tracks.push(e), onError() {} });
  reader.close();
  timers.shift()();
  assert.equal(tracks.length, 0);
});

test("a browser that cannot capture a canvas reports it instead of a blank tile", () => {
  const { kit, timers } = harness({ captureStream: false });
  const errors = [];
  new kit.SimulatedCameraReader({ label: "x", onTrack() {}, onError: (e) => errors.push(e) });
  timers.shift()();
  assert.match(errors[0], /cannot draw the simulated camera/);
});

test("CameraStream builds the simulated reader for streamKind simulated", () => {
  const { kit, timers } = harness();
  const video = {
    addEventListener() {}, removeEventListener() {}, pause() {}, play: () => Promise.resolve(), srcObject: null, currentTime: 0,
    muted: true,
  };
  const stream = new kit.CameraStream({ url: null, video, label: "r/c", id: "attic", streamKind: "simulated", roomId: "r" });
  stream.start();
  assert.ok(stream.reader instanceof kit.SimulatedCameraReader);
  // The track arrives on the next tick and lands on the <video>.
  timers.shift()();
  assert.ok(video.srcObject, "the simulated stream is attached to the video element");
  stream.close();
});
