const { loadConfig, updateConfig } = require("../fileManager.js");
const { getDataFolderPath } = require("../path.js");
const path = require("path");
const displayHub = require("../server/displayHub.js");

// Registers media config and cross-window messaging IPC handlers.
// `getMainWindow`/`getSecondWindow` are getters (not values) because the
// underlying windows can be reassigned (e.g. secondWindow -> null on close)
// after this module is registered.
function register(ipcMain, { getMainWindow, getSecondWindow }) {
  displayHub.configureElectronWindows({ getMainWindow, getSecondWindow });

  // Listen for timer updates from main window. Routed through displayHub so
  // it reaches Electron's secondWindow AND any WS display clients (Phase 1).
  ipcMain.on("timer-update", (event, data) => {
    displayHub.toDisplay("update-timer", data);
  });

  // Generic relay to the display side (video controls, etc.)
  ipcMain.on("to-second-window", (event, { channel, data }) => {
    displayHub.toDisplay(channel, data);
  });

  // Generic relay to the control side (video state updates, etc.)
  ipcMain.on("to-main-window", (event, { channel, data }) => {
    displayHub.toControl(channel, data);
  });

  // Listen for clue updates from main window
  ipcMain.on("send-clue", (event, clueObject) => {
    displayHub.toDisplay("display-clue", clueObject);
  });

  ipcMain.handle("get-data-folder-path", () => {
    return getDataFolderPath(); // returns full data folder path
  });

  ipcMain.handle("load-config", () => {
    const dataFolder = getDataFolderPath();
    return resolveMediaConfig((relativePath) => path.join(dataFolder, relativePath));
  });

  ipcMain.on("save-volumes", (event, volumes) => {
    const { volume_music, volume_sound, volume_video } = volumes;

    // Save to config
    updateConfig("volume_music", volume_music);
    updateConfig("volume_sound", volume_sound);
    updateConfig("volume_video", volume_video);

    console.log("Volume levels updated in config:", volumes);
  });
}

// Extracted so the WS server (Phase 1) can build the same config shape with
// a different path resolver (an absolute filesystem path for Electron, a
// "/media/..." URL for WS clients) instead of duplicating this logic.
function resolveMediaConfig(resolvePath) {
  const config = loadConfig();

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
