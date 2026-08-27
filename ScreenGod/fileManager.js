const roomRegistry = require("./server/roomRegistry.js");

// PLAN.md Phase 2: this module used to own a module-level `dataFolderPath`
// and a single config.json derived from it - the central singleton the whole
// app was built around. It is now a thin compatibility layer that forwards to
// the ACTIVE room (see server/roomRegistry.js).
//
// Kept deliberately, rather than deleted, so the Electron IPC path (menu.js,
// ipc/*.js) keeps working unchanged while the WebSocket path addresses rooms
// explicitly. Phase 3 retires the Electron IPC path, and with it this file.
//
// New code that knows which room it is acting on should call the Room's own
// methods (room.readClues(), room.loadConfig(), ...) instead of these.

function activeRoom() {
  return roomRegistry.getActiveRoom();
}

function loadConfig() {
  return activeRoom().loadConfig();
}

function saveConfig(config) {
  return activeRoom().saveConfig(config);
}

function updateConfig(type, relativePath) {
  return activeRoom().updateConfig(type, relativePath);
}

function loadLastOpenedFile() {
  return activeRoom().loadLastOpenedFile();
}

function readClues() {
  return activeRoom().readClues();
}

function saveClues(clues) {
  return activeRoom().saveClues(clues);
}

function saveDateTimes(startTime, endTime, time) {
  return activeRoom().saveDateTimes(startTime, endTime, time);
}

function loadTranslationFile(relativePath) {
  return activeRoom().loadTranslationFile(relativePath);
}

// The active room's folder. Callers that used the old exported
// `dataFolderPath` constant get the room folder now - the same role that path
// played before, just scoped to a room instead of the whole app.
function getActiveRoomFolder() {
  return activeRoom().folderPath;
}

module.exports = {
  saveClues,
  readClues,
  updateConfig,
  loadConfig,
  saveConfig,
  loadLastOpenedFile,
  saveDateTimes,
  loadTranslationFile,
  getActiveRoomFolder,
};
