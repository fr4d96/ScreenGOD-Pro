// If you want smoother image loading, consider adding an onload handler to fade images in.
// Unload VIDEO when not playing to save ram
let background;
const videoDisplay = document.getElementById("video-display");
const secondVideo = document.getElementById("second-video");

let endTextTimeout; // To track and cancel previous timeout

// Stage 2 (LEADERBOARD_PLAN.md): the resting clock is the officialDuration
// from config.json, not a hardcoded 60:00. The HTML ships 60:00 as an
// optimistic default; this corrects it a few milliseconds later if the room is
// configured to something else. Painted here rather than waiting for the
// control panel's first `update-timer`, so a display window that starts (or
// reloads) on its own still shows the right number instead of a stale 60:00.
let hasReceivedTimerUpdate = false;
window.gameSession.onDurationReady((seconds) => {
  if (hasReceivedTimerUpdate) return;
  document.getElementById("timer").textContent =
    window.gameSession.formatDuration(seconds);
});

window.electronAPI.onFromMain("update-timer", ({ timeString, isRed }) => {
  const timer = document.getElementById("timer");
  hasReceivedTimerUpdate = true;
  timer.textContent = timeString;

  if (isRed) {
    timer.classList.add("red");
  } else {
    timer.classList.remove("red");
  }
});

window.electronAPI.onFromMain("display-clue", (clueObject) => {
  const timerAndText = document.getElementById("timer-and-text");
  const textElement = document.getElementById("text-clue");
  const imageElement = document.getElementById("image-clue");
  const imageDisplay = document.querySelector(".image-display");

  // Clear by default
  textElement.textContent = "";
  imageElement.src = "";
  // Hide both by default
  textElement.classList.add("hidden");
  imageDisplay.classList.add("hidden");
  // Shows timer
  timerAndText.classList.remove("hidden");

  if (!clueObject) {
    return;
  }

  if (clueObject.type === "text") {
    const finalText = clueObject.text; // fallback

    textElement.innerHTML = finalText.replace(/\n/g, "<br>");
    textElement.classList.remove("hidden");
  } else if (clueObject.type === "image") {
    imageElement.src = clueObject.fullPath;
    timerAndText.classList.add("hidden");
    imageDisplay.classList.remove("hidden");
  }
});

window.electronAPI.onFromMain("video-control", ({ action, value }) => {
  switch (action) {
    case "toggle-play":
      videoDisplay.classList.remove("hidden");
      // No video configured for this room: report "ended" straight away
      // instead of calling play() on an empty <video>.
      //
      // play() on an element with no source neither resolves NOR rejects in
      // Chromium - the promise simply hangs - so the catch below never runs
      // and `video-ended` is never sent. That left the countdown waiting for
      // an intro that had never started, and left a pending play() that a
      // later `video-control: reset` would abort, firing this catch at
      // entirely the wrong moment. There is no intro to wait for here, so say
      // so immediately: the countdown starts at once, as the comment in
      // startGame() has always claimed it does.
      if (!secondVideo.getAttribute("src")) {
        videoDisplay.classList.add("hidden");
        window.electronAPI.sendToMain("to-main-window", {
          channel: "video-ended",
          data: {},
        });
        break;
      }

      if (secondVideo.paused) {
        secondVideo.play().catch((err) => {
          console.warn("Video play failed:", err);

          window.electronAPI.sendToMain("to-main-window", {
            channel: "video-ended",
            data: {},
          });
        });
      } else {
        secondVideo.pause();
      }

      // Send play state update
      window.electronAPI.sendToMain("to-main-window", {
        channel: "video-play-state",
        data: { isPlaying: !secondVideo.paused },
      });
      break;
    case "toggle-mute":
      secondVideo.muted = !secondVideo.muted;

      // Send mute state update
      window.electronAPI.sendToMain("to-main-window", {
        channel: "video-mute-state",
        data: { isMuted: secondVideo.muted },
      });

      break;
    case "reset":
      videoDisplay.classList.add("hidden");
      secondVideo.currentTime = 0;
      secondVideo.pause();
      // secondVideo.removeAttribute("src");
      // secondVideo.load();
      // secondVideo.remove();
      break;
    case "set-volume":
      secondVideo.volume = value;
      break;
  }
});

window.addEventListener("DOMContentLoaded", async () => {
  background = document.querySelector(".timer-and-text");
  const mediaPaths = await window.mediaAPI.getMediaConfig();

  if (mediaPaths.wallpaper) {
    background.style.backgroundImage = `url("${mediaPaths.wallpaper.replace(
      /\\/g,
      "/"
    )}")`;
  }

  if (mediaPaths.video) {
    console.log("Video path:", mediaPaths.video);
    secondVideo.src = mediaPaths.video;
    secondVideo.volume = mediaPaths.volume_video / 100;
    secondVideo.muted = false;
  }
});

secondVideo.addEventListener("ended", () => {
  videoDisplay.classList.add("hidden");

  // Optional: reset video time if you want it to start from beginning next time
  secondVideo.currentTime = 0;

  // Optional: notify main window that video ended goes back to play BTN mode !!!
  window.electronAPI.sendToMain("to-main-window", {
    channel: "video-ended",
    data: {},
  });
});

// This must run outside DOMContentLoaded to register immediately
window.mediaAPI.onWallpaperSelected((fullPath) => {
  background.style.backgroundImage = `url("${fullPath.replace(/\\/g, "/")}")`;
});

window.mediaAPI.onVideoSelected((fullPath) => {
  secondVideo.src = fullPath;
});
