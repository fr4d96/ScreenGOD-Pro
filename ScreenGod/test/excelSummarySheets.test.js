// Stage 7 (LEADERBOARD_PLAN.md) — the summary sheets and the reliability pass.
//
// Everything here is verified by READING THE WORKBOOK BACK with exceljs, not by
// assuming a write worked — the same rule Stage 1's excelExporter.test.js set.
//
// The reliability tests are the point of the file. The plan's whole storage
// design rests on one claim: a locked workbook is a recoverable export failure,
// never data loss. That claim is only worth anything if it is exercised, so the
// lock is INJECTED (EBUSY on fs.promises.rename, exactly as Stage 1 did it,
// because macOS cannot reproduce Windows' mandatory file locking) and the
// previous workbook is compared byte for byte afterwards.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const ExcelJS = require("exceljs");

const sessionStore = require("../storage/sessionStore.js");
const excelExporter = require("../storage/excelExporter.js");
const analyticsService = require("../analytics/analyticsService.js");
const sessionHandlers = require("../ipc/sessionHandlers.js");

function freshDataFolder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-stage7-"));
  sessionStore.configure({ dataFolderPath: dir });
  return dir;
}

// ---------------------------------------------------------------------------
// The fixture
// ---------------------------------------------------------------------------
//
// Chosen so every §22 row has a non-degenerate answer AND every exclusion rule
// is exercised at least once:
//
//   0001 ESCAPED   eligible    2932s  0 overtime   2 hints
//   0002 ESCAPED   eligible    4063s  463 overtime 1 hint    (overtime escape)
//   0003 ESCAPED   eligible    2100s  0 overtime   0 hints   (no-hint escape)
//   0004 FAILED    eligible    3600s               3 hints   (eligible FAILED —
//                                                   Stage 5 saves it that way;
//                                                   it must NOT rank)
//   0005 ABORTED   ineligible                      0 hints   (out of the
//                                                   escape-rate denominator)
//   0006 ESCAPED   INELIGIBLE     0s               0 hints   (orphan-recovered:
//                                                   counts toward escape rate,
//                                                   never toward a median)
//   0007 IN_PROGRESS                                          (never a data point)

function session(overrides) {
  return {
    roomId: "default",
    roomName: "Default Room",
    gameId: null,
    teamName: "Team",
    teamSize: 4,
    staffId: "S001",
    staffName: "Tristan",
    officialDurationSeconds: 3600,
    pauseSeconds: 0,
    displayAdjustmentSeconds: 0,
    overtimeSeconds: 0,
    aborted: false,
    abortReason: null,
    notes: "",
    ...overrides,
  };
}

