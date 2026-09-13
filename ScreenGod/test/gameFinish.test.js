// Stage 5 tests: the Finish Game dialog's rules, the two-phase finish, and
// orphan recovery.
//
// Three halves (the arithmetic is the interesting one):
//
//   1. control_section/gameResults.js — pure rules, no fs, no fake clock. This
//      is where the player-screen text lives, so the ESCAPED message is
//      asserted character for character: it is what the room has shown guests
//      for years and Stage 5 must not have changed it.
//
//   2. The two-phase finish — endGame() freezes the clock, finalizeSession()
//      records the result, and the gap between them (the GM filling in the
//      form) must not be able to touch a single number. Driven with the same
//      injected clock and temp-folder sessionStore the Stage 2 suite uses, so
//      "the GM took four minutes" is four microseconds here.
//
//   3. Orphan recovery — a session left IN_PROGRESS by a killed process, whose
//      hintCount has to be rebuilt from the hint journal because the in-memory
//      counter died with the process.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const service = require("../analytics/gameSessionService.js");
const sessionStore = require("../storage/sessionStore.js");
const gameResults = require("../control_section/gameResults.js");
const hintDetails = require("../control_section/hintDetails.js");

const MINUTE = 60 * 1000;

// ---------------------------------------------------------------------------
// 1. The shared result rules
// ---------------------------------------------------------------------------

test("the ESCAPED player message is byte-for-byte what stopGame() always sent", () => {
  // Including the spaces around the colon and the trailing space. This is the
  // string the display has shown for years; the plan's Stage 5 "done when"
  // says the ESCAPED path must still look identical to today.
  assert.equal(
    gameResults.playerMessage("ESCAPED", { formattedTime: "42:13" }),
    "ESCAPED!<br><br> Time : 42:13 "
  );
});

test("Stop shows ESCAPED by default, before any result is chosen", () => {
  assert.equal(gameResults.DEFAULT_STOP_RESULT, gameResults.RESULT_ESCAPED);
  assert.equal(
    gameResults.playerMessage(gameResults.DEFAULT_STOP_RESULT, { formattedTime: "42:13" }),
    "ESCAPED!<br><br> Time : 42:13 "
  );
});

test("FAILED announces the time too; ABORTED clears the screen instead", () => {
  assert.equal(
    gameResults.playerMessage("FAILED", { formattedTime: "60:00" }),
    "GAME OVER!<br><br> Time : 60:00 "
  );
  // `null` is meaningful: clear the display. Distinct from `undefined`, which
  // is "no result chosen, leave the display alone" (the Decide Later path).
  assert.equal(gameResults.playerMessage("ABORTED", { formattedTime: "12:00" }), null);
  assert.equal(gameResults.playerMessage("", {}), undefined);
  assert.equal(gameResults.playerMessage("NONSENSE", {}), undefined);
});

test("the end-of-game message would be a CUSTOM hint if the system flag were dropped", () => {
  // clues.js sends it through sendCurrentClue({ system: true }), so it is never
  // recorded. Assert what would happen without the flag, so the flag's
  // importance stays visible — this mirrors the Stage 4 test for the same
  // message and keeps it meaningful now that FAILED has one too.
  for (const [result, label] of [
    ["ESCAPED", "ESCAPED! Time : 42:13"],
    ["FAILED", "GAME OVER! Time : 42:13"],
  ]) {
    const wouldBe = hintDetails.describeSend({
      clue: {
        type: "text",
        text: gameResults.playerMessage(result, { formattedTime: "42:13" }),
      },
    });
    assert.equal(wouldBe.hintType, "CUSTOM");
    assert.equal(wouldBe.clueLabel, label);
  }
});

test("leaderboard eligibility defaults to off for ABORTED and on otherwise", () => {
  assert.equal(gameResults.defaultEligibility("ESCAPED"), true);
  assert.equal(gameResults.defaultEligibility("FAILED"), true);
  assert.equal(gameResults.defaultEligibility("ABORTED"), false);
});

