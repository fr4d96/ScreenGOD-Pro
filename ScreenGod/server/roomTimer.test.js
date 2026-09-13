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

// --- counting from Stop ----------------------------------------------------
//
// The five minutes now run from Stop, not from the Finish dialog being saved,
// so the result can be saved after the room has already been cleared. These
// pin what happens then. Fake timers, so nobody waits five minutes.

test("a result saved while the countdown runs does not restart or clear it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const room = fakeRoom();
  roomTimer.scheduleEndReset(room); // Stop
  const pending = room.endResetTimer;

  t.mock.timers.tick(2 * 60 * 1000);
  roomTimer.endResultShown(room); // Finish saved two minutes later

  assert.strictEqual(room.endResetTimer, pending, "the deadline Stop set is kept");
  assert.deepStrictEqual(room.gameState.clue, { text: "ESCAPED!" }, "the result stays up until then");
  roomTimer.cancelEndReset(room);
});

test("the room clears five minutes after Stop, whatever the dialog is doing", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const room = fakeRoom();
  room.timerState.totalSeconds = 1234;
  roomTimer.scheduleEndReset(room);

  t.mock.timers.tick(5 * 60 * 1000);

  assert.strictEqual(room.gameState.clue, null, "the end screen is gone");
  assert.strictEqual(room.timerState.totalSeconds, 3600, "the clock is back to the start");
  assert.strictEqual(room.endResetState, "done");
});

test("a result saved AFTER the room cleared is cleared again, not left up", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const room = fakeRoom();
  roomTimer.scheduleEndReset(room);
  t.mock.timers.tick(5 * 60 * 1000);

  // The dialog finally saves: the result lands on the empty room...
  room.gameState = { clue: { text: "ESCAPED! Time : 42:13" }, controlClue: null, clickedClueId: null, shownClueIds: [] };
  roomTimer.endResultShown(room);

  assert.strictEqual(room.gameState.clue, null, "...and nothing else would ever remove it");
});

test("a late result never clears a game that has started since", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const room = fakeRoom();
  roomTimer.scheduleEndReset(room);
  t.mock.timers.tick(5 * 60 * 1000);

  roomTimer.command(room, "start"); // the next group is already playing
  room.gameState = { clue: { text: "a hint for the new game" }, controlClue: null, clickedClueId: null, shownClueIds: [] };
  roomTimer.endResultShown(room);

  assert.deepStrictEqual(room.gameState.clue, { text: "a hint for the new game" });
  roomTimer.command(room, "pause");
});
