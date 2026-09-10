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

// --- Official game duration (LEADERBOARD_PLAN.md, "The authoritative clock") -
//
// Read PER SESSION and copied onto the session record, so changing a room's
// length later never retroactively rewrites a past game's overtime.
//
// MERGE NOTE: this now resolves through the ACTIVE ROOM's config.json rather
// than one app-wide file, so each room carries its own length. That is a
// straight improvement the room work made possible - a 45-minute room and a
// 60-minute room can finally coexist, and their overtime figures stay correct
// against their own duration. server/room.js still has ROOM_DURATION_SECONDS
// as the countdown's starting value; this key is what the RECORD is measured
// against, and it falls back to the same 3600.

const DEFAULT_OFFICIAL_DURATION_SECONDS = 3600;

/**
 * The active room's official game length in seconds. Never throws - a broken
 * config must not stop a game starting.
 * @returns {number}
 */
function getOfficialDurationSeconds() {
  try {
    const value = Number(loadConfig().officialDurationSeconds);
    if (Number.isFinite(value) && value > 0) return Math.round(value);
  } catch (error) {
    console.error("[fileManager] Could not read officialDurationSeconds:", error);
  }
  return DEFAULT_OFFICIAL_DURATION_SECONDS;
}

/**
 * Persist a new official game length on the active room.
 * @param {number} seconds must be a positive number.
 */
function setOfficialDurationSeconds(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid officialDurationSeconds: ${seconds}`);
  }
  updateConfig("officialDurationSeconds", Math.round(value));
}

/**
 * Write the default into the active room's config.json if the key is missing,
 * leaving every other key untouched. Makes the setting discoverable to an
 * operator editing the file by hand, since there is no UI for it yet.
 * @returns {number} the effective value.
 */
function ensureConfigDefaults() {
  const config = loadConfig();
  const value = Number(config.officialDurationSeconds);
  if (Number.isFinite(value) && value > 0) return Math.round(value);
  config.officialDurationSeconds = DEFAULT_OFFICIAL_DURATION_SECONDS;
  saveConfig(config);
  return DEFAULT_OFFICIAL_DURATION_SECONDS;
}

// --- Room identity ---------------------------------------------------------
//
// The leaderboard added these to read roomId/roomName out of a single
// config.json, because there was no Room object to ask. There is now, and the
// Room is the better source: the registry already guarantees its id is unique
// and stable, which is exactly the property analytics needs (it GROUPS by id,
// so a renamed room must not split into two rows across all history).

const DEFAULT_ROOM_ID = "default";
const DEFAULT_ROOM_NAME = "Default Room";

/** The active room's display name, e.g. "Gold Heist". Never empty. */
function getRoomName() {
  try {
    const room = activeRoom();
    return (room && room.name) || DEFAULT_ROOM_NAME;
  } catch (error) {
    console.error("[fileManager] Could not read the room name:", error);
    return DEFAULT_ROOM_NAME;
  }
}

/** The active room's stable id. Analytics groups by this; it must not change. */
function getRoomId() {
  try {
    const room = activeRoom();
    return (room && room.id) || DEFAULT_ROOM_ID;
  } catch (error) {
    console.error("[fileManager] Could not read the room id:", error);
    return DEFAULT_ROOM_ID;
  }
}

/**
 * Rename the active room.
 *
 * Writes the config key AND updates the in-memory Room, because the registry
 * caches Room objects for the life of the process - persisting only the file
 * would leave every reader still reporting the old name until a restart. The
 * id is deliberately untouched.
 */
function setRoomName(name) {
  const value = typeof name === "string" ? name.trim() : "";
  if (!value) throw new Error("Room name cannot be empty.");
  updateConfig("roomName", value);
  const room = activeRoom();
  if (room) room.name = value;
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
  DEFAULT_OFFICIAL_DURATION_SECONDS,
  DEFAULT_ROOM_ID,
  DEFAULT_ROOM_NAME,
  getRoomName,
  getRoomId,
  setRoomName,
  getOfficialDurationSeconds,
  setOfficialDurationSeconds,
  ensureConfigDefaults,
};
