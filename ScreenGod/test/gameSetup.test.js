// Stage 3 tests: the staff manager and the Start Game dialog's values.
//
// Three halves, matching where the work actually lives:
//
//   1. control_section/gameDetails.js - the pure rules the dialog and the
//      session service SHARE. Team Name and Game Master required, Team Size
//      optional and stored as null when blank. A dual-mode file (a <script> in
//      the browser, a CommonJS module here), so the rules can be tested without
//      a DOM.
//
//   2. analytics/staffService.js - add / deactivate over Stage 1's
//      sessionStore, pointed at a temp folder. This is where "a deactivated
//      Game Master must not appear in the dropdown" is actually decided.
//
//   3. The values reaching a permanent session record, driven through the real
//      gameSessionService with an injected clock.
//
// Nothing here loads Electron: every module resolves sessionStore and
// fileManager lazily and `configure()` replaces both.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const rules = require("../control_section/gameDetails.js");
const staffService = require("../analytics/staffService.js");
const service = require("../analytics/gameSessionService.js");
const sessionStore = require("../storage/sessionStore.js");

const MINUTE = 60 * 1000;

// ---------------------------------------------------------------------------
// 1. The shared validation rules
// ---------------------------------------------------------------------------

test("nothing is required: a missing Game Master warns, it does not block", () => {
  // CHANGED FROM "only a Game Master is required - a blank team name is
  // allowed", which asserted the old rule.
  //
  // Game Master could only BE a requirement while this dialog stood in FRONT
  // of Start. It no longer does: pressing Start begins the game and the dialog
  // opens beside it, so refusing the form cannot un-start a room - it can only
  // strand a running game behind a dialog that will not close. The rule became
  // a WARNING, and this test moved with it.
  const missingStaff = rules.validate({ teamName: "", staffId: "" });
  assert.equal(missingStaff.ok, true, "a missing Game Master does not block");
  assert.deepEqual(missingStaff.errors, []);
  assert.deepEqual(missingStaff.fields, []);
  assert.deepEqual(missingStaff.warningFields, ["staffId"]);
  assert.match(missingStaff.warnings.join(" "), /Unknown/);
  // ...and the details it hands back are still usable, which is the point of
  // not blocking: the game is recorded, just unattributed.
  assert.equal(missingStaff.details.staffName, rules.PLACEHOLDER_STAFF_NAME);
  assert.equal(missingStaff.details.staffId, null);

  assert.equal(rules.validate({ teamName: "The Ravens", staffId: "" }).ok, true);
  assert.equal(rules.validate({ teamName: "", staffId: "S001" }).ok, true);

  const complete = rules.validate({ teamName: "The Ravens", staffId: "S001" });
  assert.equal(complete.ok, true);
  assert.deepEqual(complete.warnings, [], "a chosen Game Master warns about nothing");
});

test("the one thing that still blocks the dialog is a malformed team size", () => {
  // The dialog cannot refuse a missing Game Master any more, so this is the
  // only remaining reason it holds a GM up - and it holds them up for a value
  // that is WRONG rather than merely absent.
  const bad = rules.validate({ staffId: "S001", teamSize: "400" });
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.fields, ["teamSize"]);
  assert.deepEqual(bad.warnings, [], "a chosen Game Master warns about nothing");
});

test("a blank or whitespace-only team name becomes the slot stamp", () => {
  const at = new Date("2026-09-03T14:30:00");
  for (const blank of ["", "   ", null, undefined]) {
    const verdict = rules.validate(
      { teamName: blank, staffId: "S001" },
      { now: at, roomName: "Gold Heist" }
    );
    assert.equal(verdict.ok, true, `blank ${JSON.stringify(blank)} must pass`);
    assert.equal(verdict.details.teamName, "03/09/2026 14:30 - Gold Heist");
  }

  // A real name is never overwritten.
  assert.equal(
    rules.validate({ teamName: "  The Ravens  ", staffId: "S001" }, { now: at })
      .details.teamName,
    "The Ravens"
  );
});

test("the auto name is a local dd/mm/yyyy hh:mm stamp plus the room", () => {
  const at = new Date("2026-09-03T09:05:00");
  assert.equal(rules.autoTeamName(at, "Gold Heist"), "03/09/2026 09:05 - Gold Heist");
  // Zero-padded on both halves.
  assert.equal(
    rules.autoTeamName(new Date("2026-01-07T23:59:00"), "Gold Heist"),
    "07/01/2026 23:59 - Gold Heist"
  );
  // A blank room name drops the separator rather than dangling it.
  assert.equal(rules.autoTeamName(at, ""), "03/09/2026 09:05");
  assert.equal(rules.autoTeamName(at), "03/09/2026 09:05");
  // An unusable date must not write "NaN/NaN/NaN" into a permanent record.
  assert.match(rules.autoTeamName(new Date("nonsense"), "R"), /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2} - R$/);
  assert.match(rules.autoTeamName(null, "R"), /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2} - R$/);
});

