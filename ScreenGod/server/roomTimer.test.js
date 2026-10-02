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
    gameHistory: [{ kind: "game", label: "Game started", clock: "60:00" }],
    clearHistory() {
      this.gameHistory = [];
    },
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

// --- telling the console the reset fired ------------------------------------
//
// The reset used to be silent: the room cleared itself, but nothing told the
// operator's console it had happened, so an operator who was mid-glance at a
// different room had no way to notice. displayHub.toControl now pushes a
// "room-reset" event to control clients when the five minutes elapse. These
// pin who hears about it - control, not the on-screen display - and that
// nothing is sent while the countdown is merely pending.

// A fake websocket that just remembers what it was sent, standing in for the
// real one displayHub would iterate over in room.controlClients / displayClients.
function fakeSocket() {
  return {
    readyState: 1,
    OPEN: 1,
    events: [],
    send(raw) {
      this.events.push(JSON.parse(raw));
    },
  };
}

test("the end reset tells a control client the room has moved on", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const room = fakeRoom();
  const control = fakeSocket();
  room.controlClients.add(control);
  roomTimer.scheduleEndReset(room);

  t.mock.timers.tick(5 * 60 * 1000);

  const resetEvent = control.events.find((e) => e.channel === "room-reset");
  assert.ok(resetEvent, "the console is told the room has moved on");
  assert.deepStrictEqual(resetEvent.data, { roomId: room.id });
});

test("a display client is not told about the reset - that is control-only", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const room = fakeRoom();
  const display = fakeSocket();
  room.displayClients.add(display);
  roomTimer.scheduleEndReset(room);

  t.mock.timers.tick(5 * 60 * 1000);

  const resetEvent = display.events.find((e) => e.channel === "room-reset");
  assert.strictEqual(resetEvent, undefined, "the on-screen display has no business hearing about this");
});

test("nothing is sent while the countdown is only pending", () => {
  const room = fakeRoom();
  const control = fakeSocket();
  room.controlClients.add(control);
  roomTimer.scheduleEndReset(room);

  assert.strictEqual(
    control.events.length,
    0,
    "the event is for when the reset actually fires, not for scheduling it"
  );
  roomTimer.cancelEndReset(room);
});

// --- ending the undo as well as the end screen -------------------------------
//
// Clearing the board and the clock is only half of handing a room to the next
// group. The other half lives in analytics/gameSessionService.js: the resume
// handle behind the Resume Session button, which nothing here used to touch.
// It does not expire on its own - only a restart, a new game or a human
// finalize takes it away - so a Resume five minutes after Stop still worked,
// restoring the stopped game onto the 60:00 clock this reset had just set and
// charging these five idle minutes to the previous group as pause time.
//
// What these pin is the WIRING, not the semantics: that the reset asks the
// service to close the window, that it asks before telling any console the
// room has moved on, and that merely scheduling the reset asks nothing. The
// semantics - what closing it does to getPendingFinish() and resumeSession()
// - are in test/autoFinalize.test.js, against the real service.
const sessionService = require("../analytics/gameSessionService.js");

test("the end reset closes the resume window", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const closed = t.mock.method(sessionService, "endResumeWindow", () => true);
  const room = fakeRoom();
  roomTimer.scheduleEndReset(room);

  t.mock.timers.tick(5 * 60 * 1000);

  assert.strictEqual(closed.mock.callCount(), 1, "the undo is over when the room is");
  // roomTimer's notifySession appends the room id, which is what makes this
  // the right room's window and not some other room's.
  assert.deepStrictEqual(closed.mock.calls[0].arguments, [room.id]);
});

