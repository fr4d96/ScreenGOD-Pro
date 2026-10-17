const fs = require("fs");
const path = require("path");

const languages = require("./languages.js");
const { mediaUrl } = require("./mediaUrl.js");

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
// Enough to cover a long game without letting a stuck button grow the log
// without limit. Mirrors the cap the renderer used to apply to the DOM.
const MAX_HISTORY_ENTRIES = 200;

// The clue file a room gets when nothing has bound one yet.
const DEFAULT_CLUES_FILE = "clues.json";

// Seasonal looks a room's console can wear (styles/seasonal.css). A room-level
// setting, not a per-browser one: every console on the room - the venue PC,
// a GM's laptop, an iPad - should agree that Jackpot is running its Halloween
// weeks. Only the console changes; the players' screen keeps its own artwork.
const ROOM_THEMES = ["halloween"];

// How old config.json must be before a cached copy of it is trusted. Covers
// coarse filesystem timestamps (FAT: 2 s) with room to spare; see loadConfig.
const CONFIG_SETTLE_MS = 3000;

// The figures that can walk along the console's dock (styles/seasonal.css,
// "Dock walker"). A record names one, or nothing for the theme's own - the
// miner on an everyday room, the zombie on Halloween. "none" is no figure.
const ROOM_FIGURES = ["miner", "zombie", "none"];
function roomFigure(value) {
  return ROOM_FIGURES.includes(value) ? value : null;
}

// A record's theme colour: "#rrggbb", anything else reads as none.
const ACCENT_COLOUR = /^#[0-9a-f]{6}$/i;
function accentColour(value) {
  return typeof value === "string" && ACCENT_COLOUR.test(value) ? value.toLowerCase() : null;
}

// A clue file is either the plain list of containers it always was, or an
// object carrying a settings record beside them - `{ settings, containers }` -
// for a clue set that brings its own theme, video, sound or music (see
// Room.applyClueFileSettings). Both are read everywhere, through here; only
// Room ever opens a clue file, so nothing else needs to know there are two.
function parseClueFile(text) {
  if (text.trim() === "") return { containers: [], settings: null };
  const data = JSON.parse(text);
  if (Array.isArray(data)) return { containers: data, settings: null };
  if (data && typeof data === "object" && Array.isArray(data.containers)) {
    const settings =
      data.settings && typeof data.settings === "object" && !Array.isArray(data.settings)
        ? data.settings
        : null;
    return { containers: data.containers, settings };
  }
  throw new Error("Not a clue file: expected a list of containers or { settings, containers }");
}

// The on/off room settings a clue file's record may carry beside its theme and
// media: Special effects, which brings Mine lights on switch-on with it
// (ipc/lightHandlers.js).
const CLUE_FILE_SWITCHES = ["special_effects"];

const ROOM_DURATION_SECONDS = 60 * 60;

// Staff-facing documents live in the room folder, one folder per category:
//
//     data/rooms/<roomId>/documents/training/...
//     data/rooms/<roomId>/documents/reset/...
//
// Deliberately folders on disk rather than entries in a documents.json manifest.
// cameras.json exists because a camera needs configuration a file cannot carry -
// address, ports, which credential to use. A document carries its own identity:
// the file IS the document. A manifest would add a second source of truth that
// can desync from the folder (a file copied in by hand is invisible; an entry
// whose file was deleted is a broken row), and the Phase 2 promise that a room
// folder "can be copied or backed up as a self-contained unit" is strongest when
// dropping a PDF into the folder is all it takes.
//
// Ordering and titles come from the FILENAME, so the same rename works in
// Explorer and in the app - see documentTitle().
const DOCUMENT_CATEGORIES = ["training", "reset"];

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

// "02-reset-checklist.pdf" -> "Reset checklist". The numeric prefix is an
// ORDERING device for staff naming files in Explorer, so it is stripped from the
// display title but kept for the sort. Anything without a prefix still reads
// fine, so operators are never forced into a naming scheme.
function documentTitle(fileName) {
  const stem = fileName.slice(0, fileName.length - path.extname(fileName).length);
  const withoutOrderPrefix = stem.replace(/^\s*\d+\s*[-_.)]?\s*/, "");
  const words = (withoutOrderPrefix || stem).replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : fileName;
}

