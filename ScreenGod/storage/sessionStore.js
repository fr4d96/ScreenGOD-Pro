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
const JOURNALS = {
  sessions: { fileName: "sessions.json", key: "sessions" },
  hintEvents: { fileName: "hint-events.json", key: "hintEvents" },
  staff: { fileName: "staff.json", key: "staff" },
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
 * Read a journal file, tolerating absence. A corrupt file is NOT silently
 * replaced with an empty one — that would destroy a permanent record. It
 * throws, loudly, and the (untouched) file can be recovered by hand.
 */
async function readJournalFile(name) {
  const target = journalPath(name);
  let raw;
  try {
    raw = await fsp.readFile(target, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return emptyJournal(name);
    throw err;
  }

  if (raw.trim() === "") return emptyJournal(name);

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const wrapped = new Error(
      `Corrupt journal file ${target}: ${err.message}. The file has NOT been ` +
        `modified — recover or remove it manually before continuing.`
    );
    wrapped.code = "JOURNAL_CORRUPT";
    wrapped.filePath = target;
    throw wrapped;
  }

  const key = JOURNALS[name].key;
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed[key])) {
    const wrapped = new Error(
      `Journal file ${target} is missing its "${key}" array. The file has NOT ` +
        `been modified — recover or remove it manually before continuing.`
    );
    wrapped.code = "JOURNAL_CORRUPT";
    wrapped.filePath = target;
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

async function writeJournalFile(name, journal) {
  await writeJsonAtomic(journalPath(name), journal);
}

/**
 * Read-modify-write one journal inside the write queue.
 * @param {"sessions"|"hintEvents"|"staff"} name
 * @param {(records: object[]) => object[]|void} mutate receives the record
 *   array; may mutate it in place or return a replacement.
 */
function mutateJournal(name, mutate) {
  return runExclusive(async () => {
    const key = JOURNALS[name].key;
    const journal = await readJournalFile(name);
    const next = mutate(journal[key]);
    if (Array.isArray(next)) journal[key] = next;
    journal.schemaVersion = SCHEMA_VERSION;
    await writeJournalFile(name, journal);
    return journal[key];
  });
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------

/**
 * Create the data folder, `data/backups/`, and any missing journal file.
 * Safe to call repeatedly; existing files are never rewritten.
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
//     leaderboardEligible, notes }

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
};
