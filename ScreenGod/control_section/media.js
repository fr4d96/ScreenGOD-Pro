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
const speakerDelayInput = document.getElementById("speaker-delay-video");
const thunderDelayInput = document.getElementById("thunder-delay");

// === Elements: Buttons ===
const playBtnMusic = document.getElementById("play-btn-music");
const muteBtnMusic = document.getElementById("mute-btn-music");

//#region event listeners
// The strip starts collapsed (the markup ships with .is-collapsed) so the
// player display gets the height. Not persisted: a fresh console always opens
// the same way.
const mediaSection = document.getElementById("media-section");
const mediaCollapseToggle = document.getElementById("media-collapse-toggle");
if (mediaSection && mediaCollapseToggle) {
  mediaCollapseToggle.addEventListener("click", () => {
    const collapsed = mediaSection.classList.toggle("is-collapsed");
    mediaCollapseToggle.setAttribute("aria-expanded", String(!collapsed));
    mediaCollapseToggle.title = collapsed
      ? "Show music, sound and video controls"
      : "Hide music, sound and video controls";
  });
}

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

// Live tuning: the operator nudges this, replays the intro, and listens for
// whether picture and sound now line up. "change" (not "input") so a value
// being typed digit-by-digit - e.g. "20" on its way to "2000" - never goes out
// as a real delay. Nothing is written to the room's config until Save, same
// as the volume sliders.
if (speakerDelayInput) {
  speakerDelayInput.addEventListener("change", (e) => {
    const ms = Math.round(Math.min(10000, Math.max(0, Number(e.target.value) || 0)));
    e.target.value = ms; // reflect the clamp back to the operator
    window.electronAPI.sendToSecondWindow("video-control", {
      action: "set-speaker-delay",
      value: ms,
    });
  });
}

// The Thunder light delay is read by the server at each clap, so there is
// nothing to send live: it takes effect once Save writes it to the room.
// Here the field only reflects the clamp back to the operator.
if (thunderDelayInput) {
  thunderDelayInput.addEventListener("change", (e) => {
    e.target.value = Math.round(Math.min(10000, Math.max(-3000, Number(e.target.value) || 0)));
  });
}
//#endregion

async function loadMedia() {
  const mediaConfig = await window.mediaAPI.getMediaConfig();

  // Sound still has a plain name label - it is menu-only, with no picker yet.
  // Music and video show their name in the picker itself, refreshed below.
  if (mediaConfig.sound) {
    document.getElementById("file-label-sound").textContent = getFileName(
      mediaConfig.sound
    );
  }

  loadVolumeLevels(mediaConfig);

  // Populate the pickers from what the room folder actually holds. Done here
  // rather than at script load so it happens after the room is known.
  await Promise.all(MEDIA_PICKER_KINDS.map(refreshMediaPicker));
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

  if (speakerDelayInput) {
    speakerDelayInput.value = mediaConfig.speaker_delay_ms || 0;
  }
  if (thunderDelayInput) {
    thunderDelayInput.value = mediaConfig.thunder_delay_ms || 0;
  }
}

// Helper function to extract filename from full path
function getFileName(fullPath) {
  // decodeURIComponent because these arrive as /media/ URLs, whose segments
  // are percent-encoded (server/mediaUrl.js). Without it a file with a space
  // in its name shows up in the label as "my%20intro.mp4".
  const name = fullPath.split(/[\\/]/).pop(); // works for both Windows and POSIX paths
  try {
    return decodeURIComponent(name);
  } catch (err) {
    return name; // a name that is not valid percent-encoding is already literal
  }
}

// === Media pickers (music, video) ================================
//
// PLAN.md: config.music and config.video used to be settable ONLY through the
// Media menu's native file dialog, which lives on the server PC. A remote
// operator could upload a file into the room folder - that path never depended
// on the menu - and then had no way to tell the room to use it. These two
// controls are the missing half: choose from what the room already holds, or
// upload and have it selected in one step.
//
// Wallpaper and sound deliberately still have no picker: same shape of work,
// not asked for yet.
const MEDIA_PICKER_KINDS = ["music", "video"];

