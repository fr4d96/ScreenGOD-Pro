const fs = require("fs");
const path = require("path");

// PLAN.md Phase 2: a Room owns everything that used to be a module-level
// singleton - its own folder under data/rooms/<id>/, its own config, clue
// file, HA links, history, thumbnails and media, and its own sets of
// connected control/display clients.
//
// Per the Phase 2 decision, rooms are FULLY ISOLATED: media, clue files,
// translations and thumbnails all live inside the room's own folder. Nothing
// is shared between rooms, so a room folder can be copied or backed up as a
// self-contained unit.

const ROOM_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

// Reserved device names on Windows - a folder called CON, NUL, COM1 etc simply
// cannot be created there. The venue runs Windows, so a room named "Con" would
// have worked on the dev Mac and failed on the machine that matters.
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

// A game is one hour, matching control_section/timer.js's `60 * 60` start
// value. Used as the reference length for the admin page's progress bar -
// a room that runs past this is in overtime and the bar overflows.
const ROOM_DURATION_SECONDS = 60 * 60;

// Room ids become path segments (data/rooms/<id>/ and /media/<id>/...), so
// they must never be able to escape the rooms folder.
function isValidRoomId(id) {
  if (typeof id !== "string" || id.length === 0 || id.length > 64) return false;
  if (!ROOM_ID_PATTERN.test(id)) return false;
  if (WINDOWS_RESERVED_NAME.test(id)) return false;
  return true;
}