async function seed() {
  await sessionStore.init();
  await sessionStore.appendStaff({ staffId: "S001", staffName: "Tristan" });

  await sessionStore.appendSession(
    session({
      sessionId: "SG-20260901-0001",
      teamName: "The Keys",
      gameDate: "2026-09-01",
      sessionCreatedAt: "2026-09-01T09:58:00.000Z",
      timerStartedAt: "2026-09-01T10:00:00.000Z",
      gameEndedAt: "2026-09-01T10:48:52.000Z",
      result: "ESCAPED",
      completionSeconds: 2932,
      hintCount: 2,
      leaderboardEligible: true,
      notes: "Clean run, no issues.",
    })
  );

  await sessionStore.appendSession(
    session({
      sessionId: "SG-20260901-0002",
      teamName: "Slowpokes",
      gameDate: "2026-09-01",
      sessionCreatedAt: "2026-09-01T11:00:00.000Z",
      timerStartedAt: "2026-09-01T11:02:00.000Z",
      gameEndedAt: "2026-09-01T12:09:43.000Z",
      result: "ESCAPED",
      completionSeconds: 4063,
      overtimeSeconds: 463,
      pauseSeconds: 300,
      displayAdjustmentSeconds: 60,
      hintCount: 1,
      leaderboardEligible: true,
      notes: "Let them run over — birthday group.",
    })
  );

  await sessionStore.appendSession(
    session({
      sessionId: "SG-20260901-0003",
      teamName: "Naturals",
      gameDate: "2026-09-01",
      sessionCreatedAt: "2026-09-01T13:00:00.000Z",
      timerStartedAt: "2026-09-01T13:01:00.000Z",
      gameEndedAt: "2026-09-01T13:36:00.000Z",
      result: "ESCAPED",
      completionSeconds: 2100,
      hintCount: 0,
      leaderboardEligible: true,
    })
  );

  await sessionStore.appendSession(
    session({
      sessionId: "SG-20260901-0004",
      teamName: "So Close",
      gameDate: "2026-09-01",
      sessionCreatedAt: "2026-09-01T14:00:00.000Z",
      timerStartedAt: "2026-09-01T14:01:00.000Z",
      gameEndedAt: "2026-09-01T15:01:00.000Z",
      result: "FAILED",
      completionSeconds: 3600,
      hintCount: 3,
      // Stage 5 saves a FAILED game ELIGIBLE — the flag means "played fairly",
      // not "rank it". If the two gates were ever collapsed into one, this row
      // would appear on the Leaderboard sheet and this fixture would catch it.
      leaderboardEligible: true,
      notes: "Ran out of time on the final safe.",
    })
  );

  await sessionStore.appendSession(
    session({
      sessionId: "SG-20260901-0005",
      teamName: "Walkouts",
      gameDate: "2026-09-01",
      sessionCreatedAt: "2026-09-01T16:00:00.000Z",
      timerStartedAt: "2026-09-01T16:01:00.000Z",
      gameEndedAt: "2026-09-01T16:11:00.000Z",
      result: "ABORTED",
      completionSeconds: 600,
      hintCount: 0,
      aborted: true,
      abortReason: "Player felt unwell",
      leaderboardEligible: false,
      notes: "Refunded at the desk.",
    })
  );

  await sessionStore.appendSession(
    session({
      sessionId: "SG-20260901-0006",
      teamName: "Recovered",
      gameDate: "2026-09-01",
      sessionCreatedAt: "2026-09-01T17:00:00.000Z",
      timerStartedAt: "2026-09-01T17:01:00.000Z",
      gameEndedAt: null,
      result: "ESCAPED",
      completionSeconds: 0,
      hintCount: 0,
      // Forced false by Stage 5's orphan path: the clock was never stopped, so
      // this escape must never be ranked against timed games.
      leaderboardEligible: false,
      abortReason: null,
      notes: "App closed during game",
    })
  );

  await sessionStore.appendSession(
    session({
      sessionId: "SG-20260901-0007",
      teamName: "Playing Now",
      gameDate: "2026-09-01",
      sessionCreatedAt: "2026-09-01T18:00:00.000Z",
      timerStartedAt: "2026-09-01T18:01:00.000Z",
      gameEndedAt: null,
      result: "IN_PROGRESS",
      completionSeconds: 0,
      hintCount: 0,
      leaderboardEligible: false,
    })
  );

  // Hints. 0001 gets two, 0002 one, 0004 three (one of them a re-show of the
  // same clue, which counts again per the plan's hint-counting decision).
  const hints = [
    ["SG-20260901-0001", 1, "Ledger", "Check the ledger's last page", "PRESET"],
    ["SG-20260901-0001", 2, "Vault Door", "Try the four digits in reverse", "CUSTOM"],
    ["SG-20260901-0002", 1, "Ledger", "Check the ledger's last page", "PRESET"],
    ["SG-20260901-0004", 1, "Ledger", "Check the ledger's last page", "PRESET"],
    ["SG-20260901-0004", 2, "Safe", "The dial only turns one way", "PRESET"],
    ["SG-20260901-0004", 3, "Safe", "The dial only turns one way", "PRESET"],
  ];
  for (const [sessionId, sequenceNumber, containerName, clueLabel, hintType] of hints) {
    await sessionStore.appendHintEvent({
      sessionId,
      sequenceNumber,
      roomId: "default",
      clueId: sequenceNumber,
      containerId: 1,
      containerName,
      clueLabel,
      clueText: clueLabel,
      hintType,
      sentAt: "2026-09-01T10:14:22.000Z",
      elapsedSeconds: 862,
      staffId: "S001",
      staffName: "Tristan",
    });
  }
}

async function readWorkbook(workbookPath) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(workbookPath);
  return workbook;
}

/** `{ "Games Played": 6, ... }` from the Analytics sheet as written. */
function analyticsMap(workbook) {
  const sheet = workbook.getWorksheet("Analytics");
  const out = {};
  for (let row = 2; row <= sheet.rowCount; row += 1) {
    out[sheet.getRow(row).getCell(1).value] = sheet.getRow(row).getCell(2).value;
  }
  return out;
}

/** The metrics the service computes over the same unfiltered population. */
async function expectedMetrics() {
  const sessions = await sessionStore.readSessions();
  const hintEvents = await sessionStore.readHintEvents();
  return analyticsService.computeMetrics(
    sessions.filter(analyticsService.isFinished),
    analyticsService.groupHintEventsBySession(hintEvents)
  );
}

// ---------------------------------------------------------------------------
// 1. The Analytics sheet
// ---------------------------------------------------------------------------

