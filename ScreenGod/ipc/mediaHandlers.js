const { loadConfig, updateConfig } = require("../fileManager.js");
const { getDataFolderPath } = require("../path.js");
const path = require("path");

// Registers media config and cross-window messaging IPC handlers.
// `getMainWindow`/`getSecondWindow` are getters (not values) because the
// underlying windows can be reassigned (e.g. secondWindow -> null on close)
// after this module is registered.
function register(ipcMain, { getMainWindow, getSecondWindow }) {
  // Listen for timer updates from main window
  ipcMain.on("timer-update", (event, data) => {
    getSecondWindow()?.webContents.send("update-timer", data);
  });

  // Listen for video updates from main window
  ipcMain.on("to-second-window", (event, { channel, data }) => {
    getSecondWindow()?.webContents.send(channel, data);
  });

  ipcMain.on("to-main-window", (event, { channel, data }) => {
    getMainWindow()?.webContents.send(channel, data);
  });

  // Listen for clue updates from main window
  ipcMain.on("send-clue", (event, clueObject) => {
    getSecondWindow()?.webContents.send("display-clue", clueObject);
  });

  ipcMain.handle("get-data-folder-path", () => {
    return getDataFolderPath(); // returns full data folder path
  });

  ipcMain.handle("load-config", () => {
    const config = loadConfig();
    const dataFolder = getDataFolderPath();

    // Resolve full paths
    return {
      wallpaper: config.wallpaper
        ? path.join(dataFolder, config.wallpaper)
        : null,
      music: config.music ? path.join(dataFolder, config.music) : null,
      sound: config.sound ? path.join(dataFolder, config.sound) : null,
      video: config.video ? path.join(dataFolder, config.video) : null,
      volume_music:
        typeof config.volume_music === "number" ? config.volume_music : 50,
      volume_sound:
        typeof config.volume_sound === "number" ? config.volume_sound : 50,
      volume_video:
        typeof config.volume_video === "number" ? config.volume_video : 50,
    };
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

module.exports = { register };