async function refreshMediaPicker(kind) {
  const select = document.getElementById(`media-picker-${kind}`);
  if (!select) return;

  const result = await window.mediaAPI.listRoomMedia(kind);
  if (!result || !result.success) {
    select.innerHTML = "";
    select.appendChild(new Option("(could not list files)", ""));
    return;
  }

  select.innerHTML = "";
  select.appendChild(new Option(`No ${kind} selected`, ""));
  result.files.forEach((name) => select.appendChild(new Option(name, name)));

  // A file named in config but no longer on disk would otherwise select the
  // blank option and quietly look like nothing was ever chosen.
  if (result.current && !result.files.includes(result.current)) {
    select.appendChild(new Option(`${result.current} (missing)`, result.current));
  }
  select.value = result.current || "";
}

function wireMediaPicker(kind) {
  const select = document.getElementById(`media-picker-${kind}`);
  const uploadBtn = document.getElementById(`media-upload-${kind}`);
  const input = document.getElementById(`media-upload-input-${kind}`);
  if (!select || !uploadBtn || !input) return;

  select.addEventListener("change", async () => {
    const chosen = select.value || null;
    const result = await window.mediaAPI.assignRoomMedia(kind, chosen);
    if (!result || !result.success) {
      // A needsAdmin result here means the operator cancelled the password
      // prompt or got it wrong - webShim's invoke() has already asked. Say that
      // plainly rather than reporting it as a failure they should retry.
      let message;
      if (result && result.adminPrompt === "wrong-password") {
        message = `Wrong admin password - the ${kind} was not changed.`;
      } else if (result && result.needsAdmin) {
        message = `The ${kind} was not changed - that needs the admin password.`;
      } else {
        message = `Could not set the ${kind}: ${(result && result.error) || "unknown error"}`;
      }
      if (typeof window.showRoomToast === "function") {
        window.showRoomToast(message, "error");
      }
      // Put the control back to what the room actually has, so the box never
      // shows a selection the server refused.
      await refreshMediaPicker(kind);
    }
  });

  uploadBtn.addEventListener("click", () => input.click());

  input.addEventListener("change", async () => {
    const file = input.files && input.files[0];
    input.value = ""; // so picking the same file twice still fires
    if (!file) return;

    try {
      if (typeof window.showRoomToast === "function") {
        window.showRoomToast(`Uploading ${file.name}...`);
      }
      const uploaded = await window.mediaAPI.uploadRoomMedia(file);
      await refreshMediaPicker(kind);

      // Select what was just uploaded. The server may have renamed it to avoid
      // clobbering a file of the same name, so use the name it reports back.
      const assigned = await window.mediaAPI.assignRoomMedia(kind, uploaded.fileName);
      if (assigned && assigned.success) {
        select.value = uploaded.fileName;
        if (typeof window.showRoomToast === "function") {
          window.showRoomToast(`${kind} set to ${uploaded.fileName}`);
        }
      }
    } catch (error) {
      if (typeof window.showRoomToast === "function") {
        window.showRoomToast(`Could not upload: ${error.message}`, "error");
      }
    }
  });
}

// Point the picker at what the room now says, adding the option if this page
// has not listed the file yet (someone else may have just uploaded it).
function syncMediaPicker(kind, fullPath) {
  const select = document.getElementById(`media-picker-${kind}`);
  if (!select) return;

  const name = fullPath ? getFileName(fullPath) : "";
  if (name && !Array.from(select.options).some((option) => option.value === name)) {
    select.appendChild(new Option(name, name));
  }
  select.value = name;
}

MEDIA_PICKER_KINDS.forEach(wireMediaPicker);

