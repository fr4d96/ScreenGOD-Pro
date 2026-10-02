// The stall watchdog and the recovery check read the decoded frame count as
// well as the playback clock (progressOf/movedBy in cameraStream.js): a stuck
// clock with frames still arriving is not a stall, and a picture where both
// stand still still is. Unlike the other cameraStream tests, setInterval runs
// here - the watchdog is an interval, and it is the thing under test.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "cameraStream.js"), "utf8");

// `quality`: "counts" (frames available), "absent" (no API), "throws".
function harness({ quality = "counts" } = {}) {
  let now = 1_000_000;
  let nextTimer = 1;
  const timers = new Map();
  const sent = [];

  const schedule = (fn, ms, every) => {
    const id = nextTimer++;
    timers.set(id, { fn, at: now + ms, every });
    return id;
  };
  const window = {
    setTimeout: (fn, ms) => schedule(fn, ms, null),
    clearTimeout: (id) => timers.delete(id),
    setInterval: (fn, ms) => schedule(fn, ms, ms),
    clearInterval: (id) => timers.delete(id),
    MediaMTXWebRTCReader: class { constructor(o) { this.o = o; } close() {} },
    cameraAPI: { logCameraDisconnect: (r) => { sent.push(r); return Promise.resolve({ ok: true }); } },
  };

  const RealDate = Date;
  const FakeDate = class extends RealDate {
    constructor(...a) { super(...(a.length ? a : [now])); }
    static now() { return now; }
  };
  const context = vm.createContext({
    window, Date: FakeDate, document: {}, console: { warn() {}, log() {}, error() {} },
  });
  vm.runInContext(SOURCE, context);

  const listeners = {};
  const video = {
    addEventListener: (n, fn) => { listeners[n] = fn; },
    removeEventListener() {}, pause() {}, play: () => Promise.resolve(), srcObject: null,
    currentTime: 0,
    frames: 0,
  };
  if (quality === "counts") video.getVideoPlaybackQuality = () => ({ totalVideoFrames: video.frames });
  if (quality === "throws") video.getVideoPlaybackQuality = () => { throw new Error("not here"); };

  const stream = new window.ScreenGodCameraKit.CameraStream({
    url: "http://x/whep", video, label: "pow/pow-2", id: "pow-2", roomId: "pow", signal: {},
  });

  // Advance the clock, running timers (and re-arming intervals) as they fall due.
  const advance = (ms, each) => {
    const target = now + ms;
    for (;;) {
      const due = [...timers].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, t] = due;
      now = t.at;
      if (each) each();
      if (t.every) t.at += t.every; else timers.delete(id);
      t.fn();
    }
    now = target;
  };
  const playing = () => { stream.reader = stream.reader || {}; listeners.playing(); };
  return { stream, sent, video, advance, playing };
}

const stalls = (h) => h.sent.filter((r) => r.event === "down" && r.reason === "stream stalled");

test("a stuck clock with frames still arriving is not a stall", () => {
  const h = harness();
  h.playing();
  h.advance(60_000, () => { h.video.frames += 1; }); // clock never moves
  assert.equal(stalls(h).length, 0);
  assert.equal(h.stream.state, "live");
});

test("a picture where neither the clock nor the frames move is still a stall", () => {
  const h = harness();
  h.playing();
  h.advance(10_000);
  assert.equal(stalls(h).length, 1);
});

test("recovery that only the frame count saw is logged as movedBy frames", () => {
  const h = harness();
  h.playing();
  h.stream.fail("Home Assistant stream disconnected");
  h.advance(1000);
  h.playing();
  h.video.frames += 5; // frames arrive, the clock does not
  h.advance(4000);
  const up = h.sent.find((r) => r.event === "up");
  assert.ok(up, "the outage closed");
  assert.equal(up.movedBy, "frames");
});

test("recovery seen by both signals is logged as movedBy both", () => {
  const h = harness();
  h.stream.fail("no video received");
  h.advance(1000);
  h.playing();
  h.video.frames += 5;
  h.video.currentTime += 1;
  h.advance(4000);
  assert.equal(h.sent.find((r) => r.event === "up").movedBy, "both");
});

for (const quality of ["absent", "throws"]) {
  test(`with no usable frame count (${quality}) the clock decides, exactly as before`, () => {
    const h = harness({ quality });
    h.playing();
    h.advance(10_000);
    assert.equal(stalls(h).length, 1, "a stuck clock is a stall");

    const g = harness({ quality });
    g.playing();
    g.advance(60_000, () => { g.video.currentTime += 0.1; });
    assert.equal(stalls(g).length, 0, "a moving clock is not");
  });
}

test("the log writer keeps movedBy only on up lines, and only known values", () => {
  const log = require("../camera/cameraDisconnectLog.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "camlog-"));
  log.setFolderResolver(() => dir);
  try {
    log.logDisconnect({ id: "pow" }, { event: "up", cameraId: "c", movedBy: "frames" });
    log.logDisconnect({ id: "pow" }, { event: "up", cameraId: "c", movedBy: "<script>" });
    log.logDisconnect({ id: "pow" }, { event: "down", cameraId: "c", movedBy: "frames" });
    const lines = fs.readFileSync(path.join(dir, log.LOG_FILE_NAME), "utf8").trim().split(/\r?\n/).map(JSON.parse);
    assert.equal(lines[0].movedBy, "frames");
    assert.equal("movedBy" in lines[1], false);
    assert.equal("movedBy" in lines[2], false);
  } finally {
    log.setFolderResolver(null);
  }
});
