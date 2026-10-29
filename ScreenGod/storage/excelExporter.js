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
//
// ---------------------------------------------------------------------------
// STAGE 7 — what changed, and why
// ---------------------------------------------------------------------------
//
// 1. THE ANALYTICS SHEET IS FILLED IN. Its ten §22 rows are now populated from
//    analyticsService.computeMetrics() — the SAME call the modal's Analytics
//    tab renders — so the sheet and the screen cannot disagree. Nothing is
//    computed in this file; `buildAnalyticsRows()` below is label-and-format
//    work over a metrics object it is handed.
//
// 2. EXPORTS ARE SERIALIZED. Two triggers now exist (a session finalize and
//    the modal's Export button), and either can fire while the other is still
//    writing. Every call goes through one in-process promise chain — the same
//    device storage/sessionStore.js uses for journal writes — so two exports
//    can never race for the same rename or the same once-a-day backup marker.
//
// 3. A CORRUPT JOURNAL IS A TYPED FAILURE, NOT A HALF-EMPTY WORKBOOK. The
//    journal reads happen before anything is built or written, and a
//    JOURNAL_CORRUPT from sessionStore is re-wrapped as an ExcelExportError so
//    the UI can say WHICH file is unreadable instead of silently replacing a
//    good workbook with one missing a sheet's worth of games.
//
// None of this changes the storage model: the journals are still authoritative
// and this file still only ever READS them. A failed export cannot lose a
// game, because a game was never stored here in the first place.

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
const workbookStyle = require("./workbookStyle.js");

const WORKBOOK_FILE_NAME = "ScreenGOD_Data.xlsx";

// The message the original plan's §23.2 specifies for a locked workbook.
// There is no UI to surface it until Stage 7 — it travels on the error.
const LOCKED_MESSAGE =
  "Screen GOD could not save game data because ScreenGOD_Data.xlsx is " +
  "currently open in another program.\n\nClose the workbook and retry.";

/**
 * Typed, identifiable failure so callers (Stage 7's UI) can distinguish
 * "close Excel and retry" from a genuine bug.
 * `code` is one of: "WORKBOOK_LOCKED" | "JOURNAL_CORRUPT" | "EXPORT_FAILED".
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
  // Stage 7: the record's own `gameDate` when it has one (it is already the
  // operator's local day), falling back through the timestamps LOCALLY rather
  // than by slicing an ISO instant — see toDateOnly().
  ["Game Date", (s) => toDateOnly(s)],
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

// §22 — the metric rows, in order, each paired with the function that reads
// its value out of an analyticsService.computeMetrics() result.
//
// STAGE 7 FILLED THESE IN. The labels and their order are unchanged from Stage
// 1 (they are the plan's, and a GM's saved chart or VLOOKUP points at row
// numbers); only the second column stopped being blank.
//
// THE POPULATIONS ARE NOT ALL THE SAME, and that is deliberate rather than
// sloppy — analytics/analyticsService.js documents each one at length. In
// short: Escape Rate excludes aborts from its DENOMINATOR (an abort is neither
// a win nor a loss); Median Completion Time and Average Overtime are over
// leaderboard-eligible escapes only (an orphan-recovered escape carries a
// completionSeconds of 0 that would wreck a median); Average Hints Per Game is
// over escapes plus failures. The Analytics TAB names each population beside
// its tile. This sheet cannot, because §22 fixes it at two columns — so the
// two-column shape is kept and the populations are documented here and in the
// service, not invented differently.
const ANALYTICS_METRICS = [
  ["Games Played", (m) => m.gamesPlayed],
  ["Escaped", (m) => m.escapedCount],
  ["Failed", (m) => m.failedCount],
  ["Aborted", (m) => m.abortedCount],
  ["Escape Rate", (m) => percentCell(m.escapeRate)],
  ["Median Completion Time", (m) => clockCell(m.medianCompletionSeconds)],
  ["Average Hints Per Game", (m) => numberCell(m.averageHintsPerGame)],
  // NOT `noHintGames`, which counts failures too. Stage 7 added
  // `noHintEscapes` to the service rather than deriving a second answer here.
  ["No-Hint Escapes", (m) => m.noHintEscapes],
  ["Overtime Escapes", (m) => m.overtimeGameCount],
  ["Average Overtime", (m) => clockCell(m.averageOvertimeSeconds)],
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

// The Analytics sheet's empty-set cell.
//
// analyticsService returns `null` — never NaN, never a misleading 0 — for
// every average, median and rate computed over no games. An em dash is how the
// modal renders that, and using the same mark here keeps "we have no data" from
// being read as "the rate is zero" by someone looking only at the workbook. A
// count of zero is a fact and stays a real 0.
const EMPTY_METRIC = "—";

/** A rate from the service (already a percentage to one decimal) as `72.7%`. */
function percentCell(value) {
  if (value === null || value === undefined) return EMPTY_METRIC;
  const n = Number(value);
  return Number.isFinite(n) ? `${n}%` : EMPTY_METRIC;
}

