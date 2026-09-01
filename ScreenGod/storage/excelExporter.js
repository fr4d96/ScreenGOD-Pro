// storage/excelExporter.js
//
// Stage 1 (LEADERBOARD_PLAN.md) — regenerates `data/ScreenGOD_Data.xlsx` from
// the JSON journal.
//
// The workbook is a REPORT, not a database. The journal in storage/
// sessionStore.js is authoritative; this file is disposable and rebuilt whole
// on every export. That inversion (vs. the original plan's §2.4) is what makes
// a locked workbook a recoverable annoyance rather than data loss: if Excel has
// the file open, the export fails, nothing is lost, and clicking Export again
// later produces exactly the same result.
//
// This module also owns the one and only camelCase-JSON -> human-readable-
// column-label mapping. The column names and their order come from the
// original plan's §6 (Game Sessions), §8 (Hint Events), §10 (Staff), §21
// (Leaderboard) and §22 (Analytics). Nothing else in the codebase should know
// about those labels.
//
// Stage 1 scope note: `Leaderboard` is trivially derived (eligible escapes,
// sorted by completion seconds ascending, per §14 — no hint penalty) and
// `Analytics` is emitted with its §22 metric rows but blank values. The real
// computation belongs to analytics/analyticsService.js in Stage 6/7; it is
// deliberately not built here.

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const ExcelJS = require("exceljs");

const sessionStore = require("./sessionStore.js");

// Stage 6: the ranking is no longer derived here. analytics/analyticsService.js
// is the ONE implementation of "who is on the leaderboard", shared with the
// in-console modal, so the workbook and the screen cannot disagree about who
// won. It is pure (no fs, no Electron), so requiring it costs nothing.
const analyticsService = require("../analytics/analyticsService.js");

const WORKBOOK_FILE_NAME = "ScreenGOD_Data.xlsx";

// The message the original plan's §23.2 specifies for a locked workbook.
// There is no UI to surface it until Stage 7 — it travels on the error.
const LOCKED_MESSAGE =
  "Screen GOD could not save game data because ScreenGOD_Data.xlsx is " +
  "currently open in another program.\n\nClose the workbook and retry.";

/**
 * Typed, identifiable failure so callers (Stage 7's UI) can distinguish
 * "close Excel and retry" from a genuine bug.
 * `code` is one of: "WORKBOOK_LOCKED" | "EXPORT_FAILED".
 */
class ExcelExportError extends Error {
  constructor(message, code, cause) {
    super(message);
    this.name = "ExcelExportError";
    this.code = code;
    this.cause = cause;
  }
}

// Windows reports a file held open by Excel as EBUSY or EPERM; some layers
// surface EACCES for the same condition.
const LOCK_ERROR_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

function isLockError(err) {
  return Boolean(err && LOCK_ERROR_CODES.has(err.code));
}

// ---------------------------------------------------------------------------
// Column definitions — the plan's labels, in the plan's order
// ---------------------------------------------------------------------------

// §6
const GAME_SESSION_COLUMNS = [
  ["Session ID", (s) => s.sessionId],
  ["Room ID", (s) => s.roomId],
  ["Room Name", (s) => s.roomName],
  ["Game ID", (s) => s.gameId],
  ["Team Name", (s) => s.teamName],
  ["Team Size", (s) => s.teamSize],
  ["Staff ID", (s) => s.staffId],
  ["Staff Name", (s) => s.staffName],
  ["Game Date", (s) => s.gameDate],
  ["Session Created At", (s) => s.sessionCreatedAt],
  ["Timer Started At", (s) => s.timerStartedAt],
  ["Game Ended At", (s) => s.gameEndedAt],
  ["Result", (s) => s.result],
  ["Completion Seconds", (s) => s.completionSeconds],
  ["Completion Time", (s) => formatClock(s.completionSeconds)],
  ["Overtime Seconds", (s) => s.overtimeSeconds],
  ["Overtime", (s) => formatClock(s.overtimeSeconds)],
  ["Hint Count", (s) => s.hintCount],
  ["Hint Sequence", (s, ctx) => hintSequenceFor(s, ctx)],
  ["Pause Seconds", (s) => s.pauseSeconds],
  ["Display Adjustment Seconds", (s) => s.displayAdjustmentSeconds],
  ["Aborted", (s) => yesNo(s.aborted)],
  ["Abort Reason", (s) => s.abortReason],
  ["Leaderboard Eligible", (s) => yesNo(s.leaderboardEligible)],
  ["Notes", (s) => s.notes],
];

