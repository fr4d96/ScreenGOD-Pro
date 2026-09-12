// Tests for the three Start/Stop flow changes.
//
//   1. Start begins the game IMMEDIATELY and the dialog is filled in
//      afterwards, so the details reach the session on their own channel
//      (`update-session-details`) rather than riding on `game-started`. They
//      have to land in BOTH places that hold them - the live session and the
//      IN_PROGRESS record already in the journal - and they must never
//      overwrite a real value with a placeholder.
//
//   2. Resume Session un-stops a game Stop was pressed on by accident. The
//      interesting number is the interval between the two, which was NOT play
//      time and must be recorded as a pause; the interesting refusal is a game
//      that has already been finalized.
//
//   3. The Start button is driven by `get-active-session`, so the assertions
//      about it are assertions about what that returns.
//
// Driven through the real gameSessionService against a temp-folder
// sessionStore with an injected clock, the same harness the Stage 2/3/5 suites
// use - "the GM noticed forty seconds later" is forty microseconds here.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const service = require("../analytics/gameSessionService.js");
const sessionStore = require("../storage/sessionStore.js");
const rules = require("../control_section/gameDetails.js");

const SECOND = 1000;
const MINUTE = 60 * SECOND;

const tempDataFolder = fs.mkdtempSync(
  path.join(os.tmpdir(), "screengod-flow-")
);

// A LOCAL instant, not a UTC one - note the absent "Z", the same way
// test/gameSetup.test.js writes its fixtures.
//
// The auto team name is rendered from local-time getters (the operator's
// clock, which is the right choice for a venue), so a UTC base made the
// expected string true only in New Zealand: on a UTC CI runner the same
// instant rendered 10:00 and two tests failed. Mid-afternoon rather than
// late evening so that advancing the clock inside a test cannot roll the
// date over in some timezone and not others.
let clock = Date.parse("2026-09-03T14:00:00");
const advance = (ms) => {
  clock += ms;
};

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
  clock = Date.parse("2026-09-03T14:00:00");
  // Drain the write queue before deleting the journals: some of the service's
  // writes are deliberately fire-and-forget (persistPatch), so a test that
  // ends mid-game can still have one in flight, and deleting the file out from
  // under it would leak a stale record into the next test.
  await sessionStore.runExclusive(() => {});
  for (const file of ["sessions.json", "hint-events.json", "staff.json"]) {
    fs.rmSync(path.join(tempDataFolder, file), { force: true });
  }
});

/** What the Start button does now: start with NO details at all. */
async function pressStart() {
  const outcome = await service.startGame();
  return outcome.session;
}

/** The intro video ends and the countdown begins. */
function countdownStarts() {
  advance(44 * SECOND); // the real Gold Heist intro is ~43.6s
  service.notifyTimerRunning();
}

async function readRecord(sessionId) {
  const sessions = await sessionStore.readSessions();
  return sessions.find((s) => s.sessionId === sessionId) || null;
}

// ---------------------------------------------------------------------------
// 1. Details filled in while the game runs
// ---------------------------------------------------------------------------

test("Start with no details records a usable game right away", async () => {
  // The whole premise of the change: nothing is collected before the game
  // begins, so the session has to stand on its own from the first millisecond.
  const active = await pressStart();

  assert.ok(active.sessionId, "an id is allocated immediately");
  assert.equal(active.teamName, "03/09/2026 14:00 - Gold Heist");
  assert.equal(active.staffName, "Unknown");
  assert.equal(active.staffId, null);

  const record = await readRecord(active.sessionId);
  assert.equal(record.result, "IN_PROGRESS");
  assert.equal(record.teamName, "03/09/2026 14:00 - Gold Heist");
  assert.equal(record.staffName, "Unknown");
});

