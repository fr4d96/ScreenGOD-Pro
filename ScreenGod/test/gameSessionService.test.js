// Stage 2 tests: the authoritative clock.
//
// Two halves, matching the module's own split:
//
//   1. The pure arithmetic (`computeClock`, `sumPauseMs`,
//      `computeOvertimeSeconds`) — no fs, no Electron, no fake clock needed.
//      This is where a silent error would corrupt a permanent record.
//
//   2. The live-session lifecycle, driven with an injected clock and a
//      temp-folder sessionStore, so a whole game (including a five-minute
//      pause) runs in microseconds and asserts on exact numbers rather than
//      on real elapsed time.
//
// Nothing here loads Electron: gameSessionService requires sessionStore and
// fileManager lazily, and `configure()` replaces both.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const service = require("../analytics/gameSessionService.js");
const sessionStore = require("../storage/sessionStore.js");

const MINUTE = 60 * 1000;

// ---------------------------------------------------------------------------
// 1. Pure clock arithmetic
// ---------------------------------------------------------------------------

test("elapsed with no pause is simply end minus start", () => {
  const start = 1_000_000;
  const clock = service.computeClock({
    timerStartedAt: start,
    endedAt: start + 30 * MINUTE,
    officialDurationSeconds: 3600,
  });

  assert.equal(clock.completionSeconds, 1800);
  assert.equal(clock.pauseSeconds, 0);
  assert.equal(clock.overtimeSeconds, 0);
});

test("elapsed with one pause excludes the paused stretch (original test F)", () => {
  // Run 10, pause 5, run 20 => 35 minutes of wall clock, 30 minutes of play.
  const start = 1_000_000;
  const clock = service.computeClock({
    timerStartedAt: start,
    endedAt: start + 35 * MINUTE,
    pauseSegments: [
      { pausedAt: start + 10 * MINUTE, resumedAt: start + 15 * MINUTE },
    ],
    officialDurationSeconds: 3600,
  });

  assert.equal(clock.completionSeconds, 1800, "30:00, not 35:00");
  assert.equal(clock.pauseSeconds, 300);
  assert.equal(clock.overtimeSeconds, 0);
});

test("elapsed with multiple pauses subtracts all of them", () => {
  const start = 0;
  const clock = service.computeClock({
    timerStartedAt: start,
    endedAt: 50 * MINUTE,
    pauseSegments: [
      { pausedAt: 5 * MINUTE, resumedAt: 7 * MINUTE }, // 2
      { pausedAt: 20 * MINUTE, resumedAt: 23 * MINUTE }, // 3
      { pausedAt: 40 * MINUTE, resumedAt: 45 * MINUTE }, // 5
    ],
    officialDurationSeconds: 3600,
  });

  assert.equal(clock.pauseSeconds, 10 * 60);
  assert.equal(clock.completionSeconds, 40 * 60);
});

test("a pause still open at the end is closed at endedAt", () => {
  // The GM paused and then pressed Stop without resuming. The paused stretch
  // genuinely was not play time, so completion ends when the pause began.
  const clock = service.computeClock({
    timerStartedAt: 0,
    endedAt: 30 * MINUTE,
    pauseSegments: [{ pausedAt: 25 * MINUTE, resumedAt: null }],
    officialDurationSeconds: 3600,
  });

  assert.equal(clock.pauseSeconds, 5 * 60);
  assert.equal(clock.completionSeconds, 25 * 60);
});

test("sumPauseMs ignores malformed segments rather than producing NaN", () => {
  assert.equal(service.sumPauseMs(undefined, 100), 0);
  assert.equal(
    service.sumPauseMs(
      [null, {}, { pausedAt: "x", resumedAt: 5 }, { pausedAt: 10, resumedAt: 4 }],
      100
    ),
    0,
    "a negative-length segment contributes nothing"
  );
});

test("overtime is zero below the official duration, zero at it, and the excess above", () => {
  assert.equal(service.computeOvertimeSeconds(3599, 3600), 0);
  assert.equal(service.computeOvertimeSeconds(3600, 3600), 0);
  assert.equal(service.computeOvertimeSeconds(3601, 3600), 1);
  // Original test C: 67:15 against a 60:00 room => +07:15.
  assert.equal(service.computeOvertimeSeconds(67 * 60 + 15, 3600), 7 * 60 + 15);
  // A shorter room makes the same game more overtime, which is why the
  // duration is copied onto each record rather than read at report time.
  assert.equal(service.computeOvertimeSeconds(3600, 2700), 900);
});

