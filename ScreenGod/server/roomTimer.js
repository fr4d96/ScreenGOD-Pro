const displayHub = require("./displayHub.js");
const { ROOM_DURATION_SECONDS } = require("./room.js");

// The single owner of every room's clock.
//
// Before this existed the timer lived in `control_section/timer.js`, i.e. in
// each control client. That made opening a second control page for a running
// room destructive: the fresh page started at 60:00/stopped and immediately
// broadcast that as the room's state. Now control pages send commands and
// render whatever comes back, so any number of operators can watch or take
// over a room without disturbing it - which is what Phase 5's remote control
// requires.

const VALID_ACTIONS = new Set(["start", "pause", "toggle", "reset", "add", "subtract"]);

// An adjustment is a whole number of seconds within one day. Anything else is
// ignored rather than applied.
//
// `state.totalSeconds += payload.seconds` used to be unguarded, so a client
// sending {action:"add", seconds:"abc"} CONCATENATED - the room's clock became
// the string "3600abc" and every display showed NaN:NaN until someone reset it.
// A huge number was equally accepted (1e15 gave 16666666666726:40).
const MAX_ADJUST_SECONDS = 24 * 60 * 60;

// The clock itself is clamped too, so no sequence of legal adjustments can walk
// it somewhere absurd.
const MAX_CLOCK_SECONDS = 100 * 60 * 60;

function parseAdjustment(payload) {
  const raw = payload && payload.seconds !== undefined ? payload.seconds : 60;
  // Number("") and Number(null) are 0, and Number(true) is 1 - reject anything
  // that is not already a number rather than coercing surprises into minutes.
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;

  const seconds = Math.trunc(raw);
  if (seconds === 0) return null;

  // Rejected rather than clamped: clamping an absurd value silently produced an
  // equally absurd clock (1e15 became 25 hours on the guest display). No real
  // operator action is ever out of this range, so out-of-range means "bogus".
  if (Math.abs(seconds) > MAX_ADJUST_SECONDS) return null;

  return seconds;
}

function clampClock(state) {
  if (!Number.isFinite(state.totalSeconds)) {
    state.totalSeconds = ROOM_DURATION_SECONDS;
    return;
  }
  state.totalSeconds = Math.max(
    -MAX_CLOCK_SECONDS,
    Math.min(MAX_CLOCK_SECONDS, Math.trunc(state.totalSeconds))
  );
}

// Push the room's current clock to every client of that room, control and
// display alike. Controls need it because their timer is now a view.
function broadcast(room) {
  displayHub.toRoom("update-timer", room.timerPayload(), room);
}

function stopInterval(room) {
  if (room.timerInterval) {
    clearInterval(room.timerInterval);
    room.timerInterval = null;
  }
}

function startInterval(room) {
  if (room.timerInterval) return; // already ticking

  room.timerInterval = setInterval(() => {
    room.timerState.totalSeconds -= 1;
    room.timerState.updatedAt = Date.now();
    broadcast(room);
  }, 1000);
}

// The authoritative clock's hooks.
//
// Before the multi-room merge these fired from control_section/timer.js, which
// owned the countdown. It no longer does - the clock moved here - so without
// this the session service would never hear about a pause or a +1, and every
// completion time would be raw wall clock with the paused stretches still in
// it. That is a silently WRONG number rather than a missing one, which is why
// it is wired at the same moment the state actually changes.
//
// Lazily required: gameSessionService reaches fileManager -> roomRegistry ->
// room.js, and this module is loaded from that same graph.
//
// `room.id` is passed through even though the service ignores it today: it
// still keeps ONE live session for the whole process, so a second room's game
// would supersede the first's. Room-scoping it is the other half of this work,
// and this argument is what it will read.
function notifySession(method, room, ...args) {
  try {
    const service = require("../analytics/gameSessionService.js");
    if (typeof service[method] === "function") service[method](...args, room.id);
  } catch (error) {
    // A recording failure must never be able to stop a room's clock.
    console.error(`[roomTimer] ${method} failed:`, error);
  }
}