test("details typed after Start update the live session AND the journal", async () => {
  const active = await pressStart();
  countdownStarts();
  advance(2 * MINUTE);

  const outcome = await service.updateSessionDetails({
    teamName: "  The Ravens  ",
    teamSize: "5",
    staffId: "S001",
    staffName: "Fred",
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.persisted, true, "the journal was patched, not just memory");
  assert.deepEqual(outcome.changed.sort(), [
    "staffId",
    "staffName",
    "teamName",
    "teamSize",
  ]);

  // The LIVE session - what the final record will be built from.
  const live = service.getActiveSession();
  assert.equal(live.teamName, "The Ravens", "trimmed");
  assert.equal(live.teamSize, 5);
  assert.equal(live.staffId, "S001");
  assert.equal(live.staffName, "Fred");

  // The PERSISTED IN_PROGRESS record - what the orphan prompt and a second
  // control client read.
  const record = await readRecord(active.sessionId);
  assert.equal(record.result, "IN_PROGRESS", "still unfinished");
  assert.equal(record.teamName, "The Ravens");
  assert.equal(record.teamSize, 5);
  assert.equal(record.staffName, "Fred");

  // ...and they survive to the finished record.
  advance(30 * MINUTE);
  const finished = await service.stopGame({ result: "ESCAPED" });
  assert.equal(finished.teamName, "The Ravens");
  assert.equal(finished.staffName, "Fred");
});

test("a real team name is never replaced by the auto one", async () => {
  // The rule in both directions: a typed name upgrades the auto name, and
  // nothing afterwards can downgrade it back.
  const active = await pressStart();
  const autoName = service.getActiveSession().teamName;

  await service.updateSessionDetails({ teamName: "The Ravens" });
  assert.equal(service.getActiveSession().teamName, "The Ravens");

  // Every shape of "the GM did not type a name". None of them may write over
  // a name that is already there.
  for (const blank of ["", "   ", null, undefined]) {
    await service.updateSessionDetails({ teamName: blank, teamSize: "4" });
    assert.equal(
      service.getActiveSession().teamName,
      "The Ravens",
      `blank ${JSON.stringify(blank)} must not overwrite a real name`
    );
  }

  // ...and a payload with no teamName key at all is the same.
  await service.updateSessionDetails({ staffId: "S002", staffName: "Sarah" });
  assert.equal(service.getActiveSession().teamName, "The Ravens");

  const record = await readRecord(active.sessionId);
  assert.equal(record.teamName, "The Ravens");
  assert.notEqual(record.teamName, autoName);
});

test("closing the dialog without typing a name leaves the auto name standing", async () => {
  // The other half of the same rule. This is what Close does, and what
  // pressing Save Details on an untouched form does.
  const active = await pressStart();
  const autoName = service.getActiveSession().teamName;

  const outcome = await service.updateSessionDetails({
    teamName: "",
    teamSize: "",
    staffId: "",
    staffName: "",
  });

  assert.equal(outcome.ok, true, "an empty form is not an error");
  assert.deepEqual(
    outcome.changed,
    ["teamSize"],
    "only the size, which blank legitimately sets to null"
  );
  assert.equal(service.getActiveSession().teamName, autoName);
  assert.equal(service.getActiveSession().staffName, "Unknown");

  const record = await readRecord(active.sessionId);
  assert.equal(record.teamName, autoName);
  assert.equal(record.staffName, "Unknown");
  assert.equal(record.teamSize, null, "null - never 0, never NaN");
});

test("a game with no Game Master still finishes cleanly as Unknown", async () => {
  // Game Master stopped being a blocking requirement, so the path where it is
  // never supplied has to be a first-class one rather than an edge case.
  await pressStart();
  countdownStarts();
  advance(40 * MINUTE);

  const record = await service.stopGame({
    result: "ESCAPED",
    leaderboardEligible: true,
  });
  assert.equal(record.staffName, "Unknown");
  assert.equal(record.staffId, null);
  assert.equal(record.result, "ESCAPED");
  assert.equal(record.completionSeconds, 40 * 60);
  assert.equal(record.leaderboardEligible, true, "still a rankable game");
});

test("updating the details does not clobber hints sent while the dialog was open", async () => {
  // THE TRAP. `hintCount` lives on the same record and is incremented in
  // memory, so a details update that wrote a whole rebuilt record would roll
  // the count back to whatever it was when the patch was composed.
  const active = await pressStart();
  countdownStarts();

  const send = (text) =>
    service.recordHintSent({
      clueLabel: text,
      clueText: text,
      hintType: "CUSTOM",
    });

  advance(3 * MINUTE);
  await send("First hint");
  advance(1 * MINUTE);
  await send("Second hint");

  await service.updateSessionDetails({ teamName: "The Ravens", staffId: "S001", staffName: "Fred" });

  assert.equal(service.getActiveSession().hintCount, 2, "in memory");
  const stillOpen = await readRecord(active.sessionId);
  assert.equal(
    stillOpen.hintCount,
    0,
    "the IN_PROGRESS record has always carried 0 until finalize - the patch must not have invented a number either"
  );

  // A third hint after the update still numbers from 3, not from 1.
  advance(1 * MINUTE);
  const third = await send("Third hint");
  assert.equal(third.sequenceNumber, 3);
  assert.equal(third.staffName, "Fred", "and it carries the newly set GM");

  advance(10 * MINUTE);
  const finished = await service.stopGame({ result: "ESCAPED" });
  assert.equal(finished.hintCount, 3);
  const rows = await sessionStore.readHintEventsForSession(active.sessionId);
  assert.equal(rows.length, 3, "hintCount and the row count agree");
});

test("details sent with no game running are refused, not silently dropped", async () => {
  const outcome = await service.updateSessionDetails({ teamName: "The Ravens" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "NO_SESSION");
  assert.match(outcome.error, /nothing to update/i);
});

test("details still land on a game stopped while the dialog was open", async () => {
  // Stop with the Game Details dialog still up. The record is frozen but not
  // finalized, so the name the GM typed still belongs on it.
  const active = await pressStart();
  countdownStarts();
  advance(20 * MINUTE);
  await service.endGame();

  const outcome = await service.updateSessionDetails({ teamName: "The Ravens" });
  assert.equal(outcome.ok, true);
  assert.equal((await readRecord(active.sessionId)).teamName, "The Ravens");
  // The dialog's read-only context block reads through here, so it has to see
  // the change too.
  assert.equal(service.getPendingFinish().teamName, "The Ravens");
});

test("details are refused on a game that has already been finalized", async () => {
  const active = await pressStart();
  countdownStarts();
  advance(30 * MINUTE);
  await service.endGame();
  await service.finalizeSession({ sessionId: active.sessionId, result: "ESCAPED" });

  const outcome = await service.updateSessionDetails({
    sessionId: active.sessionId,
    teamName: "Renamed After The Fact",
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "ALREADY_FINALIZED");
  assert.match(outcome.error, /already finished as ESCAPED/);
  assert.equal((await readRecord(active.sessionId)).teamName, "03/09/2026 14:00 - Gold Heist");
});

// ---------------------------------------------------------------------------
// 2. Resume Session
// ---------------------------------------------------------------------------

test("resume restores the stopped session and clears the frozen clock", async () => {
  const active = await pressStart();
  countdownStarts();
  advance(25 * MINUTE);
  await service.endGame();

  // Frozen: the numbers are written and the game is not live.
  assert.equal(service.getActiveSession(), null);
  const frozen = await readRecord(active.sessionId);
  assert.equal(frozen.completionSeconds, 25 * 60);
  assert.ok(frozen.gameEndedAt, "gameEndedAt was stamped");

  advance(40 * SECOND); // the GM notices
  const outcome = await service.resumeSession({ sessionId: active.sessionId });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.stoppedSeconds, 40);

  // The live session is back, and it is the SAME one - same id, same hint
  // count, same clock origin - not a reconstruction.
  const live = service.getActiveSession();
  assert.ok(live, "the game is live again");
  assert.equal(live.sessionId, active.sessionId);
  assert.equal(live.elapsedSeconds, 25 * 60, "the 40s it was stopped for is not play time");
  assert.equal(live.pauseSeconds, 40);

  // The journal is back to the shape an unfinished record has, so nothing
  // downstream can read a completion time off a game being played again.
  const resumed = await readRecord(active.sessionId);
  assert.equal(resumed.result, "IN_PROGRESS");
  assert.equal(resumed.gameEndedAt, null);
  assert.equal(resumed.completionSeconds, 0);
  assert.equal(resumed.overtimeSeconds, 0);
  assert.equal(resumed.pauseSeconds, 0);

  // ...and the Finish dialog is no longer waiting for a result.
  assert.equal(service.getPendingFinish(), null);
});

test("the stop-to-resume interval is pause time, and completion excludes it", async () => {
  // THE NUMBER THAT MATTERS. Counting the stopped stretch would inflate the
  // completion time of every game ever recovered this way.
  const active = await pressStart();
  countdownStarts();

  advance(20 * MINUTE);
  await service.endGame();
  advance(90 * SECOND); // stopped by accident for a minute and a half
  const resume = await service.resumeSession({ sessionId: active.sessionId });
  assert.equal(resume.stoppedSeconds, 90);

  // Play on to a nice round total.
  advance(10 * MINUTE);
  await service.endGame();
  const finalized = await service.finalizeSession({
    sessionId: active.sessionId,
    result: "ESCAPED",
  });

  assert.equal(finalized.ok, true);
  const record = await readRecord(active.sessionId);
  assert.equal(
    record.completionSeconds,
    30 * 60,
    "20 + 10 minutes played - the 90 stopped seconds are not in it"
  );
  assert.equal(record.pauseSeconds, 90);
  assert.equal(record.overtimeSeconds, 0);
  // The wall clock across the whole game was 31:30; only 30:00 was play.
  const wallSeconds =
    (Date.parse(record.gameEndedAt) - Date.parse(record.timerStartedAt)) / 1000;
  assert.equal(wallSeconds, 31 * 60 + 30);
  assert.equal(record.completionSeconds + record.pauseSeconds, wallSeconds);
});

test("resuming a game that was already paused does not count the pause twice", async () => {
  // The GM paused, then pressed Stop without resuming, then took the Stop
  // back. The still-open pause segment already spans the stopped interval, so
  // pushing a second one for it would double-count.
  const active = await pressStart();
  countdownStarts();

  advance(10 * MINUTE);
  service.notifyTimerPaused();
  advance(2 * MINUTE); // paused
  await service.endGame(); // Stop, still paused
  advance(60 * SECOND); // stopped
  await service.resumeSession({ sessionId: active.sessionId });

  // 3 minutes of not-playing in total: 2 paused, then 1 stopped. Counted once.
  assert.equal(service.getActiveSession().pauseSeconds, 3 * 60);
  assert.equal(service.getActiveSession().elapsedSeconds, 10 * 60);

  advance(5 * MINUTE);
  await service.endGame();
  const record = await readRecord(active.sessionId);
  assert.equal(record.pauseSeconds, 3 * 60);
  assert.equal(record.completionSeconds, 15 * 60);
});

test("a Stop during the intro video records NO pause, because no clock was running", async () => {
  // REGRESSION. Found by driving the real app, not by reasoning: Stop pressed
  // while the intro video was still playing, then Resume. `timerStartedAt` was
  // still null, so the countdown that started a moment later stamped it AFTER
  // the pause segment - and computeClock then subtracted that pause from a
  // period it was never part of. 51 real seconds of play were reported as 38.
  //
  // The official clock starts at `timerStartedAt`, so a stretch before it is
  // already excluded. Recording a pause for it excludes it twice.
  const active = await pressStart();
  advance(10 * SECOND); // still in the intro video

  await service.endGame();
  advance(13 * SECOND); // stopped by accident
  const outcome = await service.resumeSession({ sessionId: active.sessionId });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.stoppedSeconds, 13, "the real interval is still reported");
  assert.equal(outcome.countedAsPause, false, "but it is not pause time");
  assert.deepEqual(service.getActiveSession().pauseSeconds, 0);

  // The countdown finally starts, and a full minute of play is a full minute.
  countdownStarts();
  advance(60 * SECOND);
  assert.equal(service.getActiveSession().elapsedSeconds, 60);
  assert.equal(service.getActiveSession().pauseSeconds, 0);

  await service.endGame();
  const record = await readRecord(active.sessionId);
  assert.equal(record.completionSeconds, 60);
  assert.equal(record.pauseSeconds, 0);
});

test("the renderer's timer-resumed after a Resume is correctly ignored", async () => {
  // Stage 2's stop-pause guard, from the other side. The renderer restarts the
  // countdown a moment after the resume, which fires `timer-resumed`. The
  // pause is already closed, so that notification must find nothing to do -
  // otherwise it would resurrect the pause Stage 2 deliberately drops.
  const active = await pressStart();
  countdownStarts();
  advance(15 * MINUTE);
  await service.endGame();
  advance(20 * SECOND);
  await service.resumeSession({ sessionId: active.sessionId });

  assert.equal(service.notifyTimerRunning(), "ignored");
  assert.equal(service.getActiveSession().pauseSeconds, 20, "still just the 20s");

  advance(5 * MINUTE);
  assert.equal(service.getActiveSession().elapsedSeconds, 20 * 60);
});

test("resume is refused on a session that has already been finalized", async () => {
  // A game recorded as ESCAPED must never be reopened - it may already be on
  // the leaderboard. Refused as a VALUE with a reason, never thrown.
  const active = await pressStart();
  countdownStarts();
  advance(35 * MINUTE);
  await service.endGame();
  await service.finalizeSession({
    sessionId: active.sessionId,
    result: "ESCAPED",
  });

  const outcome = await service.resumeSession({ sessionId: active.sessionId });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "ALREADY_FINALIZED");
  assert.equal(outcome.alreadyFinalized, true);
  assert.match(outcome.error, /already finished as ESCAPED and cannot be resumed/);
  assert.equal(service.getActiveSession(), null, "and nothing was reopened");

  const record = await readRecord(active.sessionId);
  assert.equal(record.result, "ESCAPED", "the record is untouched");
  assert.equal(record.completionSeconds, 35 * 60);
});