test("display adjustment is reported but never applied to elapsed", () => {
  const base = {
    timerStartedAt: 0,
    endedAt: 30 * MINUTE,
    officialDurationSeconds: 3600,
  };
  const plain = service.computeClock(base);
  const adjusted = service.computeClock({
    ...base,
    displayAdjustmentSeconds: 180, // three `+1` presses
  });

  assert.equal(adjusted.displayAdjustmentSeconds, 180);
  assert.equal(adjusted.completionSeconds, plain.completionSeconds);
  assert.equal(adjusted.overtimeSeconds, plain.overtimeSeconds);
});

test("a game stopped before the countdown ever began records zero, not NaN", () => {
  const clock = service.computeClock({
    timerStartedAt: null,
    endedAt: 5 * MINUTE,
    officialDurationSeconds: 3600,
  });
  assert.equal(clock.completionSeconds, 0);
  assert.equal(clock.overtimeSeconds, 0);
});

// ---------------------------------------------------------------------------
// 2. The live-session lifecycle
// ---------------------------------------------------------------------------

const tempDataFolder = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-session-"));

let clock = Date.parse("2026-08-31T10:00:00.000Z");
const advance = (ms) => {
  clock += ms;
};

test.before(() => {
  sessionStore.configure({ dataFolderPath: tempDataFolder });
  service.configure({
    now: () => clock,
    getOfficialDurationSeconds: () => 3600,
    logger: { error: () => {}, warn: () => {}, log: () => {} },
  });
});

test.after(() => {
  fs.rmSync(tempDataFolder, { recursive: true, force: true });
});

test.beforeEach(() => {
  service.resetForTests();
  for (const file of ["sessions.json", "hint-events.json", "staff.json"]) {
    fs.rmSync(path.join(tempDataFolder, file), { force: true });
  }
});

test("a whole game produces exactly one record with the right numbers", async () => {
  await service.startGame();

  advance(45 * 1000); // intro video
  service.notifyTimerRunning();
  const timerStartedAt = clock;

  advance(42 * MINUTE);
  await service.stopGame();

  const sessions = await sessionStore.readSessions();
  assert.equal(sessions.length, 1);

  const [record] = sessions;
  assert.equal(record.result, "ESCAPED");
  assert.equal(record.leaderboardEligible, true);
  assert.equal(record.completionSeconds, 42 * 60);
  assert.equal(record.pauseSeconds, 0);
  assert.equal(record.overtimeSeconds, 0);
  assert.equal(record.officialDurationSeconds, 3600);
  // A Start with no details records the slot stamp as the team name.
  assert.match(record.teamName, /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}/);
  assert.equal(record.staffName, "Unknown");
  assert.equal(record.staffId, null);
  assert.equal(record.roomId, "default");

  // sessionCreatedAt (Start pressed) and timerStartedAt (countdown began) are
  // 45 seconds apart - the intro video gap the plan calls out.
  assert.equal(Date.parse(record.timerStartedAt), timerStartedAt);
  assert.equal(
    Date.parse(record.timerStartedAt) - Date.parse(record.sessionCreatedAt),
    45 * 1000
  );
});

test("pause and resume are excluded from completion (test F, end to end)", async () => {
  await service.startGame();
  service.notifyTimerRunning();

  advance(10 * MINUTE);
  assert.equal(service.notifyTimerPaused(), "paused");

  advance(5 * MINUTE);
  assert.equal(service.notifyTimerRunning(), "resumed");

  advance(20 * MINUTE);
  await service.stopGame();

  const [record] = await sessionStore.readSessions();
  assert.equal(record.pauseSeconds, 300);
  assert.equal(record.completionSeconds, 1800, "30:00, not 35:00");
});

test("`+1` is recorded as +60 and leaves completion untouched (test G)", async () => {
  await service.startGame();
  service.notifyTimerRunning();

  advance(10 * MINUTE);
  assert.equal(service.notifyTimerAdjusted(60), 60);
  advance(20 * MINUTE);
  await service.stopGame();

  const [record] = await sessionStore.readSessions();
  assert.equal(record.displayAdjustmentSeconds, 60);
  assert.equal(record.completionSeconds, 30 * 60);
});

test("adjustments accumulate, including negatives, without touching elapsed", async () => {
  await service.startGame();
  service.notifyTimerRunning();

  service.notifyTimerAdjusted(60);
  service.notifyTimerAdjusted(60);
  assert.equal(service.notifyTimerAdjusted(-60), 60);

  advance(30 * MINUTE);
  await service.stopGame();

  const [record] = await sessionStore.readSessions();
  assert.equal(record.displayAdjustmentSeconds, 60);
  assert.equal(record.completionSeconds, 30 * 60);
});

test("overtime is recorded when the game runs past the official duration", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(67 * MINUTE + 15 * 1000);
  await service.stopGame();

  const [record] = await sessionStore.readSessions();
  assert.equal(record.completionSeconds, 67 * 60 + 15);
  assert.equal(record.overtimeSeconds, 7 * 60 + 15);
});

