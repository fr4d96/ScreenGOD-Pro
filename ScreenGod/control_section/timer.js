// The room clock is owned by the SERVER (server/roomTimer.js). This file is
// now a view: it renders whatever `update-timer` reports and sends operator
// actions as `timer-command`.
//
// It used to own the clock itself, with its own setInterval and its own
// `totalSeconds`. That made opening a second control page for a running room
// destructive - the fresh page started at 60:00/stopped and immediately
// broadcast that as the room's state, resetting the game. Any number of
// control pages can now be open on the same room without disturbing it.

// Local mirror of the server's state, kept only so this page (and
// clues_section/clues.js, which reads `isRunning`) can render and branch.
// Never authoritative - every change comes from the server.
let totalSeconds = 60 * 60;
let isRunning = false;

function sendTimerCommand(action, payload) {
  window.electronAPI.sendToMain("timer-command", { action, ...(payload || {}) });
}

// The dock's "clear the room now" button. Not a timer-command: a reset of the
// clock is only part of what the five-minute clear does (server/roomTimer.js,
// runEndReset), and the server decides whether there is a clear to bring
// forward at all. The consequences arrive the usual way - `update-timer`,
// `clue-state`, `room-reset` - so nothing here changes on its own.
document.addEventListener("DOMContentLoaded", () => {
  const button = document.getElementById("end-reset-now");
  if (!button) return;
  button.addEventListener("click", () => {
    window.electronAPI.sendToMain("end-reset-now", {});
  });
});

// Render-only. Deliberately sends nothing: a control page that broadcast its
// own idea of the time is exactly the bug this design removes.
function renderTimer(timeString, isRed) {
  const timer = document.getElementById("timer");
  timer.textContent = timeString;
  timer.classList.toggle("red", Boolean(isRed));

  const playPause = document.getElementById("playPause");
  if (playPause) playPause.textContent = isRunning ? "⏸️" : "▶️";
}

// Single source of truth for what this page shows.
window.electronAPI.onFromMain("update-timer", (data) => {
  if (!data) return;

  totalSeconds = data.totalSeconds;
  isRunning = Boolean(data.isRunning);
  renderTimer(data.timeString, data.isRed);
  renderProgressBar(data);
});

// The time bar between the console's top half and the clue list
// (styles/console-layout.css): full at the start of a game, emptying toward
// the left as the time runs down, empty in overtime. Hidden until the game has
// started - the clock running, or paused partway through - so an idle room
// shows the plain separator.
function renderProgressBar(data) {
  const bar = document.getElementById("timer-progress-bar");
  if (!bar) return;
  const duration = Number(data.durationSeconds) > 0 ? Number(data.durationSeconds) : 60 * 60;
  const started = Boolean(data.isRunning) || data.totalSeconds !== duration;
  bar.classList.toggle("is-started", started);
  bar.classList.toggle("red", Boolean(data.isRed));
  // +1 can push the clock past the full game; the bar just stays full.
  const left = Math.min(1, Math.max(0, data.totalSeconds / duration));
  bar.style.setProperty("--timer-progress", String(left));
}

// The clock is NOT started here any more - the server does it, because the
// console that pressed Start may be gone by the time the intro finishes (see
// the to-main-window handler in server/localServer.js). This page only puts the
// play button back to its resting face; the new clock arrives as an
// update-timer broadcast like any other.
window.electronAPI.onFromMain("video-ended", () => {
  const playBtn = document.getElementById("play-btn-video");
  if (playBtn) playBtn.textContent = "▶️";
});

document
  .getElementById("timer-section")
  .addEventListener("click", function (e) {
    const target = e.target;

    if (target.id === "add") {
      addMinute();
    } else if (target.id === "subtract") {
      removeMinute();
    } else if (target.id === "playPause") {
      toggleTimer();
    } else if (target.id === "reset") {
      resetTimer();
    }
  });

// Kept under their original names so clues_section/clues.js (startGame /
// stopGame) keeps calling them unchanged - they just send commands now.
function toggleTimer() {
  sendTimerCommand("toggle");
}

function resetTimer() {
  sendTimerCommand("reset");
}

function addMinute() {
  sendTimerCommand("add", { seconds: 60 });
}

function removeMinute() {
  sendTimerCommand("subtract", { seconds: 60 });
}

// Initial paint only. The server pushes this room's real clock as soon as the
// connection is up, which overwrites whatever is drawn here.
renderTimer("60:00", false);