test("resume is refused when there is nothing to resume", async () => {
  const nothing = await service.resumeSession();
  assert.equal(nothing.ok, false);
  assert.equal(nothing.code, "NO_SESSION");

  const unknown = await service.resumeSession({ sessionId: "SG-20260903-9999" });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "NOT_RESUMABLE");
});

test("a game that outlived its process is an orphan, not something to resume", async () => {
  // `resetForTests()` stands in for a restart: the journal record survives,
  // the in-memory session does not. Its clock could only be guessed at, so
  // resume refuses and the orphan prompt is the way back.
  const active = await pressStart();
  countdownStarts();
  advance(18 * MINUTE);
  await service.endGame();

  const sessionId = active.sessionId;
  service.resetForTests(); // the app restarts

  const outcome = await service.resumeSession({ sessionId });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "NOT_RESUMABLE");
  assert.match(outcome.error, /restarted/);

  // ...and the orphan scan still finds it, which is the actual recovery path.
  const orphans = await service.listOrphanSessions();
  assert.equal(orphans.ok, true);
  assert.deepEqual(
    orphans.sessions.map((s) => s.sessionId),
    [sessionId]
  );
  assert.equal(orphans.sessions[0].clockFrozen, true);
});

test("getPendingFinish says whether the Stop can be taken back", async () => {
  // What the Finish dialog shows or hides its Resume button on. It must not
  // offer a Resume the main process is going to refuse.
  const active = await pressStart();
  countdownStarts();
  advance(12 * MINUTE);
  await service.endGame();

  assert.equal(service.getPendingFinish().resumable, true);
  assert.equal(service.getPendingFinish().sessionId, active.sessionId);

  // A new game started since - the old one can no longer be un-stopped.
  await service.startGame();
  assert.equal(service.getPendingFinish().resumable, false);
  const refused = await service.resumeSession({ sessionId: active.sessionId });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "NOT_RESUMABLE");
});

