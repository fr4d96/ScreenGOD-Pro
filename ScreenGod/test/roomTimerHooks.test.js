// The authoritative clock's hooks, after the multi-room merge.
//
// WHY THIS FILE EXISTS
//   Before the merge these notifications came from control_section/timer.js,
//   which owned the countdown. The clock moved to server/roomTimer.js, and for
//   one commit nothing fired them at all - so pauses and +1/-1 vanished from
//   every record and completion times became raw wall clock. Nothing failed;
//   the numbers were just quietly wrong, which is the worst way for this to
//   break. These tests pin the wiring so it cannot happen twice.
//
//   They assert the TRANSITIONS, not the clock arithmetic - computeClock is
//   already covered in gameSessionService.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Module = require("node:module");

const appRoot = path.join(__dirname, "..");

// roomTimer -> displayHub is irrelevant here; stub it so nothing broadcasts.
const hubId = require.resolve("../server/displayHub.js");
require.cache[hubId] = new Module(hubId, null);
require.cache[hubId].filename = hubId;
require.cache[hubId].loaded = true;
require.cache[hubId].exports = {
  toRoom() {},
  // The clock becoming running also stops the room's intro video - see the
  // becoming-running hook in server/roomTimer.js, and test/introVideoStop.test.js
  // for what it sends.
  toDisplay() {},
  sendEventToClient() {},
  // The end-of-game reset tells control clients `room-reset` - captured so
  // the tests below can see that the early reset announces itself exactly as
  // the timed one does.
  toControl: (...a) => broadcasts.push(a),
};
const broadcasts = [];

// Capture what roomTimer tells the session service.
const calls = [];
const serviceId = require.resolve("../analytics/gameSessionService.js");
require.cache[serviceId] = new Module(serviceId, null);
require.cache[serviceId].filename = serviceId;
require.cache[serviceId].loaded = true;
require.cache[serviceId].exports = {
  notifyTimerRunning: (...a) => calls.push(["running", ...a]),
  notifyTimerPaused: (...a) => calls.push(["paused", ...a]),
  notifyTimerAdjusted: (...a) => calls.push(["adjusted", ...a]),
  endResumeWindow: (...a) => calls.push(["resume-closed", ...a]),
};

const roomTimer = require("../server/roomTimer.js");

/** The bits of a Room that roomTimer touches. */
function fakeRoom() {
  return {
    id: "gold-heist",
    timerInterval: null,
    timerState: { totalSeconds: 3600, isRunning: false, updatedAt: 0 },
    gameHistory: [],
    clearHistory() {
      this.gameHistory = [];
    },
    timerPayload() {
      return { timeString: "60:00", isRed: false, ...this.timerState };
    },
  };
}

test.beforeEach(() => {
  calls.length = 0;
  broadcasts.length = 0;
});

test("starting the countdown reports it running, once", () => {
  const room = fakeRoom();
  roomTimer.command(room, "start");
  assert.deepEqual(calls, [["running", "gold-heist"]]);

  // Already running: a redundant command must report nothing, or the service
  // sees a second "start" it has to decide how to ignore.
  roomTimer.command(room, "start");
  assert.equal(calls.length, 1);
  roomTimer.command(room, "pause"); // leave no interval behind
});

test("pausing reports a pause, and only when the clock was actually running", () => {
  const room = fakeRoom();

  // Pausing an idle clock is the case that produced phantom paused time when
  // the renderer owned this - it must stay silent.
  roomTimer.command(room, "pause");
  assert.deepEqual(calls, []);

  roomTimer.command(room, "start");
  roomTimer.command(room, "pause");
  assert.deepEqual(calls, [["running", "gold-heist"], ["paused", "gold-heist"]]);
});

test("toggle reports whichever transition it caused", () => {
  const room = fakeRoom();
  roomTimer.command(room, "toggle"); // -> running
  roomTimer.command(room, "toggle"); // -> stopped
  roomTimer.command(room, "toggle"); // -> running again
  assert.deepEqual(calls.map((c) => c[0]), ["running", "paused", "running"]);
  roomTimer.command(room, "pause");
});