// === Watch for media selection updates ===
// Labels only. The same events reach the display client, which loads and plays
// the file - see control_section/secondWindow.js.
// Another console, or the native menu, may have made the change - so the picker
// follows the ROOM rather than only the click that happened on this page.
window.mediaAPI.onMusicSelected((fullPath) => {
  syncMediaPicker("music", fullPath);
  playBtnMusic.textContent = "▶️";
});

// The delay is per theme: show the one the room is wearing now.
window.electronAPI.onFromMain("speaker-delay-changed", (ms) => {
  if (speakerDelayInput) speakerDelayInput.value = ms || 0;
});

// Another console saved a new Thunder light delay.
window.electronAPI.onFromMain("thunder-delay-changed", (ms) => {
  if (thunderDelayInput) thunderDelayInput.value = ms || 0;
});

window.mediaAPI.onSoundSelected((fullPath) => {
  document.getElementById("file-label-sound").textContent =
    getFileName(fullPath);
});

window.mediaAPI.onVideoSelected((fullPath) => {
  syncMediaPicker("video", fullPath);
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

// === The intro could not be played ===
//
// The room's display tried every way it has of playing the intro and none
// worked (the fallback ladder in secondWindow.js). The game clock has NOT
// started, and will not until an intro plays to its end - so this must be
// impossible to miss. A banner that stays until it is dealt with, not
// showRoomToast(): that fades after six seconds, and an operator looking at
// the cameras when it arrived would never know why the clock is not running.
//
// Try again is the same toggle-play the intro's own play button sends. The
// display left the intro at the top, so it starts again from the beginning,
// with every rung of the ladder available to it again.
const introFailedBanner = (() => {
  const banner = document.createElement("div");
  banner.setAttribute("role", "alert");
  banner.style.cssText =
    "position:fixed;left:50%;top:24px;transform:translateX(-50%);" +
    "z-index:2147483646;max-width:min(560px,90vw);padding:14px 18px;" +
    "border-radius:8px;font:15px Arial,Helvetica,sans-serif;" +
    "background:#5c211a;color:#ffb3a8;border:1px solid #7a3b34;" +
    "box-shadow:0 2px 12px rgba(0,0,0,.5);display:none;";

  const text = document.createElement("div");
  text.textContent =
    "The intro video could not be played, so the game clock has not started. " +
    "Check the room's screen and speakers, then try again.";

  const actions = document.createElement("div");
  actions.style.cssText = "display:flex;gap:8px;justify-content:flex-end;margin-top:12px;";

  const button = (label, primary) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.style.cssText =
      "padding:6px 14px;border-radius:6px;cursor:pointer;font:inherit;" +
      (primary
        ? "background:#ffb3a8;color:#5c211a;border:1px solid #ffb3a8;font-weight:bold;"
        : "background:transparent;color:#ffb3a8;border:1px solid #7a3b34;");
    return b;
  };

  const dismiss = button("Dismiss", false);
  const retry = button("Try again", true);
  actions.append(dismiss, retry);
  banner.append(text, actions);
  document.body.appendChild(banner);

  const hide = () => {
    banner.style.display = "none";
  };

  dismiss.addEventListener("click", hide);
  retry.addEventListener("click", () => {
    hide();
    window.electronAPI.sendToSecondWindow("video-control", { action: "toggle-play" });
  });

  return {
    show: () => {
      banner.style.display = "block";
    },
    hide,
  };
})();

window.electronAPI.onFromMain("intro-failed", () => introFailedBanner.show());

// Gone as soon as it no longer applies: the intro is playing (a Try again, or
// the play button), it has finished, or a new game has been started.
window.electronAPI.onFromMain("video-play-state", ({ isPlaying }) => {
  if (isPlaying) introFailedBanner.hide();
});
window.electronAPI.onFromMain("video-ended", () => introFailedBanner.hide());
document.addEventListener("screengod:game-started", () => introFailedBanner.hide());