test("a duplicate Start before the countdown begins does not create a second session", async () => {
  const first = await service.startGame();
  const second = await service.startGame();

  assert.equal(second.duplicate, true);
  assert.equal(second.session.sessionId, first.session.sessionId);

  service.notifyTimerRunning();
  advance(10 * MINUTE);
  await service.stopGame();

  const sessions = await sessionStore.readSessions();
  assert.equal(sessions.length, 1, "exactly one record for one game");
  assert.equal(sessions[0].result, "ESCAPED");
});

test("two Starts fired in the same tick still create only one session", async () => {
  // The guard has to hold without an `await` in between: two control clients
  // can press Start in the same turn of the event loop.
  const [a, b] = await Promise.all([service.startGame(), service.startGame()]);

  assert.equal(a.duplicate === true || b.duplicate === true, true);
  const sessions = await sessionStore.readSessions();
  assert.equal(sessions.length, 1);
});

test("a Start after the countdown began aborts the abandoned game instead of orphaning it", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(12 * MINUTE);

  const restarted = await service.startGame();
  assert.equal(restarted.duplicate, false);
  assert.ok(restarted.supersededSessionId);

  service.notifyTimerRunning();
  advance(20 * MINUTE);
  await service.stopGame();

  const sessions = await sessionStore.readSessions();
  assert.equal(sessions.length, 2);

  const [abandoned, played] = sessions;
  assert.equal(abandoned.result, "ABORTED");
  assert.equal(abandoned.aborted, true);
  assert.equal(abandoned.leaderboardEligible, false);
  assert.equal(abandoned.completionSeconds, 12 * 60);

  assert.equal(played.result, "ESCAPED");
  assert.equal(played.completionSeconds, 20 * 60);
});

// ---------------------------------------------------------------------------
// The stale-Start guard. A Start that sat in a slow client's
// buffer can arrive after the room has already moved on to a different game;
// `knownSessionId` is the client's belief about what was live when the tap
// happened, and these four pin exactly when that belief is trusted.
// ---------------------------------------------------------------------------

test("a Start whose known-session id disagrees with the live one is ignored as stale", async () => {
  const first = await service.startGame();
  service.notifyTimerRunning();
  advance(12 * MINUTE);

  const stale = await service.startGame({ knownSessionId: "some-other-session" });
  assert.equal(stale.stale, true);
  assert.equal(stale.duplicate, false);
  assert.equal(stale.supersededSessionId, null);
  // Nothing changed: the live session is still the first one, still running.
  assert.equal(stale.session.sessionId, first.session.sessionId);

  advance(20 * MINUTE);
  await service.stopGame();

  const sessions = await sessionStore.readSessions();
  assert.equal(sessions.length, 1, "the stale Start wrote nothing and aborted nothing");
  assert.equal(sessions[0].sessionId, first.session.sessionId);
  assert.equal(sessions[0].result, "ESCAPED");
  assert.equal(sessions[0].completionSeconds, 32 * 60, "the original game's clock, uninterrupted");
});

test("a Start whose known-session id matches the live one still supersedes it", async () => {
  const first = await service.startGame();
  service.notifyTimerRunning();
  advance(12 * MINUTE);

  const restarted = await service.startGame({ knownSessionId: first.session.sessionId });
  assert.equal(restarted.stale, undefined);
  assert.equal(restarted.duplicate, false);
  assert.equal(restarted.supersededSessionId, first.session.sessionId);

  service.notifyTimerRunning();
  advance(20 * MINUTE);
  await service.stopGame();

  const sessions = await sessionStore.readSessions();
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].result, "ABORTED");
  assert.equal(sessions[1].result, "ESCAPED");
});

test("a Start with no known-session field at all keeps today's supersede behaviour", async () => {
  // An older client that has never heard of `knownSessionId` - the field is
  // simply ABSENT, not sent as null - must not be treated as "believes no
  // game is running" (which would make every one of its Starts read as
  // stale the moment a game had started). Absence means "no opinion".
  await service.startGame();
  service.notifyTimerRunning();
  advance(12 * MINUTE);

  const restarted = await service.startGame(); // no details object at all
  assert.equal(restarted.stale, undefined);
  assert.equal(restarted.duplicate, false);
  assert.ok(restarted.supersededSessionId);

  service.notifyTimerRunning();
  advance(20 * MINUTE);
  await service.stopGame();

  const sessions = await sessionStore.readSessions();
  assert.equal(sessions.length, 2);
});

