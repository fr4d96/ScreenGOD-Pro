const fs = require("fs");
const path = require("path");
const { getDataFolderPath } = require("./path.js"); // Now uses shared module

//Path pointing to data folder next to exe file
const dataFolderPath = getDataFolderPath();
// Path pointing to config file
const configFilePath = path.join(dataFolderPath, "config.json");

function loadConfig() {
  try {
    if (fs.existsSync(configFilePath)) {
      return JSON.parse(fs.readFileSync(configFilePath, "utf-8"));
    }
  } catch (err) {
    console.error("Error parsing config file:", err);
  }
  return {};
}

function saveConfig(config) {
  fs.writeFileSync(configFilePath, JSON.stringify(config, null, 2));
}

function updateConfig(type, relativePath) {
  const config = loadConfig();
  config[type] = relativePath;
  saveConfig(config);
}

// --- Official game duration (LEADERBOARD_PLAN.md, "The authoritative clock") -
//
// 60 minutes is currently hardcoded in five places (timer.js:1, timer.js:83,
// clues.js:492-493, index.html:283, secondWindow.html:11). Stage 2 replaces
// those with this config value; Stage 1 only introduces the reader/writer so
// the key exists and defaults cleanly.
//
// It is read PER SESSION and stored on the session record, so changing the
// room length later never retroactively changes a past game's overtime.

const DEFAULT_OFFICIAL_DURATION_SECONDS = 3600;

/**
 * Official game length in seconds, defaulting to 3600 when the key is absent
 * or unusable. Never throws — a broken config must not stop a game starting.
 * @returns {number}
 */
function getOfficialDurationSeconds() {
  const config = loadConfig();
  const value = Number(config.officialDurationSeconds);
  if (Number.isFinite(value) && value > 0) return Math.round(value);
  return DEFAULT_OFFICIAL_DURATION_SECONDS;
}

/**
 * Persist a new official game length.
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
 * Write the default into config.json if the key is missing, leaving every
 * other key untouched. Makes the setting discoverable to an operator editing
 * the file by hand, since there is no UI for it yet.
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
// Until now every session recorded roomId "default" / roomName "Default Room",
// hardcoded as the Stage 8 placeholder. That was fine while nothing displayed
// it, but the leaderboard's Room column shows it and the auto team name now
// ends with it, so "Default Room" is a visible lie about a room called Gold
// Heist.
//
// These read config.json, so a venue names its room once. When PLAN.md Phase 2
// lands, the Room object supplies these instead and this becomes the
// single-room fallback rather than the source of truth.

const DEFAULT_ROOM_ID = "default";
const DEFAULT_ROOM_NAME = "Default Room";

/** Human-readable room name, e.g. "Gold Heist". Never throws, never empty. */
function getRoomName() {
  const config = loadConfig();
  const name = typeof config.roomName === "string" ? config.roomName.trim() : "";
  return name || DEFAULT_ROOM_NAME;
}

/**
 * Stable room identifier. Analytics groups by this, so it must NOT change when
 * someone corrects the room's display name - a renamed room would otherwise
 * split into two rows in every historical breakdown.
 */
function getRoomId() {
  const config = loadConfig();
  const id = typeof config.roomId === "string" ? config.roomId.trim() : "";
  return id || DEFAULT_ROOM_ID;
}

/** Persist a new display name. The id is deliberately not changed with it. */
function setRoomName(name) {
  const value = typeof name === "string" ? name.trim() : "";
  if (!value) throw new Error("Room name cannot be empty.");
  updateConfig("roomName", value);
}

// Convert stored relative path to absolute path for fs operations
function getAbsolutePath(relativeOrAbsolutePath) {
  if (!relativeOrAbsolutePath) return null;
  // If it's already absolute, return as is
  if (path.isAbsolute(relativeOrAbsolutePath)) return relativeOrAbsolutePath;

  // Otherwise, resolve relative to process.cwd()
  return path.join(dataFolderPath, relativeOrAbsolutePath);
}

// Load last opened file path from config (returns relative path or null)
function loadLastOpenedFile() {
  try {
    if (!fs.existsSync(configFilePath)) return null;

    const config = loadConfig(); // Use the shared config loader
    const relativePath = config.lastOpenedFile;

    if (!relativePath) return null;

    const absolutePath = getAbsolutePath(relativePath); // resolves from dataFolderPath

    if (fs.existsSync(absolutePath)) {
      return relativePath; // Keep returning it as a relative path
    } else {
      console.warn("Saved clue file does not exist:", absolutePath);
    }

    return null;
  } catch (err) {
    console.error("Error loading last opened file:", err);
    return null;
  }
}

// Read clues from file, using absolute path internally
function readClues() {
  try {
    const config = loadConfig();
    const relativePath = config.lastOpenedFile;
    if (!relativePath) {
      console.warn("No clue file loaded.");
      return [];
    }

    const absolutePath = getAbsolutePath(relativePath);

    if (!fs.existsSync(absolutePath)) {
      console.warn("Clue file path does not exist:", absolutePath);
      return [];
    }

    const data = fs.readFileSync(absolutePath, "utf-8");
    return data.trim() === "" ? [] : JSON.parse(data);
  } catch (err) {
    console.error("Error reading or parsing clues file:", err);
    return [];
  }
}

// Save clues to file, using absolute path internally
function saveClues(clues) {
  try {
    const config = loadConfig();
    const relativePath = config.lastOpenedFile;

    if (!relativePath) {
      console.error("No clue file loaded. Cannot save clues.");
      return;
    }

    const absolutePath = getAbsolutePath(relativePath);
    fs.writeFileSync(absolutePath, JSON.stringify(clues, null, 2));
    console.log("All clues saved successfully.");
  } catch (err) {
    console.error("Error saving clues to file:", err);
  }
}

// Save times on a text file
function saveDateTimes(startTime, endTime, time) {
  // Check if there is a history.txt file in data foler
  // If not create one
  // Append the values as a new line at the top of the file in this format
  // Start: 2025-11-28 22:15:03 | End: 2025-11-28 22:23:48 | Time: 525s
  const filePath = path.join(dataFolderPath, "history.txt");
  // 1. Create file if missing
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, "", "utf8");
  }
  // 2. Format the line
  const line = `Start: ${startTime} | End: ${endTime} | Time: ${time}\n`;

  // 3. Read existing content
  const previousContent = fs.readFileSync(filePath, "utf8");

  // 4. Write new content at the TOP
  const newContent = line + previousContent;

  // 5. Save back to the file
  fs.writeFileSync(filePath, newContent, "utf8");
}

function loadTranslationFile(relativePath) {
  try {
    const fullPath = path.join(getDataFolderPath(), relativePath);
    const fileData = fs.readFileSync(fullPath, "utf-8");

    // Parse JSON → returns array of objects
    return JSON.parse(fileData);
  } catch (err) {
    console.error("Failed to load translation:", err);
    return null;
  }
}

module.exports = {
  saveClues,
  readClues,
  dataFolderPath,
  updateConfig,
  loadConfig,
  saveDateTimes,
  loadTranslationFile,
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