test("only an abort asks for, or keeps, a reason", () => {
  assert.equal(gameResults.requiresAbortReason("ABORTED"), true);
  assert.equal(gameResults.requiresAbortReason("ESCAPED"), false);

  // A reason typed before switching the result away from ABORTED must not
  // survive onto a record that needs no explanation.
  const escaped = gameResults.normalize({
    result: "ESCAPED",
    abortReason: "Fire alarm",
  });
  assert.equal(escaped.abortReason, null);
  assert.equal(escaped.aborted, false);
});

test("validation catches a missing result and an abort with no reason", () => {
  assert.deepEqual(gameResults.validate({}).errors, ["Choose a result."]);
  assert.equal(gameResults.validate({ result: "ESCAPED" }).ok, true);

  const abort = gameResults.validate({ result: "ABORTED", abortReason: "  " });
  assert.equal(abort.ok, false);
  assert.ok(abort.fields.includes("abortReason"));

  assert.equal(
    gameResults.validate({ result: "ABORTED", abortReason: "Fire alarm" }).ok,
    true
  );
});

// ---------------------------------------------------------------------------
// 2. The two-phase finish
// ---------------------------------------------------------------------------

const tempDataFolder = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-finish-"));

let clock = Date.parse("2026-09-02T10:00:00.000Z");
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

test.beforeEach(async () => {
  service.resetForTests();
  clock = Date.parse("2026-09-02T10:00:00.000Z");
  // Drain sessionStore's write queue BEFORE deleting the journals. Some of the
  // service's writes are deliberately fire-and-forget (persistPatch, which
  // records timerStartedAt without making the clock wait on a disk write), so
  // a test that ends mid-game can still have one in flight. Deleting the file
  // out from under it would let it land afterwards and leak a stale record
  // into the next test.
  await sessionStore.runExclusive(() => {});
  for (const file of ["sessions.json", "hint-events.json", "staff.json"]) {
    fs.rmSync(path.join(tempDataFolder, file), { force: true });
  }
});

/** Start a game and run the countdown for `playedMs`, then press Stop. */
async function playThenStop(playedMs, details) {
  await service.startGame(details);
  advance(45 * 1000); // the intro video gap
  service.notifyTimerRunning();
  advance(playedMs);
  return service.endGame();
}

async function onlySession() {
  const sessions = await sessionStore.readSessions();
  assert.equal(sessions.length, 1, "exactly one record per game");
  return sessions[0];
}

test("Stop freezes the clock and leaves the record open for a result", async () => {
  const frozen = await playThenStop(42 * MINUTE, { teamName: "The Ravens" });

  // The clock is stopped and the numbers are final...
  assert.equal(frozen.completionSeconds, 42 * 60);
  assert.equal(frozen.overtimeSeconds, 0);
  assert.ok(frozen.gameEndedAt, "gameEndedAt is stamped at Stop, not at Save");
  // ...but no result has been chosen, so the record is still open.
  assert.equal(frozen.result, "IN_PROGRESS");

  const pending = service.getPendingFinish();
  assert.equal(pending.sessionId, frozen.sessionId);
  assert.equal(pending.completionSeconds, 42 * 60);

  const stored = await onlySession();
  assert.equal(stored.result, "IN_PROGRESS");
  assert.equal(stored.completionSeconds, 42 * 60);
});

test("the time the GM spends in the dialog does not reach the record", async () => {
  // THE CRUX OF STAGE 5. Stop at 42:00; the GM then dithers for four minutes.
  const frozen = await playThenStop(42 * MINUTE, { teamName: "The Ravens" });
  advance(4 * MINUTE);

  const outcome = await service.finalizeSession({
    sessionId: frozen.sessionId,
    result: "ESCAPED",
  });
  assert.equal(outcome.ok, true);

  const record = await onlySession();
  assert.equal(record.result, "ESCAPED");
  assert.equal(record.completionSeconds, 42 * 60, "42:00, not 46:00");
  assert.equal(
    record.gameEndedAt,
    frozen.gameEndedAt,
    "the end of the game is when Stop was pressed"
  );
});