test("the duplicate branch (timer not yet started) is unaffected by knownSessionId", async () => {
  // The duplicate check runs BEFORE the stale check and returns first - a
  // knownSessionId that disagrees with the live (not-yet-started) session
  // must not turn an ordinary double-click into a stale-Start warning.
  const first = await service.startGame();
  const second = await service.startGame({ knownSessionId: "nonsense" });

  assert.equal(second.duplicate, true);
  assert.equal(second.stale, undefined);
  assert.equal(second.session.sessionId, first.session.sessionId);

  service.notifyTimerRunning();
  advance(10 * MINUTE);
  await service.stopGame();

  const sessions = await sessionStore.readSessions();
  assert.equal(sessions.length, 1);
});

test("the pause that stopGame() performs on its way out is not counted", async () => {
  // Mirrors clues.js's real ordering: notify the stop first, then pause the
  // visual timer. The pause must land on nothing.
  await service.startGame();
  service.notifyTimerRunning();
  advance(30 * MINUTE);

  const finalize = service.stopGame(); // `live` is cleared synchronously here
  assert.equal(service.notifyTimerPaused(), "ignored");
  advance(2000); // whatever latency the finalize takes
  await finalize;

  const [record] = await sessionStore.readSessions();
  assert.equal(record.pauseSeconds, 0);
  assert.equal(record.completionSeconds, 30 * 60);
});

test("a second Stop finalizes nothing", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(30 * MINUTE);

  assert.ok(await service.stopGame());
  assert.equal(await service.stopGame(), null);

  const sessions = await sessionStore.readSessions();
  assert.equal(sessions.length, 1);
});

test("timer notifications with no live session are ignored", async () => {
  assert.equal(service.notifyTimerRunning(), "ignored");
  assert.equal(service.notifyTimerPaused(), "ignored");
  assert.equal(service.notifyTimerAdjusted(60), null);
  assert.equal(service.getActiveSession(), null);

  const sessions = await sessionStore.readSessions();
  assert.equal(sessions.length, 0, "nothing was written");
});

test("a redundant run notification does not restart the clock", async () => {
  await service.startGame();
  assert.equal(service.notifyTimerRunning(), "started");
  advance(5 * MINUTE);
  assert.equal(service.notifyTimerRunning(), "ignored", "already running");
  advance(5 * MINUTE);
  await service.stopGame();

  const [record] = await sessionStore.readSessions();
  assert.equal(record.completionSeconds, 10 * 60);
});

test("a pause while already paused is ignored", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(MINUTE);
  assert.equal(service.notifyTimerPaused(), "paused");
  advance(MINUTE);
  assert.equal(service.notifyTimerPaused(), "ignored");
  advance(MINUTE);
  service.notifyTimerRunning();
  advance(MINUTE);
  await service.stopGame();

  const [record] = await sessionStore.readSessions();
  assert.equal(record.pauseSeconds, 2 * 60, "one pause of two minutes, not two");
  assert.equal(record.completionSeconds, 2 * 60);
});

test("a pause before the countdown starts (resetTimer during startGame) is ignored", async () => {
  await service.startGame();
  assert.equal(service.notifyTimerPaused(), "ignored");
  service.notifyTimerRunning();
  advance(10 * MINUTE);
  await service.stopGame();

  const [record] = await sessionStore.readSessions();
  assert.equal(record.pauseSeconds, 0);
  assert.equal(record.completionSeconds, 10 * 60);
});

test("an IN_PROGRESS record exists while the game is running and is replaced, not duplicated", async () => {
  await service.startGame();

  let sessions = await sessionStore.readSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].result, "IN_PROGRESS");
  assert.equal(sessions[0].timerStartedAt, null);
  assert.equal(sessions[0].gameEndedAt, null);

  service.notifyTimerRunning();
  advance(10 * MINUTE);
  await service.stopGame();

  sessions = await sessionStore.readSessions();
  assert.equal(sessions.length, 1, "finalize updates in place");
  assert.equal(sessions[0].result, "ESCAPED");
  assert.ok(sessions[0].gameEndedAt);
});

test("getActiveSession reports the clock as it stands mid-game", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(10 * MINUTE);
  service.notifyTimerPaused();
  advance(5 * MINUTE);

  const active = service.getActiveSession();
  assert.equal(active.paused, true);
  assert.equal(active.running, false);
  assert.equal(active.elapsedSeconds, 10 * 60);
  assert.equal(active.pauseSeconds, 5 * 60);
  assert.equal(active.officialDurationSeconds, 3600);

  await service.stopGame();
});

test("session ids are sequential within a day", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(MINUTE);
  const first = await service.stopGame();

  await service.startGame();
  service.notifyTimerRunning();
  advance(MINUTE);
  const second = await service.stopGame();

  assert.match(first.sessionId, /^SG-\d{8}-0001$/);
  assert.match(second.sessionId, /^SG-\d{8}-0002$/);
});