/** Seconds as `MM:SS`, or the empty-set dash. */
function clockCell(seconds) {
  if (seconds === null || seconds === undefined) return EMPTY_METRIC;
  const n = Number(seconds);
  return Number.isFinite(n) ? formatClock(n) : EMPTY_METRIC;
}

/** A possibly-fractional mean, kept NUMERIC so the cell can still be charted. */
function numberCell(value) {
  if (value === null || value === undefined) return EMPTY_METRIC;
  const n = Number(value);
  return Number.isFinite(n) ? n : EMPTY_METRIC;
}

/**
 * The §22 sheet's body: `[label, value]` pairs, in §22's order.
 *
 * Exported so a test can compare it against computeMetrics() directly, rather
 * than only through a round trip via a written file.
 *
 * @param {object} metrics an analyticsService.computeMetrics() result.
 * @returns {Array<[string, (string|number)]>}
 */
function buildAnalyticsRows(metrics) {
  const m = metrics || {};
  return ANALYTICS_METRICS.map(([label, get]) => {
    const value = get(m);
    return [label, value === null || value === undefined ? EMPTY_METRIC : value];
  });
}

// The "Most Used Clues" sheet: the leaderboard's table of the same name, for
// every room. The table on screen is filtered (usually one room) and stops at
// MOST_USED_CLUES_LIMIT; a sheet has room for every clue, so it lists them all,
// ranked within each room. "% of Games" is over that ROOM's finished games,
// as on screen with that room picked: one denominator across every room would
// make a JP clue look rare only because GH and POW games are counted too.
const MOST_USED_CLUES_COLUMNS = [
  { header: "Room", key: "Room", width: 28 },
  { header: "Rank", key: "Rank", width: 8 },
  { header: "Clue", key: "Clue", width: 70 },
  { header: "Uses", key: "Uses", width: 10 },
  { header: "Games", key: "Games", width: 10 },
  { header: "% of Games", key: "% of Games", width: 12 },
];

/**
 * Exported so a test can compare it against buildMostUsedClues() directly.
 *
 * @param {object[]} sessions finished games, every room.
 * @param {Map<string, object[]>} hintEventsBySession
 * @returns {object[]} one row per clue, keyed by MOST_USED_CLUES_COLUMNS.
 */
