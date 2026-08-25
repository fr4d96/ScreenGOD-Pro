let totalSeconds = 60 * 60; // Start at 60 minutes
let timerInterval = null;
let isRunning = false;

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
}

function pauseTimer() {
  clearInterval(timerInterval);
  timerInterval = null;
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
  totalSeconds = 60 * 60;
  updateDisplay();
  document.getElementById("playPause").textContent = "▶️";
}

function addMinute() {
  totalSeconds += 60;
  updateDisplay();
}

function removeMinute() {
  totalSeconds -= 60;
  updateDisplay();
}

// Initial display
updateDisplay();
