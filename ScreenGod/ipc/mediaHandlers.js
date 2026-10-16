// Shared media-config logic used by the WebSocket router.
//
// PLAN.md Phase 3: the Electron IPC handlers that used to live here are gone -
// the windows are ordinary WebSocket clients now.
const path = require("path");
const roomRegistry = require("../server/roomRegistry.js");

// Wireless speakers (AirPlay) buffer audio by a fixed amount, so the sound
// reaches the room ~2s after the picture would. The display client delays
// the picture by this many ms so they meet at the speaker; 0 means a wired
// room behaves exactly as it always has.
function clampSpeakerDelayMs(value) {
  if (typeof value !== "number" || Number.isNaN(value)) return 0;
  return Math.round(Math.min(10000, Math.max(0, value)));
}

// The Thunder light effect's own delay (ipc/lightHandlers.js): a wireless
// speaker plays the recording late, so positive holds the flashes back to meet
// it; negative fires them earlier. Same range as the effect's leadMs.
function clampThunderDelayMs(value) {
  if (typeof value !== "number" || Number.isNaN(value)) return 0;
  return Math.round(Math.min(10000, Math.max(-3000, value)));
}

// The delay belongs to the room's theme (config.theme, set by its clue file),
// since a theme can bring its own intro video and so its own timing. The
// original theme keeps the long-standing config.speaker_delay_ms, so a room
// saved before this existed reads back exactly as it was; any other theme has
// its own entry in config.speaker_delay_by_theme, defaulting to 0.
function speakerDelayMsFor(config) {
  if (!config.theme) return clampSpeakerDelayMs(config.speaker_delay_ms);
  const byTheme = config.speaker_delay_by_theme;
  return clampSpeakerDelayMs(byTheme && typeof byTheme === "object" ? byTheme[config.theme] : undefined);
}

// The Special Effects page's sounds. They live in assets/sfx (shipped with
// the app, served under /assets/). Each recording starts within a few ms of
// its first sound - the silence they came with was trimmed (2026-10-16), since
// on wireless speakers every moment before the sound adds to their own lag.
const SOUND_EFFECTS = {
  creepyLaugh: "CreepyLaugh.mp3",
  ghostMoan: "GhostMoan.mp3",
  knocking: "Knocking.mp3",
  scratching: "Scratching.mp3",
};

function soundEffectUrl(name) {
  return `/assets/sfx/${SOUND_EFFECTS[name]}`;
}

// Extracted so the WS server can build the same config shape with a different
// path resolver (an absolute filesystem path for Electron, a
// "/media/<roomId>/..." URL for WS clients) instead of duplicating this logic.
function resolveMediaConfig(resolvePath, room) {
  const config = (room || roomRegistry.getActiveRoom()).loadConfig();

  return {
    wallpaper: config.wallpaper ? resolvePath(config.wallpaper) : null,
    music: config.music ? resolvePath(config.music) : null,
    sound: config.sound ? resolvePath(config.sound) : null,
    video: config.video ? resolvePath(config.video) : null,
    volume_music:
      typeof config.volume_music === "number" ? config.volume_music : 50,
    volume_sound:
      typeof config.volume_sound === "number" ? config.volume_sound : 50,
    volume_video:
      typeof config.volume_video === "number" ? config.volume_video : 50,
    speaker_delay_ms: speakerDelayMsFor(config),
    thunder_delay_ms: clampThunderDelayMs(config.thunder_delay_ms),
    // The Special Effects page's sounds, so the display can load them before
    // the first press (control_section/secondWindow.js preloadSoundEffects).
    sfx: Object.fromEntries(Object.keys(SOUND_EFFECTS).map((name) => [name, soundEffectUrl(name)])),
  };
}

module.exports = {
  resolveMediaConfig,
  speakerDelayMsFor,
  clampThunderDelayMs,
  SOUND_EFFECTS,
  soundEffectUrl,
};