function buildMostUsedClueRows(sessions, hintEventsBySession) {
  const rooms = new Map(); // roomId -> { name, sessions }
  for (const session of sessions) {
    const roomId = String(session.roomId || "");
    if (!rooms.has(roomId)) rooms.set(roomId, { name: "", sessions: [] });
    const room = rooms.get(roomId);
    room.sessions.push(session);
    // The latest name wins, so a renamed room is listed once, as it is now.
    if (session.roomName) room.name = session.roomName;
  }

  const rows = [];
  const ordered = Array.from(rooms.entries()).sort(([idA, a], [idB, b]) =>
    (a.name || idA).localeCompare(b.name || idB)
  );
  for (const [roomId, room] of ordered) {
    // Every clue: a limit no room's clue count can reach. Not Infinity - the
    // service reads the limit through Number.isFinite and would fall back to
    // its on-screen 10.
    const clues = analyticsService.buildMostUsedClues(room.sessions, hintEventsBySession, {
      limit: Number.MAX_SAFE_INTEGER,
    });
    for (const clue of clues) {
      rows.push({
        Room: room.name || roomId,
        Rank: clue.rank,
        Clue: clue.containerName ? `${clue.containerName} — ${clue.clueLabel}` : clue.clueLabel,
        Uses: clue.uses,
        Games: clue.gameCount,
        "% of Games": percentCell(clue.percentOfGames),
      });
    }
  }
  return rows;
}

/** `Clock Puzzle → Mirror Puzzle → Chest Lock` (original plan §9). */
function hintSequenceFor(session, ctx) {
  const events = ctx.hintEventsBySession.get(session.sessionId);
  if (!events || events.length === 0) return "";
  return events.map((e) => e.clueLabel || e.clueText || "").join(" → ");
}

/**
 * The local calendar day a session belongs to, as `YYYY-MM-DD`.
 *
 * STAGE 7 DELETED THE ISO SLICE THAT USED TO LIVE HERE. `gameDate` is written
 * by gameSessionService.formatGameDate() from the OPERATOR'S local calendar,
 * and Stage 6 found a real game created at 22:31Z that correctly recorded
 * 2026-09-02 — a record whose `sessionCreatedAt.slice(0, 10)` says 2026-09-01.
 * Trimming an ISO instant to ten characters yields the UTC day, which in this
 * app's timezone is the WRONG day for every evening game, so the fallback is
 * parsed and re-formatted locally instead of cut.
 *
 * analyticsService.sessionDateKey is that rule, and it is the one the modal
 * and the ranking's tie-break already use — so the sheet's Date column cannot
 * disagree with the row above it.
 */
function toDateOnly(session) {
  if (!session) return "";
  return analyticsService.sessionDateKey(session);
}

// The Summary sheet's content: the leaderboard's tiles over every finished
// game, then one row per room. Each value goes through the same getter the
// Analytics sheet uses (ANALYTICS_METRICS), so the two cannot disagree.
const SUMMARY_TILES = [
  ["Games Played", "Aborts included"],
  ["Escape Rate", "Of escaped and failed games"],
  ["Median Completion Time", "Ranked escapes"],
  ["Average Hints Per Game", "Escaped and failed games"],
  ["No-Hint Escapes", "Escapes without a single hint"],
  ["Aborted", "Games ended early"],
];

const SUMMARY_ROOM_COLUMNS = [
  "Games Played",
  "Escaped",
  "Failed",
  "Aborted",
  "Escape Rate",
  "Median Completion Time",
  "Average Hints Per Game",
];

function metricValue(metrics, label) {
  const entry = ANALYTICS_METRICS.find(([name]) => name === label);
  const value = entry ? entry[1](metrics) : null;
  return value === null || value === undefined ? EMPTY_METRIC : value;
}

/**
 * Exported so a test can check it against computeMetrics() directly.
 *
 * @param {object[]} finished finished games, every room.
 * @param {Map<string, object[]>} hintEventsBySession
 * @param {Date} now
 */
