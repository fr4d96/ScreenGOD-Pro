// Tests for the three per-team flags a GM sets mid-game: No hints, On fire,
// Struggling. They live on the active session, travel through
// `update-session-details`, surface to the rooms overview via getTeamFlags(),
// and must end up on the finished record.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const service = require("../analytics/gameSessionService.js");
const sessionStore = require("../storage/sessionStore.js");

const tempDataFolder = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-flags-"));
let clock = Date.parse("2026-09-03T14:00:00");

test.before(() => {
  sessionStore.configure({ dataFolderPath: tempDataFolder });
  service.configure({
    now: () => clock,
    getOfficialDurationSeconds: () => 3600,
    getRoomIdentity: () => ({ roomId: "gold", roomName: "Gold Heist" }),
    logger: { error: () => {}, warn: () => {}, log: () => {} },
  });
});

test.after(() => {
  sessionStore.configure({ dataFolderPath: null });
  service.configure({ getRoomIdentity: null });
  fs.rmSync(tempDataFolder, { recursive: true, force: true });
});

test.beforeEach(async () => {
  service.resetForTests();
  await sessionStore.runExclusive(() => {});
  for (const file of ["sessions.json", "hint-events.json", "staff.json"]) {
    fs.rmSync(path.join(tempDataFolder, file), { force: true });
  }
});

const CLEAR = { noHints: false, onFire: false, struggling: false };

test("a new game starts with every flag clear", async () => {
  await service.startGame();
  assert.deepEqual(service.getTeamFlags("gold"), CLEAR);
  assert.equal(service.getActiveSession().onFire, false);
});

test("an idle room reads all clear", () => {
  assert.deepEqual(service.getTeamFlags("gold"), CLEAR);
});

test("No hints is independent of either performance flag", async () => {
  await service.startGame();
  await service.updateSessionDetails({ noHints: true });
  await service.updateSessionDetails({ onFire: true });
  assert.deepEqual(service.getTeamFlags("gold"), { ...CLEAR, noHints: true, onFire: true });
  await service.updateSessionDetails({ struggling: true });
  assert.deepEqual(service.getTeamFlags("gold"), {
    ...CLEAR,
    noHints: true,
    struggling: true,
  });
});

test("On fire and Struggling are mutually exclusive, and the active one turns off", async () => {
  await service.startGame();
  await service.updateSessionDetails({ onFire: true });
  await service.updateSessionDetails({ struggling: true });
  assert.deepEqual(service.getTeamFlags("gold"), { ...CLEAR, struggling: true });

  await service.updateSessionDetails({ struggling: false });
  assert.deepEqual(service.getTeamFlags("gold"), CLEAR);

  // A caller that sends both cannot leave the team recorded as both.
  await service.updateSessionDetails({ onFire: true, struggling: true });
  const flags = service.getTeamFlags("gold");
  assert.equal(flags.onFire && flags.struggling, false);
});

test("saving team details without flag keys leaves the flags alone", async () => {
  await service.startGame();
  await service.updateSessionDetails({ onFire: true, noHints: true });
  await service.updateSessionDetails({ teamName: "The Ravens", teamSize: "4" });
  assert.deepEqual(service.getTeamFlags("gold"), { ...CLEAR, onFire: true, noHints: true });
});

test("flags reach the IN_PROGRESS journal record and the finished record", async () => {
  const { session } = await service.startGame();
  await service.updateSessionDetails({ struggling: true, noHints: true });

  const live = (await sessionStore.readSessions()).find(
    (s) => s.sessionId === session.sessionId
  );
  assert.equal(live.struggling, true);
  assert.equal(live.noHints, true);

  await service.stopGame({ result: "ESCAPED" });
  await sessionStore.runExclusive(() => {});
  const done = (await sessionStore.readSessions()).find(
    (s) => s.sessionId === session.sessionId
  );
  assert.equal(done.struggling, true);
  assert.equal(done.noHints, true);
  assert.equal(done.onFire, false);
});

test("the next game does not inherit the last team's flags", async () => {
  await service.startGame();
  await service.updateSessionDetails({ onFire: true });
  await service.stopGame({ result: "ESCAPED" });
  await service.startGame();
  assert.deepEqual(service.getTeamFlags("gold"), CLEAR);
});