test("every §22 Analytics row is populated, and matches computeMetrics", async () => {
  freshDataFolder();
  await seed();

  const { workbookPath } = await excelExporter.exportWorkbook();
  const values = analyticsMap(await readWorkbook(workbookPath));
  const m = await expectedMetrics();

  // Nothing is blank any more. This is the assertion Stage 1 could not make.
  assert.equal(Object.keys(values).length, 10);
  for (const [label, value] of Object.entries(values)) {
    assert.notEqual(value, "", `${label} is still blank`);
    assert.notEqual(value, null, `${label} is still blank`);
  }

  // Row by row, against the service rather than against restated arithmetic —
  // if the exporter and the modal ever disagree, that is the bug this catches.
  assert.equal(values["Games Played"], m.gamesPlayed);
  assert.equal(values["Escaped"], m.escapedCount);
  assert.equal(values["Failed"], m.failedCount);
  assert.equal(values["Aborted"], m.abortedCount);
  assert.equal(values["Escape Rate"], `${m.escapeRate}%`);
  assert.equal(
    values["Median Completion Time"],
    excelExporter.formatClock(m.medianCompletionSeconds)
  );
  assert.equal(values["Average Hints Per Game"], m.averageHintsPerGame);
  assert.equal(values["No-Hint Escapes"], m.noHintEscapes);
  assert.equal(values["Overtime Escapes"], m.overtimeGameCount);
  assert.equal(
    values["Average Overtime"],
    excelExporter.formatClock(m.averageOvertimeSeconds)
  );

  // And the actual numbers, spelled out, so a change to the service that also
  // changes the exporter cannot make the comparisons above pass vacuously.
  assert.equal(values["Games Played"], 6, "the IN_PROGRESS game is not a data point");
  assert.equal(values["Escaped"], 4);
  assert.equal(values["Failed"], 1);
  assert.equal(values["Aborted"], 1);
  // 4 escapes / (4 escapes + 1 failure) — the abort is NOT in the denominator.
  assert.equal(values["Escape Rate"], "80%");
  // Over the three ELIGIBLE escapes only: 2100, 2932, 4063 -> 2932.
  // The ineligible orphan-recovered 0 would have dragged this to 2516.
  assert.equal(values["Median Completion Time"], "48:52");
  // Over escapes + failures = 5 games, 6 hints -> 1.2.
  assert.equal(values["Average Hints Per Game"], 1.2);
  // Escapes with no hints: Naturals and the recovered orphan.
  assert.equal(values["No-Hint Escapes"], 2);
  assert.equal(values["Overtime Escapes"], 1);
  assert.equal(values["Average Overtime"], "07:43");
});

test("Analytics values are em dashes, never NaN or a misleading zero, on an empty journal", async () => {
  freshDataFolder();
  await sessionStore.init();

  const { workbookPath } = await excelExporter.exportWorkbook();
  const workbook = await readWorkbook(workbookPath);
  const values = analyticsMap(workbook);

  // Counts are genuine zeroes — "0 games played" is a fact.
  assert.equal(values["Games Played"], 0);
  assert.equal(values["Escaped"], 0);
  assert.equal(values["No-Hint Escapes"], 0);
  assert.equal(values["Overtime Escapes"], 0);

  // Averages, medians and rates over nothing are NOT zero. "0% escape rate"
  // would read as "nobody escaped" when the truth is "no games".
  assert.equal(values["Escape Rate"], excelExporter.EMPTY_METRIC);
  assert.equal(values["Median Completion Time"], excelExporter.EMPTY_METRIC);
  assert.equal(values["Average Hints Per Game"], excelExporter.EMPTY_METRIC);
  assert.equal(values["Average Overtime"], excelExporter.EMPTY_METRIC);

  // Still a complete, readable workbook: every sheet, all with their headers.
  assert.deepEqual(
    workbook.worksheets.map((s) => s.name),
    excelExporter.SHEET_NAMES
  );
  for (const name of excelExporter.SHEET_NAMES) {
    assert.ok(workbook.getWorksheet(name).getRow(1).getCell(1).value, name);
  }
  assert.equal(workbook.getWorksheet("Game Sessions").rowCount, 1);
  assert.equal(workbook.getWorksheet("Leaderboard").rowCount, 1);
  assert.equal(workbook.getWorksheet("Analytics").rowCount, 11);
});

test("buildAnalyticsRows keeps §22's labels and order", async () => {
  freshDataFolder();
  await seed();
  const rows = excelExporter.buildAnalyticsRows(await expectedMetrics());

  assert.deepEqual(
    rows.map(([label]) => label),
    [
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
    ]
  );
});

// ---------------------------------------------------------------------------
// 2. Notes and Abort Reason (Stage 5 made these real)
// ---------------------------------------------------------------------------