test("an ESCAPED finish is eligible and carries no abort reason", async () => {
  const frozen = await playThenStop(30 * MINUTE);
  await service.finalizeSession({ sessionId: frozen.sessionId, result: "ESCAPED" });

  const record = await onlySession();
  assert.equal(record.result, "ESCAPED");
  assert.equal(record.leaderboardEligible, true);
  assert.equal(record.aborted, false);
  assert.equal(record.abortReason, null);
});

test("a FAILED finish is saved as FAILED and keeps its real completion time", async () => {
  const frozen = await playThenStop(60 * MINUTE);
  await service.finalizeSession({ sessionId: frozen.sessionId, result: "FAILED" });

  const record = await onlySession();
  assert.equal(record.result, "FAILED");
  assert.equal(record.aborted, false);
  assert.equal(record.completionSeconds, 3600);
  // The flag records the GM's judgement; Stage 6's ranking excludes non-escapes
  // by RESULT regardless, so a ticked FAILED still cannot rank.
  assert.equal(record.leaderboardEligible, true);
});

test("an ABORTED finish defaults to ineligible and stores its reason", async () => {
  const frozen = await playThenStop(12 * MINUTE);
  await service.finalizeSession({
    sessionId: frozen.sessionId,
    result: "ABORTED",
    abortReason: "Fire alarm - building evacuated",
  });

  const record = await onlySession();
  assert.equal(record.result, "ABORTED");
  assert.equal(record.aborted, true);
  assert.equal(record.abortReason, "Fire alarm - building evacuated");
  assert.equal(record.leaderboardEligible, false, "defaults to unticked");
});

test("an abort with no reason is refused before anything is written", async () => {
  const frozen = await playThenStop(12 * MINUTE);
  const outcome = await service.finalizeSession({
    sessionId: frozen.sessionId,
    result: "ABORTED",
  });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "INVALID");
  const record = await onlySession();
  assert.equal(record.result, "IN_PROGRESS", "still open, nothing was written");
});

test("the GM can override the eligibility default in either direction", async () => {
  const frozen = await playThenStop(20 * MINUTE);
  await service.finalizeSession({
    sessionId: frozen.sessionId,
    result: "ABORTED",
    abortReason: "Restarted for a broken prop",
    leaderboardEligible: true,
  });
  assert.equal((await onlySession()).leaderboardEligible, true);
});

test("notes round-trip exactly, including on an escape", async () => {
  const notes = "Ran the vault reset twice; team asked for the intro again.";
  const frozen = await playThenStop(35 * MINUTE);
  await service.finalizeSession({
    sessionId: frozen.sessionId,
    result: "ESCAPED",
    notes,
  });

  assert.equal((await onlySession()).notes, notes);
});

test("overtime on the plan's test C: 67:15 played is +07:15 over an hour", async () => {
  const frozen = await playThenStop(67 * MINUTE + 15 * 1000);
  await service.finalizeSession({ sessionId: frozen.sessionId, result: "ESCAPED" });

  const record = await onlySession();
  assert.equal(record.completionSeconds, 67 * 60 + 15);
  assert.equal(record.overtimeSeconds, 7 * 60 + 15, "07:15 of overtime");
  assert.equal(gameResults.formatClock(record.overtimeSeconds), "07:15");
});

test("overtime at exactly the official duration is zero, not one second", async () => {
  const frozen = await playThenStop(60 * MINUTE);
  await service.finalizeSession({ sessionId: frozen.sessionId, result: "FAILED" });

  const record = await onlySession();
  assert.equal(record.completionSeconds, 3600);
  assert.equal(record.overtimeSeconds, 0, "the boundary is not overtime");
});

