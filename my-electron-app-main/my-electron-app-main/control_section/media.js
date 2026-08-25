let audioMusic = new Audio();
let audioSound = new Audio();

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
  if (audioMusic.paused) {
    audioMusic.play();
    playBtnMusic.textContent = "⏸️"; // Pause icon
  } else {
    audioMusic.pause();
    playBtnMusic.textContent = "▶️"; // Play icon
  }
});

document.getElementById("mute-btn-music").addEventListener("click", () => {
  audioMusic.muted = !audioMusic.muted;
  muteBtnMusic.textContent = audioMusic.muted ? "🔈" : "🔇";
});

document.getElementById("reset-btn-music").addEventListener("click", () => {
  audioMusic.currentTime = 0;
  audioMusic.pause();
  playBtnMusic.textContent = "▶️"; // playing, show pause icon
});

musicSlider.addEventListener("input", (e) => {
  const volume = e.target.value;
  audioMusic.volume = volume / 100;
});

// === Sound Controls ===
document.getElementById("play-btn-sound").addEventListener("click", () => {
  audioSound.currentTime = 0; // Always restart sound effects
  audioSound.play();
});

soundSlider.addEventListener("input", (e) => {
  const volume = e.target.value;
  audioSound.volume = volume / 100;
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

  if (mediaConfig.music) {
    audioMusic.src = mediaConfig.music;
    audioMusic.loop = true; // Loop music continuously
    document.getElementById("file-label-music").textContent = getFileName(
      mediaConfig.music
    );

    // Try to play music and set icon accordingly
    try {
      await audioMusic.play(); // Start playing immediately (async)
      playBtnMusic.textContent = "⏸️"; // playing, show pause icon
    } catch (err) {
      // Autoplay might be blocked, so show play icon
      playBtnMusic.textContent = "▶️";
    }
  }

  if (mediaConfig.sound) {
    audioSound.src = mediaConfig.sound;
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

  // Set audio/video volumes (values between 0 and 1)
  audioMusic.volume = musicVolume / 100;
  audioSound.volume = soundVolume / 100;

  // Set sliders to match
  musicSlider.value = musicVolume;
  soundSlider.value = soundVolume;
  videoSlider.value = videoVolume;
}

// Helper function to extract filename from full path
function getFileName(fullPath) {
  return fullPath.split(/[\\/]/).pop(); // works for both Windows and POSIX paths
}

// === Watch for media selection updates ===
window.mediaAPI.onMusicSelected((fullPath) => {
  audioMusic.src = fullPath;
  document.getElementById("file-label-music").textContent =
    getFileName(fullPath);
  playBtnMusic.textContent = "▶️";
});

window.mediaAPI.onSoundSelected((fullPath) => {
  audioSound.src = fullPath;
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
