// test/autoFinalize.test.js
//
// Stop used to open the Finish Game dialog and leave the journal record
// `result: "IN_PROGRESS"` until a GM answered it. That dialog is gone from
// the Stop path: `ipc/sessionHandlers.js`'s "game-stopped" now calls
// gameSessionService.endGame() and then immediately
// finalizeSession({result: "ESCAPED", autoFinalized: true}), fire-and-forget.
// This file covers what that change touches and what had NO coverage before
// it: the `autoFinalized` flag finalizeSession() now writes, and the
// resumeSession() relaxation that lets an auto-finalized (but not a human
// finalized) record be un-done.
//
// APPROACH: every test drives the service functions directly, in the same
// order ipc/sessionHandlers.js's "game-stopped" handler uses -
// gameSessionService.endGame() then
// gameSessionService.finalizeSession({..., autoFinalized: true}) - rather
// than calling the fire-and-forget event handler itself. The handler returns
// undefined and its promise chain is not observable from outside, so driving
// it directly is what makes these tests deterministic instead of a timer
// race; ipc/sessionHandlers.js's own comments confirm this is the exact
// ordering "game-stopped" relies on (endGame() clears `live` synchronously
// before finalizeSession() is even called, so its STILL_RUNNING guard never
// fires).
//
// Harness copied from test/gameSessionService.test.js: a temp-folder
// sessionStore and an injected clock so a whole game (including a stopped
// interval) runs in microseconds with exact numbers.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const service = require("../analytics/gameSessionService.js");
const sessionStore = require("../storage/sessionStore.js");

const MINUTE = 60 * 1000;

const tempDataFolder = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-autofinalize-"));

let clock = Date.parse("2026-09-14T09:00:00.000Z");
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

test("endGame() + finalizeSession({autoFinalized:true}) records ESCAPED with autoFinalized:true", async () => {
  // This is the exact pair of calls "game-stopped" makes. If either the
  // result or the flag stopped landing on the stored record, Stop would
  // silently go back to leaving games IN_PROGRESS forever, or the resume
  // relaxation below would never trigger because it reads this flag.
  await service.startGame();
  service.notifyTimerRunning();
  advance(20 * MINUTE);

  const frozen = await service.endGame();
  const outcome = await service.finalizeSession({
    sessionId: frozen.sessionId,
    result: "ESCAPED",
    autoFinalized: true,
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.record.result, "ESCAPED");
  assert.equal(outcome.record.autoFinalized, true);

  const stored = await sessionStore.getSession(frozen.sessionId);
  assert.equal(stored.result, "ESCAPED");
  assert.equal(stored.autoFinalized, true);
});

// THE REGRESSION TEST, and the most important one in this file.
//
// Before this fix, finalizeSession() cleared the room's pending handle on
// EVERY finalize, including an auto-finalize. That handle is not bookkeeping
// about a dialog - it is the only way resumeSession() can rebuild the live
// session, because a frozen record carries derived totals (completionSeconds
// etc.), not the pauseSegments they were derived from. Clearing it on an
// auto-finalize meant every ordinary Stop silently made Resume impossible:
// pressing "Resume Session" a moment later always answered NOT_RESUMABLE with
// a message blaming a restart that never happened, even though the game the
// GM had just stopped was still sitting right there in memory. This test
// proves the handle survives an auto-finalize and that Resume actually works.
test("resumeSession() succeeds after an auto-finalize and un-does it", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(15 * MINUTE);

  const frozen = await service.endGame();
  const sessionId = frozen.sessionId;
  const finalizeOutcome = await service.finalizeSession({
    sessionId,
    result: "ESCAPED",
    autoFinalized: true,
  });
  assert.equal(finalizeOutcome.ok, true);
  assert.equal(finalizeOutcome.record.autoFinalized, true);

  const resumeOutcome = await service.resumeSession({ sessionId });
  assert.equal(resumeOutcome.ok, true, resumeOutcome.error);

  const stored = await sessionStore.getSession(sessionId);
  assert.equal(stored.result, "IN_PROGRESS");
  assert.equal(stored.autoFinalized, false);

  const active = service.getActiveSession();
  assert.ok(active, "the game must be live again");
  assert.equal(active.sessionId, sessionId);
  assert.equal(active.running, true);
});