test("Notes and Abort Reason round-trip into their own columns", async () => {
  freshDataFolder();
  await seed();

  const { workbookPath } = await excelExporter.exportWorkbook();
  const sheet = (await readWorkbook(workbookPath)).getWorksheet("Game Sessions");

  const headers = sheet.getRow(1).values.slice(1);
  const notesColumn = headers.indexOf("Notes") + 1;
  const abortColumn = headers.indexOf("Abort Reason") + 1;
  const abortedColumn = headers.indexOf("Aborted") + 1;
  assert.ok(notesColumn > 0 && abortColumn > 0);

  const byId = new Map();
  for (let row = 2; row <= sheet.rowCount; row += 1) {
    byId.set(sheet.getRow(row).getCell(1).value, sheet.getRow(row));
  }

  // A note the GM typed reaches the Notes column verbatim — not truncated, not
  // in the wrong column, not swallowed by the Abort Reason beside it.
  assert.equal(
    byId.get("SG-20260901-0001").getCell(notesColumn).value,
    "Clean run, no issues."
  );
  assert.equal(
    byId.get("SG-20260901-0002").getCell(notesColumn).value,
    "Let them run over — birthday group."
  );
  assert.equal(
    byId.get("SG-20260901-0004").getCell(notesColumn).value,
    "Ran out of time on the final safe."
  );

  // An abort carries BOTH, in their separate columns, and reads Y for Aborted.
  const abort = byId.get("SG-20260901-0005");
  assert.equal(abort.getCell(abortColumn).value, "Player felt unwell");
  assert.equal(abort.getCell(notesColumn).value, "Refunded at the desk.");
  assert.equal(abort.getCell(abortedColumn).value, "Y");

  // A non-abort's Abort Reason is empty rather than "null" as text, and its
  // Notes are still its own.
  const escape = byId.get("SG-20260901-0001");
  assert.ok(
    escape.getCell(abortColumn).value === null ||
      escape.getCell(abortColumn).value === undefined ||
      escape.getCell(abortColumn).value === "",
    `a non-abort's Abort Reason should be blank, got ${JSON.stringify(
      escape.getCell(abortColumn).value
    )}`
  );
  assert.equal(escape.getCell(abortedColumn).value, "N");

  // A session with no note at all leaves a blank cell, not the string "".
  const blank = byId.get("SG-20260901-0003").getCell(notesColumn).value;
  assert.ok(blank === null || blank === undefined || blank === "");
});

// ---------------------------------------------------------------------------
// 3. The Leaderboard sheet matches buildLeaderboard
// ---------------------------------------------------------------------------

test("the Leaderboard sheet matches buildLeaderboard in membership and order", async () => {
  freshDataFolder();
  await seed();

  const { workbookPath } = await excelExporter.exportWorkbook();
  const sheet = (await readWorkbook(workbookPath)).getWorksheet("Leaderboard");

  const sessions = await sessionStore.readSessions();
  const hintEvents = await sessionStore.readHintEvents();
  const expected = analyticsService.buildLeaderboard(
    sessions.filter(analyticsService.isFinished),
    analyticsService.groupHintEventsBySession(hintEvents)
  );

  assert.equal(sheet.rowCount, expected.length + 1, "header + every ranked row");

  expected.forEach((row, index) => {
    const cells = sheet.getRow(index + 2).values.slice(1);
    assert.deepEqual(
      cells,
      [
        row.rank,
        row.teamName,
        row.roomName,
        excelExporter.formatClock(row.completionSeconds),
        row.hints,
        excelExporter.formatClock(row.overtimeSeconds),
        row.staffName,
        row.gameDate,
      ],
      `row ${index + 1}`
    );
  });

  // Spelled out, so the comparison above cannot pass on two matching bugs.
  assert.deepEqual(
    expected.map((row) => row.teamName),
    ["Naturals", "The Keys", "Slowpokes"]
  );
  // Absent, each for its own reason: an eligible FAILED game, an abort, an
  // ineligible (orphan-recovered) escape, and a game still being played.
  const teams = expected.map((row) => row.teamName);
  for (const excluded of ["So Close", "Walkouts", "Recovered", "Playing Now"]) {
    assert.ok(!teams.includes(excluded), `${excluded} must not rank`);
  }
});

