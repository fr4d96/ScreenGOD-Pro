// CameraStream's reconnect behaviour and what the GM is shown during a drop:
// recovery only counts once the picture moves, a Home Assistant stream rides
// out a brief ICE "disconnected", and short drops stay invisible on the tile.
// Same approach as cameraStream.disconnectLog.test.js - cameraStream.js runs
// in a vm context with a fake window, and the clock is advanced by hand.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "cameraStream.js"), "utf8");

class FakePeerConnection {
  constructor() {
    this.listeners = {};
    this.iceConnectionState = "new";
    this.iceGatheringState = "new";
    this.closed = false;
  }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  removeEventListener() {}
  addTransceiver() {}
  // Never settles: negotiation is not what these tests are about.
  createOffer() { return new Promise(() => {}); }
  close() { this.closed = true; }
  setIce(state) {
    this.iceConnectionState = state;
    this.listeners.iceconnectionstatechange();
  }
}

function harness({ streamKind = "whep", neverUpRetryMs } = {}) {
  let now = 1_000_000;
  let nextTimer = 1;
  const timers = new Map();
  const states = [];

  const window = {
    setTimeout: (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeout: (id) => timers.delete(id),
    setInterval: () => nextTimer++,
    clearInterval: () => {},
    MediaMTXWebRTCReader: class { constructor(o) { this.o = o; } close() {} },
    cameraAPI: { logCameraDisconnect: () => Promise.resolve({ ok: true }) },
  };

  const RealDate = Date;
  const FakeDate = class extends RealDate {
    constructor(...a) { super(...(a.length ? a : [now])); }
    static now() { return now; }
  };
  const context = vm.createContext({
    window, Date: FakeDate, document: {}, RTCPeerConnection: FakePeerConnection,
    console: { warn() {}, log() {}, error() {} },
  });
  vm.runInContext(SOURCE, context);
  const kit = window.ScreenGodCameraKit;

  const listeners = {};
  const video = {
    addEventListener: (n, fn) => { listeners[n] = fn; },
    removeEventListener() {}, pause() {}, play: () => Promise.resolve(), srcObject: null, currentTime: 0,
  };
  const stream = new kit.CameraStream({
    url: "http://x/whep", video, label: "jp/cam1", id: "cam1", roomId: "jp",
    streamKind, signal: {}, neverUpRetryMs,
    onState: (state, self) => states.push(self.viewState),
  });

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
  const progress = () => { video.currentTime += 1; };
  return { kit, stream, states, advance, playing, progress, video };
}

// --- 1. recovery means a moving picture --------------------------------------

test("a picture that never moves is not called recovered, so the backoff keeps climbing", () => {
  const h = harness();
  h.stream.fail("stream stalled");
  const delays = [h.stream.lastDelayMs];
  for (let i = 0; i < 4; i += 1) {
    h.advance(h.stream.lastDelayMs); // reconnect
    h.playing();                     // one frame...
    h.advance(10_000);               // ...and nothing after it, for longer than MIN_STABLE_LIVE_MS
    assert.notEqual(h.stream.outage, null, "the outage stays open");
    h.stream.fail("stream stalled"); // the stall watchdog's verdict
    delays.push(h.stream.lastDelayMs);
  }
  assert.deepEqual(delays, [1000, 2000, 5000, 10000, 10000]);
});

test("a picture that moves is recovered once it has held, and the backoff resets", () => {
  const h = harness();
  h.stream.fail("stream stalled");
  h.advance(1000);
  h.playing();
  h.advance(4000);
  assert.notEqual(h.stream.outage, null, "not moved yet - not recovered");
  h.progress();
  h.advance(4000);
  assert.equal(h.stream.outage, null);
  assert.equal(h.stream.attempt, 0);
});

// --- 1b. a camera that never came up slows down (rooms.html's opt-in) -------

function failRepeatedly(h, times) {
  const delays = [];
  for (let i = 0; i < times; i += 1) {
    h.stream.fail("no route");
    delays.push(h.stream.lastDelayMs);
    h.advance(h.stream.lastDelayMs);
  }
  return delays;
}

test("with neverUpRetryMs, a camera that never came up drops to the slow pace after the backoff", () => {
  const h = harness({ neverUpRetryMs: 60_000 });
  assert.deepEqual(failRepeatedly(h, 6), [1000, 2000, 5000, 10000, 60000, 60000]);
});

test("with neverUpRetryMs, a camera that was up keeps the normal backoff", () => {
  const h = harness({ neverUpRetryMs: 60_000 });
  h.playing();
  h.progress();
  h.advance(4000);
  assert.equal(h.stream.everUp, true);
  assert.deepEqual(failRepeatedly(h, 6), [1000, 2000, 5000, 10000, 10000, 10000]);
});

test("without neverUpRetryMs, nothing changes", () => {
  const h = harness();
  assert.deepEqual(failRepeatedly(h, 6), [1000, 2000, 5000, 10000, 10000, 10000]);
});

// --- 2. a Home Assistant stream rides out ICE "disconnected" ---------------

function haReader(h) {
  const errors = [];
  const reader = new h.kit.HomeAssistantWebrtcReader({
    cameraId: "cam1", onTrack() {}, onError: (e) => errors.push(e), signal: { offer() {}, close() {} },
  });
  return { reader, errors, pc: reader.pc };
}

test("ICE disconnected that recovers inside the grace is not an error", () => {
  const h = harness();
  const { pc, errors } = haReader(h);
  pc.setIce("disconnected");
  h.advance(3000);
  pc.setIce("connected");
  h.advance(10_000);
  assert.deepEqual(errors, []);
});

test("ICE disconnected that lasts past the grace is reported as before", () => {
  const h = harness();
  const { pc, errors } = haReader(h);
  pc.setIce("disconnected");
  h.advance(4999);
  assert.deepEqual(errors, []);
  h.advance(1);
  assert.deepEqual(errors, ["Home Assistant stream disconnected"]);
});

test("ICE failed is reported at once, and only once", () => {
  const h = harness();
  const { pc, errors } = haReader(h);
  pc.setIce("disconnected");
  pc.setIce("failed");
  h.advance(10_000);
  assert.deepEqual(errors, ["Home Assistant stream failed"]);
});

test("closing the reader cancels a pending disconnect", () => {
  const h = harness();
  const { reader, pc, errors } = haReader(h);
  pc.setIce("disconnected");
  reader.close();
  h.advance(10_000);
  assert.deepEqual(errors, []);
});

// --- 4/5. what the GM is shown ----------------------------------------------

test("a drop from live is a quiet blip, then Reconnecting, then Offline after 30s", () => {
  const h = harness();
  h.playing();
  assert.equal(h.stream.viewState, "live");
  h.stream.fail("stream stalled");
  assert.equal(h.stream.viewState, "blip");
  h.advance(2999);
  assert.equal(h.stream.viewState, "blip");
  h.advance(1);
  assert.equal(h.stream.viewState, "reconnecting");
  assert.equal(h.states.at(-1), "reconnecting", "the tile was repainted at 3s");
  h.advance(27_000);
  assert.equal(h.stream.viewState, "offline");
  assert.equal(h.states.at(-1), "offline", "the tile was repainted at 30s");
});

test("a blip that comes back in time is never shown as anything but live", () => {
  const h = harness();
  h.playing();
  h.states.length = 0;
  h.stream.fail("Home Assistant stream disconnected");
  h.advance(1000);   // backoff
  h.playing();       // back after ~1s
  h.advance(60_000);
  assert.ok(h.states.every((s) => s === "blip" || s === "live"), h.states.join(","));
});

test("a camera that never had a picture says Reconnecting, not a quiet blip", () => {
  const h = harness();
  h.stream.fail("no video received");
  assert.equal(h.stream.viewState, "reconnecting");
});

test("the first connect still reads Connecting", () => {
  const h = harness();
  assert.equal(h.stream.viewState, "connecting");
});

test("tileView paints a blip as live over a quiet held frame", () => {
  const h = harness();
  const view = (viewState, override) => {
    const v = h.kit.tileView({ viewState }, override);
    return `${v.state}/${v.frozen}`;
  };
  assert.equal(view("live"), "live/live");
  assert.equal(view("blip"), "live/quiet");
  assert.equal(view("reconnecting"), "reconnecting/held");
  assert.equal(view("offline"), "offline/held");
  assert.equal(view("connecting"), "connecting/held");
  assert.equal(view("disabled"), "disabled/clear");
  assert.equal(view("blip", "disabled"), "disabled/clear", "the page's override wins");
  assert.equal(h.kit.STATE_LABELS.reconnecting, "Reconnecting");
});

test("the held frame goes up quiet, is marked stale later, and never goes back to quiet", () => {
  const els = [];
  const makeEl = () => {
    const classes = new Set();
    const el = {
      className: "", textContent: "", width: 0, height: 0,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      getContext: () => ({ drawImage() {} }),
    };
    els.push(el);
    return el;
  };
  const window = { setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {} };
  const context = vm.createContext({
    window, Date, console, document: { createElement: makeEl },
  });
  vm.runInContext(SOURCE, context);
  const root = { appendChild() {} };
  const video = { videoWidth: 640, videoHeight: 480 };
  const frozen = window.ScreenGodCameraKit.attachFrozenFrame(root, video);
  const [canvas, badge] = els;
  // attachFrozenFrame sets className directly, so seed the Set to match.
  canvas.classList.add("hidden");
  badge.classList.add("hidden");

  frozen.live(); // grabs a frame
  frozen.hold({ quiet: true });
  assert.ok(!canvas.classList.contains("hidden"), "frame is up");
  assert.ok(canvas.classList.contains("quiet"), "undimmed");
  assert.ok(badge.classList.contains("hidden"), "no stale badge yet");

  frozen.hold();
  assert.ok(!canvas.classList.contains("quiet"), "now dimmed");
  assert.ok(!badge.classList.contains("hidden"), "and badged");

  frozen.hold({ quiet: true });
  assert.ok(!canvas.classList.contains("quiet"), "a stale frame never looks live again");
  assert.ok(!badge.classList.contains("hidden"));
});
