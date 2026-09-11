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

// Applies an operator action to the room's clock and tells everyone.
// Unknown actions are ignored rather than throwing - a malformed message from
// one client must never take a running game down.
function command(room, action, payload) {
  if (!room || !VALID_ACTIONS.has(action)) {
    console.warn(`[roomTimer] Ignoring unknown timer action: ${action}`);
    return;
  }

  const state = room.timerState;

  // A new game supersedes the previous one's tidy-up. Without this, starting a
  // game within five minutes of the last one ending would have the old reset
  // fire mid-game and wipe the board.
  if (action === "start" || action === "reset") cancelEndReset(room);

  // An operator taking hold of the clock directly settles the question the
  // intro was going to answer. Without this, resetting while an intro played
  // would leave the room armed, and the clock would start itself when the
  // video ended.
  if (action === "start" || action === "reset") room.startTimerAfterVideo = false;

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

      state.totalSeconds += action === "add" ? adjustment : -adjustment;
      break;
    }
  }

  // Belt and braces: whatever happened above, the room's clock stays a sane
  // finite number. A display can never be handed NaN.
  clampClock(state);
  state.updatedAt = Date.now();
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
// This used to be a setTimeout inside the control panel's renderer, which meant
// it survived exactly as long as that page did: reload the console, close the
// tab, or let the machine sleep, and the room sat on the end screen until
// somebody noticed. It is room state, so it belongs here with the clock - one
// timer per room, owned by the server, unaffected by what any console does.
const END_RESET_MS = 5 * 60 * 1000;

function cancelEndReset(room) {
  if (room.endResetTimer) {
    clearTimeout(room.endResetTimer);
    room.endResetTimer = null;
  }
}

// Puts the room back to an empty screen and a fresh clock.
function scheduleEndReset(room) {
  cancelEndReset(room);

  room.endResetTimer = setTimeout(() => {
    room.endResetTimer = null;

    room.gameState = {
      clue: null,
      controlClue: null,
      clickedClueId: null,
      shownClueIds: [],
    };
    displayHub.toDisplay("display-clue", null, room);
    displayHub.toControl("clue-state", room.gameState, room);

    command(room, "reset");
    console.log(`[room:${room.id}] End screen cleared - room is ready for the next group.`);
  }, END_RESET_MS);

  console.log(`[room:${room.id}] Game ended; clearing the end screen in 5 minutes.`);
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
  END_RESET_MS,
};
