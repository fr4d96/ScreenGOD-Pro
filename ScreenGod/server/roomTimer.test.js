const test = require("node:test");
const assert = require("node:assert");

const roomTimer = require("./roomTimer.js");

// What these tests are for.
//
// The end-of-game reset used to be a setTimeout inside the control panel's
// renderer, so it survived only as long as that page: reload the console and a
// room sat on "ESCAPED!" until somebody noticed. Moving it to the server fixes
// that, but introduces a worse failure mode if it is wrong - a reset that fires
// during the NEXT game would wipe a live board.
//
// So the two properties worth pinning are that it is scheduled when a game
// ends, and that starting a game cancels a pending one. Both are about the
// interaction between two timers, which is exactly what a unit test can hold
// still and a manual check cannot (nobody is going to sit through five minutes
// twice per change).

// A room is a big class with a folder behind it; these tests only need the
// surface roomTimer touches.
function fakeRoom() {
  return {
    id: "test-room",
    name: "Test Room",
    timerState: { totalSeconds: 3600, isRunning: false, updatedAt: Date.now() },
    timerInterval: null,
    endResetTimer: null,
    startTimerAfterVideo: false,
    gameState: { clue: { text: "ESCAPED!" }, controlClue: null, clickedClueId: null, shownClueIds: [1] },
    controlClients: new Set(),
    displayClients: new Set(),
    previewClients: new Set(),
    timerPayload() {
      return { timeString: "60:00", isRed: false, totalSeconds: this.timerState.totalSeconds, isRunning: this.timerState.isRunning };
    },
  };
}

test("a game ending schedules the end screen to clear", () => {
  const room = fakeRoom();
  roomTimer.scheduleEndReset(room);

  assert.ok(room.endResetTimer, "a reset should be pending");
  roomTimer.cancelEndReset(room);
});

test("it is five minutes, not two", () => {
  // The original project held the end screen for two minutes; Flo asked for
  // five. Worth pinning because the number is the whole feature.
  assert.strictEqual(roomTimer.END_RESET_MS, 5 * 60 * 1000);
});

test("starting a game cancels a pending end-screen reset", () => {
  const room = fakeRoom();
  roomTimer.scheduleEndReset(room);
  assert.ok(room.endResetTimer, "precondition: a reset is pending");

  roomTimer.command(room, "start");

  assert.strictEqual(
    room.endResetTimer,
    null,
    "the previous game's tidy-up must not fire during the next game"
  );
  roomTimer.command(room, "pause");
});

test("resetting the clock also cancels a pending end-screen reset", () => {
  const room = fakeRoom();
  roomTimer.scheduleEndReset(room);
  roomTimer.command(room, "reset");

  assert.strictEqual(room.endResetTimer, null);
});

test("pausing does NOT cancel it - a pause is not a new game", () => {
  const room = fakeRoom();
  roomTimer.scheduleEndReset(room);
  roomTimer.command(room, "pause");

  assert.ok(
    room.endResetTimer,
    "stopGame pauses the clock on its way out; that must not undo the reset it just asked for"
  );
  roomTimer.cancelEndReset(room);
});

test("scheduling twice leaves only one pending reset", () => {
  const room = fakeRoom();
  roomTimer.scheduleEndReset(room);
  const first = room.endResetTimer;
  roomTimer.scheduleEndReset(room);

  assert.notStrictEqual(room.endResetTimer, first, "the second call should replace the first");
  roomTimer.cancelEndReset(room);
});

// --- waiting for the intro video ------------------------------------------
//
// A game's clock starts when the intro finishes. That intent used to be a
// variable in the console's renderer, so it died with the page - press Start in
// the command centre, return to the overview (which destroys the console
// iframe), and the clock never started. It is room state now, and these pin the
// one thing that can go wrong with it: an operator touching the clock directly
// must settle the question the intro was going to answer, or the clock would
// start itself later, mid-game.

test("resetting the clock does NOT clear a pending wait for the intro", () => {
  // startGame() notifies the session layer - which is what arms the latch -
  // BEFORE it resets the clock. Clearing here would disarm the latch that the
  // same Start set one line earlier, and the countdown would never begin. It
  // also matches how the renderer latch behaved: resetTimer() never touched
  // it. Stop is what disarms a latch, and that is covered below.
  const room = fakeRoom();
  room.startTimerAfterVideo = true;

  roomTimer.command(room, "reset");

  assert.strictEqual(room.startTimerAfterVideo, true);
});

test("starting the clock by hand clears the wait", () => {
  const room = fakeRoom();
  room.startTimerAfterVideo = true;

  roomTimer.command(room, "start");

  assert.strictEqual(
    room.startTimerAfterVideo,
    false,
    "the clock is already running; the intro ending must not restart it"
  );
  roomTimer.command(room, "pause");
});

test("pausing does NOT clear the wait", () => {
  const room = fakeRoom();
  room.startTimerAfterVideo = true;

  roomTimer.command(room, "pause");

  assert.ok(
    room.startTimerAfterVideo,
    "a pause during the intro is not a decision about what happens when it ends"
  );
});

test("stopAll clears pending resets so the process can exit", () => {
  const room = fakeRoom();
  roomTimer.scheduleEndReset(room);
  roomTimer.stopAll([room]);

  assert.strictEqual(room.endResetTimer, null);
});