test("the sheet's Date column is the operator's local day, not a UTC slice", async () => {
  const dir = freshDataFolder();
  await sessionStore.init();

  // Stage 6 hit this for real: a game created at 22:31Z recorded 2026-09-02.
  // Slicing `sessionCreatedAt` to ten characters would say 2026-09-01, which is
  // the wrong day for every evening game in this timezone.
  await sessionStore.appendSession(
    session({
      sessionId: "SG-20260902-0001",
      teamName: "Late Shift",
      gameDate: "2026-09-02",
      sessionCreatedAt: "2026-09-01T22:31:00.000Z",
      timerStartedAt: "2026-09-01T22:33:00.000Z",
      gameEndedAt: "2026-09-01T23:20:00.000Z",
      result: "ESCAPED",
      completionSeconds: 2820,
      hintCount: 0,
      leaderboardEligible: true,
    })
  );

  const { workbookPath } = await excelExporter.exportWorkbook();
  const workbook = await readWorkbook(workbookPath);

  const leaderboardDate = workbook
    .getWorksheet("Leaderboard")
    .getRow(2)
    .getCell(8).value;
  assert.equal(leaderboardDate, "2026-09-02");
  assert.notEqual(leaderboardDate, "2026-09-01", "an ISO slice would say this");

  const headers = workbook.getWorksheet("Game Sessions").getRow(1).values.slice(1);
  const gameDateColumn = headers.indexOf("Game Date") + 1;
  assert.equal(
    workbook.getWorksheet("Game Sessions").getRow(2).getCell(gameDateColumn).value,
    "2026-09-02"
  );
  assert.ok(fs.existsSync(path.join(dir, "ScreenGOD_Data.xlsx")));
});

// ---------------------------------------------------------------------------
// 4. The reliability pass — a locked workbook
// ---------------------------------------------------------------------------
//
// FAULT INJECTION, NOT A REAL EXCEL LOCK. macOS uses advisory locking, so a
// file opened by another process here is still renameable; Windows' mandatory
// locking is what produces the EBUSY/EPERM this code path exists for. Injecting
// the error on fs.promises.rename reproduces the exact failure shape the app
// would see, and is what Stage 1 did too — but the real thing still has to be
// tried once on the Windows target before shipping.

function injectRenameError(code) {
  const real = fsp.rename;
  fsp.rename = async () => {
    const err = new Error(`${code}: injected by the Stage 7 test suite`);
    err.code = code;
    throw err;
  };
  return () => {
    fsp.rename = real;
  };
}

test("a locked workbook raises WORKBOOK_LOCKED and leaves the previous file byte-identical", async () => {
  const dir = freshDataFolder();
  await seed();

  // A good workbook first — this is the file that must survive.
  await excelExporter.exportWorkbook();
  const workbookPath = path.join(dir, "ScreenGOD_Data.xlsx");
  const before = fs.readFileSync(workbookPath);
  const journalsBefore = {
    sessions: fs.readFileSync(path.join(dir, "sessions.json")),
    hintEvents: fs.readFileSync(path.join(dir, "hint-events.json")),
    staff: fs.readFileSync(path.join(dir, "staff.json")),
  };

  // Now add a game the failed export will NOT be able to write, so we can also
  // prove the old workbook was left alone rather than half-updated.
  await sessionStore.appendSession(
    session({
      sessionId: "SG-20260901-0008",
      teamName: "Locked Out",
      gameDate: "2026-09-01",
      sessionCreatedAt: "2026-09-01T19:00:00.000Z",
      timerStartedAt: "2026-09-01T19:01:00.000Z",
      gameEndedAt: "2026-09-01T19:31:00.000Z",
      result: "ESCAPED",
      completionSeconds: 1800,
      hintCount: 0,
      leaderboardEligible: true,
    })
  );
  const sessionsAfterAppend = fs.readFileSync(path.join(dir, "sessions.json"));

  for (const code of ["EBUSY", "EPERM", "EACCES"]) {
    const restore = injectRenameError(code);
    try {
      await assert.rejects(
        () => excelExporter.exportWorkbook(),
        (err) => {
          assert.ok(err instanceof excelExporter.ExcelExportError);
          assert.equal(err.code, "WORKBOOK_LOCKED");
          // The plan's §23.2 wording, unchanged.
          assert.equal(err.message, excelExporter.LOCKED_MESSAGE);
          assert.match(err.message, /open in another program/);
          assert.equal(err.cause.code, code);
          return true;
        }
      );
    } finally {
      restore();
    }
  }

  // THE CLAIM UNDER TEST: the previous valid workbook survives, byte for byte.
  // This is what write-temp-then-rename is for.
  assert.deepEqual(fs.readFileSync(workbookPath), before);

  // No debris beside it.
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);

  // AND THE POINT OF THE WHOLE DESIGN: the journals are untouched by the
  // export, so the game it could not write is not lost. It is simply not in
  // the workbook yet.
  //
  // hint-events.json and staff.json are compared against the snapshot taken
  // before the failures. sessions.json cannot be — a game was deliberately
  // appended in between — so it is compared against a snapshot taken after
  // that append and before the failed exports, and then checked for the game
  // itself.
  assert.deepEqual(
    fs.readFileSync(path.join(dir, "hint-events.json")),
    journalsBefore.hintEvents
  );
  assert.deepEqual(
    fs.readFileSync(path.join(dir, "staff.json")),
    journalsBefore.staff
  );
  assert.deepEqual(fs.readFileSync(path.join(dir, "sessions.json")), sessionsAfterAppend);
  assert.ok(
    !journalsBefore.sessions.includes("SG-20260901-0008"),
    "sanity: that game really was added after the first snapshot"
  );
  const sessions = await sessionStore.readSessions();
  assert.ok(
    sessions.some((s) => s.sessionId === "SG-20260901-0008"),
    "the game the export could not write is still in the journal"
  );
});

