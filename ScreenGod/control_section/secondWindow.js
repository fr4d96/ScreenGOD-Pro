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

// ---------------------------------------------------------------------------
// Room audio.
//
// Ambient music and sound effects play HERE, on the display client - the
// machine in the room, wired to the TV and speakers. It used to play from the
// operator's control panel, which was only ever right while the operator sat
// in the same room as the players. The control panel now just sends commands,
// exactly as it already did for video.
// ---------------------------------------------------------------------------
const audioMusic = new Audio();
const audioSound = new Audio();
audioMusic.loop = true; // ambient bed, not a one-shot

// A preview is a second copy of this page embedded in a control panel. It must
// stay silent, or the operator's machine plays the room's audio too.
if (IS_PREVIEW) {
  for (const el of [audioMusic, audioSound]) {
    el.muted = true;
    el.addEventListener("play", () => {
      el.muted = true;
    });
  }
}

function trackFor(name) {
  return name === "sound" ? audioSound : audioMusic;
}

// Tell the control panels what the audio is actually doing, so their play /
// mute buttons reflect this machine rather than guessing.
//
// A preview must NEVER report: it is a muted mirror embedded in a control
// panel, and it receives the same audio-control events as the real display.
// Left unguarded it echoes its own (always-muted, then toggled) state and
// overwrites the room's real state on every control panel.
function reportAudioState(track) {
  if (IS_PREVIEW) return;

  const el = trackFor(track);
  window.electronAPI.sendToMain("to-main-window", {
    channel: "audio-state",
    data: { track, playing: !el.paused, muted: el.muted },
  });
}

window.electronAPI.onFromMain("audio-control", ({ track, action, value } = {}) => {
  const el = trackFor(track);
  if (!el) return;

  switch (action) {
    case "toggle-play":
      el.paused ? el.play().catch(() => {}) : el.pause();
      break;
    case "play":
      // Sound effects always restart; music resumes where it was.
      if (track === "sound") el.currentTime = 0;
      el.play().catch((err) => console.warn("Audio play failed:", err));
      break;
    case "pause":
      el.pause();
      break;
    case "reset":
      el.pause();
      el.currentTime = 0;
      break;
    case "toggle-mute":
      el.muted = !el.muted;
      break;
    case "set-volume":
      el.volume = Math.min(1, Math.max(0, Number(value) || 0));
      break;
  }

  // A preview stays silent whatever the command said.
  if (IS_PREVIEW) el.muted = true;

  reportAudioState(track);
});

// Start the music without being asked.
//
// Not in a preview: it is a muted mirror, and a looping track in every
// command-centre tile buys nothing but decode work. Electron's default
// autoplay policy needs no gesture, and a kiosk Chromium launched the way
// PLAN.md says (--autoplay-policy=no-user-gesture-required) is the same. In
// any other browser play() rejects, so rather than leave the room silent for
// the whole game, start on the first click or key the page sees. The console
// learns either way: the element's own play event reports the state.
function autoplayMusic() {
  if (IS_PREVIEW) return;

  audioMusic.play().catch((err) => {
    console.warn("Music autoplay blocked - starting on first interaction:", err);
    const start = () => {
      window.removeEventListener("pointerdown", start);
      window.removeEventListener("keydown", start);
      audioMusic.play().catch(() => {});
    };
    window.addEventListener("pointerdown", start);
    window.addEventListener("keydown", start);
  });
}

for (const [name, el] of [["music", audioMusic], ["sound", audioSound]]) {
  el.addEventListener("play", () => reportAudioState(name));
  el.addEventListener("pause", () => reportAudioState(name));
  el.addEventListener("ended", () => reportAudioState(name));
}

window.mediaAPI.onMusicSelected((url) => {
  audioMusic.src = url;
  reportAudioState("music");
});

window.mediaAPI.onSoundSelected((url) => {
  audioSound.src = url;
});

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

