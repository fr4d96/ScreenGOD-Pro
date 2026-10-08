// storage/sessionStore.js
//
// Stage 1 (LEADERBOARD_PLAN.md) — the storage foundation.
//
// THIS IS THE ONLY MODULE THAT TOUCHES SESSION DATA FILES.
//
// The JSON journal is authoritative; `ScreenGOD_Data.xlsx` is a generated
// artefact rebuilt from these files by storage/excelExporter.js. That is the
// decision recorded in LEADERBOARD_PLAN.md's "Decisions taken" table, and it
// supersedes the original plan's §2.4 ("Excel is the persistent store").
//
// Two properties matter more than anything else here, because these files are
// a permanent record of games that have already been played and cannot be
// re-derived from anywhere:
//
//   1. ATOMICITY — every write goes to a temp file in the same directory and
//      is then `rename`d over the target. A same-filesystem rename is atomic,
//      so a crash (or a pulled power cable) mid-write can never leave a
//      truncated `sessions.json`. The reader either sees the whole old file or
//      the whole new one.
//
//   2. SERIALIZATION — every write goes through one in-process promise chain
//      (the "one write queue" of the original plan's §23). Read-modify-write of
//      a JSON array is not safe against concurrency, and a game can easily fire
//      a hint write and a session update in the same tick.
//
// Files live at the TOP LEVEL of the data folder, deliberately NOT under
// `data/rooms/<id>/`: analytics is cross-room by design and must not become
// sharded when PLAN.md Phase 2 lands. Each record already carries `roomId` /
// `roomName` for that future (original plan §25).

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");

// Bump when a record shape changes incompatibly. Every journal file carries
// this so a future migration can tell what it is reading. Per the plan, a
// journal copy is taken before any schema migration.
const SCHEMA_VERSION = 1;

// Journal descriptors. `key` is the property inside the file that holds the
// record array; keeping it named rather than a bare top-level array is what
// leaves room for `schemaVersion` and future metadata.
// `inventory` is deliberately NOT in here any more — it split into one file
// per room (`inventory-<roomId>.json`, built and validated by
// `inventoryFileName` down in the Inventory section) and no longer has a
// single fixed path this table can describe. `inventoryEvents` stays put:
// see the Inventory section for why its history does not split by room.
// `issues` (the troubleshooting tracker) is the same shape of decision as
// `inventoryEvents` — see the Troubleshooting issues section below.
const JOURNALS = {
  sessions: { fileName: "sessions.json", key: "sessions" },
  hintEvents: { fileName: "hint-events.json", key: "hintEvents" },
  staff: { fileName: "staff.json", key: "staff" },
  inventoryEvents: { fileName: "inventory-events.json", key: "inventoryEvents" },
  issues: { fileName: "issues.json", key: "issues" },
  todos: { fileName: "todos.json", key: "todos" },
};

const BACKUPS_FOLDER_NAME = "backups";

// ---------------------------------------------------------------------------
// Data folder resolution
// ---------------------------------------------------------------------------
//
// `path.js:getDataFolderPath()` is the app's single source of truth for where
// `data/` lives, and it is what this module uses in the real app. It is
// resolved LAZILY, for two reasons:
//
//   - it calls into `electron`'s `app`, which only exists in the main process
//     and only after the module system has an Electron runtime at all. Lazy
//     resolution is what lets `node --test` exercise this file directly.
//   - `configure()` can override it for tests without ever loading Electron.
//
// Note deliberately NOT `app.getPath("userData")` — that is the camera
// subsystem's separate root (camera/cameraConfigStore.js) and is the wrong
// place for game data, which must sit next to the portable .exe.

let overrideDataFolderPath = null;
let resolvedDataFolderPath = null;

/**
 * Point the store at a specific data folder. Primarily for tests; passing
 * `null` restores the normal `path.js` resolution.
 * @param {{ dataFolderPath?: string|null }} [options]
 */
function configure(options = {}) {
  overrideDataFolderPath = options.dataFolderPath || null;
  resolvedDataFolderPath = null;
}

function getDataFolder() {
  if (overrideDataFolderPath) return overrideDataFolderPath;
  if (resolvedDataFolderPath) return resolvedDataFolderPath;
  // Required lazily so this module is loadable outside Electron.
  const { getDataFolderPath } = require("../path.js");
  resolvedDataFolderPath = getDataFolderPath();
  return resolvedDataFolderPath;
}

/**
 * Absolute paths of everything this module owns.
 * @returns {{dataFolderPath: string, backupsFolderPath: string,
 *            sessionsPath: string, hintEventsPath: string, staffPath: string}}
 */
function getPaths() {
  const dataFolderPath = getDataFolder();
  return {
    dataFolderPath,
    backupsFolderPath: path.join(dataFolderPath, BACKUPS_FOLDER_NAME),
    sessionsPath: path.join(dataFolderPath, JOURNALS.sessions.fileName),
    hintEventsPath: path.join(dataFolderPath, JOURNALS.hintEvents.fileName),
    staffPath: path.join(dataFolderPath, JOURNALS.staff.fileName),
  };
}

function journalPath(name) {
  return path.join(getDataFolder(), JOURNALS[name].fileName);
}

// ---------------------------------------------------------------------------
// The write queue
// ---------------------------------------------------------------------------
//
// One promise chain for the whole process. Every mutation links onto the tail,
// so two concurrent appends can never both read the same "before" array and
// clobber each other. A rejected task must not poison the chain for the tasks
// behind it, hence the `.catch(() => {})` on the tail we keep.

let writeQueueTail = Promise.resolve();

/**
 * Run `task` with exclusive access to the journals. Stage 2+ can use this to
 * make a multi-file update (e.g. finalize a session AND append its last hint)
 * indivisible with respect to other writers in this process.
 * @template T
 * @param {() => Promise<T>|T} task
 * @returns {Promise<T>}
 */