test("a resumed game left running is still caught by the orphan scan", async () => {
  // Resume puts a record back to IN_PROGRESS with no gameEndedAt, which is
  // exactly the shape the startup scan looks for. A GM who resumes and then
  // closes the app must not lose the game.
  const active = await pressStart();
  countdownStarts();
  advance(22 * MINUTE);
  await service.endGame();
  advance(30 * SECOND);
  await service.resumeSession({ sessionId: active.sessionId });

  const sessionId = active.sessionId;
  service.resetForTests(); // the app is closed mid-game

  const orphans = await service.listOrphanSessions();
  assert.equal(orphans.ok, true);
  assert.deepEqual(
    orphans.sessions.map((s) => s.sessionId),
    [sessionId]
  );
  assert.equal(
    orphans.sessions[0].clockFrozen,
    false,
    "the clock was un-frozen by the resume, so its completion time is unknown"
  );
});

test("resume is idempotent while the game is running", async () => {
  // Two control clients, or a double click. The state the caller asked for is
  // the state that holds, so this reports success rather than an error.
  const active = await pressStart();
  countdownStarts();
  advance(8 * MINUTE);
  await service.endGame();
  advance(10 * SECOND);

  const first = await service.resumeSession({ sessionId: active.sessionId });
  const second = await service.resumeSession({ sessionId: active.sessionId });

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(second.alreadyRunning, true);
  assert.equal(
    service.getActiveSession().pauseSeconds,
    10,
    "the second call added no second pause"
  );
});