// control_section/resumeBar.js calls window.gameSession.resumeSession({}) -
// no sessionId at all, relying entirely on the pending handle endGame()
// parked for this room. If resumeSession() ever started requiring an
// explicit id, the inline resume bar's button would be dead: every click
// would answer NO_SESSION even though a game was plainly waiting to be
// un-stopped.
test("resumeSession() with no sessionId resumes via the pending fallback (resumeBar.js's call shape)", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(6 * MINUTE);

  const frozen = await service.endGame();
  const sessionId = frozen.sessionId;
  await service.finalizeSession({ sessionId, result: "ESCAPED", autoFinalized: true });

  const resumeOutcome = await service.resumeSession({}); // exactly resumeBar.js's call
  assert.equal(resumeOutcome.ok, true, resumeOutcome.error);
  assert.equal(resumeOutcome.sessionId, sessionId);

  const active = service.getActiveSession();
  assert.ok(active);
  assert.equal(active.sessionId, sessionId);
});

// A record a GM finalized on purpose - through the Finish dialog, or (as
// here) a direct finalizeSession() call with no `autoFinalized` - carries no
// such flag, and reopening it would let a game already published on the
// leaderboard start silently accumulating time again. This must still be
// refused, exactly as before Stop started auto-finalizing anything.
test("a human finalize (no autoFinalized) is still refused by resumeSession as ALREADY_FINALIZED", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(10 * MINUTE);

  const frozen = await service.endGame();
  const sessionId = frozen.sessionId;
  const finalizeOutcome = await service.finalizeSession({ sessionId, result: "FAILED" });
  assert.equal(finalizeOutcome.ok, true);
  assert.equal(finalizeOutcome.record.autoFinalized, false);

  const before = await sessionStore.getSession(sessionId);

  const resumeOutcome = await service.resumeSession({ sessionId });
  assert.equal(resumeOutcome.ok, false);
  assert.equal(resumeOutcome.code, "ALREADY_FINALIZED");

  const after = await sessionStore.getSession(sessionId);
  assert.deepEqual(after, before, "a refused resume must not touch the record");
});

// The flip side of the relaxation above: a human finalize must still clear
// the pending handle, because a human has decided and there is nothing left
// to take back. Checked two ways - directly via getPendingFinish(), and by
// confirming a second resumeSession() call still cannot succeed.
test("a human finalize still clears the pending handle", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(8 * MINUTE);

  const frozen = await service.endGame();
  const sessionId = frozen.sessionId;

  // Before finalizing, endGame() has already parked the resume handle.
  assert.ok(service.getPendingFinish());

  await service.finalizeSession({ sessionId, result: "ESCAPED" }); // human finalize

  assert.equal(service.getPendingFinish(), null, "a human decision clears the handle");

  const first = await service.resumeSession({ sessionId });
  assert.equal(first.ok, false);
  assert.ok(["NOT_RESUMABLE", "ALREADY_FINALIZED"].includes(first.code));

  const second = await service.resumeSession({ sessionId });
  assert.equal(second.ok, false);
  assert.ok(["NOT_RESUMABLE", "ALREADY_FINALIZED"].includes(second.code));
});

// ---------------------------------------------------------------------------
// resultRecorded: the flag server/updater.js's roomBlocker() actually reads
// ---------------------------------------------------------------------------
//
// The bug this flag fixed was one level up from anything above: updater.js
// used to treat the bare presence of a pending handle as "no result yet" and
// refuse software updates after every ordinary Stop, because the handle
// deliberately survives an auto-finalize (that is the whole point of the
// tests above). getPendingFinish() now also hands out `resultRecorded`, set
// the instant finalizeSession() writes the result. These three tests pin
// that flag through its full lifecycle: absent right after Stop, true once
// the auto-finalize lands, and the entry gone entirely after a human decides.

test("right after endGame(), before any finalize, resultRecorded is false", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(7 * MINUTE);

  await service.endGame();

  // The genuine "no result yet" state updater.js must still block on.
  const pending = service.getPendingFinish();
  assert.ok(pending);
  assert.equal(pending.resultRecorded, false);
});

