const fs = require("fs");
const path = require("path");
const {
  Room,
  isValidRoomId,
  slugifyRoomId,
  WINDOWS_RESERVED_NAME,
} = require("./room.js");

// PLAN.md Phase 2: owns the set of rooms and the data/rooms/<id>/ layout.
//
// Initialisation is LAZY on purpose. Several modules (fileManager.js,
// ipc/*.js) require this file at load time, but the data folder can only be
// resolved once Electron's `app` is available - so nothing here touches the
// filesystem until the first call that actually needs a room.

const DEFAULT_ROOM_ID = "default";

// Files that belong to the old flat data/ layout and are copied into
// rooms/default/ on first launch. Everything else at the data root (media,
// clue files, translations) is copied too - see migrateLegacyData.
const LEGACY_SKIP_ENTRIES = new Set(["rooms"]);

// Remembers which room THIS machine's Electron windows drive. It lives at the
// data root rather than in a room folder because it is a property of the
// installation, not of any room - a room folder must stay copyable between
// machines without dragging another PC's choice along with it.
const ACTIVE_ROOM_FILE = "active-room.json";

let rootDataFolder = null;
let getRootDataFolder = null;
let preferredRoomId = null;
const rooms = new Map();
// Notified when the active room changes, so this machine's Electron windows
// can re-point themselves. Kept as a subscription rather than a direct call
// so the registry stays unaware of windows.
const activeRoomListeners = new Set();
let activeRoomId = DEFAULT_ROOM_ID;
let initialised = false;

// Called once from main.js before anything else touches the registry.
// `preferredRoom` is the ACTIVE_ROOM setting from .env - an explicit
// deployment choice that wins over the remembered one on every start.
function configure({ getDataFolderPath, preferredRoom }) {
  getRootDataFolder = getDataFolderPath;
  preferredRoomId = preferredRoom || null;
}

function dataRoot() {
  if (!rootDataFolder) {
    if (!getRootDataFolder) {
      throw new Error("roomRegistry.configure() must be called before use");
    }
    rootDataFolder = getRootDataFolder();
  }
  return rootDataFolder;
}

function activeRoomFilePath() {
  return path.join(dataRoot(), ACTIVE_ROOM_FILE);
}

function readPersistedActiveRoom() {
  try {
    const file = activeRoomFilePath();
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")).activeRoomId || null;
  } catch (error) {
    console.error("[rooms] Could not read the remembered active room:", error.message);
    return null;
  }
}

function persistActiveRoom(id) {
  try {
    fs.writeFileSync(activeRoomFilePath(), JSON.stringify({ activeRoomId: id }, null, 2), "utf8");
  } catch (error) {
    console.error("[rooms] Could not remember the active room:", error.message);
  }
}

function roomsFolderPath() {
  return path.join(dataRoot(), "rooms");
}

function roomFolderPath(id) {
  return path.join(roomsFolderPath(), id);
}

// Recursively copy a file or directory. Never overwrites an existing
// destination file, so re-running migration can't clobber room data.
function copyRecursive(src, dest) {
  const stats = fs.statSync(src);

  if (stats.isDirectory()) {
    if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
    return;
  }

  if (!fs.existsSync(dest)) {
    fs.copyFileSync(src, dest);
  }
}

// First launch after Phase 2: the old single-room data/ folder becomes
// rooms/default/. Per the Phase 2 decision this COPIES rather than moves, so
// the original flat layout is left untouched as a fallback. Because rooms are
// fully isolated, everything at the data root (config, clue files, media,
// translations, thumbnails) is copied - the room must be self-contained.
function migrateLegacyData(defaultRoom) {
  const entries = fs
    .readdirSync(rootDataFolder)
    .filter((entry) => !LEGACY_SKIP_ENTRIES.has(entry));

  if (entries.length === 0) return false;

  console.log(
    `[rooms] Migrating ${entries.length} entr${entries.length === 1 ? "y" : "ies"} ` +
      `from the legacy data folder into rooms/${defaultRoom.id}/ (copying, originals left in place)`
  );

  for (const entry of entries) {
    try {
      copyRecursive(path.join(rootDataFolder, entry), path.join(defaultRoom.folderPath, entry));
    } catch (error) {
      console.error(`[rooms] Failed to migrate "${entry}":`, error.message);
    }
  }

  return true;
}

function loadRoomFromDisk(id) {
  const folderPath = roomFolderPath(id);
  const room = new Room({ id, folderPath });
  // A room's display name is stored in its own config so it travels with the
  // folder when a room is copied between machines.
  room.name = room.loadConfig().roomName || id;
  // Bind a clue file up front so every client that connects - the Electron
  // windows, a LAN browser, a remote operator over the tailnet - reads and
  // writes the same file. Without this, only rooms whose clue file had been
  // opened through the native File menu could be edited at all.
  try {
    room.ensureCluesFile();
  } catch (err) {
    // Discovery must not fail because one room folder is unwritable; the save
    // path will surface the real error to whoever tries to save.
    console.error(`[rooms] Could not bind a clue file for "${id}":`, err.message);
  }
  rooms.set(id, room);
  return room;
}

