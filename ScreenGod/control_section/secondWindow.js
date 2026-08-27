// If you want smoother image loading, consider adding an onload handler to fade images in.
// Unload VIDEO when not playing to save ram
let background;
const videoDisplay = document.getElementById("video-display");
const secondVideo = document.getElementById("second-video");

let endTextTimeout; // To track and cancel previous timeout

// When this page is embedded as the control panel's preview it must stay
// silent - otherwise the room's video audio would play out of the operator's
// machine as well as the room. `muted` is forced on every play, since the
// volume handlers below reassign `volume` from the room's config.
const IS_PREVIEW = new URLSearchParams(location.search).get("preview") === "1";
if (IS_PREVIEW) {
  secondVideo.muted = true;
  secondVideo.addEventListener("play", () => {
    secondVideo.muted = true;
  });
}

window.electronAPI.onFromMain("update-timer", ({ timeString, isRed }) => {
  const timer = document.getElementById("timer");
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