test("after an auto-finalize, resultRecorded is true", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(9 * MINUTE);

  const frozen = await service.endGame();
  await service.finalizeSession({
    sessionId: frozen.sessionId,
    result: "ESCAPED",
    autoFinalized: true,
  });

  // The handle survives (proven above), but must now say the result is in.
  const pending = service.getPendingFinish();
  assert.ok(pending, "the resume handle must still be there");
  assert.equal(pending.resultRecorded, true);
});

test("after a human finalize, getPendingFinish() is null outright", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(11 * MINUTE);

  const frozen = await service.endGame();
  await service.finalizeSession({ sessionId: frozen.sessionId, result: "ESCAPED" }); // human

  // No handle at all - not one with resultRecorded:true - since a human
  // finalize has nothing left to undo.
  assert.equal(service.getPendingFinish(), null);
});

// The whole point of recording the stopped interval as a pause rather than
// leaving it open or dropping it: the GM's dithering over an accidental Stop
// must not inflate the completion time once the game resumes.
test("the stopped stretch during Resume is recorded as pause time, not play time", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(10 * MINUTE);

  const frozen = await service.endGame();
  const sessionId = frozen.sessionId;
  await service.finalizeSession({ sessionId, result: "ESCAPED", autoFinalized: true });

  advance(4 * MINUTE); // the GM notices the mistake 4 minutes after Stop
  const resumeOutcome = await service.resumeSession({ sessionId });
  assert.equal(resumeOutcome.ok, true);
  assert.equal(resumeOutcome.countedAsPause, true);
  assert.equal(resumeOutcome.stoppedSeconds, 4 * 60);

  const active = service.getActiveSession();
  assert.equal(active.pauseSeconds, 4 * 60);
  assert.equal(active.elapsedSeconds, 10 * 60, "the original 10 minutes of play, unchanged");
});

// End to end: Resume is not a one-shot escape hatch. A game un-stopped once
// must be able to run on and be stopped again like any other, and the second
// Stop has to auto-finalize it exactly the same way the first one tried to.
test("resuming, then stopping again, produces a sane final record (auto-finalized again as ESCAPED)", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(10 * MINUTE);

  const frozen = await service.endGame();
  const sessionId = frozen.sessionId;
  await service.finalizeSession({ sessionId, result: "ESCAPED", autoFinalized: true });

  advance(2 * MINUTE); // stopped interval - becomes pause time
  await service.resumeSession({ sessionId });

  advance(20 * MINUTE); // more play after resuming
  const secondFrozen = await service.endGame();
  assert.equal(secondFrozen.sessionId, sessionId, "same game, not a new record");
  const secondOutcome = await service.finalizeSession({
    sessionId,
    result: "ESCAPED",
    autoFinalized: true,
  });
  assert.equal(secondOutcome.ok, true);

  const stored = await sessionStore.getSession(sessionId);
  assert.equal(stored.result, "ESCAPED");
  assert.equal(stored.autoFinalized, true);
  assert.equal(stored.completionSeconds, 30 * 60, "10 before the stop, 20 after resuming");
  assert.equal(stored.pauseSeconds, 2 * 60);

  const sessions = await sessionStore.readSessions();
  assert.equal(sessions.length, 1, "resume updates the one record in place");

  // Resumable again, exactly as any freshly auto-finalized game is.
  assert.ok(service.getPendingFinish());
});

// ---------------------------------------------------------------------------
// WHEN THE RESUME WINDOW CLOSES
// ---------------------------------------------------------------------------
//
// Everything above is about how long the undo LASTS. These are about how it
// ENDS, and they exist because it did not end at all: the five-minute end
// reset in server/roomTimer.js clears the board and puts the clock back to
// 60:00, but it touched nothing in this module, so a Resume pressed after it
// still succeeded. The game came back onto a room that was visibly waiting
// for the next group, and the five idle minutes were pushed onto the previous
// group's pauseSegments as though someone had paused mid-game.
//
// The trigger to keep straight: an AUTO-FINALIZE must not close this window
// (the test above proves it does not) and the END RESET must. They happen
// milliseconds and minutes after the same Stop respectively, and the answer
// is opposite in each case.