test("team size is optional: blank passes validation and normalizes to null", () => {
  for (const blank of ["", "   ", null, undefined]) {
    const verdict = rules.validate({
      teamName: "The Ravens",
      staffId: "S001",
      teamSize: blank,
    });
    assert.equal(verdict.ok, true, `blank ${JSON.stringify(blank)} must pass`);
    assert.equal(verdict.details.teamSize, null);
    // The trap this test exists for: not 0, and above all not NaN.
    assert.notEqual(verdict.details.teamSize, 0);
    assert.equal(Number.isNaN(verdict.details.teamSize), false);
  }
});

test("a team size that is present is validated, and kept as a number", () => {
  const good = rules.validate({ teamName: "T", staffId: "S001", teamSize: "6" });
  assert.equal(good.ok, true);
  assert.equal(good.details.teamSize, 6);

  for (const bad of ["0", "-2", "4.5", "abc", "400"]) {
    const verdict = rules.validate({ teamName: "T", staffId: "S001", teamSize: bad });
    assert.equal(verdict.ok, false, `${bad} must be rejected`);
    assert.deepEqual(verdict.fields, ["teamSize"]);
    assert.equal(verdict.details.teamSize, null, "never NaN in the record");
  }
});

test("normalize still records a usable game when nothing is supplied", () => {
  // A `game-started` that carries no details at all (an older client, or a
  // caller that never went through the dialog) must still record a usable game.
  // The team name is the slot time rather than "Unnamed Team", because three
  // "Unnamed Team" rows in an evening cannot be told apart afterwards.
  const details = rules.normalize(undefined, {
    now: new Date("2026-09-03T14:30:00"),
    roomName: "Gold Heist",
  });
  assert.equal(details.teamName, "03/09/2026 14:30 - Gold Heist");
  assert.equal(details.staffName, "Unknown");
  assert.equal(details.staffId, null);
  assert.equal(details.teamSize, null);
});

test("autoName: false opts out, for callers that are not a GM starting a game", () => {
  const details = rules.normalize({}, { autoName: false });
  assert.equal(details.teamName, rules.PLACEHOLDER_TEAM_NAME);
});

test("normalize trims the values it stores", () => {
  const details = rules.normalize({
    teamName: "  The Ravens  ",
    staffId: " S002 ",
    staffName: " Sarah ",
    teamSize: " 4 ",
  });
  assert.equal(details.teamName, "The Ravens");
  assert.equal(details.staffId, "S002");
  assert.equal(details.staffName, "Sarah");
  assert.equal(details.teamSize, 4);
});

// ---------------------------------------------------------------------------
// 2. The staff manager, over the real store in a temp folder
// ---------------------------------------------------------------------------

const tempDataFolder = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-stage3-"));

let clock = Date.parse("2026-08-31T10:00:00.000Z");
const advance = (ms) => {
  clock += ms;
};

test.before(() => {
  sessionStore.configure({ dataFolderPath: tempDataFolder });
  staffService.configure({ logger: { error: () => {}, warn: () => {}, log: () => {} } });
  service.configure({
    now: () => clock,
    getOfficialDurationSeconds: () => 3600,
    logger: { error: () => {}, warn: () => {}, log: () => {} },
  });
});

test.after(() => {
  sessionStore.configure({ dataFolderPath: null });
  fs.rmSync(tempDataFolder, { recursive: true, force: true });
});

test.beforeEach(() => {
  service.resetForTests();
  for (const file of ["sessions.json", "hint-events.json", "staff.json"]) {
    fs.rmSync(path.join(tempDataFolder, file), { force: true });
  }
});

test("staff.json is seeded empty and the first add allocates S001", async () => {
  assert.deepEqual(await staffService.listStaff(), []);
  assert.deepEqual(await staffService.listActiveStaff(), []);

  const result = await staffService.addStaff({ staffName: "  Tristan  " });
  assert.equal(result.ok, true);
  assert.equal(result.staff.staffId, "S001");
  assert.equal(result.staff.staffName, "Tristan", "the name is trimmed");
  assert.equal(result.staff.active, true);
});

