// The video-ended one-shot latch, at the localServer layer.
//
// WHY THIS FILE EXISTS
//   Split out of test/introVideoStop.test.js. That file drives
//   server/roomTimer.js's `command()` directly against the REAL module, to
//   pin that starting the clock - by any route - resets every display's
//   intro. This file instead drives the "to-main-window" / "video-ended"
//   handler in server/localServer.js, which needs roomTimer STUBBED (the
//   same require.cache trick test/roomTimerHooks.test.js uses) so a video
//   report never touches a real clock or a real interval. Node's
//   require.cache stubbing is process-wide, so a real roomTimer in one file
//   and a stubbed roomTimer in another cannot coexist in the same file - this
//   is why the localServer-layer assertion lives here instead.
//
//   What it pins: a room can have more than one display playing its own copy
//   of the intro, but only the FIRST one to finish reports "video-ended".
//   The one-shot latch (`room.startTimerAfterVideo`) is what stops that
//   first report - or a straggler's late one, or an aborted play() reporting
//   after Stop - from starting the clock a second time. (Stopping an
//   ALREADY-running clock's intro on every other display is roomTimer's own
//   job now - see the becoming-running hook in server/roomTimer.js and the
//   ordering/guard tests in test/introVideoStop.test.js.)

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// Stub displayHub and roomTimer BEFORE requiring localServer.js, the same way
// test/roomTimerHooks.test.js stubs displayHub: write a fake module straight
// into require.cache so the real ones - real sockets, a real setInterval
// clock - never load.
const calls = [];

const hubId = require.resolve("../server/displayHub.js");
require.cache[hubId] = new Module(hubId, null);
require.cache[hubId].filename = hubId;
require.cache[hubId].loaded = true;
require.cache[hubId].exports = {
  toDisplay: (channel, data, room) => calls.push(["toDisplay", channel, data, room.id]),
  toControl: (channel, data, room) => calls.push(["toControl", channel, data, room.id]),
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
  command: (room, action, payload) => calls.push(["command", action, payload, room.id]),
  sendCurrentState: () => {},
  broadcast: () => {},
  stopAll: () => {},
  scheduleEndReset: () => {},
  cancelEndReset: () => {},
  endResultShown: () => {},
};

const { buildEventHandlers } = require("../server/localServer.js");

/** The bits of a Room the "to-main-window" / video-ended handler touches. */
function fakeRoom() {
  return {
    id: "pirate-ship",
    startTimerAfterVideo: false,
    videoPlaying: true,
    audioState: {},
  };
}

/** A ctx as the real WS dispatcher builds it - see server/localServer.js. */
function fakeCtx(room) {
  return { room, reply: (...a) => calls.push(["reply", ...a]) };
}

const videoEnded = { channel: "video-ended", data: null };

test.beforeEach(() => {
  calls.length = 0;
});

test("video-ended with the latch armed starts the clock exactly once", () => {
  const handlers = buildEventHandlers();
  const room = fakeRoom();
  room.startTimerAfterVideo = true;

  handlers["to-main-window"](videoEnded, fakeCtx(room));

  const starts = calls.filter((c) => c[0] === "command" && c[1] === "start");
  assert.equal(starts.length, 1, "the clock was started");
  assert.equal(starts[0][3], "pirate-ship");

  // The latch is one-shot: consumed, not left armed.
  assert.equal(room.startTimerAfterVideo, false);
});

test("a straggling display's own video-ended does not start the clock again", () => {
  // THE REGRESSION. Two displays played the intro; the first one's
  // video-ended already consumed the latch and started the clock. The second
  // display finishing its own copy a moment later (or an aborted play()
  // reporting late) must not fire a second start.
  const handlers = buildEventHandlers();
  const room = fakeRoom();
  room.startTimerAfterVideo = true;

  handlers["to-main-window"](videoEnded, fakeCtx(room));
  calls.length = 0; // only care about what the SECOND report does

  handlers["to-main-window"](videoEnded, fakeCtx(room));

  assert.equal(
    calls.filter((c) => c[0] === "command" && c[1] === "start").length,
    0,
    "no second clock start"
  );
});

test("video-ended with the latch not armed does not start the clock", () => {
  // A preview page playing the intro outside a game, or a stray report with
  // no Start behind it - there is no clock waiting on this video, so nothing
  // should happen.
  const handlers = buildEventHandlers();
  const room = fakeRoom();
  room.startTimerAfterVideo = false;

  handlers["to-main-window"](videoEnded, fakeCtx(room));

  assert.equal(calls.filter((c) => c[0] === "command").length, 0, "the clock was left alone");
});
