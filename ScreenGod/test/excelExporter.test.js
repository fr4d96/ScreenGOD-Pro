// Stage 1 exporter tests. The workbook is verified by READING IT BACK with
// exceljs, not by assuming the write worked.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const ExcelJS = require("exceljs");

const sessionStore = require("../storage/sessionStore.js");
const excelExporter = require("../storage/excelExporter.js");

function freshDataFolder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-xlsx-"));
  sessionStore.configure({ dataFolderPath: dir });
  return dir;
}

async function seed() {
  await sessionStore.init();
  await sessionStore.appendStaff({ staffId: "S001", staffName: "Tristan" });
  await sessionStore.appendStaff({ staffId: "S002", staffName: "Sarah", active: false });

  await sessionStore.appendSession({
    sessionId: "SG-20260830-0001",
    roomId: "default",
    roomName: "Default Room",
    gameId: null,
    teamName: "The Keys",
    teamSize: 4,
    staffId: "S001",
    staffName: "Tristan",
    gameDate: "2026-08-30",
    sessionCreatedAt: "2026-08-30T09:58:00.000Z",
    timerStartedAt: "2026-08-30T10:00:00.000Z",
    gameEndedAt: "2026-08-30T10:48:52.000Z",
    result: "ESCAPED",
    completionSeconds: 2932,
    overtimeSeconds: 0,
    officialDurationSeconds: 3600,
    pauseSeconds: 0,
    displayAdjustmentSeconds: 0,
    hintCount: 2,
    aborted: false,
    abortReason: "",
    leaderboardEligible: true,
    notes: "",
  });

  await sessionStore.appendSession({
    sessionId: "SG-20260830-0002",
    roomId: "default",
    roomName: "Default Room",
    gameId: null,
    teamName: "Slowpokes",
    teamSize: 6,
    staffId: "S001",
    staffName: "Tristan",
    gameDate: "2026-08-30",
    sessionCreatedAt: "2026-08-30T11:00:00.000Z",
    timerStartedAt: "2026-08-30T11:02:00.000Z",
    gameEndedAt: "2026-08-30T12:09:43.000Z",
    result: "ESCAPED",
    completionSeconds: 4063,
    overtimeSeconds: 463,
    officialDurationSeconds: 3600,
    pauseSeconds: 300,
    displayAdjustmentSeconds: 60,
    hintCount: 1,
    aborted: false,
    abortReason: "",
    leaderboardEligible: true,
    notes: "Overtime escape",
  });

  await sessionStore.appendHintEvent({
    sessionId: "SG-20260830-0001",
    roomId: "default",
    clueId: 3,
    containerId: 1,
    containerName: "Clock Puzzle",
    clueLabel: "Clock Puzzle",
    clueText: "Look at the hands",
    hintType: "PRESET",
    sentAt: "2026-08-30T10:14:22.000Z",
    elapsedSeconds: 862,
    staffId: "S001",
    staffName: "Tristan",
  });
  await sessionStore.appendHintEvent({
    sessionId: "SG-20260830-0001",
    roomId: "default",
    clueId: 7,
    containerId: 2,
    containerName: "Mirror Puzzle",
    clueLabel: "Mirror Puzzle",
    clueText: "Reflect on it",
    hintType: "CUSTOM",
    sentAt: "2026-08-30T10:25:37.000Z",
    elapsedSeconds: 1537,
    staffId: "S001",
    staffName: "Tristan",
  });
  await sessionStore.appendHintEvent({
    sessionId: "SG-20260830-0002",
    roomId: "default",
    clueId: 3,
    containerId: 1,
    containerName: "Chest Lock",
    clueLabel: "Chest Lock",
    clueText: "",
    hintType: "PRESET",
    sentAt: "2026-08-30T11:44:16.000Z",
    elapsedSeconds: 2536,
    staffId: "S001",
    staffName: "Tristan",
  });
}

function headersOf(sheet) {
  const row = sheet.getRow(1);
  const out = [];
  row.eachCell({ includeEmpty: false }, (cell) => out.push(cell.value));
  return out;
}