test("a deactivated staff member is kept but drops out of the dropdown", async () => {
  await staffService.addStaff({ staffName: "Tristan" });
  const sarah = await staffService.addStaff({ staffName: "Sarah" });

  const off = await staffService.setStaffActive({
    staffId: sarah.staff.staffId,
    active: false,
  });
  assert.equal(off.ok, true);
  assert.equal(off.staff.active, false);

  // The record survives - historic sessions reference it by id and name.
  assert.equal((await staffService.listStaff()).length, 2);
  assert.deepEqual(
    (await staffService.listActiveStaff()).map((m) => m.staffName),
    ["Tristan"],
    "only the active member is offered as a Game Master"
  );

  // ...and deactivation is reversible.
  await staffService.setStaffActive({ staffId: sarah.staff.staffId, active: true });
  assert.deepEqual(
    (await staffService.listActiveStaff()).map((m) => m.staffName),
    ["Tristan", "Sarah"]
  );
});

test("an empty or duplicate staff name is refused with a reason, not thrown", async () => {
  const empty = await staffService.addStaff({ staffName: "   " });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /required/i);

  await staffService.addStaff({ staffName: "Tristan" });
  const again = await staffService.addStaff({ staffName: "  tristan " });
  assert.equal(again.ok, false, "same name, different case, is still a clash");
  assert.match(again.error, /already on the staff list/i);
  assert.equal((await staffService.listStaff()).length, 1);

  const unknown = await staffService.setStaffActive({ staffId: "S999", active: false });
  assert.equal(unknown.ok, false);
});

test("a name freed by deactivation can be used again", async () => {
  const first = await staffService.addStaff({ staffName: "Sam" });
  await staffService.setStaffActive({ staffId: first.staff.staffId, active: false });

  // The clash check only looks at ACTIVE staff, so a departed Sam does not
  // block a new one - and the old record keeps its own id.
  const second = await staffService.addStaff({ staffName: "Sam" });
  assert.equal(second.ok, true);
  assert.equal(second.staff.staffId, "S002");
});

test("two adds fired in the same tick get different ids", async () => {
  // Two control clients can add staff at the same moment. Allocating the id and
  // appending are two separate trips through sessionStore's queue, so they have
  // to be serialized against each other.
  const [a, b] = await Promise.all([
    staffService.addStaff({ staffName: "Tristan" }),
    staffService.addStaff({ staffName: "Sarah" }),
  ]);

  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.notEqual(a.staff.staffId, b.staff.staffId);
  assert.deepEqual(
    (await staffService.listStaff()).map((m) => m.staffId).sort(),
    ["S001", "S002"]
  );
});

test("nextStaffId carries past S009 into S010 rather than repeating", async () => {
  for (let i = 1; i <= 9; i += 1) {
    const result = await staffService.addStaff({ staffName: `GM ${i}` });
    assert.equal(result.staff.staffId, `S00${i}`);
  }
  assert.equal(await sessionStore.nextStaffId(), "S010");

  const tenth = await staffService.addStaff({ staffName: "GM 10" });
  assert.equal(tenth.staff.staffId, "S010");
  // And past the next boundary too - the pad is a minimum width, not a limit.
  assert.equal(await sessionStore.nextStaffId(), "S011");
});

// ---------------------------------------------------------------------------
// 3. The dialog's values reaching a permanent record
// ---------------------------------------------------------------------------

async function playGame(details) {
  await service.startGame(details);
  advance(45 * 1000); // intro video
  service.notifyTimerRunning();
  advance(40 * MINUTE);
  return service.stopGame({ result: "ESCAPED", leaderboardEligible: true });
}

test("the team and the Game Master reach the session record", async () => {
  const sarah = await staffService.addStaff({ staffName: "Sarah" });

  await playGame({
    teamName: "  The Ravens  ",
    teamSize: "5",
    staffId: sarah.staff.staffId,
    staffName: sarah.staff.staffName,
  });

  const [record] = await sessionStore.readSessions();
  assert.equal(record.teamName, "The Ravens");
  assert.equal(record.teamSize, 5);
  assert.equal(record.staffId, "S001");
  assert.equal(record.staffName, "Sarah");
  // Stage 2's numbers are untouched by any of this.
  assert.equal(record.completionSeconds, 40 * 60);
  assert.equal(record.result, "ESCAPED");
  // Room stays fixed until Stage 8.
  assert.equal(record.roomId, "default");
  assert.equal(record.roomName, "Default Room");
});

