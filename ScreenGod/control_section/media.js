// Room audio (music + sound effects) plays on the DISPLAY client - the machine
// in the room, wired to the TV and speakers. This panel only sends commands,
// exactly as it already did for video. It holds no Audio objects: playing here
// would put the room's audio wherever the operator happens to be sitting.
function audioCommand(track, action, value) {
  window.electronAPI.sendToSecondWindow("audio-control", { track, action, value });
}

// === Elements: Sliders ===
const musicSlider = document.getElementById("volume-slider-music");
const soundSlider = document.getElementById("volume-slider-sound");
const videoSlider = document.getElementById("volume-slider-video");

// === Elements: Buttons ===
const playBtnMusic = document.getElementById("play-btn-music");
const muteBtnMusic = document.getElementById("mute-btn-music");

//#region event listeners
document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    // Remove "active" from all tabs
    document
      .querySelectorAll(".tab")
      .forEach((t) => t.classList.remove("active"));
    tab.classList.add("active");

    const selected = tab.dataset.tab;

    // Hide all media rows
    document.querySelectorAll(".media-row").forEach((row) => {
      row.classList.add("hidden");
    });

    // Show selected media row
    const targetRow = document.getElementById(`media-row-${selected}`);
    if (targetRow) {
      targetRow.classList.remove("hidden");
    }
  });
});

// === Music Controls ===
document.getElementById("play-btn-music").addEventListener("click", () => {
  audioCommand("music", "toggle-play");
});

document.getElementById("mute-btn-music").addEventListener("click", () => {
  audioCommand("music", "toggle-mute");
});

document.getElementById("reset-btn-music").addEventListener("click", () => {
  audioCommand("music", "reset");
});

musicSlider.addEventListener("input", (e) => {
  audioCommand("music", "set-volume", parseInt(e.target.value, 10) / 100);
});

// === Sound Controls ===
document.getElementById("play-btn-sound").addEventListener("click", () => {
  audioCommand("sound", "play"); // sound effects always restart
});

soundSlider.addEventListener("input", (e) => {
  audioCommand("sound", "set-volume", parseInt(e.target.value, 10) / 100);
});

// The display reports what the audio is actually doing, so these buttons show
// the room's real state instead of this panel's guess - which matters as soon
// as a second operator is watching the same room.
window.electronAPI.onFromMain("audio-state", ({ track, playing, muted } = {}) => {
  if (track !== "music") return;
  playBtnMusic.textContent = playing ? "⏸️" : "▶️";
  muteBtnMusic.textContent = muted ? "🔈" : "🔇";
});

// === Video Controls ===
document.getElementById("play-btn-video").addEventListener("click", () => {
  window.electronAPI.sendToSecondWindow("video-control", {
    action: "toggle-play",
  });
});

document.getElementById("mute-btn-video").addEventListener("click", () => {
  window.electronAPI.sendToSecondWindow("video-control", {
    action: "toggle-mute",
  });
});

document.getElementById("reset-btn-video").addEventListener("click", () => {
  window.electronAPI.sendToSecondWindow("video-control", { action: "reset" });
  const playBtn = document.getElementById("play-btn-video");
  playBtn.textContent = "▶️";
});

videoSlider.addEventListener("input", (e) => {
  const volume = parseInt(e.target.value, 10) / 100;
  window.electronAPI.sendToSecondWindow("video-control", {
    action: "set-volume",
    value: volume,
  });
});
//#endregion

async function loadMedia() {
  const mediaConfig = await window.mediaAPI.getMediaConfig();

  // Labels only - the display loads and plays the actual audio.
  if (mediaConfig.music) {
    document.getElementById("file-label-music").textContent = getFileName(
      mediaConfig.music
    );
  }

  if (mediaConfig.sound) {
    document.getElementById("file-label-sound").textContent = getFileName(
      mediaConfig.sound
    );
  }

  if (mediaConfig.video) {
    document.getElementById("file-label-video").textContent = getFileName(
      mediaConfig.video
    );
  }

  loadVolumeLevels(mediaConfig);
}

async function loadVolumeLevels(mediaConfig) {
  // Get saved volume levels or default to 50
  const musicVolume = mediaConfig.volume_music;
  const soundVolume = mediaConfig.volume_sound;
  const videoVolume = mediaConfig.volume_video;

  // Sliders only - volumes are applied on the display client.

  musicSlider.value = musicVolume;
  soundSlider.value = soundVolume;
  videoSlider.value = videoVolume;
}

// Helper function to extract filename from full path
function getFileName(fullPath) {
  return fullPath.split(/[\\/]/).pop(); // works for both Windows and POSIX paths
}

// === Watch for media selection updates ===
// Labels only. The same events reach the display client, which loads and plays
// the file - see control_section/secondWindow.js.
window.mediaAPI.onMusicSelected((fullPath) => {
  document.getElementById("file-label-music").textContent =
    getFileName(fullPath);
  playBtnMusic.textContent = "▶️";
});

window.mediaAPI.onSoundSelected((fullPath) => {
  document.getElementById("file-label-sound").textContent =
    getFileName(fullPath);
});

window.mediaAPI.onVideoSelected((fullPath) => {
  document.getElementById("file-label-video").textContent =
    getFileName(fullPath);
});

// Listeners from second window
window.electronAPI.onFromSecondWindow("video-mute-state", ({ isMuted }) => {
  console.log("hey");
  const muteBtnVideo = document.getElementById("mute-btn-video");
  muteBtnVideo.textContent = isMuted ? "🔈" : "🔇";
});

window.electronAPI.onFromMain("video-play-state", ({ isPlaying }) => {
  const playBtn = document.getElementById("play-btn-video");
  playBtn.textContent = isPlaying ? "⏸️" : "▶️";
});