// Applies an operator action to the room's clock and tells everyone.
// Unknown actions are ignored rather than throwing - a malformed message from
// one client must never take a running game down.
function command(room, action, payload) {
  if (!room || !VALID_ACTIONS.has(action)) {
    console.warn(`[roomTimer] Ignoring unknown timer action: ${action}`);
    return;
  }

  const state = room.timerState;
  // Compared after the switch so a redundant command - "pause" on an already
  // stopped clock, "start" on a running one - reports nothing. The renderer's
  // old pauseTimer() guarded the same way, and for the same reason: a spurious
  // pause would put paused time into a game that was never running.
  const wasRunning = state.isRunning;

  // A new game supersedes the previous one's tidy-up. Without this, starting a
  // game within five minutes of the last one ending would have the old reset
  // fire mid-game and wipe the board.
  // A reset is an explicit "put this room back to the start": the previous
  // game's end-screen clear is moot, and so is any intro the clock was waiting
  // on. Handled up front because a reset may leave the clock stopped, so the
  // becoming-running hook below would not catch it.
  // A reset is an explicit "put this room back to the start", so the previous
  // game's end-screen clear is moot.
  //
  // It deliberately does NOT clear the intro latch. startGame() calls
  // notifyGameStarted() BEFORE resetTimer() - the session work depends on that
  // order - so clearing here would disarm the latch that the same Start had
  // just set, one line earlier. Leaving it alone also matches how the renderer
  // latch behaved before it moved here: resetTimer() never touched it either.
  if (action === "reset") cancelEndReset(room);

  switch (action) {
    case "start":
      state.isRunning = true;
      startInterval(room);
      break;

    case "pause":
      state.isRunning = false;
      stopInterval(room);
      break;

    case "toggle":
      state.isRunning = !state.isRunning;
      state.isRunning ? startInterval(room) : stopInterval(room);
      break;

    case "reset":
      state.isRunning = false;
      stopInterval(room);
      state.totalSeconds = ROOM_DURATION_SECONDS;
      break;

    case "add":
    case "subtract": {
      const adjustment = parseAdjustment(payload);
      if (adjustment === null) {
        console.warn(
          `[room:${room.id}] Ignoring timer ${action} with invalid seconds:`,
          payload && payload.seconds
        );
        return; // nothing changed, so nothing to broadcast
      }

      const delta = action === "add" ? adjustment : -adjustment;
      state.totalSeconds += delta;
      // Recorded as a display adjustment: it moves the number the players see,
      // and must never move the official elapsed time.
      notifySession("notifyTimerAdjusted", room, delta);
      break;
    }
  }

  // Belt and braces: whatever happened above, the room's clock stays a sane
  // finite number. A display can never be handed NaN.
  clampClock(state);
  state.updatedAt = Date.now();

  // First start vs resume is decided by the SERVICE from its own state, not
  // here - exactly as it was when the renderer reported these. This only says
  // "the clock is running now" or "the clock stopped".
  if (state.isRunning && !wasRunning) {
    // The clock is running again, by whatever route - Start, the intro
    // finishing, or Resume Session after an accidental Stop. Two things are
    // settled by that and are cleared HERE rather than at each call site,
    // because this is the moment the state actually changes:
    //
    //   - a pending end-screen clear belongs to the game that just ended, and
    //     must never fire into the game that has just begun. Resume is the
    //     case that needs it: it toggles the clock rather than starting it,
    //     so a check on the action name alone would miss it.
    //   - the intro latch has been answered; nothing later should start the
    //     clock a second time.
    //   - the intro itself is over. Every display in the room played its OWN
    //     copy of it, and nothing used to stop them: a video ended only by
    //     reaching its own end, on the page playing it. So the FIRST display
    //     to finish started the clock and the rest played on in front of the
    //     guests with the countdown already running. A room has more than one
    //     display more often than it looks - Start opens a guest display when
    //     display-status reports none, and one that has not registered yet
    //     reports as none; and display-ready replays the intro FROM THE START
    //     for a display that joined mid-video, so a screen can be seconds
    //     into an intro that is, for the room, already finished.
    //
    //     Sent from here rather than from the video-ended handler because the
    //     clock also starts by routes that never touch it - an operator's
    //     play button (which arrives as "toggle", not "start"), or Resume
    //     Session. Whichever route it took, the clock is running, so the room
    //     shows the clock and not an intro.
    //
    //     "reset" hides the video, rewinds it and pauses it, and reports
    //     nothing back (handleVideoControl in control_section/secondWindow.js)
    //     - so it cannot re-enter the video-ended path that a4b4360 fixed, and
    //     a display already in that state simply stays there.
    cancelEndReset(room);
    room.startTimerAfterVideo = false;
    displayHub.toDisplay("video-control", { action: "reset" }, room);
    room.videoPlaying = false;

    notifySession("notifyTimerRunning", room);
  } else if (!state.isRunning && wasRunning) {
    notifySession("notifyTimerPaused", room);
  }

  console.log(
    `[room:${room.id}] timer ${action} -> ${room.timerPayload().timeString}` +
      `${state.isRunning ? " (running)" : " (stopped)"}`
  );
  broadcast(room);
}