// A PREVIEW MUST NEVER REPORT video-ended.
//
// The control panel starts the room's clock when it hears video-ended, so this
// message is not a status update - it is a command to start the game. Any copy
// of this page that says it has the same authority as the real display.
//
// That is exactly what went wrong: a preview iframe cannot always autoplay, so
// its play() rejected, it reported video-ended, and the clock started the
// instant Start was pressed - with the intro still running in the room. The
// command centre made it certain rather than occasional by putting one preview
// per room on screen at once.
//
// PLAN.md Phase 4 recorded this exact lesson after the audio bug ("a preview is
// a mirror: it now never reports state... anything added to the display page
// from here on must ask what the preview copy of this does"). video-ended was
// never audited against it.
function reportVideoEnded() {
  if (IS_PREVIEW) return;
  window.electronAPI.sendToMain("to-main-window", { channel: "video-ended", data: {} });
}

// Resolved once DOMContentLoaded has given the <video> its src.
//
// Video commands wait for it. The page used to act on one the instant it
// arrived, and a display that had just (re)loaded had no src yet - so a Start
// pressed while it loaded, or the server's catch-up for an intro already
// running, took the "no video configured" branch below and reported the intro
// over at once: the clock started with the intro still to play. Chained on one
// promise, so commands still run in the order they arrived.
let markMediaReady;
const mediaReady = new Promise((resolve) => {
  markMediaReady = resolve;
});

window.electronAPI.onFromMain("video-control", (message) => {
  mediaReady.then(() => handleVideoControl(message || {}));
});

function handleVideoControl({ action, value }) {
  switch (action) {
    // "play" is the idempotent form: the server's catch-up for a display that
    // joins mid-intro (see display-ready in server/localServer.js). A toggle
    // there could land on an intro this page had ALREADY started from a Start
    // that arrived while it loaded - and pause it, so it never ended and the
    // clock never started.
    case "play":
      if (!secondVideo.paused) break;
    // falls through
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
        // Through reportVideoEnded(), so a preview stays silent here too. A
        // preview has no src either, so without this every command-centre tile
        // would have announced that a room's intro was over the moment a game
        // started - the same fault the direct sends below had, arriving by a
        // different route.
        reportVideoEnded();
        break;
      }

      if (secondVideo.paused) {
        secondVideo.play().catch((err) => {
          console.warn("Video play failed:", err);
          reportVideoEnded();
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
}

window.addEventListener("DOMContentLoaded", async () => {
  background = document.querySelector(".timer-and-text");
  let mediaPaths = {};
  try {
    mediaPaths = (await window.mediaAPI.getMediaConfig()) || {};
  } catch (error) {
    // Still mark ready below: a page that never did would hold every video
    // command forever, which is the failure this ordering exists to prevent.
    console.error("Could not load this room's media:", error);
  }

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
    // A preview must stay silent; a real display should not.
    secondVideo.muted = IS_PREVIEW;
  }

  // Room audio lives on this machine now, so this page owns loading it.
  if (mediaPaths.music) audioMusic.src = mediaPaths.music;
  if (mediaPaths.sound) audioSound.src = mediaPaths.sound;
  audioMusic.volume = (mediaPaths.volume_music ?? 50) / 100;
  audioSound.volume = (mediaPaths.volume_sound ?? 50) / 100;

  // The ambient bed starts by itself, so a room has its music from the
  // moment the display is up rather than from whenever an operator remembers
  // the play button. Music only: the sound track is a one-shot cue, and a
  // reload firing it at random would be a fault, not a feature.
  if (mediaPaths.music) autoplayMusic();

  markMediaReady();

  // Ask for the intro only now. The server used to push it the moment this
  // page's socket connected, which on a reload is before the page can use it:
  // while secondWindow.js is still downloading there is no listener and the
  // event is simply dropped - the intro never resumed, never ended, and the
  // clock never started. Asking once ready cannot arrive too early.
  window.electronAPI.sendToMain("display-ready", {});
});

secondVideo.addEventListener("ended", () => {
  videoDisplay.classList.add("hidden");

  // Reset so the next game starts the intro from the beginning.
  secondVideo.currentTime = 0;

  // Only the real display gets to say the intro is over - see above.
  reportVideoEnded();
});

// This must run outside DOMContentLoaded to register immediately
window.mediaAPI.onWallpaperSelected((fullPath) => {
  background.style.backgroundImage = `url("${fullPath.replace(/\\/g, "/")}")`;
});

window.mediaAPI.onVideoSelected((fullPath) => {
  secondVideo.src = fullPath;
});