// §8. Note the mapping decision here: the plan's "Clue Name" column is fed by
// the journal's `clueLabel` — the container-name + clue-text snapshot captured
// at send time, per LEADERBOARD_PLAN.md's clue-identity decision. Clue IDs are
// `max+1` and reusable in this app, so they are recorded but never used for
// grouping.
const HINT_EVENT_COLUMNS = [
  ["Session ID", (h) => h.sessionId],
  ["Sequence Number", (h) => h.sequenceNumber],
  ["Room ID", (h) => h.roomId],
  ["Clue ID", (h) => h.clueId],
  ["Clue Name", (h) => h.clueLabel],
  ["Clue Text", (h) => h.clueText],
  ["Hint Type", (h) => h.hintType],
  ["Sent At", (h) => h.sentAt],
  ["Elapsed Seconds", (h) => h.elapsedSeconds],
  ["Elapsed Time", (h) => formatClock(h.elapsedSeconds)],
  ["Staff ID", (h) => h.staffId],
  ["Staff Name", (h) => h.staffName],
];

// §10
const STAFF_COLUMNS = [
  ["Staff ID", (m) => m.staffId],
  ["Staff Name", (m) => m.staffName],
  ["Active", (m) => yesNo(m.active !== false)],
];

// §21
const LEADERBOARD_COLUMNS = [
  "Rank",
  "Team",
  "Room",
  "Time",
  "Hints",
  "Overtime",
  "Staff",
  "Date",
];

// §22 — the metric rows, in order. Values are computed in Stage 6/7.
const ANALYTICS_METRICS = [
  "Games Played",
  "Escaped",
  "Failed",
  "Aborted",
  "Escape Rate",
  "Median Completion Time",
  "Average Hints Per Game",
  "No-Hint Escapes",
  "Overtime Escapes",
  "Average Overtime",
];

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

/**
 * Seconds -> `MM:SS`, with minutes NOT wrapping at 60 — the plan's examples are
 * "48:52" and "67:43", i.e. a 67-minute game reads as 67 minutes, not 1:07:43.
 * Returns "" for absent values so blank cells stay blank.
 */