// --- end of game -----------------------------------------------------------
//
// After a game finishes the guest screen holds "ESCAPED!" and the time, so the
// team can see it on the way out. It then has to go back to an empty room for
// the next group.
//
// The five minutes run from STOP (server/localServer.js arms this on
// game-stopped). They used to run from saving the Finish dialog, so a dialog
// left open - or filled in slowly - kept the room on its end screen for as long
// as that took, plus five minutes. The GM's paperwork no longer holds the room.
//
// The cost is that the result can now be saved AFTER the room has been
// cleared. endResultShown() handles that case: see below.
//
// This used to be a setTimeout inside the control panel's renderer, which meant
// it survived exactly as long as that page did: reload the console, close the
// tab, or let the machine sleep, and the room sat on the end screen until
// somebody noticed. It is room state, so it belongs here with the clock - one
// timer per room, owned by the server, unaffected by what any console does.
const END_RESET_MS = 5 * 60 * 1000;

// room.endResetState: "pending" while the countdown runs, "done" once it has
// cleared the room, null when neither applies - no game has ended, or one has
// started since. Only endResultShown() reads it.
function cancelEndReset(room) {
  if (room.endResetTimer) {
    clearTimeout(room.endResetTimer);
    room.endResetTimer = null;
  }
  room.endResetState = null;
}

function clearBoard(room) {
  room.gameState = {
    clue: null,
    controlClue: null,
    clickedClueId: null,
    shownClueIds: [],
  };
  displayHub.toDisplay("display-clue", null, room);
  displayHub.toControl("clue-state", room.gameState, room);
}