// A console hides its Resume bar when it hears `room-reset`, so between the
// two calls there is a window in which the button is still on screen and
// clickable. Closing the server's window first means the worst case in that
// window is a refusal with a reason, rather than a resume that succeeds.
test("the resume window is closed before any console is told", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const order = [];
  t.mock.method(sessionService, "endResumeWindow", () => {
    order.push("endResumeWindow");
    return true;
  });
  const room = fakeRoom();
  const control = fakeSocket();
  const send = control.send.bind(control);
  control.send = (raw) => {
    if (JSON.parse(raw).channel === "room-reset") order.push("room-reset");
    send(raw);
  };
  room.controlClients.add(control);
  roomTimer.scheduleEndReset(room);

  t.mock.timers.tick(5 * 60 * 1000);

  assert.deepStrictEqual(order, ["endResumeWindow", "room-reset"]);
});

// The five minutes are the undo: a game stopped ten seconds ago is exactly
// the accidental Stop the whole feature exists for. If the window were closed
// when the reset was merely SCHEDULED, Resume would be dead the instant Stop
// was pressed - which is the bug test/autoFinalize.test.js's auto-finalize
// regression test covers from the other side.
test("scheduling the reset does not close the resume window", (t) => {
  const closed = t.mock.method(sessionService, "endResumeWindow", () => true);
  const room = fakeRoom();
  roomTimer.scheduleEndReset(room);

  assert.strictEqual(closed.mock.callCount(), 0, "the undo lasts the full five minutes");
  roomTimer.cancelEndReset(room);
});

// A reset the operator presses themselves is not the end of a game - it is
// often the START of one, from a console tidying the room up before the next
// group is let in. Closing the resume window there would take the undo away
// from a Stop that might have happened seconds earlier.
test("an operator's own Reset does not close the resume window", (t) => {
  const closed = t.mock.method(sessionService, "endResumeWindow", () => true);
  const room = fakeRoom();

  roomTimer.command(room, "reset");

  assert.strictEqual(closed.mock.callCount(), 0);
});

// A recording failure must never be able to stop a room being handed over -
// the same rule notifySession follows for every other hook. A room stuck on
// "ESCAPED!" is visible to paying guests; a resume window left open is not.
test("a failure closing the resume window still lets the room reset", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(sessionService, "endResumeWindow", () => {
    throw new Error("the journal is on fire");
  });
  t.mock.method(console, "error", () => {}); // the thrown error is logged, not shown
  const room = fakeRoom();
  const control = fakeSocket();
  room.controlClients.add(control);
  roomTimer.scheduleEndReset(room);

  t.mock.timers.tick(5 * 60 * 1000);

  assert.strictEqual(room.timerState.totalSeconds, 3600, "the clock still reset");
  assert.strictEqual(room.gameState.clue, null, "the board still cleared");
  assert.ok(
    control.events.find((e) => e.channel === "room-reset"),
    "the console was still told"
  );
});

// The game history is the last group's log. The next group's GM should open
// the console to an empty one, not the previous game's hints - and every
// console on the room has to see it go, not just the one that pressed.
test("the five-minute clear empties the game history and tells the consoles", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const room = fakeRoom();
  const control = fakeSocket();
  room.controlClients.add(control);
  roomTimer.scheduleEndReset(room);

  t.mock.timers.tick(5 * 60 * 1000);

  assert.deepStrictEqual(room.gameHistory, []);
  const update = control.events.find((e) => e.channel === "history-updated");
  assert.ok(update, "the consoles are sent the emptied log");
  assert.deepStrictEqual(update.data, []);
});

test('"clear the room now" empties the game history too', () => {
  const room = fakeRoom();
  roomTimer.scheduleEndReset(room);

  assert.strictEqual(roomTimer.endResetNow(room), true);
  assert.deepStrictEqual(room.gameHistory, []);
});

test('"clear the room now" mid-game leaves the history alone', () => {
  // No end reset pending means a game is in play (or the room already
  // cleared): the press is refused, and the live game's log must survive it.
  const room = fakeRoom();

  assert.strictEqual(roomTimer.endResetNow(room), false);
  assert.strictEqual(room.gameHistory.length, 1);
});