// Turns a human-typed room name ("Pirate Ship!") into a safe id ("pirate-ship").
function slugifyRoomId(name) {
  return String(name)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

class Room {
  constructor({ id, name, folderPath }) {
    this.id = id;
    this.name = name || id;
    this.folderPath = folderPath;

    // Connected clients for THIS room only. Phase 1's displayHub had one
    // global set of each; now every room keeps its own.
    this.controlClients = new Set();
    this.displayClients = new Set();

    // Display pages embedded as a control panel's preview. They receive
    // everything a display does, but are counted separately so the admin page
    // still reports how many REAL guest screens a room is driving.
    this.previewClients = new Set();

    // In-memory HA links for this room, replacing Phase 1's `global.haLinks`.
    this.haLinks = [];

    // AUTHORITATIVE timer state for this room, owned by the server and driven
    // by server/roomTimer.js.
    //
    // This used to live in each control client, which meant opening a second
    // control page for a running room reset it: the fresh page started at
    // 60:00/stopped and immediately broadcast that as truth. With multiple
    // operators (the whole point of multi-room, and a hard requirement for
    // remote control in Phase 5) the timer has to have exactly one owner, so
    // control pages are now views that render `update-timer` and send
    // commands. Not persisted - it is live game state, and a restarted
    // server has no running games.
    this.timerState = {
      totalSeconds: ROOM_DURATION_SECONDS,
      isRunning: false,
      updatedAt: Date.now(),
    };

    // setInterval handle while this room's clock is running (roomTimer.js).
    this.timerInterval = null;

    // AUTHORITATIVE clue state for this room, for the same reason as the
    // timer: which clue is on the guest display, which box is selected, and
    // which have been shown so far are properties of the ROOM, not of
    // whichever control page happens to be open. A control page opened
    // mid-game adopts this instead of starting blank and wiping the board.
    //   clue        - what the display renders (may be the translated copy)
    //   controlClue - the untranslated object control pages work with
    this.gameState = {
      clue: null,
      controlClue: null,
      clickedClueId: null,
      shownClueIds: [],
    };
  }

  // The shape broadcast to clients as `update-timer` and surfaced to the
  // admin page. `totalSeconds` counts DOWN from ROOM_DURATION_SECONDS and
  // goes negative once a team runs into overtime.
  timerPayload() {
    const { totalSeconds, isRunning } = this.timerState;

    const absSeconds = Math.abs(totalSeconds);
    const minutes = Math.floor(absSeconds / 60);
    const seconds = absSeconds % 60;
    const prefix = totalSeconds < 0 ? "-" : "";
    const timeString = `${prefix}${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;

    return {
      timeString,
      isRed: totalSeconds < 0 || totalSeconds < 5 * 60,
      totalSeconds,
      isRunning,
    };
  }

  // ---- paths -------------------------------------------------------------

  ensureFolder() {
    if (!fs.existsSync(this.folderPath)) {
      fs.mkdirSync(this.folderPath, { recursive: true });
    }
    return this.folderPath;
  }

  get configPath() {
    return path.join(this.folderPath, "config.json");
  }

  get historyPath() {
    return path.join(this.folderPath, "history.txt");
  }

  get thumbnailFolder() {
    return path.join(this.folderPath, "thumbnails");
  }

  // Resolve a path stored in config (relative to the room folder) to absolute.
  getAbsolutePath(relativeOrAbsolutePath) {
    if (!relativeOrAbsolutePath) return null;
    if (path.isAbsolute(relativeOrAbsolutePath)) return relativeOrAbsolutePath;
    return path.join(this.folderPath, relativeOrAbsolutePath);
  }

  // ---- config ------------------------------------------------------------

  loadConfig() {
    try {
      if (fs.existsSync(this.configPath)) {
        return JSON.parse(fs.readFileSync(this.configPath, "utf-8"));
      }
    } catch (err) {
      console.error(`[room:${this.id}] Error parsing config file:`, err);
    }
    return {};
  }

  saveConfig(config) {
    this.ensureFolder();
    fs.writeFileSync(this.configPath, JSON.stringify(config, null, 2));
  }

  updateConfig(type, value) {
    const config = this.loadConfig();
    config[type] = value;
    this.saveConfig(config);
  }

  // ---- clues -------------------------------------------------------------

  loadLastOpenedFile() {
    try {
      const relativePath = this.loadConfig().lastOpenedFile;
      if (!relativePath) return null;

      const absolutePath = this.getAbsolutePath(relativePath);
      if (fs.existsSync(absolutePath)) return relativePath;

      console.warn(`[room:${this.id}] Saved clue file does not exist:`, absolutePath);
      return null;
    } catch (err) {
      console.error(`[room:${this.id}] Error loading last opened file:`, err);
      return null;
    }
  }

  readClues() {
    try {
      const relativePath = this.loadConfig().lastOpenedFile;
      if (!relativePath) {
        console.warn(`[room:${this.id}] No clue file loaded.`);
        return [];
      }

      const absolutePath = this.getAbsolutePath(relativePath);
      if (!fs.existsSync(absolutePath)) {
        console.warn(`[room:${this.id}] Clue file path does not exist:`, absolutePath);
        return [];
      }

      const data = fs.readFileSync(absolutePath, "utf-8");
      return data.trim() === "" ? [] : JSON.parse(data);
    } catch (err) {
      console.error(`[room:${this.id}] Error reading or parsing clues file:`, err);
      return [];
    }
  }

  saveClues(clues) {
    try {
      const relativePath = this.loadConfig().lastOpenedFile;
      if (!relativePath) {
        console.error(`[room:${this.id}] No clue file loaded. Cannot save clues.`);
        return;
      }

      fs.writeFileSync(this.getAbsolutePath(relativePath), JSON.stringify(clues, null, 2));
      console.log(`[room:${this.id}] All clues saved successfully.`);
    } catch (err) {
      console.error(`[room:${this.id}] Error saving clues to file:`, err);
    }
  }

  // ---- history -----------------------------------------------------------

  saveDateTimes(startTime, endTime, time) {
    this.ensureFolder();
    const filePath = this.historyPath;
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, "", "utf8");
    }

    const line = `Start: ${startTime} | End: ${endTime} | Time: ${time}\n`;
    const previousContent = fs.readFileSync(filePath, "utf8");
    fs.writeFileSync(filePath, line + previousContent, "utf8");
  }

  // ---- translations ------------------------------------------------------

  loadTranslationFile(relativePath) {
    try {
      return JSON.parse(fs.readFileSync(this.getAbsolutePath(relativePath), "utf-8"));
    } catch (err) {
      console.error(`[room:${this.id}] Failed to load translation:`, err);
      return null;
    }
  }

  // ---- Home Assistant links ---------------------------------------------

  get haLinksPath() {
    const fileName = this.loadConfig().haLinksFile || "ha-links.json";
    return path.join(this.folderPath, fileName);
  }

  loadHaLinks() {
    try {
      if (fs.existsSync(this.haLinksPath)) {
        return JSON.parse(fs.readFileSync(this.haLinksPath, "utf8"));
      }
    } catch (error) {
      console.error(`[room:${this.id}] Error loading HA links:`, error);
    }
    return [];
  }

  saveHaLinks(links) {
    this.ensureFolder();
    fs.writeFileSync(this.haLinksPath, JSON.stringify(links, null, 2), "utf8");
    this.haLinks = links;
  }

  // Loads this room's links into memory so the HA event dispatcher can match
  // against them (replaces Phase 1's single `global.haLinks`).
  primeHaLinks() {
    this.haLinks = this.loadHaLinks();
    return this.haLinks;
  }

  // ---- serialisation for the admin UI -----------------------------------

  toJSON() {
    const config = this.loadConfig();
    return {
      id: this.id,
      name: this.name,
      clueFile: config.lastOpenedFile || null,
      haLinksFile: config.haLinksFile || "ha-links.json",
      controlClients: this.controlClients.size,
      displayClients: this.displayClients.size,
      previewClients: this.previewClients.size,
      timer: this.timerPayload(),
      durationSeconds: ROOM_DURATION_SECONDS,
    };
  }
}

module.exports = {
  Room,
  isValidRoomId,
  slugifyRoomId,
  ROOM_DURATION_SECONDS,
  WINDOWS_RESERVED_NAME,
};