test("endResumeWindow() makes a resume that would otherwise succeed fail instead", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(20 * MINUTE);

  const frozen = await service.endGame();
  const sessionId = frozen.sessionId;
  await service.finalizeSession({ sessionId, result: "ESCAPED", autoFinalized: true });

  // The counterfactual this whole change rests on: at this instant the resume
  // WOULD work. Asserted rather than assumed, so that if some future change
  // makes an auto-finalized game unresumable on its own, this test starts
  // failing here instead of passing for the wrong reason.
  assert.equal(service.getPendingFinish().resumable, true);

  advance(5 * MINUTE); // the room resets
  assert.equal(service.endResumeWindow(), true, "an open window was closed");

  const outcome = await service.resumeSession({ sessionId });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "ROOM_RESET");

  assert.equal(service.getActiveSession(), null, "no game may be live again");
});

// resumeBar.js's call shape - no sessionId, resolved through the pending
// handle. That path reaches a different branch of resumeSession() than the
// explicit-id one above (the id is derived from `pending` rather than
// compared against it), so it is refused separately or not at all.
test("a bare resumeSession({}) is refused too once the room has reset", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(12 * MINUTE);

  const frozen = await service.endGame();
  await service.finalizeSession({
    sessionId: frozen.sessionId,
    result: "ESCAPED",
    autoFinalized: true,
  });
  service.endResumeWindow();

  const outcome = await service.resumeSession({}); // exactly resumeBar.js's call
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "ROOM_RESET");
});

// The half of the pending entry that must SURVIVE. Only the resume handle is
// dropped: the frozen record stays, so a GM who opens the Finish dialog after
// the room has reset still sees the game that was played and can still record
// a result for it. Clearing the whole entry would have been the easy fix and
// would have left them an empty dialog.
test("the frozen record outlives the resume window, with resumable false", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(25 * MINUTE);

  const frozen = await service.endGame();
  const before = service.getPendingFinish();
  assert.equal(before.resumable, true);

  service.endResumeWindow();

  const after = service.getPendingFinish();
  assert.ok(after, "the Finish dialog still has a game to show");
  assert.equal(after.sessionId, frozen.sessionId);
  assert.equal(after.resumable, false, "but it must not offer Resume");
  assert.equal(after.completionSeconds, before.completionSeconds);
  assert.equal(after.gameEndedAt, before.gameEndedAt);
});

// The reset fires for every game, including the great majority that were
// finished properly and have no undo left to withdraw. It must be safe to
// call blind, and safe to call twice - roomTimer calls it from a timer, and
// a timer is exactly the kind of thing that ends up firing more than once.
test("endResumeWindow() is a no-op when there is nothing to withdraw", async () => {
  assert.equal(service.endResumeWindow(), false, "no pending game at all");

  await service.startGame();
  service.notifyTimerRunning();
  advance(5 * MINUTE);
  const frozen = await service.endGame();
  await service.finalizeSession({ sessionId: frozen.sessionId, result: "FAILED" }); // human

  assert.equal(service.endResumeWindow(), false, "a human finalize already cleared it");

  await service.startGame();
  service.notifyTimerRunning();
  advance(5 * MINUTE);
  await service.endGame();

  assert.equal(service.endResumeWindow(), true);
  assert.equal(service.endResumeWindow(), false, "the second call has nothing left to do");
});

// The one that must NOT change. A game stopped seconds ago is still the
// venue's accidental-Stop case, and the end reset is five minutes away.
// If endResumeWindow() ever got called from the auto-finalize path by
// mistake, this is what would catch it.
test("nothing about a fresh auto-finalized Stop closes the window on its own", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(18 * MINUTE);

  const frozen = await service.endGame();
  await service.finalizeSession({
    sessionId: frozen.sessionId,
    result: "ESCAPED",
    autoFinalized: true,
  });

  advance(30 * 1000); // half a minute later, the GM realises
  assert.equal(service.getPendingFinish().resumable, true);

  const outcome = await service.resumeSession({ sessionId: frozen.sessionId });
  assert.equal(outcome.ok, true, outcome.error);
});
