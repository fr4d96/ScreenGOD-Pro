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
    speaker_delay_ms: clampSpeakerDelayMs(config.speaker_delay_ms),
  };
}

module.exports = { resolveMediaConfig };