// Puts the room back to an empty screen and a fresh clock.
//
// One function, two callers: the five-minute timer below, and a console's
// "clear the room now" button (endResetNow). Whatever the reset does must
// stay identical either way, so the button is not a second, slightly
// different reset that drifts from the real one.
function runEndReset(room) {
  clearBoard(room);
  // command("reset") cancels the end reset on its way through, which clears
  // the state - so "done" is set after it, not before.
  command(room, "reset");
  room.endResetState = "done";

  // The game history is the last group's log - "Game started", the hints they
  // took, "Game stopped". Left up, the next group's GM opens the console to
  // the previous game's entries; Start would clear them, but only once the
  // next game is already under way. Cleared here so the room is handed over
  // empty, and broadcast so every console showing this room empties at once.
  room.clearHistory();
  displayHub.toControl("history-updated", room.gameHistory, room);

  // The room has been handed to the next group, so the undo for the last
  // group's Stop is over. It is not over on its own: the session service
  // keeps the resume handle until the app restarts, a new game starts, or a
  // human finalizes the record, and none of those has happened here - so
  // without this line Resume Session would still WORK five minutes after
  // Stop, restoring the stopped game onto the 60:00 clock this reset just
  // set and billing these five idle minutes to the previous group as pause
  // time. See endResumeWindow() in analytics/gameSessionService.js.
  //
  // FIRST, before the event below. A console only hides its Resume bar when
  // it hears `room-reset`, so between the two lines there is a window in
  // which a GM can still press the button; closing the server's window
  // first means the worst case is a refusal with a reason, not a resume
  // that succeeds. Failure cannot stop the reset - notifySession swallows
  // it - so the broadcast still goes out either way.
  notifySession("endResumeWindow", room);

  // Said out loud, because until now this moment was only ever visible in
  // its consequences - an empty board, a clock back at 60:00 - and a
  // control panel cannot tell those apart from an operator pressing Reset.
  // control_section/resumeBar.js needs the distinction: its Resume Session
  // offer is the undo for an accidental Stop, and the undo is over once the
  // room has been handed to the next group. Control clients only: the
  // guest display has already been cleared by the two broadcasts above.
  displayHub.toControl("room-reset", { roomId: room.id }, room);
  console.log(`[room:${room.id}] End screen cleared - room is ready for the next group.`);
}

function scheduleEndReset(room) {
  cancelEndReset(room);

  room.endResetState = "pending";
  room.endResetTimer = setTimeout(() => {
    room.endResetTimer = null;
    runEndReset(room);
  }, END_RESET_MS);

  console.log(`[room:${room.id}] Game ended; clearing the end screen in 5 minutes.`);
}

// The GM does not want to wait the five minutes: the group has left and the
// next one is at the door. Brings the pending reset forward - and ONLY a
// pending one. With no countdown running there is nothing to bring forward,
// and the two ways that happens are both cases where clearing the room would
// be wrong: the reset already fired (nothing to do), or a game is in play
// (this would wipe its board and clock). The refusal is logged rather than
// silent so a press that did nothing can be explained afterwards.
function endResetNow(room) {
  if (!room) return false;
  if (room.endResetState !== "pending") {
    console.warn(
      `[room:${room.id}] Ignoring "clear the room now" - no end-of-game reset ` +
        `is pending (state: ${room.endResetState || "none"}).`
    );
    return false;
  }
  clearTimeout(room.endResetTimer);
  room.endResetTimer = null;
  runEndReset(room);
  console.log(`[room:${room.id}] End screen cleared early by a console.`);
  return true;
}

// The Finish dialog has put the result on the guest screen.
//
//   - Countdown still running: nothing to do. The result shows until the
//     deadline Stop set; saving it does not buy the room more time.
//   - Countdown already finished: the room was cleared while the dialog was
//     open, and the result just landed on an empty room. Clear it again, or it
//     would stay there indefinitely - nothing else is going to remove it. The
//     clock is left alone; the reset already put it back to the start.
//   - Neither (a new game has started since): leave it. Clearing now would wipe
//     the board of a game in progress.
function endResultShown(room) {
  if (!room || room.endResetState !== "done") return;
  clearBoard(room);
  console.log(`[room:${room.id}] Result saved after the room was reset - cleared it again.`);
}

// Sent to a single client as soon as it connects, so a page opened mid-game
// shows the real clock instead of a fresh 60:00.
function sendCurrentState(ws, room) {
  displayHub.sendEventToClient(ws, "update-timer", room.timerPayload());
}

// Called on shutdown so a stray interval can't keep the process alive.
function stopAll(rooms) {
  for (const room of rooms) {
    stopInterval(room);
    cancelEndReset(room);
  }
}

module.exports = {
  command,
  sendCurrentState,
  broadcast,
  stopAll,
  scheduleEndReset,
  cancelEndReset,
  endResetNow,
  endResultShown,
  END_RESET_MS,
};