// Required lazily: the session service reaches back into the room registry,
// and a top-level require here would make that a load-order cycle. A failure
// reads as all clear rather than breaking list-rooms for every room.
function teamFlagsFor(roomId) {
  try {
    const flags = require("../analytics/gameSessionService.js").getTeamFlags(roomId);
    return {
      teamNoHints: flags.noHints,
      teamOnFire: flags.onFire,
      teamStruggling: flags.struggling,
    };
  } catch (error) {
    return { teamNoHints: false, teamOnFire: false, teamStruggling: false };
  }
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

    // Whether the room's intro video is on the guest screen right now. Kept so
    // a display or preview connecting mid-video is shown it - see the
    // to-second-window handler in server/localServer.js.
    this.videoPlaying = false;

    // The display's last audio-state report, per track ("music", "sound").
    // Kept for the same reason as videoPlaying: audio-state is an event, and
    // a console that connects after the display started its music never
    // hears it - it showed a play button over a room that was already
    // playing. See the to-main-window handler in server/localServer.js.
    this.audioState = {};

    // Set while the end screen is being held after a game; see
    // server/roomTimer.js.
    this.endResetTimer = null;
    // "pending" | "done" | null - see endResultShown in server/roomTimer.js.
    this.endResetState = null;

    // A game has been started and its clock is waiting for the intro video to
    // finish. Room state, not console state - the console that pressed Start
    // may be closed before the video ends.
    this.startTimerAfterVideo = false;

    // What the Game Master has done this game. Server-owned for the same
    // reason the clock and the clue state are: three consoles can drive one
    // room, and a log that lives in one renderer is a log the other two
    // cannot see. In memory only, like gameState - the permanent record of a
    // game is still the Start/End/Time line saveDateTimes() appends.
    this.gameHistory = [];
  }

  // ---- game history ------------------------------------------------------

  // Appends one entry and returns it, stamped with the room clock as the
  // SERVER reads it. Stamping here rather than in the renderer means every
  // console shows the same time against the same event, which is the whole
  // point of moving this off the client.
  recordHistory({ kind, label, detail } = {}) {
    if (!label) return null;

    const entry = {
      kind: kind || "game",
      label: String(label),
      detail: detail ? String(detail) : null,
      clock: this.timerPayload().timeString,
      at: Date.now(),
    };

    this.gameHistory.push(entry);
    // Cap from the front: a stuck button must not grow this without limit.
    if (this.gameHistory.length > MAX_HISTORY_ENTRIES) {
      this.gameHistory.splice(0, this.gameHistory.length - MAX_HISTORY_ENTRIES);
    }
    return entry;
  }

  clearHistory() {
    this.gameHistory = [];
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
      // The full game, so the console's progress ring knows what "full" is.
      durationSeconds: ROOM_DURATION_SECONDS,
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

  // The parsed config is cached on the room, keyed on the path (configPath is
  // a getter, so it moves with the room's folder) and the file's mtime and
  // size. A stat is far cheaper than read + parse, and still notices a hand
  // edit to config.json. Callers always get a CLONE: updateConfig and friends
  // mutate what they load before saving, and the shared copy must not see that.
  //
  // Two writes inside one mtime tick look identical to a stat, so - like git's
  // "racily clean" rule - a copy read while the file was younger than
  // CONFIG_SETTLE_MS is never trusted: it is read again next time, until the
  // file has settled. Without this, a fast machine (CI) could write a config,
  // rewrite it in the same tick, and be handed the first version.
  loadConfig() {
    const configPath = this.configPath;
    try {
      const stat = fs.statSync(configPath);
      const cached = this._configCache;
      if (
        cached &&
        cached.trusted &&
        cached.path === configPath &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size
      ) {
        return structuredClone(cached.config);
      }
      const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
      this._configCache = {
        path: configPath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        trusted: Date.now() - stat.mtimeMs > CONFIG_SETTLE_MS,
        config: structuredClone(config),
      };
      return config;
    } catch (err) {
      // A missing file is normal (a new room); only a real failure is logged.
      // Nothing is cached on error, so a file created later is picked up.
      this._configCache = null;
      if (err.code !== "ENOENT") {
        console.error(`[room:${this.id}] Error parsing config file:`, err);
      }
    }
    return {};
  }

  saveConfig(config) {
    this.ensureFolder();
    const configPath = this.configPath;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    // Just written, so not trusted yet (see loadConfig): the next load reads
    // the file again, which also picks up a hand edit made in the same tick.
    try {
      const stat = fs.statSync(configPath);
      this._configCache = {
        path: configPath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        trusted: false,
        config: structuredClone(config),
      };
    } catch {
      this._configCache = null;
    }
  }

  updateConfig(type, value) {
    const config = this.loadConfig();
    config[type] = value;
    this.saveConfig(config);
  }

  // ---- clue file settings ------------------------------------------------
  //
  // A clue file can carry a settings record beside its hints (see
  // parseClueFile): a theme for the console and the video, sound and music
  // that go with that clue set. Assigning the file applies the record;
  // assigning one without a record puts the room back how it was.

  // Applies the settings record of the room's clue file, if it has one. Called
  // whenever a clue file is assigned, so assigning "Jackpot Halloween.json"
  // switches the room to everything Halloween in one step:
  //
  //   {
  //     "settings": {
  //       "theme": "halloween",
  //       "video": "_NEW Halloween Jackpot in the Miners Cottage Video.mp4",
  //       "sound": "HalloweenSound.mp3",
  //       "wallpaper": "Halloween background.jpg",
  //       "special_effects": true
  //     },
  //     "containers": [ ...the clues, exactly as before... ]
  //   }
  //
  // What each slot held before is kept in config.themeRestore, so the next
  // clue file puts it back - but only if the slot still holds the file the
  // record chose. An operator who picked something else in the meantime meant
  // it. A clue file without a record undoes the last one's swaps; a room that
  // never had a record is left exactly as it is.
  //
  // `slots` maps a config slot to the extensions it takes (roomTheme.js's
  // THEME_MEDIA_SLOTS). A file the record names that is not in the room folder
  // is skipped and reported in `missing` rather than written into config,
  // where it would play nothing.
  //
  // `accent` is the record's theme colour ("#rrggbb"), kept on the room as
  // config.accent for every console to paint with; none means the theme's own.
  // `figure` (one of ROOM_FIGURES) is kept the same way, as config.figure.
  //
  // Returns `{ theme, accent, figure, changed, missing }` - the slots that changed, for the
  // caller to broadcast - or null when nothing changed.
  applyClueFileSettings(slots) {
    const settings = this.clueFileSettings();
    const config = this.loadConfig();
    const restore = config.themeRestore || {};
    if (!settings && !config.theme && !config.accent && !config.figure && Object.keys(restore).length === 0) {
      return null;
    }

    const changed = {};
    const missing = [];

    // Undo the previous record's swaps first, so going from one record to
    // another never stacks them.
    for (const [kind, { from, to }] of Object.entries(restore)) {
      if (config[kind] === to) {
        config[kind] = from;
        changed[kind] = from;
      }
    }
    config.themeRestore = {};

    const media = settings || {};
    let files = [];
    try {
      files = fs.readdirSync(this.folderPath);
    } catch {
      /* no folder - nothing to swap */
    }
    // On/off switches the record may set (CLUE_FILE_SWITCHES). Absent leaves
    // the room's own; restored the same way as a media slot.
    for (const key of CLUE_FILE_SWITCHES) {
      const wanted = media[key];
      if (typeof wanted !== "boolean") continue;
      const current = config[key] === true;
      if (current === wanted) continue;
      config.themeRestore[key] = { from: current, to: wanted };
      config[key] = wanted;
      changed[key] = wanted;
    }

    for (const [kind, slot] of Object.entries(slots)) {
      const named = media[kind];
      if (typeof named !== "string" || !named) continue;
      if (!files.includes(named) || !slot.extensions.has(path.extname(named).toLowerCase())) {
        missing.push(named);
        console.warn(`[room:${this.id}] Clue file names ${kind} "${named}", which is not in the room folder.`);
        continue;
      }
      if (config[kind] === named) continue;
      config.themeRestore[kind] = { from: config[kind] || null, to: named };
      config[kind] = named;
      changed[kind] = named;
    }

    const theme = ROOM_THEMES.includes(media.theme) ? media.theme : null;
    const accent = accentColour(media.accent);
    const figure = roomFigure(media.figure);
    config.theme = theme;
    config.accent = accent;
    config.figure = figure;
    this.saveConfig(config);
    return { theme, accent, figure, changed, missing };
  }

  // Any clue file in the room folder, not only the assigned one - the Rooms
  // page edits a file's record before (or without) assigning it.
  readClueFileAt(fileName) {
    return parseClueFile(fs.readFileSync(this.getAbsolutePath(fileName), "utf-8"));
  }

  // Writes a clue file's record, leaving its hints untouched. A null or empty
  // record turns the file back into the plain list it always was.
  setClueFileSettings(fileName, settings) {
    const { containers } = this.readClueFileAt(fileName);
    const hasRecord = settings && Object.keys(settings).length > 0;
    const content = hasRecord ? { settings, containers } : containers;
    fs.writeFileSync(this.getAbsolutePath(fileName), JSON.stringify(content, null, 2));
  }

  // A new clue file, its hints copied from `containers` (empty for a blank
  // file). Refuses to overwrite.
  createClueFile(fileName, containers = [], settings = null) {
    const absolute = this.getAbsolutePath(fileName);
    if (fs.existsSync(absolute)) throw new Error(`${fileName} already exists`);
    this.ensureFolder();
    const hasRecord = settings && Object.keys(settings).length > 0;
    const content = hasRecord ? { settings, containers } : containers;
    fs.writeFileSync(absolute, JSON.stringify(content, null, 2), { flag: "wx" });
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

      return parseClueFile(fs.readFileSync(absolutePath, "utf-8")).containers;
    } catch (err) {
      console.error(`[room:${this.id}] Error reading or parsing clues file:`, err);
      return [];
    }
  }

  // The clue file's settings record, or null for a plain clue file (or none).
  clueFileSettings() {
    try {
      const relativePath = this.loadConfig().lastOpenedFile;
      if (!relativePath) return null;
      if (!fs.existsSync(this.getAbsolutePath(relativePath))) return null;
      return this.readClueFileAt(relativePath).settings;
    } catch (err) {
      console.error(`[room:${this.id}] Could not read the clue file's settings:`, err);
      return null;
    }
  }

  // Guarantees the room has a clue file and that config points at it, so a
  // room that has never had one opened through the Electron File menu is still
  // a room you can write clues to.
  //
  // A fresh install had NO clue file for two of three rooms: `lastOpenedFile`
  // was only ever set by the native "Open" menu item, which a remote operator
  // has no access to. Every clue they added was discarded on save. Binding the
  // file here means the first save creates it, and every client that connects
  // afterwards - local or remote - reads and writes the same file.
  //
  // An existing binding is never overwritten, so a room that already opened
  // `pirate-clues.json` keeps it.
  ensureCluesFile() {
    const existing = this.loadConfig().lastOpenedFile;
    if (existing) {
      // Bound, but the file may still be absent (deleted, or a folder copied
      // without it). Create it empty rather than letting the write fail.
      const absolute = this.getAbsolutePath(existing);
      if (!fs.existsSync(absolute)) {
        this.ensureFolder();
        fs.writeFileSync(absolute, "[]");
        console.log(`[room:${this.id}] Re-created missing clue file ${existing}.`);
      }
      return existing;
    }

    this.ensureFolder();
    const absolute = this.getAbsolutePath(DEFAULT_CLUES_FILE);
    if (!fs.existsSync(absolute)) {
      fs.writeFileSync(absolute, "[]");
    }
    this.updateConfig("lastOpenedFile", DEFAULT_CLUES_FILE);
    console.log(`[room:${this.id}] No clue file was set - created and bound ${DEFAULT_CLUES_FILE}.`);
    return DEFAULT_CLUES_FILE;
  }

  // Throws on failure. It used to swallow every error and return, which meant
  // the caller reported success to the operator over a write that never
  // happened - the single worst way this could fail, because the board flashed
  // green and the work was gone.
  //
  // A file with a settings record keeps it: the consoles only ever see and
  // send the containers, so writing their list back bare would silently drop
  // the record the next time anyone edited a hint.
  //
  // `fileName` saves to that clue file of the room instead of the assigned one
  // (the Rooms page's "Edit hints"). It must already exist - an edit never
  // creates a file, so a mistyped name fails instead of leaving a stray one.
  saveClues(clues, fileName = null) {
    if (fileName) {
      const { settings } = this.readClueFileAt(fileName);
      const content = settings ? { settings, containers: clues } : clues;
      fs.writeFileSync(this.getAbsolutePath(fileName), JSON.stringify(content, null, 2));
      console.log(`[room:${this.id}] All clues saved successfully to ${fileName}.`);
      return fileName;
    }
    const relativePath = this.ensureCluesFile();
    const settings = this.clueFileSettings();
    const content = settings ? { settings, containers: clues } : clues;
    fs.writeFileSync(this.getAbsolutePath(relativePath), JSON.stringify(content, null, 2));
    console.log(`[room:${this.id}] All clues saved successfully to ${relativePath}.`);
    return relativePath;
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

  // Which translation this room is currently running, recorded in its config.
  //
  // This used to be nowhere. The menu read the file and pushed the parsed
  // contents straight at the control pages, so the choice lived in renderer
  // memory: it vanished on reload - on the venue PC as much as on a remote
  // console - and a console that connected afterwards never heard about it.
  // A language a team is being played in is room state, so it is stored and
  // replayed like the clock and the clue board.
  get translationFile() {
    return this.loadConfig().translationFile || null;
  }

  setTranslationFile(relativePath) {
    this.updateConfig("translationFile", relativePath || null);
  }

  // ---- languages ---------------------------------------------------------
  //
  // The language a room is being played in is now a CODE (`nl`), not a path.
  // See server/languages.js for why, and for the two file-name shapes a
  // translation may have.
  //
  // `config.translationFile` above is still read as a fallback so a room
  // configured by the old native file picker keeps playing in the language it
  // was left in. Choosing a language writes the code and clears the path, so a
  // config migrates the first time a GM uses the dropdown - there is no
  // migration step to run, and nothing to go wrong on a venue PC that is
  // mid-season.

  /** The language code this room is running, or null for the original clues. */
  get languageCode() {
    return languages.normaliseCode(this.loadConfig().language);
  }

  /**
   * The language the room's own clue file is written in, used to label the
   * first entry in the selector. Optional: with no `baseLanguage` in config the
   * original is called "Original", which is true of every room. Guessing
   * "English" would be a lie in a room whose clues are written in Dutch.
   */
  get baseLanguage() {
    return languages.describe(this.loadConfig().baseLanguage);
  }

  /**
   * Every language this room can be played in, discovered from the files next
   * to its clue file - not from a manifest.
   *
   * Deliberately the same decision the documents folder took (see
   * DOCUMENT_CATEGORIES above): the file IS the translation, so a manifest
   * would be a second source of truth that desyncs the moment someone copies a
   * file in by hand. Dropping `Gold Heist.es.json` into the room folder is all
   * it takes to add Spanish.
   *
   * Each entry reports COVERAGE - how many of the room's TEXT clues the file
   * actually translates. A clue with no match is sent in the original language
   * (clues.js:sendCurrentClue), silently; surfacing the count in the selector
   * is how a GM finds that out before a game instead of during one. Photo hints
   * are left out of both halves of the fraction on purpose - nothing in them is
   * translatable, so including them would report a gap no file could close
   * (translatableClueIdSet below).
   *
   * @returns {Array<{code: string, name: string, file: string, translated: number, total: number}>}
   */
  listLanguages() {
    const clueFile = this.loadConfig().lastOpenedFile;
    if (!clueFile) return [];

    let entries = [];
    try {
      entries = fs.readdirSync(this.folderPath);
    } catch (err) {
      console.error(`[room:${this.id}] Error listing translations:`, err);
      return [];
    }

    const clueIds = this.translatableClueIdSet();
    const found = new Map();

    for (const entry of entries) {
      const code = languages.parseTranslationFileName(entry, clueFile);
      if (!code) continue;

      const described = languages.describe(code);
      if (!described) continue;

      // Canonical spelling wins when a folder holds both shapes for one
      // language, so a half-finished rename cannot produce two "Nederlands"
      // rows pointing at different files.
      const canonical = entry.toLowerCase().endsWith(`.${code}.json`);
      if (found.has(code) && !canonical) continue;

      found.set(code, {
        code,
        name: described.name,
        english: described.english,
        file: entry,
        translated: this.countTranslated(entry, clueIds),
        total: clueIds.size,
      });
    }

    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * The uniqueIDs of the clues a translation can actually cover, as strings.
   *
   * TEXT CLUES ONLY, because those are the only ones the send path translates:
   * clues.js:sendCurrentClue swaps in a translated clue for `type === "text"`
   * and sends everything else exactly as authored. A photo hint has no words in
   * it to translate - it is the same picture in every language - so counting
   * one as untranslated would be reporting a gap that no translation file could
   * ever close.
   *
   * That is not a rounding detail. Coverage is shown only when it is
   * INCOMPLETE (control_section/languageBar.js), so a room whose hints are
   * mostly photos would sit permanently at "Nederlands - 23 of 43" with a
   * finished translation, and the one warning a GM gets about a clue that will
   * go out in the original language becomes the state they always see and learn
   * to read past. Counting only what a translation can fix keeps the number
   * meaning what the dropdown says it means.
   */
  translatableClueIdSet() {
    const ids = new Set();
    for (const container of this.readClues()) {
      for (const clue of container.clues || []) {
        if (!clue || clue.uniqueID === undefined || clue.uniqueID === null) continue;
        if (clue.type !== "text") continue;
        ids.add(String(clue.uniqueID));
      }
    }
    return ids;
  }

  /**
   * How many of `clueIds` the translation file covers. Matching is by
   * `uniqueID` and as strings, exactly as the send path matches
   * (clues.js:sendCurrentClue), so the count cannot promise coverage the send
   * would not deliver.
   */
  countTranslated(relativePath, clueIds) {
    return this.countTranslatedIn(this.loadTranslationFile(relativePath), clueIds);
  }

  /** countTranslated() over already-parsed translation data. */
  countTranslatedIn(data, clueIds) {
    if (!Array.isArray(data)) return 0;

    let hits = 0;
    for (const container of data) {
      for (const clue of (container && container.clues) || []) {
        if (!clue || clue.uniqueID === undefined || clue.uniqueID === null) continue;
        if (clueIds.has(String(clue.uniqueID))) hits += 1;
      }
    }
    return Math.min(hits, clueIds.size);
  }

  /**
   * Which language the selector should show as active.
   *
   * Falls back to reading the code out of a legacy `translationFile` path, so a
   * room the old file picker left in Dutch shows "Nederlands" rather than
   * "Original" while playing Dutch clues - a selector that disagrees with the
   * board is worse than no selector.
   */
  activeLanguageCode() {
    const code = this.languageCode;
    if (code) return code;

    const legacyPath = this.translationFile;
    if (!legacyPath) return null;

    const clueFile = this.loadConfig().lastOpenedFile;
    return languages.parseTranslationFileName(path.basename(legacyPath), clueFile);
  }

  /** The discovered file for a code, or null when the room has no such translation. */
  languageFile(code) {
    const normalised = languages.normaliseCode(code);
    if (!normalised) return null;
    const match = this.listLanguages().find((entry) => entry.code === normalised);
    return match ? match.file : null;
  }

  /**
   * Play this room in `code`, or in its original clues when given null.
   *
   * Refuses a code the room has no file for rather than storing it: a config
   * naming a language that cannot be loaded is how the old path-based setting
   * failed, and the whole point of the code is that it can be checked.
   *
   * @returns {{success: boolean, code: string|null, error?: string}}
   */
  setLanguage(code) {
    if (code === null || code === undefined || code === "") {
      const config = this.loadConfig();
      config.language = null;
      // Cleared together, or an old path-based setting would come back the
      // next time activeTranslation() fell through to it.
      config.translationFile = null;
      this.saveConfig(config);
      return { success: true, code: null };
    }

    const normalised = languages.normaliseCode(code);
    if (!normalised) return { success: false, code: null, error: `Invalid language code: ${code}` };

    if (!this.languageFile(normalised)) {
      return {
        success: false,
        code: null,
        error: `This room has no ${normalised} translation of its clue file`,
      };
    }

    const config = this.loadConfig();
    config.language = normalised;
    config.translationFile = null;
    this.saveConfig(config);
    return { success: true, code: normalised };
  }

  /**
   * Save `content` (the text of a translation file the GM picked) as this
   * room's `code` translation.
   *
   * The SERVER names the file - `<clue stem>.<code>.json` - never the client.
   * That is what makes the new file show up in the dropdown at all: a file
   * kept under the name it arrived with ("Jackpot_ZH_final.json") matches
   * neither accepted shape and would be invisible (server/languages.js).
   *
   * Refuses a file that translates none of this room's text clues. Matching is
   * by uniqueID, so such a file is a translation of some other clue set, and
   * offering it would send the original language for every hint while the
   * dropdown claimed otherwise.
   *
   * @param {string} code a language code
   * @param {string} content the file's text
   * @param {{overwrite?: boolean}} options replace an existing translation
   * @returns {{success: boolean, code?: string, file?: string, error?: string, exists?: boolean}}
   */
  addLanguage(code, content, { overwrite = false } = {}) {
    const clueFile = this.loadConfig().lastOpenedFile;
    if (!clueFile) return { success: false, error: "This room has no clue file to translate" };

    const normalised = languages.normaliseCode(code);
    if (!normalised) return { success: false, error: `Invalid language code: ${code}` };

    if (typeof content !== "string" || !content.trim()) {
      return { success: false, error: "The file is empty" };
    }

    let data;
    try {
      data = JSON.parse(content);
    } catch (err) {
      return { success: false, error: "The file is not valid JSON" };
    }
    if (!Array.isArray(data)) {
      return { success: false, error: "The file is not a clue file (expected a list of sections)" };
    }

    const clueIds = this.translatableClueIdSet();
    const matched = this.countTranslatedIn(data, clueIds);
    if (clueIds.size > 0 && matched === 0) {
      return {
        success: false,
        error: `None of its clues match ${clueFile} - is it a translation of a different room?`,
      };
    }

    const existing = this.languageFile(normalised);
    if (existing && !overwrite) {
      return {
        success: false,
        exists: true,
        error: `This room already has a ${languages.describe(normalised).name} translation (${existing})`,
      };
    }

    const fileName = languages.fileNameFor(clueFile, normalised);
    const finalPath = path.join(this.folderPath, fileName);
    // Temp file + rename, so a failed write can never leave a half-written
    // translation that the dropdown would offer.
    const tempPath = `${finalPath}.${Date.now()}.part`;
    this.ensureFolder();
    try {
      fs.writeFileSync(tempPath, content, "utf-8");
      fs.renameSync(tempPath, finalPath);
    } catch (err) {
      fs.rmSync(tempPath, { force: true });
      throw err;
    }

    // Replacing a legacy-named file ("Jackpot Dutch.json") leaves it next to
    // the new canonical one. That is safe - listLanguages() prefers the
    // canonical spelling - so the old file is kept rather than deleted.
    console.log(`[room:${this.id}] Added ${normalised} translation as ${fileName}`);
    return {
      success: true,
      code: normalised,
      file: fileName,
      translated: matched,
      total: clueIds.size,
    };
  }

  // The parsed translation for the configured language, or null when the room
  // is running its original clues (or the file has gone missing - a stale
  // config entry must not stop the room loading).
  activeTranslation() {
    const code = this.languageCode;
    if (code) {
      const file = this.languageFile(code);
      if (!file) {
        console.warn(`[room:${this.id}] Configured language ${code} has no translation file.`);
        return null;
      }
      return this.loadTranslationFile(file);
    }

    // Legacy: a room last set through the old native file picker.
    const relativePath = this.translationFile;
    if (!relativePath) return null;

    const absolute = this.getAbsolutePath(relativePath);
    if (!fs.existsSync(absolute)) {
      console.warn(`[room:${this.id}] Configured translation is missing:`, relativePath);
      return null;
    }
    return this.loadTranslationFile(relativePath);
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

  // ---- Lights --------------------------------------------------------------

  // No config override, unlike haLinksFile - one fixed name is enough here.
  get lightsPath() {
    return path.join(this.folderPath, "lights.json");
  }

  loadLights() {
    try {
      if (fs.existsSync(this.lightsPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.lightsPath, "utf8"));
        // A hand-edited file that is not a list must not crash every caller
        // that maps over it; it reads as "no lights", which the panel shows.
        return Array.isArray(parsed) ? parsed : [];
      }
    } catch (error) {
      console.error(`[room:${this.id}] Error loading lights:`, error);
    }
    return [];
  }

  saveLights(lights) {
    this.ensureFolder();
    fs.writeFileSync(this.lightsPath, JSON.stringify(lights, null, 2), "utf8");
  }

  // ---- Plugs ---------------------------------------------------------------

  // HA smart plugs (ipc/plugHandlers.js), kept out of lights.json so no light
  // command ever reaches one.
  get plugsPath() {
    return path.join(this.folderPath, "plugs.json");
  }

  loadPlugs() {
    try {
      if (fs.existsSync(this.plugsPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.plugsPath, "utf8"));
        return Array.isArray(parsed) ? parsed : [];
      }
    } catch (error) {
      console.error(`[room:${this.id}] Error loading plugs:`, error);
    }
    return [];
  }

  savePlugs(plugs) {
    this.ensureFolder();
    fs.writeFileSync(this.plugsPath, JSON.stringify(plugs, null, 2), "utf8");
  }

  // ---- documents ---------------------------------------------------------

  get documentsFolder() {
    return path.join(this.folderPath, "documents");
  }

  // Absolute path of one category folder, or null if the category is not one of
  // ours. Callers pass a client-supplied string straight in, so this is the
  // single place a category name becomes a path - never string concatenation at
  // the call site.
  documentCategoryFolder(category) {
    if (!DOCUMENT_CATEGORIES.includes(category)) return null;
    return path.join(this.documentsFolder, category);
  }

  ensureDocumentFolder(category) {
    const folder = this.documentCategoryFolder(category);
    if (!folder) return null;
    if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true });
    return folder;
  }

  // Files in one category, sorted by filename so a numeric prefix orders them.
  // Returns filesystem facts only: the /media/ URL is built by localServer.js,
  // which is what owns that URL shape.
  //
  // `extensions` is passed in rather than defined here because the allowlist is
  // a SECURITY control that lives with the server that serves these files.
  listDocuments(category, extensions) {
    const folder = this.documentCategoryFolder(category);
    if (!folder || !fs.existsSync(folder)) return [];

    try {
      return fs
        .readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
        .filter((entry) => extensions.has(path.extname(entry.name).toLowerCase()))
        .map((entry) => {
          const ext = path.extname(entry.name).toLowerCase();
          return {
            name: entry.name,
            title: documentTitle(entry.name),
            category,
            ext,
            kind: ext === ".pdf" ? "pdf" : "image",
            size: fs.statSync(path.join(folder, entry.name)).size,
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    } catch (error) {
      console.error(`[room:${this.id}] Error listing ${category} documents:`, error.message);
      return [];
    }
  }

  // ---- serialisation for the admin UI -----------------------------------

  // The room's own poster, if one has been put in its folder. By convention
  // rather than configuration: a file called `poster` with a web image
  // extension, which is a thing an operator can achieve with the Rooms page's
  // existing "Upload media" button and no new screen to learn.
  //
  // Returns a /media/ URL (the same route every other room file is served by,
  // containment checks included) or null when there is no poster - callers
  // render the venue's own logo in that case, so a room without one is a
  // normal state, not a broken one.
  //
  // A stat per extension per call, and toJSON() runs on every list-rooms - a
  // handful of warm-cache stats a second, which is far cheaper than a cache
  // that has to be told when someone drops a new file in the folder.
  posterUrl() {
    for (const ext of ["jpg", "jpeg", "png", "webp"]) {
      const name = `poster.${ext}`;
      if (fs.existsSync(path.join(this.folderPath, name))) return mediaUrl(this, name);
    }
    return null;
  }

  toJSON() {
    const config = this.loadConfig();
    return {
      id: this.id,
      name: this.name,
      posterUrl: this.posterUrl(),
      // The room's story as players are told it, entered on the Rooms page.
      description: typeof config.description === "string" ? config.description : "",
      clueFile: config.lastOpenedFile || null,
      // The console's look for this room - null for the everyday Gold Rush
      // theme, or one of ROOM_THEMES for a seasonal run.
      theme: ROOM_THEMES.includes(config.theme) ? config.theme : null,
      // The console's theme colour, "#rrggbb" or null for the theme's own.
      accent: accentColour(config.accent),
      // The figure walking along the console's dock, one of ROOM_FIGURES or
      // null for the theme's own.
      figure: roomFigure(config.figure),
      haLinksFile: config.haLinksFile || "ha-links.json",
      // Whether the room has HA lights at all: the Rooms page shows its
      // Reset lights button only then.
      hasLights: this.loadLights().length > 0,
      controlClients: this.controlClients.size,
      displayClients: this.displayClients.size,
      previewClients: this.previewClients.size,
      timer: this.timerPayload(),
      durationSeconds: ROOM_DURATION_SECONDS,
      // A game has started and its clock is waiting for the intro to finish.
      // The clock is genuinely not running, but the room is NOT idle - it has
      // a team in it watching their intro, and an overview that calls that
      // "idle" is telling an operator the wrong thing.
      introPlaying: this.startTimerAfterVideo === true,
      // The intro is on the guest screen, which is not quite the same thing:
      // an operator can play the video outside a game to check it.
      videoPlaying: this.videoPlaying === true,
      // Team flags the GM set in the console. They live on the active session,
      // not on the room, so an idle room reads all clear. This is the only
      // way the overview learns them: it sees nothing but toJSON().
      ...teamFlagsFor(this.id),
    };
  }
}

module.exports = {
  Room,
  ROOM_THEMES,
  ROOM_FIGURES,
  ACCENT_COLOUR,
  CLUE_FILE_SWITCHES,
  parseClueFile,
  DOCUMENT_CATEGORIES,
  documentTitle,
  isValidRoomId,
  slugifyRoomId,
  ROOM_DURATION_SECONDS,
  WINDOWS_RESERVED_NAME,
};