test("retrying after a locked export is just calling it again, and it fully catches up", async () => {
  const dir = freshDataFolder();
  await seed();
  await excelExporter.exportWorkbook();

  await sessionStore.appendSession(
    session({
      sessionId: "SG-20260901-0009",
      teamName: "Second Attempt",
      gameDate: "2026-09-01",
      sessionCreatedAt: "2026-09-01T20:00:00.000Z",
      timerStartedAt: "2026-09-01T20:01:00.000Z",
      gameEndedAt: "2026-09-01T20:21:00.000Z",
      result: "ESCAPED",
      completionSeconds: 1200,
      hintCount: 0,
      leaderboardEligible: true,
    })
  );

  const restore = injectRenameError("EBUSY");
  await assert.rejects(() => excelExporter.exportWorkbook());
  restore();

  // No bookkeeping, no partial state: the workbook is rebuilt whole, so the
  // retry produces exactly what the first attempt would have.
  const { workbookPath } = await excelExporter.exportWorkbook();
  const sheet = (await readWorkbook(workbookPath)).getWorksheet("Leaderboard");
  assert.equal(sheet.getRow(2).getCell(2).value, "Second Attempt");
  assert.equal(sheet.getRow(2).getCell(4).value, "20:00");
  assert.ok(fs.existsSync(path.join(dir, "ScreenGOD_Data.xlsx")));
});

// ---------------------------------------------------------------------------
// 5. A corrupt journal
// ---------------------------------------------------------------------------

test("a corrupt journal fails the export loudly instead of writing a half-empty workbook", async () => {
  const dir = freshDataFolder();
  await seed();

  const { workbookPath } = await excelExporter.exportWorkbook();
  const before = fs.readFileSync(workbookPath);
  const goodSessions = (await readWorkbook(workbookPath)).getWorksheet(
    "Game Sessions"
  ).rowCount;
  assert.equal(goodSessions, 8, "header + 7 sessions");

  // Truncate hint-events.json the way a half-finished hand edit would.
  fs.writeFileSync(path.join(dir, "hint-events.json"), '{"schemaVersion": 1, "hintEv');

  await assert.rejects(
    () => excelExporter.exportWorkbook(),
    (err) => {
      assert.ok(err instanceof excelExporter.ExcelExportError);
      assert.equal(err.code, "JOURNAL_CORRUPT");
      assert.match(err.message, /could not be read/);
      // WHICH file, so the GM can go and look at it.
      assert.match(err.message, /hint-events\.json/);
      assert.ok(err.filePath && err.filePath.endsWith("hint-events.json"));
      return true;
    }
  );

  // The previous workbook is still the previous workbook — NOT a fresh one
  // with an empty Hint Events sheet, which would look complete and be wrong.
  assert.deepEqual(fs.readFileSync(workbookPath), before);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);

  // And the corrupt file itself was not touched, so it can be recovered.
  assert.equal(
    fs.readFileSync(path.join(dir, "hint-events.json"), "utf8"),
    '{"schemaVersion": 1, "hintEv'
  );
});

// ---------------------------------------------------------------------------
// 6. The daily backup, now that exports are frequent
// ---------------------------------------------------------------------------

