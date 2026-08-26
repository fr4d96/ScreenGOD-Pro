const { dialog } = require("electron");
const { saveClues, readClues, saveDateTimes } = require("../fileManager.js");
const { getDataFolderPath } = require("../path.js");
const { getOrCreateThumbnail } = require("../thumbnailLoader.js");
const { ensureInDataFolder } = require("../fileHelpers.js");

// Registers clue file, clue-image, and thumbnail related IPC handlers.
function register(ipcMain) {
  // Handle IPC to save clues
  ipcMain.on("save-clues", (event, collection) => {
    saveClues(collection); // Call saveClue function from fileManager
    event.reply("clues-saved", "Clues saved successfully!"); // Send response back to renderer
  });

  // Handle IPC to get clues
  ipcMain.handle("get-clues", () => {
    return readClues(); // Return the current list of clues
  });

  // Handle when browsing for image clue on the UI
  ipcMain.handle("dialog:openImage", async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      properties: ["openFile"],
      filters: [{ name: "Images", extensions: ["jpg", "png", "gif"] }],
    });

    if (canceled || filePaths.length === 0) return null;

    return ensureInDataFolder(filePaths[0], getDataFolderPath());
  });

  ipcMain.handle("get-thumbnail-path", async (event, fullImagePath) => {
    const thumbnailPath = await getOrCreateThumbnail(fullImagePath);
    return thumbnailPath;
  });

  ipcMain.handle("save-times", (event, start, end, time) => {
    saveDateTimes(start, end, time);
  });

  ipcMain.handle("get-containers", getContainers);
}

// Extracted so the WS server (Phase 1) can call the same logic directly
// instead of duplicating it.
function getContainers() {
  try {
    const clues = readClues();

    if (!Array.isArray(clues)) {
      console.log("No clues data found");
      return [];
    }

    return clues
      .filter((container) => container.uniqueID)
      .map((container) => ({
        id: container.uniqueID,
        name: container.name || `Container ${container.uniqueID}`,
      }));
  } catch (error) {
    console.error("Error getting containers:", error);
    return [];
  }
}

module.exports = { register, getContainers };
