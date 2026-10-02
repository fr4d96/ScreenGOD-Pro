// CameraStream's disconnect accounting: what it reports to
// window.cameraAPI.logCameraDisconnect, and when. cameraStream.js is a plain
// script that attaches to window, so it is loaded into a vm context with a
// fake window whose timers and clock are advanced by hand - nothing here
// touches a real camera, video element or socket.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "cameraStream.js"), "utf8");

function harness({ bridge = true, streamKind = "whep" } = {}) {
  let now = 1_000_000;
  let nextTimer = 1;
  const timers = new Map();
  const sent = [];
  const warnings = [];

  const window = {
    setTimeout: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout: (id) => timers.delete(id),
    setInterval: () => nextTimer++,
    clearInterval: () => {},
    MediaMTXWebRTCReader: class { constructor(o) { this.o = o; } close() {} },
  };
  if (bridge) window.cameraAPI = { logCameraDisconnect: (r) => { sent.push(r); return Promise.resolve({ ok: true }); } };

  const RealDate = Date;
  const FakeDate = class extends RealDate {
    constructor(...a) { super(...(a.length ? a : [now])); }
    static now() { return now; }
  };
  const context = vm.createContext({
    window, Date: FakeDate, document: {}, console: { warn: (...a) => warnings.push(a), log() {}, error() {} },
  });
  vm.runInContext(SOURCE, context);

  const listeners = {};
  const video = {
    addEventListener: (n, fn) => { listeners[n] = fn; },
    removeEventListener() {}, pause() {}, play: () => Promise.resolve(), srcObject: null, currentTime: 0,
  };
  const stream = new window.ScreenGodCameraKit.CameraStream({
    url: "http://x/whep", video, label: "jp/cam1", id: "cam1", roomId: "jp",
    streamKind, signal: {},
  });

  // Advance the clock, running any timer that comes due on the way.
  const advance = (ms) => {
    const target = now + ms;
    for (;;) {
      const due = [...timers].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = target;
  };
  const playing = () => { stream.reader = stream.reader || {}; listeners.playing(); };
  // The picture moving on - what MIN_STABLE_LIVE_MS now waits for.
  const progress = () => { video.currentTime += 1; };
  return { stream, sent, warnings, advance, playing, progress, window };
}

test("an outage writes down at once, then up with downMs, attempts and delay", () => {
  const h = harness();
  h.playing(); // was live
  h.stream.fail("stream stalled");
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].event, "down");
  assert.equal(h.sent[0].reason, "stream stalled");
  assert.equal(h.sent[0].source, "whep");
  assert.equal(h.sent[0].room, "jp");
  assert.equal(h.sent[0].wasLive, true);

  h.advance(1500);        // past the 1000ms backoff; start() ran
  h.playing();            // picture back 1500ms after the failure
  h.progress();           // ...and moving
  h.advance(4000);        // MIN_STABLE_LIVE_MS holds
  assert.equal(h.sent.length, 2);
  const up = h.sent[1];
  assert.equal(up.event, "up");
  assert.equal(up.disconnectId, h.sent[0].disconnectId);
  assert.equal(up.downMs, 1500); // the stability wait is not downtime
  assert.equal(up.attempts, 1);
  assert.equal(up.lastDelayMs, 1000);
  assert.equal(h.stream.attempt, 0); // the existing reset still happens
});

test("a flapping camera is one outage: failures accumulate and backoff keeps climbing", () => {
  const h = harness();
  h.stream.fail("a");
  h.advance(1000); h.playing(); h.advance(500);   // "playing" but not stable
  h.stream.fail("b");
  assert.equal(h.sent.length, 1, "no second down while the outage is open");
  assert.equal(h.stream.lastDelayMs, 2000, "backoff is not reset by a brief playing");
  h.advance(2000); h.playing(); h.progress(); h.advance(4000);
  const up = h.sent[1];
  assert.equal(up.event, "up");
  assert.equal(up.failures, 2);
  assert.equal(up.reason, "a");
  assert.equal(up.attempts, 2);
  assert.equal(up.downMs, 3500);
});

test("a Home Assistant stream is labelled as such", () => {
  const h = harness({ streamKind: "webrtc" });
  h.stream.fail("Home Assistant stream failed");
  assert.equal(h.sent[0].source, "homeassistant-webrtc");
});

test("closing the stream mid-outage reports abandoned, and a missing reason is unknown", () => {
  const h = harness();
  h.stream.fail(undefined);
  h.advance(700);
  h.stream.close();
  assert.equal(h.sent[1].event, "abandoned");
  assert.equal(h.sent[1].downMs, 700);
  assert.equal(h.sent[1].reason, "unknown");
});

test("with no bridge it warns and the reconnect still proceeds", () => {
  const h = harness({ bridge: false });
  h.stream.fail("boom");
  assert.ok(h.warnings.length >= 1);
  assert.notEqual(h.stream.reconnectTimer, null);
});

test("a bridge that throws or rejects never breaks fail()", () => {
  const h = harness();
  h.window.cameraAPI.logCameraDisconnect = () => { throw new Error("socket closed"); };
  assert.doesNotThrow(() => h.stream.fail("boom"));
  h.stream.outage = null;
  h.window.cameraAPI.logCameraDisconnect = () => Promise.reject(new Error("nope"));
  assert.doesNotThrow(() => h.stream.fail("boom"));
});

test("the writer appends JSONL and survives an unwritable folder", () => {
  const log = require("../camera/cameraDisconnectLog.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "camlog-"));
  log.setFolderResolver(() => dir);
  assert.equal(log.logDisconnect({ id: "gh" }, { event: "down", cameraId: "c", reason: "r", source: "whep" }), true);
  const line = JSON.parse(fs.readFileSync(path.join(dir, log.LOG_FILE_NAME), "utf8").trim());
  assert.equal(line.room, "gh");
  assert.equal(line.reason, "r");
  assert.equal(log.logDisconnect({ id: "gh" }, { event: "bogus" }), false);
  log.setFolderResolver(() => { throw new Error("no folder"); });
  assert.equal(log.logDisconnect({ id: "gh" }, { event: "down" }), false);
  log.setFolderResolver(null);
});
