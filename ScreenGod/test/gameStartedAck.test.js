// The Start confirmation: the "game-started" event handler now RETURNS its
// outcome promise, instead of only chaining .then()/.catch() off it, so
// server/localServer.js's WS router can turn that into an "event-ack" reply
// for a Start that asked for one (see sendWithAck() in webShim.js).
//
// What this file pins, at the buildEventHandlers() layer rather than over a
// real socket (no real timers, no real network - see test-on-windows-not-
// macos and heartbeat.test.js's own note on why):
//
//   1. The composed handler - withIntroLatch's `also()` wrapping
//      sessionHandlers' real one - still returns a promise at all. `also()`
//      used to return undefined unconditionally; it would be easy to lose the
//      forwarded value again in a future edit without a test to catch it.
//   2. The intro latch's synchronous effect (`ctx.room.startTimerAfterVideo`)
//      still runs BEFORE that promise settles, exactly as before this change -
//      the ack machinery must not have turned a synchronous side effect into
//      one that waits on I/O.
//   3. The resolved value is gameSessionService's real outcome, INCLUDING the
//      `stale` flag a stale Start resolves with (the stale-Start guard) -
//      this is what lets webShim.js tell "didn't reach" apart from "reached,
//      and the game is already running".
//
// Stubs displayHub and roomTimer the same way test/introLatch.test.js does
// (a real setInterval clock and real sockets have no place in this test);
// gameSessionService is left REAL, driven with an injected clock and a
// temp-folder sessionStore exactly like test/gameSessionService.test.js, so
// the outcome asserted on here is the real thing, not a stand-in for it.

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const hubId = require.resolve("../server/displayHub.js");
require.cache[hubId] = new Module(hubId, null);
require.cache[hubId].filename = hubId;
require.cache[hubId].loaded = true;
require.cache[hubId].exports = {
  toDisplay: () => {},
  toControl: () => {},
  toControlExcept: () => {},
  toRoom: () => {},
  toLocalControl: () => {},
  sendMediaToDisplay: () => {},
  sendMediaToControl: () => {},
  sendMediaToLocalControl: () => {},
  registerWsClient: () => {},
  sendEventToClient: () => {},
};

const roomTimerId = require.resolve("../server/roomTimer.js");
require.cache[roomTimerId] = new Module(roomTimerId, null);
require.cache[roomTimerId].filename = roomTimerId;
require.cache[roomTimerId].loaded = true;
require.cache[roomTimerId].exports = {
  command: () => {},
  sendCurrentState: () => {},
  broadcast: () => {},
  stopAll: () => {},
  scheduleEndReset: () => {},
  cancelEndReset: () => {},
  endResultShown: () => {},
};

const { buildEventHandlers } = require("../server/localServer.js");
const service = require("../analytics/gameSessionService.js");
const sessionStore = require("../storage/sessionStore.js");

const tempDataFolder = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-ack-"));
let clock = Date.parse("2026-08-31T10:00:00.000Z");
const advance = (ms) => { clock += ms; };

test.before(() => {
  sessionStore.configure({ dataFolderPath: tempDataFolder });
  service.configure({
    now: () => clock,
    getOfficialDurationSeconds: () => 3600,
    logger: { error: () => {}, warn: () => {}, log: () => {} },
  });
});

test.after(() => {
  fs.rmSync(tempDataFolder, { recursive: true, force: true });
});

test.beforeEach(() => {
  service.resetForTests();
  for (const file of ["sessions.json", "hint-events.json", "staff.json"]) {
    fs.rmSync(path.join(tempDataFolder, file), { force: true });
  }
});

function fakeRoom() {
  return { id: "default", startTimerAfterVideo: false, videoPlaying: false, audioState: {} };
}

function fakeCtx(room) {
  return { room, reply: () => {} };
}

test("game-started returns a promise, and the intro latch still runs synchronously", () => {
  const handlers = buildEventHandlers();
  const room = fakeRoom();

  const outcome = handlers["game-started"](undefined, fakeCtx(room));

  // Synchronous, before anything about the promise has settled.
  assert.equal(room.startTimerAfterVideo, true);
  assert.equal(typeof outcome.then, "function");

  return outcome.then((result) => {
    assert.equal(result.duplicate, false);
    assert.ok(result.session.sessionId);
  });
});

test("a stale Start's outcome (item 3) reaches the caller of the composed handler", async () => {
  const handlers = buildEventHandlers();

  const first = await handlers["game-started"](undefined, fakeCtx(fakeRoom()));
  service.notifyTimerRunning();
  advance(5 * 60 * 1000);

  const second = await handlers["game-started"](
    { knownSessionId: "not-the-live-one" },
    fakeCtx(fakeRoom())
  );

  assert.equal(second.stale, true);
  assert.equal(second.session.sessionId, first.session.sessionId);
});

test("a failed game-started resolves ok:false rather than rejecting", async () => {
  // The composed handler must never reject: server/localServer.js's WS router
  // attaches a .catch to convert a rejection into an ok:false ack, but
  // Electron's ipcMain.on() (register(), in ipc/sessionHandlers.js) discards
  // this same return value with no .catch of its own - a rejection there
  // would be an unhandled rejection in the desktop build.
  const originalStore = require("../storage/sessionStore.js").nextSessionId;
  require("../storage/sessionStore.js").nextSessionId = () => {
    throw new Error("boom");
  };
  try {
    const handlers = buildEventHandlers();
    // The service itself never rejects on a storage failure (see
    // gameSessionService.startGame's own try/catch) - this test exists to pin
    // that this handler's .catch() is at minimum harmless, not to force one.
    await assert.doesNotReject(handlers["game-started"](undefined, fakeCtx(fakeRoom())));
  } finally {
    require("../storage/sessionStore.js").nextSessionId = originalStore;
  }
});