function buildSummaryContent(finished, hintEventsBySession, now) {
  const metrics = analyticsService.computeMetrics(finished, hintEventsBySession);

  const rooms = new Map(); // roomId -> { name, sessions }
  for (const session of finished) {
    const roomId = String(session.roomId || "");
    if (!rooms.has(roomId)) rooms.set(roomId, { name: "", sessions: [] });
    const room = rooms.get(roomId);
    room.sessions.push(session);
    if (session.roomName) room.name = session.roomName;
  }
  const roomRows = Array.from(rooms.entries())
    .map(([roomId, room]) => ({ name: room.name || roomId, sessions: room.sessions }))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((room) => {
      const roomMetrics = analyticsService.computeMetrics(room.sessions, hintEventsBySession);
      return [room.name, ...SUMMARY_ROOM_COLUMNS.map((label) => metricValue(roomMetrics, label))];
    });

  const exported = now.toLocaleString("en-NZ", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

  return {
    subtitle: `All rooms · All time · Exported ${exported}`,
    tiles: SUMMARY_TILES.map(([label, note]) => ({ label, value: metricValue(metrics, label), note })),
    roomHeaders: ["Room", ...SUMMARY_ROOM_COLUMNS],
    roomRows,
  };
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
    // Already `YYYY-MM-DD` in the operator's local calendar: buildLeaderboard
    // sets it from analyticsService.sessionDateKey. Nothing to trim.
    row.gameDate,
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
async function runExport(options = {}) {
  const now = options.now || new Date();
  const paths = sessionStore.getPaths();
  const workbookPath = path.join(paths.dataFolderPath, WORKBOOK_FILE_NAME);

  // READ EVERYTHING FIRST, BEFORE A SINGLE BYTE IS WRITTEN.
  //
  // sessionStore refuses to reset a journal it cannot parse and raises
  // JOURNAL_CORRUPT instead. If that reaches here, the right outcome is a loud
  // failure with the offending path — NOT a workbook built from the two files
  // that did parse, which would look complete and quietly be missing every
  // game. Because this runs before the workbook is built, the previous export
  // is still on disk and still correct.
  let sessions;
  let hintEvents;
  let staff;
  try {
    [sessions, hintEvents, staff] = await Promise.all([
      sessionStore.readSessions(),
      sessionStore.readHintEvents(),
      sessionStore.readStaff(),
    ]);
  } catch (err) {
    if (err && err.code === "JOURNAL_CORRUPT") {
      const wrapped = new ExcelExportError(
        `The game journal could not be read, so the workbook was not ` +
          `updated: ${err.message}`,
        "JOURNAL_CORRUPT",
        err
      );
      wrapped.filePath = err.filePath || null;
      throw wrapped;
    }
    throw new ExcelExportError(
      `Failed to read the game journal: ${err.message}`,
      "EXPORT_FAILED",
      err
    );
  }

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

  // First, so the workbook opens on it. Same population as the Analytics
  // sheet below: every finished game, unfiltered.
  workbookStyle.addSummarySheet(
    workbook,
    buildSummaryContent(sessions.filter(analyticsService.isFinished), hintEventsBySession, now)
  );

  const sessionsSheet = addTableSheet(
    workbook,
    "Game Sessions",
    GAME_SESSION_COLUMNS,
    sessions,
    ctx
  );

  // Stage 5 made `notes` and `abortReason` real (they were hardcoded "" before
  // it), so the Notes column now routinely holds a sentence a GM typed, and
  // the Hint Sequence column holds an arrow-joined chain of clue labels. Both
  // are wide free text in a fixed-width column; without wrapping, Excel shows
  // the first few words and hides the rest behind the next cell. Nothing about
  // the VALUE changes — this is display only.
  workbookStyle.styleTable(sessionsSheet, {
    tab: workbookStyle.COLOURS.goldStrong,
    wrap: ["Hint Sequence", "Notes", "Abort Reason"],
  });
  workbookStyle.colourResults(sessionsSheet, "Result");
  const hintSheet = addTableSheet(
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
  workbookStyle.styleTable(hintSheet, { tab: workbookStyle.COLOURS.goldStrong, wrap: ["Clue Name", "Clue Text"] });
  const staffSheet = addTableSheet(workbook, "Staff", STAFF_COLUMNS, staff, ctx);
  workbookStyle.styleTable(staffSheet, { tab: workbookStyle.COLOURS.muted });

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
  workbookStyle.styleTable(leaderboard, { tab: workbookStyle.COLOURS.gold });
  workbookStyle.markMedals(leaderboard, "Rank");

  const analytics = workbook.addWorksheet("Analytics");
  analytics.columns = [
    { header: "Metric", key: "Metric", width: 30 },
    { header: "Value", key: "Value", width: 18 },
  ];
  analytics.getRow(1).font = { bold: true };

  // STAGE 7. The values come from the one implementation, over the SAME
  // population the Leaderboard sheet above was built from: every finished game
  // in the journal, unfiltered — All Time, all rooms, all staff.
  //
  // The modal's filters are deliberately NOT applied. Someone who opens
  // ScreenGOD_Data.xlsx expects the whole record; a workbook that silently
  // reflected whatever the last GM had left the Room dropdown set to would be a
  // trap, and a spreadsheet has filters of its own. That is also why the metrics
  // here can differ from the tab on screen — the tab is filtered, this is not.
  const metrics = analyticsService.computeMetrics(
    sessions.filter(analyticsService.isFinished),
    hintEventsBySession
  );
  for (const row of buildAnalyticsRows(metrics)) {
    analytics.addRow(row);
  }
  workbookStyle.styleTable(analytics, { tab: workbookStyle.COLOURS.gold });

  const clues = workbook.addWorksheet("Most Used Clues");
  clues.columns = MOST_USED_CLUES_COLUMNS;
  for (const row of buildMostUsedClueRows(
    sessions.filter(analyticsService.isFinished),
    hintEventsBySession
  )) {
    clues.addRow(row);
  }
  workbookStyle.styleTable(clues, { tab: workbookStyle.COLOURS.gold, wrap: ["Clue"], maxWidth: 70 });
  workbookStyle.markMedals(clues, "Rank");
  workbookStyle.addGoldScale(clues, "Uses");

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
    exportedAt: now.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Serialization — one export at a time, process-wide
// ---------------------------------------------------------------------------
//
// STAGE 7. There are now two triggers: `finalize-session` fires one
// automatically, and the leaderboard modal's Export button fires one on
// demand. They can overlap trivially — a GM who presses Export while saving a
// result on a second control client — and overlapping exports are not merely
// wasteful:
//
//   - two runs would build two temp files and race to `rename` over the same
//     target, and on Windows the loser's rename is exactly the EBUSY this
//     module treats as "Excel has it open", which would report a phantom lock;
//   - `backupIfFirstExportToday` uses the EXISTENCE of the dated backup file as
//     its once-a-day marker, and two runs interleaving between its `existsSync`
//     and its `copyFile` could both decide they were the first.
//
// So every export links onto one promise chain, the same device
// storage/sessionStore.js uses for journal writes. A rejected export must not
// poison the chain for the export queued behind it — which is the whole point,
// since "retry" is precisely "queue another one" — hence the swallowing `.then`
// on the tail that is kept.
let exportQueueTail = Promise.resolve();

/**
 * Regenerate the whole workbook from the journal, serialized against every
 * other export in this process.
 *
 * @param {{ now?: Date }} [options]
 * @returns {Promise<{workbookPath: string, backupPath: string|null,
 *                    sessionCount: number, hintEventCount: number,
 *                    staffCount: number, exportedAt: string}>}
 */
function exportWorkbook(options = {}) {
  const result = exportQueueTail.then(() => runExport(options));
  exportQueueTail = result.then(
    () => undefined,
    () => undefined
  );
  return result;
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
  buildAnalyticsRows,
  buildMostUsedClueRows,
  buildSummaryContent,
  ANALYTICS_METRIC_LABELS: ANALYTICS_METRICS.map(([label]) => label),
  EMPTY_METRIC,
  SHEET_NAMES: [
    "Summary",
    "Game Sessions",
    "Hint Events",
    "Staff",
    "Leaderboard",
    "Analytics",
    "Most Used Clues",
  ],
};