test("a blank team size is stored as null, not 0 and not NaN", async () => {
  const gm = await staffService.addStaff({ staffName: "Tristan" });
  await playGame({
    teamName: "The Ravens",
    teamSize: "",
    staffId: gm.staff.staffId,
    staffName: gm.staff.staffName,
  });

  const [record] = await sessionStore.readSessions();
  assert.equal(record.teamSize, null);

  // The record has to survive the JSON round trip as null, since that is what
  // Stage 6's leaderboard and Stage 7's exporter will actually read.
  const raw = JSON.parse(
    fs.readFileSync(path.join(tempDataFolder, "sessions.json"), "utf8")
  );
  assert.equal(raw.sessions[0].teamSize, null);
});

test("the IN_PROGRESS record already carries the team, before the game ends", async () => {
  // Stage 5's orphan prompt has to be able to say WHOSE game was abandoned, so
  // the values must be on the record from the first write, not added at
  // finalize.
  const gm = await staffService.addStaff({ staffName: "Tristan" });
  await service.startGame({
    teamName: "The Ravens",
    teamSize: 4,
    staffId: gm.staff.staffId,
    staffName: gm.staff.staffName,
  });

  const [inProgress] = await sessionStore.readSessions();
  assert.equal(inProgress.result, "IN_PROGRESS");
  assert.equal(inProgress.teamName, "The Ravens");
  assert.equal(inProgress.teamSize, 4);
  assert.equal(inProgress.staffName, "Tristan");

  service.notifyTimerRunning();
  advance(10 * MINUTE);
  await service.stopGame();
});

test("a Start with no details at all still records a usable game", async () => {
  // The notification is fire-and-forget over two transports; a caller that
  // sends nothing must not write an empty string into a permanent record.
  await playGame(undefined);

  const [record] = await sessionStore.readSessions();
  // The slot stamp, not "Unnamed Team" - identifiable against the booking sheet.
  assert.match(record.teamName, /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}/);
  assert.equal(record.staffName, "Unknown");
  assert.equal(record.staffId, null);
  assert.equal(record.teamSize, null);
});

test("each game keeps its own team, and a superseded one keeps its", async () => {
  const a = await staffService.addStaff({ staffName: "Tristan" });
  const b = await staffService.addStaff({ staffName: "Sarah" });

  await service.startGame({
    teamName: "First Team",
    staffId: a.staff.staffId,
    staffName: a.staff.staffName,
  });
  service.notifyTimerRunning();
  advance(12 * MINUTE);

  // A second Start while a game is running: Stage 2 finalizes the old one as
  // ABORTED. It must keep ITS team, not inherit the new one's.
  await service.startGame({
    teamName: "Second Team",
    teamSize: 3,
    staffId: b.staff.staffId,
    staffName: b.staff.staffName,
  });
  service.notifyTimerRunning();
  advance(20 * MINUTE);
  await service.stopGame();

  const [abandoned, played] = await sessionStore.readSessions();
  assert.equal(abandoned.result, "ABORTED");
  assert.equal(abandoned.teamName, "First Team");
  assert.equal(abandoned.staffName, "Tristan");
  assert.equal(played.result, "ESCAPED");
  assert.equal(played.teamName, "Second Team");
  assert.equal(played.staffName, "Sarah");
  assert.equal(played.teamSize, 3);
});

test("getActiveSession reports the team, so a second client can say whose game is running", async () => {
  const gm = await staffService.addStaff({ staffName: "Tristan" });
  await service.startGame({
    teamName: "The Ravens",
    staffId: gm.staff.staffId,
    staffName: gm.staff.staffName,
  });
  service.notifyTimerRunning();
  advance(5 * MINUTE);

  const active = service.getActiveSession();
  assert.equal(active.teamName, "The Ravens");
  assert.equal(active.staffName, "Tristan");
  assert.equal(active.elapsedSeconds, 5 * 60);

  await service.stopGame();
});

test("deactivating a Game Master does not rewrite the games they already ran", async () => {
  const gm = await staffService.addStaff({ staffName: "Sarah" });
  await playGame({
    teamName: "The Ravens",
    staffId: gm.staff.staffId,
    staffName: gm.staff.staffName,
  });

  await staffService.setStaffActive({ staffId: gm.staff.staffId, active: false });

  const [record] = await sessionStore.readSessions();
  assert.equal(record.staffId, "S001");
  assert.equal(record.staffName, "Sarah");
});