function formatClock(totalSeconds) {
  if (totalSeconds === null || totalSeconds === undefined) return "";
  const value = Number(totalSeconds);
  if (!Number.isFinite(value)) return "";
  const sign = value < 0 ? "-" : "";
  const abs = Math.round(Math.abs(value));
  const minutes = Math.floor(abs / 60);
  const seconds = abs % 60;
  return `${sign}${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

/** Booleans render as the plan's Y / N; absent stays blank. */
function yesNo(value) {
  if (value === null || value === undefined || value === "") return "";
  return value ? "Y" : "N";
}

/** `Clock Puzzle → Mirror Puzzle → Chest Lock` (original plan §9). */
function hintSequenceFor(session, ctx) {
  const events = ctx.hintEventsBySession.get(session.sessionId);
  if (!events || events.length === 0) return "";
  return events.map((e) => e.clueLabel || e.clueText || "").join(" → ");
}

function toDateOnly(value) {
  if (!value) return "";
  // `gameDate` is already a date string in the journal; ISO timestamps get
  // trimmed to their date part.
  const text = String(value);
  return text.length >= 10 ? text.slice(0, 10) : text;
}

// ---------------------------------------------------------------------------
// Sheet builders
// ---------------------------------------------------------------------------

function addTableSheet(workbook, sheetName, columns, records, ctx) {
  const sheet = workbook.addWorksheet(sheetName);
  sheet.columns = columns.map(([header]) => ({
    header,
    key: header,
    width: Math.max(12, Math.min(40, header.length + 6)),
  }));
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  for (const record of records) {
    sheet.addRow(columns.map(([, get]) => get(record, ctx)));
  }
  return sheet;
}

/**
 * The §21 Leaderboard sheet's rows.
 *
 * STAGE 6 REPLACED THE DERIVATION THAT USED TO LIVE HERE. Stage 1 filtered
 * inline with `result === "ESCAPED" && leaderboardEligible !== false`; the
 * ranking now comes from analytics/analyticsService.js, which the modal calls
 * too. One implementation, so a team cannot be first on screen and absent from
 * the workbook. This function is now only the row-shaping half: service
 * objects in, §21 cells out, in §21's column order.
 *
 * Two behaviours changed in the swap, both deliberately:
 *
 *   1. ELIGIBILITY IS NOW STRICT (`=== true`, not `!== false`). A record with
 *      the flag missing entirely - a hand-edited journal, or one written before
 *      Stage 5 existed - no longer ranks. A permanent ranking should require
 *      the flag to be present and true, not merely not-false.
 *   2. TIES ARE BROKEN DETERMINISTICALLY (fewer hints, then earlier date, then
 *      team name) instead of relying on `Array.prototype.sort` stability over
 *      journal order, so re-exporting an unchanged journal cannot reshuffle
 *      two teams that finished on the same second.
 *
 * `!s.aborted` from the Stage 1 filter is gone as redundant, not as a relaxation:
 * `aborted` is derived from `result` in gameResults.normalize(), so an ESCAPED
 * record cannot carry it.
 *
 * The sheet is unfiltered - every game ever played, All Time, all rooms, all
 * staff. Filtering is the modal's job; a spreadsheet has its own filters.
 */
function buildLeaderboardRows(sessions, hintEventsBySession) {
  const ranked = analyticsService.buildLeaderboard(
    sessions.filter(analyticsService.isFinished),
    hintEventsBySession
  );

  return ranked.map((row) => [
    row.rank,
    row.teamName,
    row.roomName,
    formatClock(row.completionSeconds),
    row.hints,
    formatClock(row.overtimeSeconds),
    row.staffName,
    toDateOnly(row.gameDate),
  ]);
}

// ---------------------------------------------------------------------------
// Backups
// ---------------------------------------------------------------------------

/**
 * Copy the CURRENT workbook aside once per calendar day, before it is
 * overwritten (§24). Named `ScreenGOD_Data_YYYY-MM-DD.xlsx`; the existence of
 * that file is itself the "already backed up today" marker, so no state is
 * kept anywhere.
 * @returns {Promise<string|null>} the backup path, or null if none was taken.
 */
async function backupIfFirstExportToday(workbookPath, backupsFolderPath, date) {
  if (!fs.existsSync(workbookPath)) return null;

  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const backupPath = path.join(
    backupsFolderPath,
    `ScreenGOD_Data_${yyyy}-${mm}-${dd}.xlsx`
  );

  if (fs.existsSync(backupPath)) return null;

  await fsp.mkdir(backupsFolderPath, { recursive: true });
  await fsp.copyFile(workbookPath, backupPath);
  return backupPath;
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

/** Absolute path of the generated workbook. */
function getWorkbookPath() {
  return path.join(sessionStore.getPaths().dataFolderPath, WORKBOOK_FILE_NAME);
}

/**
 * Regenerate the whole workbook from the journal.
 *
 * Never partially updates: a fresh workbook is built in memory, written to a
 * temp file next to the target, and only then renamed over it. If Excel holds
 * the target open, the rename (or the temp write) fails and an
 * ExcelExportError with code "WORKBOOK_LOCKED" is thrown — the existing
 * workbook is left exactly as it was and no journal data is at risk.
 *
 * @param {{ now?: Date }} [options]
 * @returns {Promise<{workbookPath: string, backupPath: string|null,
 *                    sessionCount: number, hintEventCount: number,
 *                    staffCount: number}>}
 */
async function exportWorkbook(options = {}) {
  const now = options.now || new Date();
  const paths = sessionStore.getPaths();
  const workbookPath = path.join(paths.dataFolderPath, WORKBOOK_FILE_NAME);

  const [sessions, hintEvents, staff] = await Promise.all([
    sessionStore.readSessions(),
    sessionStore.readHintEvents(),
    sessionStore.readStaff(),
  ]);

  const hintEventsBySession = new Map();
  for (const event of hintEvents) {
    if (!hintEventsBySession.has(event.sessionId)) {
      hintEventsBySession.set(event.sessionId, []);
    }
    hintEventsBySession.get(event.sessionId).push(event);
  }
  for (const list of hintEventsBySession.values()) {
    list.sort((a, b) => (a.sequenceNumber || 0) - (b.sequenceNumber || 0));
  }

  const ctx = { hintEventsBySession };

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Screen GOD";
  workbook.created = now;
  workbook.modified = now;

  addTableSheet(workbook, "Game Sessions", GAME_SESSION_COLUMNS, sessions, ctx);
  addTableSheet(
    workbook,
    "Hint Events",
    HINT_EVENT_COLUMNS,
    hintEvents
      .slice()
      .sort(
        (a, b) =>
          String(a.sessionId).localeCompare(String(b.sessionId)) ||
          (a.sequenceNumber || 0) - (b.sequenceNumber || 0)
      ),
    ctx
  );
  addTableSheet(workbook, "Staff", STAFF_COLUMNS, staff, ctx);

  const leaderboard = workbook.addWorksheet("Leaderboard");
  leaderboard.columns = LEADERBOARD_COLUMNS.map((header) => ({
    header,
    key: header,
    width: Math.max(12, header.length + 6),
  }));
  leaderboard.getRow(1).font = { bold: true };
  leaderboard.views = [{ state: "frozen", ySplit: 1 }];
  for (const row of buildLeaderboardRows(sessions, hintEventsBySession)) {
    leaderboard.addRow(row);
  }

  const analytics = workbook.addWorksheet("Analytics");
  analytics.columns = [
    { header: "Metric", key: "Metric", width: 30 },
    { header: "Value", key: "Value", width: 18 },
  ];
  analytics.getRow(1).font = { bold: true };
  // Stage 1: the metric rows exist so the sheet's shape is fixed; the values
  // are computed by analytics/analyticsService.js in Stage 6/7.
  for (const metric of ANALYTICS_METRICS) {
    analytics.addRow([metric, ""]);
  }

  const backupPath = await backupIfFirstExportToday(
    workbookPath,
    paths.backupsFolderPath,
    now
  );

  const tempPath = path.join(
    paths.dataFolderPath,
    `.${WORKBOOK_FILE_NAME}.${process.pid}.${Date.now()}.tmp`
  );

  try {
    await fsp.mkdir(paths.dataFolderPath, { recursive: true });
    await workbook.xlsx.writeFile(tempPath);
    await fsp.rename(tempPath, workbookPath);
  } catch (err) {
    try {
      await fsp.unlink(tempPath);
    } catch {
      /* temp file may not exist */
    }
    if (isLockError(err)) {
      throw new ExcelExportError(LOCKED_MESSAGE, "WORKBOOK_LOCKED", err);
    }
    throw new ExcelExportError(
      `Failed to write ${workbookPath}: ${err.message}`,
      "EXPORT_FAILED",
      err
    );
  }

  return {
    workbookPath,
    backupPath,
    sessionCount: sessions.length,
    hintEventCount: hintEvents.length,
    staffCount: staff.length,
  };
}

module.exports = {
  WORKBOOK_FILE_NAME,
  LOCKED_MESSAGE,
  ExcelExportError,
  exportWorkbook,
  getWorkbookPath,
  // Exported for tests and for Stage 6/7, which will reuse the same formatting
  // rather than reinventing it.
  formatClock,
  yesNo,
  SHEET_NAMES: [
    "Game Sessions",
    "Hint Events",
    "Staff",
    "Leaderboard",
    "Analytics",
  ],
};