test("exportWorkbook writes every sheet, Summary first, with the plan's headers", async () => {
  const dir = freshDataFolder();
  await seed();

  const result = await excelExporter.exportWorkbook();
  assert.equal(result.workbookPath, path.join(dir, "ScreenGOD_Data.xlsx"));
  assert.equal(result.backupPath, null, "nothing to back up on the very first export");
  assert.ok(fs.existsSync(result.workbookPath));

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(result.workbookPath);

  assert.deepEqual(
    workbook.worksheets.map((s) => s.name),
    ["Summary", "Game Sessions", "Hint Events", "Staff", "Leaderboard", "Analytics", "Most Used Clues"]
  );

  // §6
  assert.deepEqual(headersOf(workbook.getWorksheet("Game Sessions")), [
    "Session ID", "Room ID", "Room Name", "Game ID", "Team Name", "Team Size",
    "Staff ID", "Staff Name", "Game Date", "Session Created At",
    "Timer Started At", "Game Ended At", "Result", "Completion Seconds",
    "Completion Time", "Overtime Seconds", "Overtime", "Hint Count",
    "Hint Sequence", "Pause Seconds", "Display Adjustment Seconds", "Aborted",
    "Abort Reason", "Leaderboard Eligible", "Notes",
  ]);

  // §8
  assert.deepEqual(headersOf(workbook.getWorksheet("Hint Events")), [
    "Session ID", "Sequence Number", "Room ID", "Clue ID", "Clue Name",
    "Clue Text", "Hint Type", "Sent At", "Elapsed Seconds", "Elapsed Time",
    "Staff ID", "Staff Name",
  ]);

  // §10
  assert.deepEqual(headersOf(workbook.getWorksheet("Staff")), [
    "Staff ID", "Staff Name", "Active",
  ]);

  // §21
  assert.deepEqual(headersOf(workbook.getWorksheet("Leaderboard")), [
    "Rank", "Team", "Room", "Time", "Hints", "Overtime", "Staff", "Date",
  ]);

  // §22
  assert.deepEqual(headersOf(workbook.getWorksheet("Analytics")), ["Metric", "Value"]);
});

test("exportWorkbook maps camelCase fields onto the human-readable columns", async () => {
  freshDataFolder();
  await seed();
  const { workbookPath } = await excelExporter.exportWorkbook();

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(workbookPath);

  const sessions = workbook.getWorksheet("Game Sessions");
  assert.equal(sessions.rowCount, 3, "header + 2 sessions");

  const first = sessions.getRow(2).values.slice(1);
  assert.equal(first[0], "SG-20260830-0001");
  assert.equal(first[4], "The Keys");
  assert.equal(first[13], 2932);
  assert.equal(first[14], "48:52", "Completion Time is derived, not stored");
  assert.equal(first[16], "00:00", "no overtime");
  assert.equal(first[18], "Clock Puzzle → Mirror Puzzle", "§9 hint sequence summary");
  assert.equal(first[21], "N", "Aborted renders as Y/N");
  assert.equal(first[23], "Y", "Leaderboard Eligible renders as Y/N");

  const second = sessions.getRow(3).values.slice(1);
  assert.equal(second[14], "67:43", "minutes do not wrap at 60");
  assert.equal(second[16], "07:43", "overtime is 67:43 - 60:00");

  const hints = workbook.getWorksheet("Hint Events");
  assert.equal(hints.rowCount, 4, "header + 3 hint events");
  const hint = hints.getRow(2).values.slice(1);
  assert.equal(hint[1], 1, "sequence number");
  assert.equal(hint[4], "Clock Puzzle", "clueLabel feeds the Clue Name column");
  assert.equal(hint[9], "14:22", "Elapsed Time is derived from elapsedSeconds");

  const staff = workbook.getWorksheet("Staff");
  assert.equal(staff.getRow(2).values.slice(1)[2], "Y");
  assert.equal(staff.getRow(3).values.slice(1)[2], "N", "deactivated staff stay listed");
});