test("the daily backup fires once per day however many exports run", async () => {
  const dir = freshDataFolder();
  await seed();
  const backups = path.join(dir, "backups");

  const day = new Date(2026, 8, 1, 10, 0, 0); // 1 Sep 2026, local
  assert.equal(
    (await excelExporter.exportWorkbook({ now: day })).backupPath,
    null,
    "nothing to back up before a workbook exists"
  );

  // Ten exports in one day — what a busy shift now looks like with a finalize
  // trigger AND an Export button.
  const paths = [];
  for (let i = 0; i < 10; i += 1) {
    paths.push(
      (await excelExporter.exportWorkbook({ now: new Date(2026, 8, 1, 11 + i) }))
        .backupPath
    );
  }

  const taken = paths.filter(Boolean);
  assert.equal(taken.length, 1, "exactly one backup across ten exports");
  assert.equal(
    taken[0],
    path.join(backups, "ScreenGOD_Data_2026-09-01.xlsx")
  );

  // The next day takes exactly one more.
  const nextDay = await excelExporter.exportWorkbook({
    now: new Date(2026, 8, 2, 9, 0, 0),
  });
  assert.equal(nextDay.backupPath, path.join(backups, "ScreenGOD_Data_2026-09-02.xlsx"));
  await excelExporter.exportWorkbook({ now: new Date(2026, 8, 2, 12, 0, 0) });

  assert.deepEqual(fs.readdirSync(backups).sort(), [
    "ScreenGOD_Data_2026-09-01.xlsx",
    "ScreenGOD_Data_2026-09-02.xlsx",
  ]);
});

// ---------------------------------------------------------------------------
// 7. Serialization
// ---------------------------------------------------------------------------

test("concurrent exports are serialized, and cannot double-take the daily backup", async () => {
  const dir = freshDataFolder();
  await seed();
  const backups = path.join(dir, "backups");
  const day = new Date(2026, 8, 1, 10, 0, 0);

  await excelExporter.exportWorkbook({ now: day }); // create the workbook

  // The realistic race: a finalize-triggered export and a button-triggered one
  // fired in the same tick. Without the queue these would both build a temp
  // file, both race to rename over the same target, and both decide they were
  // the first export of the day.
  const results = await Promise.all([
    excelExporter.exportWorkbook({ now: day }),
    excelExporter.exportWorkbook({ now: day }),
    excelExporter.exportWorkbook({ now: day }),
  ]);

  assert.equal(
    results.filter((r) => r.backupPath).length,
    1,
    "only one of three simultaneous exports takes the daily backup"
  );
  assert.deepEqual(fs.readdirSync(backups), ["ScreenGOD_Data_2026-09-01.xlsx"]);

  // All three succeeded and the workbook is intact and readable.
  results.forEach((r) => assert.equal(r.sessionCount, 7));
  const workbook = await readWorkbook(path.join(dir, "ScreenGOD_Data.xlsx"));
  assert.deepEqual(
    workbook.worksheets.map((s) => s.name),
    excelExporter.SHEET_NAMES
  );
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
});

test("a failed export does not poison the queue for the export behind it", async () => {
  freshDataFolder();
  await seed();
  await excelExporter.exportWorkbook();

  const restore = injectRenameError("EBUSY");
  const failing = excelExporter.exportWorkbook();
  // Queued behind the failure, and only allowed to run once the lock is gone.
  const following = failing.catch(() => {}).then(() => {
    restore();
    return excelExporter.exportWorkbook();
  });

  await assert.rejects(() => failing);
  const result = await following;
  assert.ok(result.workbookPath);
  assert.equal(result.sessionCount, 7);
});

// ---------------------------------------------------------------------------
// 8. The handler wrapper — an export failure is a value, never a throw
// ---------------------------------------------------------------------------

test("runWorkbookExport turns every failure into an outcome and never throws", async () => {
  freshDataFolder();
  await seed();

  const ok = await sessionHandlers.runWorkbookExport("manual");
  assert.equal(ok.ok, true);
  assert.equal(ok.trigger, "manual");
  assert.equal(ok.sessionCount, 7);
  assert.equal(ok.hintEventCount, 6);
  assert.ok(ok.workbookPath.endsWith("ScreenGOD_Data.xlsx"));

  const restore = injectRenameError("EBUSY");
  const locked = await sessionHandlers.runWorkbookExport("finalize");
  restore();

  assert.equal(locked.ok, false);
  assert.equal(locked.trigger, "finalize");
  assert.equal(locked.code, "WORKBOOK_LOCKED");
  assert.equal(locked.error, excelExporter.LOCKED_MESSAGE);
  // The fact that makes this recoverable, carried on the outcome so no UI has
  // to remember to say it.
  assert.equal(locked.dataSafe, true);
});

test("the export-workbook channel is registered and resolves rather than rejecting", async () => {
  freshDataFolder();
  await seed();

  const handler = sessionHandlers.invokeHandlers["export-workbook"];
  assert.equal(typeof handler, "function", "the channel must exist in the map");

  const restore = injectRenameError("EPERM");
  const outcome = await handler();
  restore();
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "WORKBOOK_LOCKED");

  const good = await handler();
  assert.equal(good.ok, true);
  assert.equal(good.trigger, "manual");
});

test.after(() => {
  sessionStore.configure({ dataFolderPath: null });
});