test("reset stops a running clock, and says so", () => {
  const room = fakeRoom();
  roomTimer.command(room, "start");
  calls.length = 0;

  roomTimer.command(room, "reset");
  assert.deepEqual(calls, [["paused", "gold-heist"]]);

  // Resetting an already-stopped clock changes nothing to report.
  calls.length = 0;
  roomTimer.command(room, "reset");
  assert.deepEqual(calls, []);
});

test("+1 and -1 are reported as SIGNED display adjustments", () => {
  const room = fakeRoom();
  roomTimer.command(room, "add", { seconds: 60 });
  roomTimer.command(room, "subtract", { seconds: 60 });
  assert.deepEqual(calls, [
    ["adjusted", 60, "gold-heist"],
    ["adjusted", -60, "gold-heist"],
  ]);
});

test("an adjustment the clock refuses is not reported either", () => {
  // roomTimer rejects a non-numeric or absurd seconds value rather than
  // coercing it. Reporting one would put an adjustment in the record that
  // never happened to the clock.
  const room = fakeRoom();
  roomTimer.command(room, "add", { seconds: "abc" });
  roomTimer.command(room, "add", { seconds: 1e15 });
  assert.deepEqual(calls, []);
});

test("an unknown action touches neither the clock nor the record", () => {
  const room = fakeRoom();
  roomTimer.command(room, "explode");
  assert.deepEqual(calls, []);
  assert.equal(room.timerState.isRunning, false);
});

// ---------------------------------------------------------------------------
// The five-minute end-of-game clear, brought forward by a console's "clear
// the room now" button (endResetNow). It must be the SAME reset the timer
// runs - and only run when that timer is actually pending.
// ---------------------------------------------------------------------------

test("clearing the room now runs the pending end reset at once", () => {
  const room = fakeRoom();
  roomTimer.command(room, "start");
  roomTimer.command(room, "pause"); // Stop leaves the clock paused mid-game
  roomTimer.scheduleEndReset(room);
  assert.equal(room.endResetState, "pending");
  calls.length = 0;

  assert.equal(roomTimer.endResetNow(room), true);

  // The timer is gone, the reset is done, and it did everything the timed
  // one does: cleared the board and the game history, closed the Resume
  // window, told the consoles.
  assert.equal(room.endResetTimer, null);
  assert.equal(room.endResetState, "done");
  assert.deepEqual(calls, [["resume-closed", "gold-heist"]]);
  assert.deepEqual(
    broadcasts.map(([channel]) => channel),
    ["clue-state", "history-updated", "room-reset"]
  );
  assert.deepEqual(room.gameState, {
    clue: null,
    controlClue: null,
    clickedClueId: null,
    shownClueIds: [],
  });
  assert.equal(room.timerState.totalSeconds, 3600);
});

test("clearing the room now is refused unless an end reset is pending", () => {
  const room = fakeRoom();

  // Nothing has ended: nothing to bring forward.
  assert.equal(roomTimer.endResetNow(room), false);
  assert.deepEqual(broadcasts, []);

  // A game in play: refusing is what keeps the button from wiping it.
  roomTimer.command(room, "start");
  roomTimer.command(room, "subtract", { seconds: 60 });
  const before = room.timerState.totalSeconds;
  assert.equal(roomTimer.endResetNow(room), false);
  assert.equal(room.timerState.isRunning, true);
  assert.equal(room.timerState.totalSeconds, before);
  assert.deepEqual(broadcasts, []);

  // Already cleared: a second press does not clear it twice.
  roomTimer.command(room, "pause");
  roomTimer.scheduleEndReset(room);
  roomTimer.endResetNow(room);
  broadcasts.length = 0;
  assert.equal(roomTimer.endResetNow(room), false);
  assert.deepEqual(broadcasts, []);
  roomTimer.command(room, "reset");
});