test("a session cannot be finalized twice", async () => {
  const frozen = await playThenStop(30 * MINUTE);

  const first = await service.finalizeSession({
    sessionId: frozen.sessionId,
    result: "ESCAPED",
  });
  assert.equal(first.ok, true);

  // A second click, or a second control client. Either way: refused, and the
  // stored record is untouched.
  const second = await service.finalizeSession({
    sessionId: frozen.sessionId,
    result: "ABORTED",
    abortReason: "Changed my mind",
  });
  assert.equal(second.ok, false);
  assert.equal(second.alreadyFinalized, true);
  assert.equal(second.code, "ALREADY_FINALIZED");

  const record = await onlySession();
  assert.equal(record.result, "ESCAPED");
  assert.equal(record.abortReason, null);
});

test("the pending slot is released once a result is recorded", async () => {
  const frozen = await playThenStop(30 * MINUTE);
  assert.ok(service.getPendingFinish());

  await service.finalizeSession({ sessionId: frozen.sessionId, result: "ESCAPED" });
  assert.equal(service.getPendingFinish(), null);
});

test("finalizing an unknown session, or none at all, is refused", async () => {
  assert.equal((await service.finalizeSession({ result: "ESCAPED" })).code, "NO_SESSION");
  assert.equal(
    (await service.finalizeSession({ sessionId: "SG-19700101-0001", result: "ESCAPED" }))
      .code,
    "NO_SESSION"
  );
});

