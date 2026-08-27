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
      state.totalSeconds += (payload && payload.seconds) || 60;
      break;

    case "subtract":
      state.totalSeconds -= (payload && payload.seconds) || 60;
      break;
  }

  state.updatedAt = Date.now();
  console.log(
    `[room:${room.id}] timer ${action} -> ${room.timerPayload().timeString}` +
      `${state.isRunning ? " (running)" : " (stopped)"}`
  );
  broadcast(room);
}

// Sent to a single client as soon as it connects, so a page opened mid-game
// shows the real clock instead of a fresh 60:00.
function sendCurrentState(ws, room) {
  displayHub.sendEventToClient(ws, "update-timer", room.timerPayload());
}

// Called on shutdown so a stray interval can't keep the process alive.
function stopAll(rooms) {
  for (const room of rooms) stopInterval(room);
}

module.exports = { command, sendCurrentState, broadcast, stopAll };
