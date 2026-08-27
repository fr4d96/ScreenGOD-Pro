const { dialog } = require("electron");
const { getOrCreateThumbnail } = require("../thumbnailLoader.js");
const { ensureInDataFolder } = require("../fileHelpers.js");
const roomRegistry = require("../server/roomRegistry.js");

// Registers clue file, clue-image, and thumbnail related IPC handlers.
// PLAN.md Phase 2: the Electron IPC path always acts on the ACTIVE room; the
// WS path (server/localServer.js) passes an explicit room to the extracted
// helpers below instead.
function register(ipcMain) {
  // Handle IPC to save clues
  ipcMain.on("save-clues", (event, collection) => {
    roomRegistry.getActiveRoom().saveClues(collection);
    event.reply("clues-saved", "Clues saved successfully!"); // Send response back to renderer
  });

  // Handle IPC to get clues
  ipcMain.handle("get-clues", () => {
    return roomRegistry.getActiveRoom().readClues();
  });

  // Handle when browsing for image clue on the UI
  ipcMain.handle("dialog:openImage", async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      properties: ["openFile"],
      filters: [{ name: "Images", extensions: ["jpg", "png", "gif"] }],
    });

    if (canceled || filePaths.length === 0) return null;

    // Imported images land inside the room's own folder - rooms are fully
    // isolated, so nothing is written to the shared data root any more.
    return ensureInDataFolder(filePaths[0], roomRegistry.getActiveRoom().folderPath);
  });

  ipcMain.handle("get-thumbnail-path", async (event, fullImagePath) => {
    return getOrCreateThumbnail(fullImagePath, roomRegistry.getActiveRoom());
  });

  ipcMain.handle("save-times", (event, start, end, time) => {
    roomRegistry.getActiveRoom().saveDateTimes(start, end, time);
  });

  ipcMain.handle("get-containers", () => getContainers());
}

// Extracted so the WS server can call the same logic directly instead of
// duplicating it. `room` defaults to the active room for the Electron path.
function getContainers(room) {
  try {
    const target = room || roomRegistry.getActiveRoom();
    const clues = target.readClues();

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