// ---------------------------------------------------------------------------
// 3. The state that drives the Start button
// ---------------------------------------------------------------------------

test("get-active-session is null before a game and an object during one", async () => {
  // The Start button is disabled exactly when this is non-null, and it is read
  // from the main process rather than from a renderer flag so that a control
  // page opened or reloaded mid-game agrees with the one that started it.
  assert.equal(service.getActiveSession(), null, "Start is usable");

  const active = await pressStart();
  assert.ok(service.getActiveSession(), "Start is disabled from the moment Start is pressed");
  assert.equal(
    service.getActiveSession().timerStartedAt,
    null,
    "and while the intro video is still playing, before the countdown begins"
  );

  countdownStarts();
  assert.ok(service.getActiveSession(), "still disabled once the countdown runs");

  advance(30 * MINUTE);
  await service.endGame();
  assert.equal(
    service.getActiveSession(),
    null,
    "Stop freezes the clock and closes the live session, so Start is usable again"
  );

  // ...and a Resume disables it again, because a resumed game is still running.
  advance(15 * SECOND);
  await service.resumeSession({ sessionId: active.sessionId });
  assert.ok(service.getActiveSession(), "still running after a resume");

  advance(5 * MINUTE);
  await service.endGame();
  await service.finalizeSession({
    sessionId: active.sessionId,
    result: "ESCAPED",
  });
  assert.equal(service.getActiveSession(), null, "finalized: usable again");
});

