// The GM's visual clock. A renderer-local `setInterval` counter with no
// timestamps - and deliberately still exactly that after Stage 2 of
// LEADERBOARD_PLAN.md. It keeps counting down, keeps honouring `+1`/`-1`, and
// keeps driving the player display.
//
// What Stage 2 added is notifications OUT of it (via control_section/
// gameSession.js) so the main process can keep its own timestamped record.
// Nothing here reads that record back, and no decision below depends on it:
// if the session service were removed tomorrow this file would behave
// identically.
//
// The other Stage 2 change is that 60 minutes is no longer hardcoded. The
// official duration comes from config.json and arrives asynchronously, a few
// milliseconds after load. Rather than show a placeholder for that moment, the
// clock starts optimistically at 60 minutes - the number it has always shown,
// and the value config.json itself defaults to - then corrects itself if the
// configured duration turns out to be different. The correction only applies
// to an untouched clock (see onDurationReady below), so it can never yank the
// number out from under a running game or undo a GM's `+1`.

const OPTIMISTIC_DURATION_SECONDS = 3600;

let totalSeconds = OPTIMISTIC_DURATION_SECONDS;
let timerInterval = null;
let isRunning = false;
// Whether this client has seen the countdown start at least once. It only
// picks which channel name to send; the main process decides for itself
// whether a notification is a first start or a resume, because another control
// client may have pressed the button.
let countdownEverStarted = false;

window.gameSession.onDurationReady((seconds) => {
  // Only correct a clock nobody has touched yet. If the countdown has already
  // started, or the GM got a `+1` in during the few milliseconds this took,
  // the number on screen is intentional and stays.
  const untouched =
    !countdownEverStarted && totalSeconds === OPTIMISTIC_DURATION_SECONDS;
  if (!untouched || seconds === totalSeconds) return;

  totalSeconds = seconds;
  updateDisplay();
});

window.electronAPI.onFromMain("video-ended", () => {
  // Check if game started
  if (startTimerAfterVideo) {
    console.log("Video finished. Now starting timer.");
    toggleTimer();
    document.getElementById("play-btn-video").textContent = "▶️";
    startTimerAfterVideo = false;
  }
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

function updateDisplay() {
  const timer = document.getElementById("timer");

  let absSeconds = Math.abs(totalSeconds);
  const minutes = Math.floor(absSeconds / 60);
  const seconds = absSeconds % 60;
  const prefix = totalSeconds < 0 ? "-" : "";

  const timeString = `${prefix}${String(minutes).padStart(2, "0")}:${String(
    seconds
  ).padStart(2, "0")}`;

  const isRed = totalSeconds < 0 || totalSeconds < 5 * 60;
  if (isRed) {
    timer.classList.add("red");
  } else {
    timer.classList.remove("red");
  }

  timer.textContent = timeString;
  // Send both time and red flag to second window
  window.electronAPI.sendToMain("timer-update", { timeString, isRed });
}

function startTimer() {
  if (timerInterval) return;

  timerInterval = setInterval(() => {
    totalSeconds--;
    updateDisplay();
  }, 1000);

  // Stage 2: the countdown is running. First start or resume is decided in the
  // main process, not here.
  window.gameSession.notifyTimerRunning(countdownEverStarted);
  countdownEverStarted = true;
}

function pauseTimer() {
  // Only a clock that was actually ticking can be paused. pauseTimer() is also
  // reached from resetTimer() with nothing running, and a spurious pause
  // notification would put paused time into a game that was never running.
  const wasTicking = timerInterval !== null;

  clearInterval(timerInterval);
  timerInterval = null;

  if (wasTicking) window.gameSession.notifyTimerPaused();
}

function toggleTimer() {
  if (isRunning) {
    pauseTimer();
    document.getElementById("playPause").textContent = "▶️";
  } else {
    startTimer();
    document.getElementById("playPause").textContent = "⏸️";
  }
  isRunning = !isRunning;
}

function resetTimer() {
  pauseTimer();
  isRunning = false;
  // Back to the official duration, falling back to the optimistic 60 minutes
  // in the unlikely event config hasn't arrived yet.
  totalSeconds =
    window.gameSession.getOfficialDurationSeconds() ??
    OPTIMISTIC_DURATION_SECONDS;
  updateDisplay();
  document.getElementById("playPause").textContent = "▶️";
}

function addMinute() {
  totalSeconds += 60;
  updateDisplay();
  // Recorded as a display adjustment. It moves the number the players see; it
  // must never move the official elapsed time.
  window.gameSession.notifyTimerAdjusted(60);
}

function removeMinute() {
  totalSeconds -= 60;
  updateDisplay();
  window.gameSession.notifyTimerAdjusted(-60);
}

// Initial display
updateDisplay();
