// The intro video that outlived the clock.
//
// WHY THIS FILE EXISTS
//   A room's guest display plays an intro video, and a room can have MORE
//   THAN ONE display connected - a console opens a second guest display next
//   to the room PC's, or one joins mid-video off the display-ready catch-up.
//   Every display plays its OWN copy of the intro, but only the FIRST one to
//   finish reports `video-ended`, which is what started the clock. Nothing
//   ever told the other displays to stop, so a screen kept playing the intro
//   - guests still watching a video - with the countdown already running in
//   front of them.
//
//   This used to be fixed in the "to-main-window" / "video-ended" handler in
//   server/localServer.js: reset the displays, THEN start the clock. That
//   caught the video-ended case, but missed every other way a room's clock
//   can start - the operator's own play button (which sends "toggle", not
//   "start", and has no video-ended behind it at all) and Resume Session
//   after an accidental Stop. Either of those left a straggling display
//   stuck on the intro forever, since nothing watching for video-ended would
//   ever fire for them.
//
//   The fix moved to server/roomTimer.js, onto the clock's own "just became
//   running" transition (`if (state.isRunning && !wasRunning)`), so it fires
//   no matter which command made the clock start. These tests pin that: the
//   reset is sent on every route into "running", is sent before the room's
//   `update-timer` broadcast (a display must be told the intro is over
//   before the clock it is still playing over starts counting down), and is
//   NOT sent again for a command that finds the clock already running - the
//   actual regression, where a straggler's own late video-ended (or a
//   repeated Start) must not fire a second reset.
//
//   The video-ended handler itself still has its one-shot latch
//   (`room.startTimerAfterVideo`) to decide whether the video finishing
//   should start the clock at all - that is tested separately, at the
//   localServer layer, in test/introLatch.test.js. This file only drives
//   server/roomTimer.js's `command()` directly, the same way
//   test/roomTimerHooks.test.js does.

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// Stub displayHub and gameSessionService BEFORE requiring roomTimer, exactly
// as test/roomTimerHooks.test.js does: write a fake module straight into
// require.cache so the real ones - real sockets, a real session record -
// never load.
const calls = [];

const hubId = require.resolve("../server/displayHub.js");
require.cache[hubId] = new Module(hubId, null);
require.cache[hubId].filename = hubId;
require.cache[hubId].loaded = true;
require.cache[hubId].exports = {
  // Both recorded into ONE shared, ordered array so tests can assert that the
  // intro reset (toDisplay) lands before the clock broadcast (toRoom).
  toDisplay: (channel, data, room) => calls.push(["toDisplay", channel, data, room.id]),
  toRoom: (channel, data, room) => calls.push(["toRoom", channel, data, room.id]),
  toControl: () => {},
  sendEventToClient: () => {},
};

const serviceId = require.resolve("../analytics/gameSessionService.js");
require.cache[serviceId] = new Module(serviceId, null);
require.cache[serviceId].filename = serviceId;
require.cache[serviceId].loaded = true;
require.cache[serviceId].exports = {
  notifyTimerRunning: () => {},
  notifyTimerPaused: () => {},
  notifyTimerAdjusted: () => {},
};

const roomTimer = require("../server/roomTimer.js");

/** The bits of a Room that roomTimer touches, plus the intro-video fields. */
function fakeRoom() {
  return {
    id: "pirate-ship",
    timerInterval: null,
    timerState: { totalSeconds: 3600, isRunning: false, updatedAt: 0 },
    timerPayload() {
      return { timeString: "60:00", isRed: false, ...this.timerState };
    },
    // A room mid-intro when the clock starts: both should be cleared by the
    // becoming-running hook regardless of which route got it there.
    startTimerAfterVideo: true,
    videoPlaying: true,
  };
}

function resetCall() {
  return calls.find((c) => c[0] === "toDisplay" && c[1] === "video-control");
}

test.beforeEach(() => {
  calls.length = 0;
});

test('command(room, "start") on a stopped clock resets the intro and clears the video flags', () => {
  const room = fakeRoom();
  roomTimer.command(room, "start");

  const reset = resetCall();
  assert.ok(reset, "video-control was broadcast to the room's displays");
  assert.deepEqual(reset[2], { action: "reset" });
  assert.equal(reset[3], "pirate-ship");

  assert.equal(room.startTimerAfterVideo, false);
  assert.equal(room.videoPlaying, false);

  roomTimer.command(room, "pause"); // leave no interval behind
});

test('THE MANUAL-START CASE: command(room, "toggle") resets the intro too', () => {
  // This is the operator's play button. It sends "toggle", never "start",
  // and there is no video-ended behind it at all - if the reset lived in the
  // video-ended handler instead of here, a manual start would leave a
  // straggling display stuck on the intro forever.
  const room = fakeRoom();
  roomTimer.command(room, "toggle");

  const reset = resetCall();
  assert.ok(reset, "video-control was broadcast to the room's displays");
  assert.deepEqual(reset[2], { action: "reset" });

  assert.equal(room.startTimerAfterVideo, false);
  assert.equal(room.videoPlaying, false);

  roomTimer.command(room, "pause");
});

test("the reset is sent before the update-timer broadcast", () => {
  const room = fakeRoom();
  roomTimer.command(room, "start");

  const resetIndex = calls.findIndex((c) => c[0] === "toDisplay" && c[1] === "video-control");
  const broadcastIndex = calls.findIndex((c) => c[0] === "toRoom" && c[1] === "update-timer");

  assert.notEqual(resetIndex, -1, "the reset was sent");
  assert.notEqual(broadcastIndex, -1, "the timer broadcast was sent");
  assert.ok(
    resetIndex < broadcastIndex,
    "a display must be told the intro is over before the clock it is still playing over starts counting down"
  );

  roomTimer.command(room, "pause");
});

test("an already-running clock sends no reset on a repeated start - the !wasRunning guard", () => {
  // This is what stops a straggling display's late video-ended, or a
  // repeated Start click, from firing a second reset once the clock is
  // already running.
  const room = fakeRoom();
  roomTimer.command(room, "start");
  calls.length = 0; // only care about what the SECOND, redundant start does

  roomTimer.command(room, "start");
  assert.equal(resetCall(), undefined, "no second reset was sent");

  roomTimer.command(room, "pause");
});

test("pause sends no video-control at all", () => {
  const room = fakeRoom();
  roomTimer.command(room, "start");
  calls.length = 0;

  roomTimer.command(room, "pause");
  assert.equal(resetCall(), undefined);
});