test("Leaderboard is ranked by completion seconds ascending; Analytics rows exist", async () => {
  freshDataFolder();
  await seed();
  // A FAILED session and an ineligible one must not appear.
  await sessionStore.appendSession({
    sessionId: "SG-20260830-0003",
    roomName: "Default Room",
    teamName: "Failures",
    result: "FAILED",
    completionSeconds: 100,
    leaderboardEligible: true,
  });
  await sessionStore.appendSession({
    sessionId: "SG-20260830-0004",
    roomName: "Default Room",
    teamName: "Staff Test Run",
    result: "ESCAPED",
    completionSeconds: 10,
    leaderboardEligible: false,
  });

  const { workbookPath } = await excelExporter.exportWorkbook();
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(workbookPath);

  const leaderboard = workbook.getWorksheet("Leaderboard");
  assert.equal(leaderboard.rowCount, 3, "header + 2 eligible escapes");
  assert.deepEqual(leaderboard.getRow(2).values.slice(1, 6), [
    1, "The Keys", "Default Room", "48:52", 2,
  ]);
  assert.deepEqual(leaderboard.getRow(3).values.slice(1, 6), [
    2, "Slowpokes", "Default Room", "67:43", 1,
  ]);

  const analytics = workbook.getWorksheet("Analytics");
  assert.equal(analytics.rowCount, 11, "header + 10 §22 metric rows");
  assert.equal(analytics.getRow(2).getCell(1).value, "Games Played");
  assert.equal(analytics.getRow(11).getCell(1).value, "Average Overtime");
});

test("an empty journal still produces a complete, readable workbook", async () => {
  freshDataFolder();
  await sessionStore.init();

  const { workbookPath } = await excelExporter.exportWorkbook();
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(workbookPath);

  assert.deepEqual(workbook.worksheets.map((s) => s.name), excelExporter.SHEET_NAMES);
  assert.equal(workbook.getWorksheet("Game Sessions").rowCount, 1, "headers only");
});

test("a daily backup is taken once, on the first export of a day", async () => {
  const dir = freshDataFolder();
  await seed();

  const day1 = new Date(2026, 7, 30, 10, 0, 0);
  const first = await excelExporter.exportWorkbook({ now: day1 });
  assert.equal(first.backupPath, null, "no pre-existing workbook to back up");

  const second = await excelExporter.exportWorkbook({ now: day1 });
  assert.equal(
    second.backupPath,
    path.join(dir, "backups", "ScreenGOD_Data_2026-08-30.xlsx")
  );
  assert.ok(fs.existsSync(second.backupPath));

  const third = await excelExporter.exportWorkbook({ now: day1 });
  assert.equal(third.backupPath, null, "already backed up today");

  const nextDay = await excelExporter.exportWorkbook({ now: new Date(2026, 7, 31, 9, 0, 0) });
  assert.equal(
    nextDay.backupPath,
    path.join(dir, "backups", "ScreenGOD_Data_2026-08-31.xlsx")
  );

  assert.deepEqual(fs.readdirSync(path.join(dir, "backups")).sort(), [
    "ScreenGOD_Data_2026-08-30.xlsx",
    "ScreenGOD_Data_2026-08-31.xlsx",
  ]);
});

test("a locked workbook throws a typed WORKBOOK_LOCKED error and leaves the file alone", async () => {
  const dir = freshDataFolder();
  await seed();
  await excelExporter.exportWorkbook();

  const workbookPath = path.join(dir, "ScreenGOD_Data.xlsx");
  const before = fs.readFileSync(workbookPath);

  // Windows surfaces "Excel has this open" as EBUSY/EPERM on the replace.
  const realRename = fsp.rename;
  fsp.rename = async () => {
    const err = new Error("EBUSY: resource busy or locked");
    err.code = "EBUSY";
    throw err;
  };

  try {
    await assert.rejects(() => excelExporter.exportWorkbook(), (err) => {
      assert.ok(err instanceof excelExporter.ExcelExportError);
      assert.equal(err.code, "WORKBOOK_LOCKED");
      assert.equal(err.message, excelExporter.LOCKED_MESSAGE);
      assert.equal(err.cause.code, "EBUSY");
      return true;
    });
  } finally {
    fsp.rename = realRename;
  }

  // No data loss, no debris - the journal still has everything and the old
  // workbook is untouched.
  assert.deepEqual(fs.readFileSync(workbookPath), before);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
  assert.equal((await sessionStore.readSessions()).length, 2);
});

test("formatClock", () => {
  assert.equal(excelExporter.formatClock(0), "00:00");
  assert.equal(excelExporter.formatClock(2932), "48:52");
  assert.equal(excelExporter.formatClock(4063), "67:43");
  assert.equal(excelExporter.formatClock(null), "");
  assert.equal(excelExporter.formatClock(undefined), "");
});

test.after(() => {
  sessionStore.configure({ dataFolderPath: null });
});