test("a second control client reads the same live session, team name included", async () => {
  // There is one live session in one process, so two control clients cannot
  // disagree about whether a game is running - which is the entire reason the
  // button asks rather than remembers.
  await pressStart();
  await service.updateSessionDetails({ teamName: "The Ravens", staffId: "S001", staffName: "Fred" });
  countdownStarts();
  advance(7 * MINUTE);

  const asSeenByAnotherClient = service.getActiveSession();
  assert.equal(asSeenByAnotherClient.teamName, "The Ravens");
  assert.equal(asSeenByAnotherClient.staffName, "Fred");
  assert.equal(asSeenByAnotherClient.elapsedSeconds, 7 * 60);
  assert.equal(asSeenByAnotherClient.running, true);
  assert.equal(asSeenByAnotherClient.paused, false);
});

// ---------------------------------------------------------------------------
// The patch shape, directly
// ---------------------------------------------------------------------------

test("buildDetailsPatch omits what the GM left blank", async () => {
  // The mechanism behind "never overwrite a real value with a placeholder":
  // absent keys, not empty strings, so a plain shallow merge does the right
  // thing at every call site rather than each one needing a special case.
  assert.deepEqual(service.buildDetailsPatch({}), {});
  assert.deepEqual(service.buildDetailsPatch(undefined), {});
  assert.deepEqual(
    service.buildDetailsPatch({ teamName: "  ", staffId: "  ", staffName: "Fred" }),
    {},
    "a staff NAME with no id is not a Game Master"
  );

  // teamSize is the deliberate exception: sent-but-blank means null, so a size
  // typed by mistake can be cleared.
  assert.deepEqual(service.buildDetailsPatch({ teamSize: "" }), { teamSize: null });
  assert.deepEqual(service.buildDetailsPatch({ teamSize: "6" }), { teamSize: 6 });
  assert.deepEqual(
    service.buildDetailsPatch({ teamSize: "400" }),
    { teamSize: null },
    "out of range is null, never NaN, in a permanent record"
  );

  assert.deepEqual(service.buildDetailsPatch({ staffId: " S001 " }), {
    staffId: "S001",
    staffName: rules.PLACEHOLDER_STAFF_NAME,
  });
});