function init() {
  if (initialised) return;
  initialised = true;

  const roomsFolder = roomsFolderPath();
  const firstRun = !fs.existsSync(roomsFolder);

  if (firstRun) {
    fs.mkdirSync(roomsFolder, { recursive: true });
  }

  for (const entry of fs.readdirSync(roomsFolder)) {
    const full = path.join(roomsFolder, entry);
    if (fs.statSync(full).isDirectory() && isValidRoomId(entry)) {
      loadRoomFromDisk(entry);
    }
  }

  // Guarantee at least one room exists so the app always has something to
  // load, exactly like the implicit single room it had before Phase 2.
  if (rooms.size === 0) {
    const defaultRoom = new Room({ id: DEFAULT_ROOM_ID, folderPath: roomFolderPath(DEFAULT_ROOM_ID) });
    defaultRoom.ensureFolder();
    rooms.set(DEFAULT_ROOM_ID, defaultRoom);
    migrateLegacyData(defaultRoom);
  }

  // Which room this machine's Electron windows drive, in order of authority:
  //   1. ACTIVE_ROOM in .env      - explicit deployment config, wins every start
  //   2. the remembered choice    - whatever "Make active" last selected here
  //   3. "default"                - the room legacy data migrates into
  //   4. whatever room exists     - so the app always has something to load
  if (preferredRoomId && !rooms.has(preferredRoomId)) {
    console.warn(
      `[rooms] ACTIVE_ROOM is set to "${preferredRoomId}", which does not exist - ignoring it.`
    );
  }

  activeRoomId =
    [preferredRoomId, readPersistedActiveRoom(), DEFAULT_ROOM_ID].find(
      (id) => id && rooms.has(id)
    ) || rooms.keys().next().value;

  console.log(
    `[rooms] ${rooms.size} room(s) available: ${[...rooms.keys()].join(", ")}` +
      ` (active: ${activeRoomId})`
  );
}

function listRooms() {
  init();
  return [...rooms.values()];
}

// Returns the room for `id`, or null. Never creates one implicitly - an
// unknown room id from a client is an error, not a reason to make a folder.
function getRoom(id) {
  init();
  if (!isValidRoomId(id)) return null;
  return rooms.get(id) || null;
}

// The room the Electron windows and the legacy IPC path operate on. Phase 3
// retires this, once Electron's own windows become ordinary WS clients.
function getActiveRoom() {
  init();
  return rooms.get(activeRoomId);
}

function setActiveRoom(id) {
  init();
  if (!rooms.has(id)) return null;

  const previousId = activeRoomId;
  activeRoomId = id;
  // Remembered so the choice survives a restart. ACTIVE_ROOM in .env still
  // wins on the next start if it is set.
  persistActiveRoom(id);

  if (previousId !== id) {
    for (const listener of activeRoomListeners) {
      try {
        listener(rooms.get(id), rooms.get(previousId) || null);
      } catch (error) {
        console.error("[rooms] Active-room listener failed:", error);
      }
    }
  }

  if (preferredRoomId && preferredRoomId !== id) {
    console.warn(
      `[rooms] Active room set to "${id}", but ACTIVE_ROOM=${preferredRoomId} in .env ` +
        `will take over on the next restart.`
    );
  }

  return rooms.get(id);
}

function createRoom(name) {
  init();

  const id = slugifyRoomId(name);
  if (!isValidRoomId(id)) {
    // Distinguish the reserved-name case, or "Con" reports the same unhelpful
    // message as "!!!" and nobody knows why a sensible name was refused.
    if (WINDOWS_RESERVED_NAME.test(id)) {
      throw new Error(`"${name}" is a reserved name on Windows - pick another`);
    }
    throw new Error(`"${name}" does not produce a usable room id`);
  }
  if (rooms.has(id)) {
    throw new Error(`A room with the id "${id}" already exists`);
  }

  const room = new Room({ id, name, folderPath: roomFolderPath(id) });
  room.ensureFolder();
  room.saveConfig({ roomName: name });
  room.ensureCluesFile();
  rooms.set(id, room);

  console.log(`[rooms] Created room "${name}" (${id}) at ${room.folderPath}`);
  return room;
}

// Resolves the room a client is asking for, falling back to the active room
// so Phase 1 clients (which send no room field) keep working unchanged.
function resolveRoom(id) {
  if (id === undefined || id === null || id === "") return getActiveRoom();
  return getRoom(id);
}

// Subscribe to active-room changes. Returns an unsubscribe function.
function onActiveRoomChange(listener) {
  activeRoomListeners.add(listener);
  return () => activeRoomListeners.delete(listener);
}

module.exports = {
  onActiveRoomChange,
  configure,
  init,
  listRooms,
  getRoom,
  getActiveRoom,
  setActiveRoom,
  createRoom,
  resolveRoom,
  roomsFolderPath,
  DEFAULT_ROOM_ID,
};