test("the Most Used Clues sheet is written, over finished games only", async () => {
  freshDataFolder();
  await seed();

  const { workbookPath } = await excelExporter.exportWorkbook();
  const sheet = (await readWorkbook(workbookPath)).getWorksheet("Most Used Clues");

  assert.deepEqual(sheet.getRow(1).values.slice(1), ["Room", "Rank", "Clue", "Uses", "Games", "% of Games"]);
  const body = [];
  sheet.eachRow((row, number) => {
    if (number > 1) body.push(row.values.slice(1));
  });
  // Six finished games in Default Room; 0007 is still in progress and is not
  // in the denominator, as on the leaderboard.
  assert.deepEqual(body, [
    ["Default Room", 1, "Ledger — Check the ledger's last page", 3, 3, "50%"],
    ["Default Room", 2, "Safe — The dial only turns one way", 2, 1, "16.7%"],
    ["Default Room", 3, "Vault Door — Try the four digits in reverse", 1, 1, "16.7%"],
  ]);
});

test("the Summary sheet opens the workbook, and its tiles match the Analytics sheet", async () => {
  freshDataFolder();
  await seed();

  const { workbookPath } = await excelExporter.exportWorkbook();
  const workbook = await readWorkbook(workbookPath);
  assert.equal(workbook.worksheets[0].name, "Summary");

  const analytics = new Map();
  workbook.getWorksheet("Analytics").eachRow((row, n) => {
    if (n > 1) analytics.set(row.getCell(1).value, row.getCell(2).value);
  });

  const summary = workbook.getWorksheet("Summary");
  const labels = ["Games Played", "Escape Rate", "Median Completion Time", "Average Hints Per Game", "No-Hint Escapes", "Aborted"];
  for (const label of labels) {
    let found = null;
    summary.eachRow((row, n) => {
      row.eachCell((cell, col) => {
        if (cell.value === label.toUpperCase()) found = summary.getRow(n + 1).getCell(col).value;
      });
    });
    assert.equal(found, analytics.get(label), label);
  }
});

test("the Summary's by-room table has one row per room with that room's numbers", () => {
  const sessions = [
    { sessionId: "a", roomId: "gh", roomName: "GH", result: "ESCAPED", completionSeconds: 3000, leaderboardEligible: true },
    { sessionId: "b", roomId: "gh", roomName: "GH", result: "FAILED" },
    { sessionId: "c", roomId: "jp", roomName: "JP", result: "ABORTED", aborted: true },
  ];
  const content = excelExporter.buildSummaryContent(sessions, new Map(), new Date(2026, 9, 29, 13, 55));

  assert.equal(content.roomHeaders[0], "Room");
  assert.deepEqual(content.roomRows.map((r) => r.slice(0, 5)), [
    ["GH", 2, 1, 1, 0],
    ["JP", 1, 0, 0, 1],
  ]);
  assert.match(content.subtitle, /^All rooms · All time · Exported 29 Oct 2026/);
  assert.equal(content.tiles[0].value, 3);
});

test("the data sheets keep their header on row 1, under the dark-and-gold band", async () => {
  freshDataFolder();
  await seed();

  const { workbookPath } = await excelExporter.exportWorkbook();
  const workbook = await readWorkbook(workbookPath);

  for (const name of excelExporter.SHEET_NAMES.filter((n) => n !== "Summary")) {
    const header = workbook.getWorksheet(name).getRow(1).getCell(1);
    assert.equal(header.fill.fgColor.argb, "FF1A1713", name);
    assert.equal(header.font.color.argb, "FFD6A84C", name);
  }
  assert.equal(workbook.getWorksheet("Game Sessions").getRow(1).getCell(1).value, "Session ID");

  // Results read at a glance: the escaped game's cell is green, not just text.
  const sessions = workbook.getWorksheet("Game Sessions");
  const resultCol = sessions.getRow(1).values.indexOf("Result");
  let escapedFill = null;
  sessions.eachRow((row, n) => {
    if (n > 1 && row.getCell(resultCol).value === "ESCAPED") escapedFill = row.getCell(resultCol).fill.fgColor.argb;
  });
  assert.equal(escapedFill, "FFE3F1E9");
});

test("Most Used Clues shades Uses with a colour scale, never an extension data bar", async () => {
  freshDataFolder();
  await seed();

  const { workbookPath } = await excelExporter.exportWorkbook();
  const sheet = (await readWorkbook(workbookPath)).getWorksheet("Most Used Clues");
  const rules = sheet.conditionalFormattings.flatMap((cf) => cf.rules.map((r) => r.type));
  assert.deepEqual(rules, ["colorScale"]);
});