function runExclusive(task) {
  const result = writeQueueTail.then(() => task());
  // Keep the chain alive regardless of this task's outcome.
  writeQueueTail = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

// ---------------------------------------------------------------------------
// Atomic read / write primitives
// ---------------------------------------------------------------------------

function emptyJournal(name) {
  return {
    schemaVersion: SCHEMA_VERSION,
    [JOURNALS[name].key]: [],
  };
}

/**
 * Write JSON to `targetPath` atomically: temp file in the SAME directory (so
 * the rename cannot cross a filesystem boundary and silently become a copy),
 * flushed to disk, then renamed over the target.
 */
async function writeJsonAtomic(targetPath, value) {
  const dir = path.dirname(targetPath);
  const tempPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.tmp`
  );
  const payload = `${JSON.stringify(value, null, 2)}\n`;

  let handle;
  try {
    handle = await fsp.open(tempPath, "w");
    await handle.writeFile(payload, "utf8");
    // fsync before the rename: the rename being atomic only helps if the bytes
    // it points at have actually reached the disk.
    await handle.sync();
    await handle.close();
    handle = null;
    await fsp.rename(tempPath, targetPath);
  } catch (err) {
    if (handle) {
      try {
        await handle.close();
      } catch {
        /* already closed / never opened cleanly */
      }
    }
    // Never leave a stray temp file behind on failure. The original target is
    // untouched — that is the whole point of writing somewhere else first.
    try {
      await fsp.unlink(tempPath);
    } catch {
      /* temp file may not exist */
    }
    throw err;
  }
}

/**
 * Read a `{ schemaVersion, [key]: [...] }` file at an arbitrary path,
 * tolerating absence. A corrupt file is NOT silently replaced with an empty
 * one — that would destroy a permanent record. It throws, loudly, and the
 * (untouched) file can be recovered by hand.
 *
 * Pulled out of `readJournalFile` so the per-room inventory files (which
 * don't have a fixed path `JOURNALS` can name) get the exact same
 * corrupt-file and missing-file handling as the named journals, instead of a
 * second, drifting copy of this logic.
 */
async function readKeyedJsonFile(targetPath, key) {
  let raw;
  try {
    raw = await fsp.readFile(targetPath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { schemaVersion: SCHEMA_VERSION, [key]: [] };
    throw err;
  }

  if (raw.trim() === "") return { schemaVersion: SCHEMA_VERSION, [key]: [] };

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const wrapped = new Error(
      `Corrupt journal file ${targetPath}: ${err.message}. The file has NOT been ` +
        `modified — recover or remove it manually before continuing.`
    );
    wrapped.code = "JOURNAL_CORRUPT";
    wrapped.filePath = targetPath;
    throw wrapped;
  }

  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed[key])) {
    const wrapped = new Error(
      `Journal file ${targetPath} is missing its "${key}" array. The file has NOT ` +
        `been modified — recover or remove it manually before continuing.`
    );
    wrapped.code = "JOURNAL_CORRUPT";
    wrapped.filePath = targetPath;
    throw wrapped;
  }

  return {
    schemaVersion:
      typeof parsed.schemaVersion === "number"
        ? parsed.schemaVersion
        : SCHEMA_VERSION,
    [key]: parsed[key],
  };
}

async function readJournalFile(name) {
  return readKeyedJsonFile(journalPath(name), JOURNALS[name].key);
}

/**
 * Read-modify-write a `{ schemaVersion, [key]: [...] }` file at an arbitrary
 * path inside the write queue. The named-journal `mutateJournal` below is
 * just this with a fixed path/key looked up from `JOURNALS`; the per-room
 * inventory functions call this directly because their path depends on a
 * `roomId` the static table has no entry for.
 * @param {(records: object[]) => object[]|void} mutate receives the record
 *   array; may mutate it in place or return a replacement.
 */
function mutateKeyedJsonFile(targetPath, key, mutate) {
  return runExclusive(async () => {
    const journal = await readKeyedJsonFile(targetPath, key);
    const next = mutate(journal[key]);
    if (Array.isArray(next)) journal[key] = next;
    journal.schemaVersion = SCHEMA_VERSION;
    await writeJsonAtomic(targetPath, journal);
    return journal[key];
  });
}

/**
 * Read-modify-write one named journal inside the write queue.
 * @param {"sessions"|"hintEvents"|"staff"|"inventoryEvents"|"issues"|"todos"} name
 * @param {(records: object[]) => object[]|void} mutate receives the record
 *   array; may mutate it in place or return a replacement.
 */
function mutateJournal(name, mutate) {
  return mutateKeyedJsonFile(journalPath(name), JOURNALS[name].key, mutate);
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

/**
 * Create the data folder, `data/backups/`, and any missing journal file.
 * Safe to call repeatedly; existing files are never rewritten.
 *
 * Deliberately does NOT pre-create any per-room `inventory-<roomId>.json` —
 * unlike `sessions.json`/`staff.json`/etc. there is no fixed list of rooms to
 * create empty files for here, and an empty inventory file for a room nobody
 * has touched yet is just noise `listInventoryRoomIds` would have to skip
 * over. A room's inventory file is created the first time something is
 * appended to it (see `appendInventoryItem`) or by the migration below.
 * @returns {Promise<{dataFolderPath: string, backupsFolderPath: string,
 *                    created: string[]}>}
 */
function init() {
  return runExclusive(async () => {
    const paths = getPaths();
    const created = [];

    await fsp.mkdir(paths.dataFolderPath, { recursive: true });
    if (!fs.existsSync(paths.backupsFolderPath)) {
      await fsp.mkdir(paths.backupsFolderPath, { recursive: true });
      created.push(paths.backupsFolderPath);
    }

    for (const name of Object.keys(JOURNALS)) {
      const target = journalPath(name);
      if (!fs.existsSync(target)) {
        await writeJsonAtomic(target, emptyJournal(name));
        created.push(target);
      }
    }

    // One-time: fold a pre-split single `inventory.json`, if one is still
    // lying around, into the per-room files below. Not run through
    // `mutateKeyedJsonFile`/`appendInventoryItem` — this callback is already
    // executing INSIDE this very `runExclusive` call, and the write queue has
    // no re-entrancy (see `runExclusive`'s comment above): calling back into
    // it from here would be a task waiting for itself to finish first. Being
    // inside init()'s own `runExclusive` already gives this exclusive access,
    // so it writes the split files directly.
    await migrateLegacyInventory(paths.dataFolderPath);

    return {
      dataFolderPath: paths.dataFolderPath,
      backupsFolderPath: paths.backupsFolderPath,
      created,
    };
  });
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------
//
// Record shape (LEADERBOARD_PLAN.md "Storage model"; camelCase in JSON, mapped
// to the plan's human-readable column labels ONLY in excelExporter.js):
//
//   { sessionId, roomId, roomName, gameId, teamName, teamSize, staffId,
//     staffName, gameDate, sessionCreatedAt, timerStartedAt, gameEndedAt,
//     result, completionSeconds, overtimeSeconds, officialDurationSeconds,
//     pauseSeconds, displayAdjustmentSeconds, hintCount, aborted, abortReason,
//     leaderboardEligible, notes, noHints, onFire, struggling }
//
//   noHints / onFire / struggling are booleans the GM sets during the game.
//   noHints is independent; onFire and struggling are never both true. Records
//   written before they existed simply lack the keys, which reads as false.

/** @returns {Promise<object[]>} every session record, in insertion order. */
async function readSessions() {
  const journal = await readJournalFile("sessions");
  return journal.sessions;
}

/** @returns {Promise<object|null>} */
async function getSession(sessionId) {
  const sessions = await readSessions();
  return sessions.find((s) => s.sessionId === sessionId) || null;
}

/**
 * Append a new session record.
 * @param {object} session must carry a unique `sessionId`.
 * @returns {Promise<object>} the stored record.
 */
function appendSession(session) {
  if (!session || !session.sessionId) {
    return Promise.reject(new Error("appendSession requires a sessionId"));
  }
  return mutateJournal("sessions", (records) => {
    if (records.some((r) => r.sessionId === session.sessionId)) {
      throw new Error(`Session ${session.sessionId} already exists`);
    }
    records.push(session);
  }).then(() => session);
}

/**
 * Shallow-merge `patch` into an existing session.
 * @returns {Promise<object>} the updated record.
 */
function updateSession(sessionId, patch) {
  let updated = null;
  return mutateJournal("sessions", (records) => {
    const index = records.findIndex((r) => r.sessionId === sessionId);
    if (index === -1) throw new Error(`Unknown session ${sessionId}`);
    updated = { ...records[index], ...patch };
    records[index] = updated;
  }).then(() => updated);
}

/**
 * Permanently remove one session and every hint event that belongs to it.
 *
 * WHY THE HINT EVENTS GO TOO. `hint-events.json` has no existence independent
 * of the session that earned them - every record in it carries a `sessionId`
 * and is read joined against `sessions.json` (see analyticsService.js and the
 * report built in ipc/sessionHandlers.js `get-analytics-report`). A hint event
 * left behind after its session is deleted is not a harmless orphan: nothing
 * ever prunes it, its `sessionId` will never resolve again, and its
 * `hintType` keeps landing in every future clue-count and per-staff hint
 * total the analytics report computes, forever, for a game a GM told this
 * store to forget. Deleting the session alone would not delete the game - it
 * would just delete the row that made the rest of the game's footprint
 * explicable.
 *
 * WHY TWO SEQUENTIAL WRITES, NOT ONE NESTED CALL. `mutateJournal` already
 * runs its body inside `runExclusive`, and `runExclusive` is one in-process
 * promise chain with no re-entrancy: a task that is itself waiting on that
 * chain to reach it can never call back into the chain and get scheduled -
 * it would be asking to run after itself finishes. So this function does NOT
 * open one `runExclusive` and mutate both journals inside it; it calls
 * `mutateJournal("sessions", ...)` to completion, then calls
 * `mutateJournal("hintEvents", ...)` to completion. Each is independently
 * atomic (readJournalFile -> mutate -> writeJsonAtomic's temp-then-rename),
 * which is all the guarantee a permanent record needs - the two files were
 * never required to change in the same instant, only in a safe order.
 *
 * WHY THE SESSION GOES FIRST. That order fixes what a crash between the two
 * writes leaves behind: if the process dies after the session write but
 * before the hint-event write, the surviving state is hint events pointing
 * at a `sessionId` that no longer exists in `sessions.json`. That is exactly
 * the same "orphaned hint event" shape described above, and it is harmless
 * to leave for the next run to clean up - analytics joins session -> hints,
 * never the reverse, so an unreachable hint event just sits there inert
 * until this function (or a future sweep) is called again with the same id.
 * The reverse order is not safe: deleting the hints first and dying before
 * the session write would leave a session record whose hint history has
 * silently vanished, which looks like a game that used zero hints - a wrong
 * number in the permanent record, not an inert leftover file.
 *
 * @param {string} sessionId
 * @returns {Promise<{removed: boolean, removedHintEvents: number, session?: object}>}
 *   `removed: false` (with `removedHintEvents: 0`) when no such session
 *   exists - this is a normal outcome, not an error, and the function never
 *   throws for it. Real I/O failures (a filesystem error, or `JOURNAL_CORRUPT`
 *   from a hand-damaged journal) still propagate, same as every other journal
 *   write in this module - it is up to the caller to decide what a GM sees.
 */
async function deleteSession(sessionId) {
  let removedSession = null;
  await mutateJournal("sessions", (records) => {
    const index = records.findIndex((r) => r.sessionId === sessionId);
    if (index === -1) return; // nothing to remove; leave the array untouched
    removedSession = records[index];
    records.splice(index, 1);
  });

  if (!removedSession) {
    return { removed: false, removedHintEvents: 0 };
  }

  let removedHintEvents = 0;
  await mutateJournal("hintEvents", (records) => {
    const kept = records.filter((e) => e.sessionId !== sessionId);
    removedHintEvents = records.length - kept.length;
    return kept;
  });

  return { removed: true, removedHintEvents, session: removedSession };
}

/**
 * Next sequential session id for a date, in the plan's `SG-YYYYMMDD-NNNN`
 * format. Lives here rather than in the (Stage 2) session service because it
 * has to consult the journal to find the day's highest existing number.
 * @param {Date} [date]
 * @returns {Promise<string>}
 */
async function nextSessionId(date = new Date()) {
  const stamp = formatDateStamp(date);
  const sessions = await readSessions();
  const prefix = `SG-${stamp}-`;
  let highest = 0;
  for (const session of sessions) {
    if (typeof session.sessionId !== "string") continue;
    if (!session.sessionId.startsWith(prefix)) continue;
    const suffix = parseInt(session.sessionId.slice(prefix.length), 10);
    if (Number.isFinite(suffix) && suffix > highest) highest = suffix;
  }
  return `${prefix}${String(highest + 1).padStart(4, "0")}`;
}

/** Local-time `YYYYMMDD`, matching the operator's calendar day, not UTC. */
function formatDateStamp(date) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}${mm}${dd}`;
}

// ---------------------------------------------------------------------------
// Hint events
// ---------------------------------------------------------------------------
//
// Record shape:
//   { sessionId, sequenceNumber, roomId, clueId, containerId, containerName,
//     clueLabel, clueText, hintType, sentAt, elapsedSeconds, staffId,
//     staffName }

/** @returns {Promise<object[]>} */
async function readHintEvents() {
  const journal = await readJournalFile("hintEvents");
  return journal.hintEvents;
}

/**
 * Hint events for one session, ordered by `sequenceNumber`.
 * @returns {Promise<object[]>}
 */
async function readHintEventsForSession(sessionId) {
  const events = await readHintEvents();
  return events
    .filter((e) => e.sessionId === sessionId)
    .sort((a, b) => (a.sequenceNumber || 0) - (b.sequenceNumber || 0));
}

/**
 * Append a hint event. If `sequenceNumber` is absent it is assigned as
 * (highest existing for that session) + 1, computed inside the write queue so
 * two near-simultaneous sends cannot be given the same number.
 * @returns {Promise<object>} the stored record.
 */
function appendHintEvent(hintEvent) {
  if (!hintEvent || !hintEvent.sessionId) {
    return Promise.reject(new Error("appendHintEvent requires a sessionId"));
  }
  let stored = null;
  return mutateJournal("hintEvents", (records) => {
    stored = { ...hintEvent };
    if (typeof stored.sequenceNumber !== "number") {
      let highest = 0;
      for (const e of records) {
        if (e.sessionId !== stored.sessionId) continue;
        if (typeof e.sequenceNumber === "number" && e.sequenceNumber > highest) {
          highest = e.sequenceNumber;
        }
      }
      stored.sequenceNumber = highest + 1;
    }
    records.push(stored);
  }).then(() => stored);
}

// ---------------------------------------------------------------------------
// Staff
// ---------------------------------------------------------------------------
//
// Record shape (original plan §10): { staffId, staffName, active }
// Seeded empty per the "in-app staff manager" decision; Stage 3 owns the UI.

/** @returns {Promise<object[]>} */
async function readStaff() {
  const journal = await readJournalFile("staff");
  return journal.staff;
}

/** @returns {Promise<object[]>} only staff whose `active` is not false. */
async function readActiveStaff() {
  const staff = await readStaff();
  return staff.filter((s) => s.active !== false);
}

/**
 * Append a staff member.
 * @returns {Promise<object>} the stored record.
 */
function appendStaff(member) {
  if (!member || !member.staffId) {
    return Promise.reject(new Error("appendStaff requires a staffId"));
  }
  const stored = { active: true, ...member };
  return mutateJournal("staff", (records) => {
    if (records.some((r) => r.staffId === stored.staffId)) {
      throw new Error(`Staff ${stored.staffId} already exists`);
    }
    records.push(stored);
  }).then(() => stored);
}

/**
 * Shallow-merge `patch` into an existing staff member (this is how Stage 3's
 * "deactivate" works — `{ active: false }`; staff are never deleted, because
 * historic sessions reference them).
 * @returns {Promise<object>}
 */
function updateStaff(staffId, patch) {
  let updated = null;
  return mutateJournal("staff", (records) => {
    const index = records.findIndex((r) => r.staffId === staffId);
    if (index === -1) throw new Error(`Unknown staff ${staffId}`);
    updated = { ...records[index], ...patch };
    records[index] = updated;
  }).then(() => updated);
}

/**
 * Next sequential staff id in the original plan's `S001` format.
 * @returns {Promise<string>}
 */
async function nextStaffId() {
  const staff = await readStaff();
  let highest = 0;
  for (const member of staff) {
    if (typeof member.staffId !== "string") continue;
    const match = /^S(\d+)$/.exec(member.staffId);
    if (!match) continue;
    const value = parseInt(match[1], 10);
    if (Number.isFinite(value) && value > highest) highest = value;
  }
  return `S${String(highest + 1).padStart(3, "0")}`;
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------
//
// Record shape: { itemId, name, roomId, quantity, status, notes, updatedAt }
// Tracks physical props/items around the venue. UNLIKE staff, an inventory
// item CAN be deleted outright: nothing in the other journals ever references
// an `itemId` (a session records what happened in a game, not what hardware
// sat in the room at the time), so removing a retired prop from this journal
// does not orphan anything or falsify a permanent record the way deleting a
// staff member or a session would.
//
// STORAGE IS PER ROOM: `inventory-<roomId>.json`, one file per room, each
// holding the same `{ schemaVersion, inventory: [...] }` shape the old single
// file had. `inventoryEvents` (below) is the one exception — it stays ONE
// venue-wide file and does not split. An item can move rooms (a prop gets
// relocated, a spare gets reassigned) while keeping its `itemId`, and its
// event history has to survive that move intact. If history were split by
// room the way current state now is, moving an item would strand half its
// past in the file for the room it used to live in — exactly the kind of
// silently-wrong permanent record this module exists to prevent.
//
// `roomId: null` IS A LEGITIMATE VALUE, not an error and not folded into any
// particular room. It is the canonical "belongs to no room" marker — venue
// stock like spare padlocks or batteries that moves between rooms rather
// than living in one — and it is already what the data on disk uses. Every
// room-scoped function below (`readInventory`, `appendInventoryItem`,
// `updateInventoryItem`, `deleteInventoryItem`) accepts `null` for exactly
// this reason. It lands in its own file, `inventory-_venue.json` (see
// `inventoryFileName`), not in any room's file.

// Room ids get built straight into a FILENAME (`inventory-<roomId>.json`) via
// `path.join`. An unvalidated id is a path-traversal hole waiting to happen —
// a roomId of `../../etc/passwd` reaching `path.join` writes outside the data
// folder entirely. Every inventory function below reaches its file through
// `inventoryFileName`/`inventoryPath`, so this one check is what guards all
// of them; do not relax it for a "friendlier" room id later, no matter how
// reasonable case-insensitivity or a slash in a display name might look —
// display names belong in room config, not in this id. Note `""` and
// whitespace-only strings are NOT the same as `null`: `null` means
// venue-wide on purpose, an empty string is a caller bug and must still be
// rejected below.
const ROOM_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

// The one file whose name isn't `inventory-<roomId>.json` for a validated
// room id — it holds the venue-wide (`roomId: null`) items instead. The
// leading underscore is deliberate, not decorative: `ROOM_ID_PATTERN` only
// ever produces ids starting with a lowercase letter or digit, so a name
// starting with `_` can never collide with a real room's file. A plain
// `inventory-venue.json` COULD collide — a room actually named "Venue" would
// generate the id `venue` and land on that exact filename.
const VENUE_INVENTORY_FILE_NAME = "inventory-_venue.json";

// The venue-wide inventory review date and reminder interval - NOT a room's
// inventory and not a journal of records, just one small settings object. It
// gets the same leading-underscore treatment as VENUE_INVENTORY_FILE_NAME for
// the same reason: `ROOM_ID_PATTERN` never produces an id starting with `_`,
// so `listInventoryRoomIds`'s `/^inventory-(.+)\.json$/` scan matches this
// filename but then fails the room-id check and skips it, exactly like the
// venue file.
const INVENTORY_REVIEW_FILE_NAME = "inventory-_review.json";

function assertValidRoomId(roomId) {
  if (roomId === null) return; // venue-wide — the one legitimate non-string value
  if (typeof roomId !== "string" || !ROOM_ID_PATTERN.test(roomId)) {
    throw new Error(
      `Invalid roomId ${JSON.stringify(roomId)}: must be null (venue-wide) or match ` +
        `${ROOM_ID_PATTERN} (lowercase letters, digits and hyphens only, starting with ` +
        `a letter or digit).`
    );
  }
}

/**
 * The per-room inventory file's name, or `inventory-_venue.json` for
 * `roomId: null`. Exported so tests can assert against it without
 * hard-coding the naming scheme twice. Throws for anything that isn't `null`
 * or a safe filename component — see the section comment above.
 * @param {string|null} roomId
 * @returns {string}
 */
function inventoryFileName(roomId) {
  assertValidRoomId(roomId);
  if (roomId === null) return VENUE_INVENTORY_FILE_NAME;
  return `inventory-${roomId}.json`;
}

function inventoryPath(roomId) {
  return path.join(getDataFolder(), inventoryFileName(roomId));
}

/**
 * One room's inventory, or the venue-wide items when `roomId` is `null`. A
 * room (or the venue) with no file yet reads as `[]`, same as any other
 * journal — that is a normal empty state, not an error.
 * @param {string|null} roomId
 * @returns {Promise<object[]>}
 */
async function readInventory(roomId) {
  const journal = await readKeyedJsonFile(inventoryPath(roomId), "inventory");
  return journal.inventory;
}

/**
 * Every inventory-bearing id that has a file on disk, discovered by scanning
 * the data folder rather than asking a room registry: `server/roomRegistry.js`
 * reaches Electron's `app` through `path.js`, and this module has to keep
 * loading under a bare `node --test`, with no Electron runtime at all.
 *
 * `null` (the venue file) sorts FIRST when present, ahead of the real room
 * ids (which are themselves sorted). It is not itself a room id, so it can't
 * take part in the string sort the room ids get — it is placed by hand.
 * @returns {Promise<Array<string|null>>}
 */
async function listInventoryRoomIds() {
  const dataFolderPath = getDataFolder();
  let entries;
  try {
    entries = await fsp.readdir(dataFolderPath);
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }

  const roomIds = [];
  let hasVenue = false;
  for (const entry of entries) {
    // inventory-events.json is venue-wide too, but a different journal
    // entirely (see the section comment above) — not to be confused with
    // inventory-_venue.json, which is this venue file. Anything that isn't
    // exactly one of those two, or a plain "inventory-<roomId>.json", is
    // ignored — e.g. a write-in-progress
    // ".inventory-<roomId>.json.<pid>.<ts>.tmp" temp file.
    if (entry === JOURNALS.inventoryEvents.fileName) continue;
    if (entry === VENUE_INVENTORY_FILE_NAME) {
      hasVenue = true;
      continue;
    }
    // inventory-_review.json (the review date/reminder settings) also falls
    // through to the regex below and is skipped the same way the venue file
    // would be if it weren't caught above: "_review" fails ROOM_ID_PATTERN.
    const match = /^inventory-(.+)\.json$/.exec(entry);
    if (match && ROOM_ID_PATTERN.test(match[1])) roomIds.push(match[1]);
  }
  roomIds.sort();
  return hasVenue ? [null, ...roomIds] : roomIds;
}

/**
 * Every room's (and the venue's) inventory items, concatenated in the same
 * order `listInventoryRoomIds` returns — venue first when it exists, then
 * rooms in id order. That fixed order (rather than, say, file mtime) is what
 * makes this deterministic run to run.
 * @returns {Promise<object[]>}
 */
async function readAllInventory() {
  const roomIds = await listInventoryRoomIds();
  const items = [];
  for (const roomId of roomIds) {
    items.push(...(await readInventory(roomId)));
  }
  return items;
}

function inventoryReviewPath() {
  return path.join(getDataFolder(), INVENTORY_REVIEW_FILE_NAME);
}

/**
 * The venue's inventory review date and reminder interval. Not a record
 * array, so it does NOT go through readKeyedJsonFile - a missing or
 * unparsable file just means "never reviewed, default reminder", not an
 * error to surface, the same forgiving read the alerts bell needs.
 * @returns {Promise<{lastReviewedAt: string|null, reminderMonths: number}>}
 */
async function readInventoryReview() {
  const defaults = { lastReviewedAt: null, reminderMonths: 3 };
  let raw;
  try {
    raw = await fsp.readFile(inventoryReviewPath(), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return defaults;
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaults;
  }
  if (!parsed || typeof parsed !== "object") return defaults;

  return {
    lastReviewedAt:
      typeof parsed.lastReviewedAt === "string" ? parsed.lastReviewedAt : null,
    reminderMonths:
      typeof parsed.reminderMonths === "number" ? parsed.reminderMonths : 3,
  };
}

/**
 * Replace the review settings file, through the same write queue the
 * journals use so a save here can never interleave with another write to it.
 * @param {{lastReviewedAt: string|null, reminderMonths: number}} review
 * @returns {Promise<{lastReviewedAt: string|null, reminderMonths: number}>}
 */
async function writeInventoryReview(review) {
  return runExclusive(async () => {
    const stored = {
      lastReviewedAt: review.lastReviewedAt,
      reminderMonths: review.reminderMonths,
    };
    await writeJsonAtomic(inventoryReviewPath(), {
      schemaVersion: SCHEMA_VERSION,
      ...stored,
    });
    return stored;
  });
}

/**
 * Append an inventory item to one room's file, or the venue file when
 * `roomId` is `null`.
 * @param {string|null} roomId
 * @param {object} item must carry a unique (within this room/the venue) `itemId`.
 * @returns {Promise<object>} the stored record.
 */
async function appendInventoryItem(roomId, item) {
  if (!item || !item.itemId) {
    throw new Error("appendInventoryItem requires an itemId");
  }
  // Resolved before the write queue is touched so a bad roomId throws (and
  // creates nothing) without ever enqueueing a write.
  const target = inventoryPath(roomId);
  await mutateKeyedJsonFile(target, "inventory", (records) => {
    if (records.some((r) => r.itemId === item.itemId)) {
      throw new Error(`Inventory item ${item.itemId} already exists`);
    }
    records.push(item);
  });
  return item;
}

/**
 * Shallow-merge `patch` into an existing inventory item in one room's file.
 * @returns {Promise<object>} the updated record.
 */
async function updateInventoryItem(roomId, itemId, patch) {
  const target = inventoryPath(roomId);
  let updated = null;
  await mutateKeyedJsonFile(target, "inventory", (records) => {
    const index = records.findIndex((r) => r.itemId === itemId);
    if (index === -1) throw new Error(`Unknown inventory item ${itemId}`);
    updated = { ...records[index], ...patch };
    records[index] = updated;
  });
  return updated;
}

/**
 * Permanently remove one inventory item from one room's file. Safe to do (see
 * the section comment above) because nothing else in the journals points
 * back at an `itemId`.
 * @returns {Promise<boolean>} true if a record was removed, false if there
 *   was no such item in that room — a normal outcome, not an error.
 */
async function deleteInventoryItem(roomId, itemId) {
  const target = inventoryPath(roomId);
  let removed = false;
  await mutateKeyedJsonFile(target, "inventory", (records) => {
    const index = records.findIndex((r) => r.itemId === itemId);
    if (index === -1) return; // nothing to remove; leave the array untouched
    removed = true;
    records.splice(index, 1);
  });
  return removed;
}

/**
 * Next sequential inventory id in the `I001` format, unique ACROSS EVERY ROOM
 * FILE, not per file. An item keeps its `itemId` when it moves between rooms
 * so its `inventoryEvents` history stays attached to it (see the section
 * comment above) — a per-file counter would hand out the same id in two
 * rooms independently, and the first time either item moved, their two
 * unrelated histories would merge under one id. So this scans every room's
 * file and takes the highest id seen anywhere, exactly like `nextStaffId`
 * does within its one file.
 * @returns {Promise<string>}
 */
async function nextInventoryId() {
  const items = await readAllInventory();
  let highest = 0;
  for (const item of items) {
    if (typeof item.itemId !== "string") continue;
    const match = /^I(\d+)$/.exec(item.itemId);
    if (!match) continue;
    const value = parseInt(match[1], 10);
    if (Number.isFinite(value) && value > highest) highest = value;
  }
  return `I${String(highest + 1).padStart(3, "0")}`;
}

/**
 * One-time migration: if a pre-split, venue-wide `data/inventory.json` still
 * exists and holds items, split it into the per-room files above by each
 * item's `roomId`, then rename the original to `inventory.json.migrated`.
 * Renamed rather than deleted — matching how `server/roomRegistry.js`'s
 * `migrateLegacyData` leaves its originals in place — because a migration
 * that destroys its own input has no undo if the split turns out wrong.
 *
 * Idempotent: once the rename has happened, a later call finds no
 * `inventory.json` (ENOENT) and does nothing. Never called through
 * `mutateKeyedJsonFile` — see the call site in `init()` for why that would
 * deadlock.
 * @param {string} dataFolderPath
 * @returns {Promise<void>}
 */
async function migrateLegacyInventory(dataFolderPath) {
  const legacyPath = path.join(dataFolderPath, "inventory.json");

  let raw;
  try {
    raw = await fsp.readFile(legacyPath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return; // nothing to migrate
    throw err;
  }

  let parsed;
  try {
    parsed = raw.trim() === "" ? null : JSON.parse(raw);
  } catch (err) {
    // Same rule as every other journal: a corrupt file is surfaced, never
    // silently discarded or overwritten.
    const wrapped = new Error(
      `Corrupt legacy journal file ${legacyPath}: ${err.message}. The file has NOT ` +
        `been modified — recover or remove it manually before continuing.`
    );
    wrapped.code = "JOURNAL_CORRUPT";
    wrapped.filePath = legacyPath;
    throw wrapped;
  }

  const items = parsed && Array.isArray(parsed.inventory) ? parsed.inventory : [];
  if (items.length === 0) return; // nothing worth splitting

  const byRoom = new Map();
  for (const item of items) {
    const rawRoomId = item && item.roomId;
    let roomId;
    if (rawRoomId === null || rawRoomId === undefined) {
      // A genuinely unassigned item — belongs to no room, not folded into
      // one. Goes to the venue file, same as any other `roomId: null` item.
      roomId = null;
    } else if (typeof rawRoomId === "string" && ROOM_ID_PATTERN.test(rawRoomId)) {
      roomId = rawRoomId;
    } else {
      // A roomId that is present but not null and still not a valid room id
      // (e.g. "", whitespace, uppercase, a stray path). Never let it reach a
      // file path, and never let it block startup either — warn and file it
      // under the venue, the same tolerant handling `loadRoomFromDisk` uses
      // for a room folder it can't fully load.
      console.warn(
        `[inventory] Item ${item && item.itemId ? item.itemId : "(no itemId)"} has an ` +
          `invalid roomId ${JSON.stringify(rawRoomId)}; filing it under the venue file instead.`
      );
      roomId = null;
    }
    if (!byRoom.has(roomId)) byRoom.set(roomId, []);
    byRoom.get(roomId).push(item);
  }

  for (const [roomId, roomItems] of byRoom) {
    const target = path.join(dataFolderPath, inventoryFileName(roomId));
    // Merge onto whatever is already there (e.g. a room already used since
    // Phase 2 shipped) rather than overwriting it outright.
    const existing = await readKeyedJsonFile(target, "inventory");
    const merged = existing.inventory.filter(
      (r) => !roomItems.some((incoming) => incoming.itemId === r.itemId)
    );
    merged.push(...roomItems);
    await writeJsonAtomic(target, { schemaVersion: SCHEMA_VERSION, inventory: merged });
  }

  await fsp.rename(legacyPath, `${legacyPath}.migrated`);

  console.log(
    `[rooms] Migrating ${items.length} inventory item${items.length === 1 ? "" : "s"} ` +
      `from the legacy inventory.json into ${byRoom.size} file${
        byRoom.size === 1 ? "" : "s"
      } (one per room, plus the venue file for unassigned stock) ` +
      `(original renamed to inventory.json.migrated)`
  );
}

// ---------------------------------------------------------------------------
// Inventory events
// ---------------------------------------------------------------------------
//
// Record shape:
//   { eventId, itemId, itemName, roomId, at, kind, from, to }
//   - `at`: ISO timestamp
//   - `kind`: one of "created" | "quantity" | "minimum" | "status" | "removed"
//   - `from` / `to`: the previous and new value for that field (numbers for
//     quantity/minimum, strings for status, both null for "created" and
//     "removed")
//
// This is the `hintEvents` shape (see above) applied to inventory: an
// APPEND-ONLY log of things that happened, sitting beside `inventory`
// (current state) the same way `hint-events.json` sits beside
// `sessions.json`. `readInventoryEvents` / `readInventoryEventsForItem` /
// `appendInventoryEvent` are copied from `readHintEvents` /
// `readHintEventsForSession` / `appendHintEvent` on purpose - there is no
// reason for this journal to behave differently from the one it was modelled
// on.
//
// TWO THINGS HERE LOOK LIKE MISTAKES AND ARE NOT.
//
// (a) `itemName` and `roomId` are DENORMALISED onto every event - copied at
// write time rather than looked up later through `itemId`. An item can be
// renamed, moved to a different room, or deleted outright (see the
// `inventory` section above - deletion is allowed there precisely because
// nothing was thought to reference an `itemId` back then). This journal is
// that reference. "We replaced the Brass padlock 6 times" has to stay
// readable after the Brass padlock itself is retired and its `inventory` row
// is gone; joining this event back to a current-state record that no longer
// exists would silently drop that history the moment the item it describes
// stops existing, which is exactly when a maintenance history is most worth
// keeping.
//
// (b) This journal is append-only with no update and no delete, unlike
// `inventory` beside it. `inventory` holds CURRENT state, which is a thing
// you correct - a wrong quantity gets fixed in place. This journal holds
// HISTORY, which is a thing you do not correct, you extend: every count of
// "how many times was this restocked" or "how long did this sit below
// minimum" is computed by reading the full event list, and rewriting or
// removing a past event would make every number ever computed from it
// unreliable, retroactively, with no way to tell which totals were affected.

/** @returns {Promise<object[]>} */
async function readInventoryEvents() {
  const journal = await readJournalFile("inventoryEvents");
  return journal.inventoryEvents;
}

/**
 * Inventory events for one item, in insertion order.
 * @returns {Promise<object[]>}
 */
async function readInventoryEventsForItem(itemId) {
  const events = await readInventoryEvents();
  return events.filter((e) => e.itemId === itemId);
}

/**
 * Append an inventory event. Append-only: there is deliberately no update or
 * delete alongside this (see the section comment above).
 * @returns {Promise<object>} the stored record.
 */
function appendInventoryEvent(event) {
  if (!event || !event.itemId) {
    return Promise.reject(new Error("appendInventoryEvent requires an itemId"));
  }
  return mutateJournal("inventoryEvents", (records) => {
    records.push(event);
  }).then(() => event);
}

/**
 * Next sequential inventory event id in the `E001` format, mirroring
 * `nextStaffId` / `nextInventoryId`.
 * @returns {Promise<string>}
 */
async function nextInventoryEventId() {
  const events = await readInventoryEvents();
  let highest = 0;
  for (const event of events) {
    if (typeof event.eventId !== "string") continue;
    const match = /^E(\d+)$/.exec(event.eventId);
    if (!match) continue;
    const value = parseInt(match[1], 10);
    if (Number.isFinite(value) && value > highest) highest = value;
  }
  return `E${String(highest + 1).padStart(3, "0")}`;
}

// ---------------------------------------------------------------------------
// Troubleshooting issues
// ---------------------------------------------------------------------------
//
// Record shape: { id, roomId, title, description, reportedBy, reportedAt,
//                 status: "open" | "resolved", resolvedAt, resolvedBy }
//
// ONE FILE, CROSS-ROOM — the same call `inventoryEvents` makes, and for the
// same reason (see the Inventory section above). This journal is a running
// HISTORY of what has gone wrong across the whole venue, not a snapshot of
// one room's current state, so splitting it per room the way `inventory`
// (current stock) is split would scatter "what keeps breaking in this room"
// across a file per room and lose the venue-wide view rooms.html's issues
// tab wants (every room's issues, at once). Every record still carries
// `roomId` so a console can filter to just its own room — the same field
// `inventoryEvents` carries for the same reason.
//
// UNLIKE `inventoryEvents`, this journal is NOT append-only: an issue gets
// resolved, and can be reopened, in place — the same shallow-merge treatment
// `updateStaff`/`updateSession` give their own records (see `updateIssue`).
// RESOLVING never deletes: a resolved issue stays in the file with a `status`
// that flips, because it is history a GM can look back on ("has this door done
// this before"), not a thing to make disappear the moment it is fixed. The one
// way a record leaves is `deleteIssue`, an admin-only act (see
// ipc/issueHandlers.js) for a report that should never have been filed.

/** @returns {Promise<object[]>} every issue, in insertion order. */
async function readIssues() {
  const journal = await readJournalFile("issues");
  return journal.issues;
}

/**
 * One room's issues, in insertion order.
 * @returns {Promise<object[]>}
 */
async function readIssuesForRoom(roomId) {
  const issues = await readIssues();
  return issues.filter((i) => i.roomId === roomId);
}

/**
 * Append a new issue record.
 * @param {object} issue must carry a unique `id`.
 * @returns {Promise<object>} the stored record.
 */
function appendIssue(issue) {
  if (!issue || !issue.id) {
    return Promise.reject(new Error("appendIssue requires an id"));
  }
  return mutateJournal("issues", (records) => {
    if (records.some((r) => r.id === issue.id)) {
      throw new Error(`Issue ${issue.id} already exists`);
    }
    records.push(issue);
  }).then(() => issue);
}

/**
 * Shallow-merge `patch` into an existing issue — how resolve/unresolve work
 * (`{ status: "resolved", resolvedAt, resolvedBy }` and its reverse).
 * @returns {Promise<object>} the updated record.
 */
function updateIssue(id, patch) {
  let updated = null;
  return mutateJournal("issues", (records) => {
    const index = records.findIndex((r) => r.id === id);
    if (index === -1) throw new Error(`Unknown issue ${id}`);
    updated = { ...records[index], ...patch };
    records[index] = updated;
  }).then(() => updated);
}

/**
 * Permanently remove an issue. Not how anything is "fixed" - that is
 * `updateIssue` - but for a mis-filed or duplicate report that was never real
 * history. Throws on an unknown id, worded exactly as `updateIssue` does.
 * @returns {Promise<object>} the record that was removed.
 */
function deleteIssue(id) {
  let removed = null;
  return mutateJournal("issues", (records) => {
    const index = records.findIndex((r) => r.id === id);
    if (index === -1) throw new Error(`Unknown issue ${id}`);
    [removed] = records.splice(index, 1);
  }).then(() => removed);
}

/**
 * Next sequential issue id in the `ISS001` format, mirroring `nextStaffId` /
 * `nextInventoryId` / `nextInventoryEventId`.
 * @returns {Promise<string>}
 */
async function nextIssueId() {
  const issues = await readIssues();
  let highest = 0;
  for (const issue of issues) {
    if (typeof issue.id !== "string") continue;
    const match = /^ISS(\d+)$/.exec(issue.id);
    if (!match) continue;
    const value = parseInt(match[1], 10);
    if (Number.isFinite(value) && value > highest) highest = value;
  }
  return `ISS${String(highest + 1).padStart(3, "0")}`;
}

// ---------------------------------------------------------------------------
// Game Master to-do list
// ---------------------------------------------------------------------------
//
// Record shape: { id, roomId | null, text, done, doneAt, createdAt, deletedAt? }
// `deletedAt` (ISO) is set by a delete: records are never removed, so the
// panels can show when an item was added, ticked and deleted.
// (records written by an earlier build may still carry a `kind`; ignored.)
//
// ONE FILE, CROSS-ROOM, like `issues`: `roomId` is a FIELD, and null means
// venue-wide (shared by every room's console). Anyone at a console may add, tick and delete (no admin gate), so every
// write here is a read-modify-write inside the journal queue.

/** @returns {Promise<object[]>} every to-do item, in insertion order. */
async function readTodos() {
  const journal = await readJournalFile("todos");
  return journal.todos;
}

/**
 * One console's view: that room's items plus the venue-wide (roomId null) ones.
 * @returns {Promise<object[]>}
 */
async function readTodosForRoom(roomId) {
  const todos = await readTodos();
  return todos.filter((t) => t.roomId === null || t.roomId === roomId);
}

/** @returns {Promise<object>} the stored record. */
function appendTodo(todo) {
  if (!todo || !todo.id) {
    return Promise.reject(new Error("appendTodo requires an id"));
  }
  return mutateJournal("todos", (records) => {
    if (records.some((r) => r.id === todo.id)) {
      throw new Error(`To-do ${todo.id} already exists`);
    }
    records.push(todo);
  }).then(() => todo);
}

/** Shallow-merge `patch` into an item (tick / untick / soft-delete). @returns {Promise<object>} */
function updateTodo(id, patch) {
  let updated = null;
  return mutateJournal("todos", (records) => {
    const index = records.findIndex((r) => r.id === id);
    if (index === -1) throw new Error(`Unknown to-do ${id}`);
    updated = { ...records[index], ...patch };
    records[index] = updated;
  }).then(() => updated);
}

/** Next sequential id in the `TODO001` format. @returns {Promise<string>} */
async function nextTodoId() {
  const todos = await readTodos();
  let highest = 0;
  for (const todo of todos) {
    if (typeof todo.id !== "string") continue;
    const match = /^TODO(\d+)$/.exec(todo.id);
    if (!match) continue;
    const value = parseInt(match[1], 10);
    if (Number.isFinite(value) && value > highest) highest = value;
  }
  return `TODO${String(highest + 1).padStart(3, "0")}`;
}

module.exports = {
  SCHEMA_VERSION,
  BACKUPS_FOLDER_NAME,
  configure,
  getPaths,
  init,
  runExclusive,

  readSessions,
  getSession,
  appendSession,
  updateSession,
  deleteSession,
  nextSessionId,

  readHintEvents,
  readHintEventsForSession,
  appendHintEvent,

  readStaff,
  readActiveStaff,
  appendStaff,
  updateStaff,
  nextStaffId,

  inventoryFileName,
  readInventory,
  readAllInventory,
  listInventoryRoomIds,
  appendInventoryItem,
  updateInventoryItem,
  deleteInventoryItem,
  nextInventoryId,

  INVENTORY_REVIEW_FILE_NAME,
  readInventoryReview,
  writeInventoryReview,

  readInventoryEvents,
  readInventoryEventsForItem,
  appendInventoryEvent,
  nextInventoryEventId,

  readIssues,
  readIssuesForRoom,
  appendIssue,
  updateIssue,
  deleteIssue,
  nextIssueId,

  readTodos,
  readTodosForRoom,
  appendTodo,
  updateTodo,
  nextTodoId,
};