test("a game still being played cannot be finished without pressing Stop", async () => {
  const started = await service.startGame({ teamName: "The Ravens" });
  service.notifyTimerRunning();

  const outcome = await service.finalizeSession({
    sessionId: started.session.sessionId,
    result: "ESCAPED",
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "STILL_RUNNING");
});

test("a Stop with no game running has nothing to freeze", async () => {
  assert.equal(await service.endGame(), null);
  assert.equal(service.getPendingFinish(), null);
});

test("the stop-pause is still not counted after the split", async () => {
  // clues.js pauses the timer immediately after notifying game-stopped. The
  // live session is cleared synchronously by endGame(), so that pause lands on
  // nothing — the Stage 2 property, re-asserted because Stage 5 moved what
  // endGame does.
  const frozen = await playThenStop(25 * MINUTE);
  advance(3 * 1000);
  assert.equal(service.notifyTimerPaused(), "ignored");

  await service.finalizeSession({ sessionId: frozen.sessionId, result: "ESCAPED" });
  const record = await onlySession();
  assert.equal(record.pauseSeconds, 0);
  assert.equal(record.completionSeconds, 25 * 60);
});

// ---------------------------------------------------------------------------
// 3. Orphan recovery
// ---------------------------------------------------------------------------

/**
 * Simulate a process that died mid-game: run a real game far enough to write
 * the IN_PROGRESS record and some hint rows, then drop the in-memory session
 * WITHOUT stopping it — which is exactly what a kill does.
 */
async function abandonGameAfterHints(hintCount, details) {
  const started = await service.startGame(details);
  service.notifyTimerRunning();
  for (let i = 0; i < hintCount; i += 1) {
    advance(3 * MINUTE);
    // The real payload shape: what clues.js builds at send time.
    await service.recordHintSent(
      hintDetails.describeSend({
        clue: { type: "text", text: `Hint number ${i + 1}`, container: 1 },
        containerName: "Study",
      })
    );
  }
  const sessionId = started.session.sessionId;
  service.resetForTests(); // the process died here
  return sessionId;
}

test("an unfinished session is offered back with hintCount rebuilt from the journal", async () => {
  const sessionId = await abandonGameAfterHints(3, { teamName: "The Ravens" });

  // The stored record still says 0 — the counter only ever lived in memory.
  const stale = await sessionStore.getSession(sessionId);
  assert.equal(stale.result, "IN_PROGRESS");
  assert.equal(stale.hintCount, 0);

  const scan = await service.listOrphanSessions();
  assert.equal(scan.ok, true);
  assert.equal(scan.sessions.length, 1);
  assert.equal(scan.sessions[0].sessionId, sessionId);
  assert.equal(scan.sessions[0].hintCount, 3, "derived from the hint rows");
  assert.equal(scan.sessions[0].clockFrozen, false, "the app died mid-game");
});

test("finalizing an orphan writes the derived hintCount, not the stale zero", async () => {
  const sessionId = await abandonGameAfterHints(4, { teamName: "The Ravens" });

  const outcome = await service.finalizeSession({
    sessionId,
    result: "ABORTED",
    abortReason: gameResults.DEFAULT_ORPHAN_ABORT_REASON,
    notes: "Power cut.",
  });
  assert.equal(outcome.ok, true);

  const record = await sessionStore.getSession(sessionId);
  assert.equal(record.result, "ABORTED");
  assert.equal(record.abortReason, "App closed during game");
  assert.equal(record.notes, "Power cut.");
  assert.equal(record.hintCount, 4);

  const rows = await sessionStore.readHintEventsForSession(sessionId);
  assert.equal(record.hintCount, rows.length, "matches the journal exactly");
});

test("an orphan whose clock was never stopped cannot be made eligible", async () => {
  const sessionId = await abandonGameAfterHints(1, { teamName: "The Ravens" });

  // Even if the GM (or a rogue client) ticks the box.
  await service.finalizeSession({
    sessionId,
    result: "ESCAPED",
    leaderboardEligible: true,
  });

  const record = await sessionStore.getSession(sessionId);
  assert.equal(record.result, "ESCAPED", "what happened is still recorded");
  assert.equal(
    record.leaderboardEligible,
    false,
    "but an unknown completion time cannot be ranked"
  );
});

test("a game killed with the Finish dialog open keeps its frozen numbers", async () => {
  // Stop WAS pressed, so the clock is frozen and gameEndedAt is stamped; the
  // app then died before the GM answered. On the next launch the orphan is
  // offered with real numbers, and can go on the leaderboard.
  const frozen = await playThenStop(38 * MINUTE, { teamName: "The Ravens" });
  service.resetForTests(); // the process died with the dialog open

  const scan = await service.listOrphanSessions();
  assert.equal(scan.sessions.length, 1);
  assert.equal(scan.sessions[0].clockFrozen, true);
  assert.equal(scan.sessions[0].completionSeconds, 38 * 60);

  await service.finalizeSession({ sessionId: frozen.sessionId, result: "ESCAPED" });
  const record = await onlySession();
  assert.equal(record.completionSeconds, 38 * 60);
  assert.equal(record.leaderboardEligible, true);
});

test("a game finished normally is not offered as an orphan", async () => {
  const frozen = await playThenStop(30 * MINUTE);
  await service.finalizeSession({ sessionId: frozen.sessionId, result: "ESCAPED" });

  const scan = await service.listOrphanSessions();
  assert.equal(scan.ok, true);
  assert.deepEqual(scan.sessions, []);
});

test("a Start that supersedes a running game leaves no orphan behind", async () => {
  // Stage 2's supersede path finalizes the abandoned game as ABORTED with its
  // own reason. The orphan prompt and that path have to agree about what an
  // interrupted game looks like, or the GM would be asked about a game the app
  // already dealt with.
  await service.startGame({ teamName: "First" });
  service.notifyTimerRunning();
  advance(10 * MINUTE);
  await service.startGame({ teamName: "Second" });

  const sessions = await sessionStore.readSessions();
  const first = sessions.find((s) => s.teamName === "First");
  assert.equal(first.result, "ABORTED");
  assert.equal(first.abortReason, gameResults.SUPERSEDED_ABORT_REASON);
  assert.equal(first.leaderboardEligible, false);

  const scan = await service.listOrphanSessions();
  assert.equal(scan.sessions.length, 0, "the superseded game is not an orphan");
});

test("the orphan scan survives a corrupt journal instead of throwing", async () => {
  // storage/sessionStore.js deliberately refuses to reset a file it cannot
  // parse. This scan runs while the console is booting, so it must report the
  // problem as data rather than take the app down with it.
  fs.writeFileSync(path.join(tempDataFolder, "sessions.json"), "{ not json", "utf8");

  const scan = await service.listOrphanSessions();
  assert.equal(scan.ok, false);
  assert.equal(scan.code, "JOURNAL_CORRUPT");
  assert.deepEqual(scan.sessions, []);
});
