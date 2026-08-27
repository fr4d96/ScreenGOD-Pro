const path = require("path");
const displayHub = require("../server/displayHub.js");
const roomRegistry = require("../server/roomRegistry.js");
const roomTimer = require("../server/roomTimer.js");

// Registers media config and cross-window messaging IPC handlers.
// `getMainWindow`/`getSecondWindow` are getters (not values) because the
// underlying windows can be reassigned (e.g. secondWindow -> null on close)
// after this module is registered.
//
// PLAN.md Phase 2: every send is scoped to the ACTIVE room. The Electron
// windows still belong to exactly one room until Phase 3, so passing the
// active room here keeps their behaviour identical to Phase 1 while the WS
// path addresses other rooms independently.
function register(ipcMain, { getMainWindow, getSecondWindow }) {
  displayHub.configureElectronWindows({ getMainWindow, getSecondWindow });

  const active = () => roomRegistry.getActiveRoom();

  // Listen for timer updates from main window. Routed through displayHub so
  // it reaches Electron's secondWindow AND any WS display clients.
  // The room clock is owned by the server (server/roomTimer.js); the Electron
  // control window sends actions just like a browser control client does.
  ipcMain.on("timer-command", (event, { action, ...payload } = {}) => {
    roomTimer.command(active(), action, payload);
  });

  // Generic relay to the display side (video controls, etc.)
  ipcMain.on("to-second-window", (event, { channel, data }) => {
    displayHub.toDisplay(channel, data, active());
  });

  // Generic relay to the control side (video state updates, etc.)
  ipcMain.on("to-main-window", (event, { channel, data }) => {
    displayHub.toControl(channel, data, active());
  });

  // Listen for clue updates from the control window. Same room-owned state
  // as the WS path - see server/localServer.js's "clue-state" handler.
  ipcMain.on("clue-state", (event, state) => {
    const room = active();
    room.gameState = {
      clue: (state && state.clue) || null,
      controlClue: (state && state.controlClue) || null,
      clickedClueId: (state && state.clickedClueId) || null,
      shownClueIds: Array.isArray(state && state.shownClueIds) ? state.shownClueIds : [],
    };

    displayHub.toDisplay("display-clue", room.gameState.clue, room);
    displayHub.toControl("clue-state", room.gameState, room);
  });

  ipcMain.handle("get-data-folder-path", () => {
    return active().folderPath; // the active room's folder
  });

  ipcMain.handle("load-config", () => {
    const room = active();
    return resolveMediaConfig((relativePath) => path.join(room.folderPath, relativePath), room);
  });

  ipcMain.on("save-volumes", (event, volumes) => {
    const { volume_music, volume_sound, volume_video } = volumes;
    const room = active();

    room.updateConfig("volume_music", volume_music);
    room.updateConfig("volume_sound", volume_sound);
    room.updateConfig("volume_video", volume_video);

    console.log(`[room:${room.id}] Volume levels updated in config:`, volumes);
  });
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
  };
}

module.exports = { register, resolveMediaConfig };
