// test/updateSessionRecord.test.js
//
// The "update-session-record" invoke handler (ipc/sessionHandlers.js), driven
// directly through invokeHandlers as a plain `(payload) => ...` function -
// the same shape test/deleteSession.test.js uses.
//
// WHY THIS HANDLER EXISTS. Stop now auto-saves every game as ESCAPED the
// instant the clock freezes (see test/autoFinalize.test.js) - there is no
// dialog left where a GM corrects a wrong guess before it is written. This is
// that correction, reachable afterwards from the leaderboard's per-row
// editor: a partial patch onto an already-finished record. Never rejects -
// every failure comes back as `{ok:false, error, code}` - so every test here
// awaits the handler directly.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const service = require("../analytics/gameSessionService.js");
const sessionStore = require("../storage/sessionStore.js");
const sessionHandlers = require("../ipc/sessionHandlers.js");

const updateSessionRecord = sessionHandlers.invokeHandlers["update-session-record"];

const MINUTE = 60 * 1000;

const tempDataFolder = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-updaterecord-"));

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

/**
 * A finished record built the same way a real Stop leaves one behind -
 * startGame() -> notifyTimerRunning() -> endGame() -> finalizeSession() -
 * rather than a hand-assembled journal row. That matters for the fields this
 * file checks are left alone: a crafted fixture could accidentally omit one.
 */
async function finishedGame({ result = "ESCAPED", autoFinalized = true, minutes = 20 } = {}) {
  await service.startGame({ teamName: "The Vault", staffName: "Casey" });
  service.notifyTimerRunning();
  advance(minutes * MINUTE);
  const frozen = await service.endGame();
  const outcome = await service.finalizeSession({
    sessionId: frozen.sessionId,
    result,
    autoFinalized,
  });
  return outcome.record;
}

test("a blank, missing or non-string sessionId is refused as MISSING_SESSION_ID", async () => {
  for (const payload of [{ sessionId: "" }, { sessionId: "   " }, {}, undefined, { sessionId: 42 }]) {
    const outcome = await updateSessionRecord(payload);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "MISSING_SESSION_ID");
  }
});

test("an unknown sessionId is refused as SESSION_NOT_FOUND", async () => {
  const outcome = await updateSessionRecord({ sessionId: "SG-20260914-9999" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "SESSION_NOT_FOUND");
});

// A game still IN_PROGRESS is owned by the Stop/finalize path, not this one -
// same reasoning test/deleteSession.test.js's SESSION_IN_PROGRESS test
// documents for delete-session. The refusal is meaningless unless the record
// genuinely survives it untouched.
test("a record still IN_PROGRESS is refused as SESSION_IN_PROGRESS and is left untouched", async () => {
  const { session } = await service.startGame({ teamName: "Still Playing" });
  const sessionId = session.sessionId;
  service.notifyTimerRunning();

  const before = await sessionStore.getSession(sessionId);
  const outcome = await updateSessionRecord({ sessionId, teamName: "Renamed Mid-Game" });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "SESSION_IN_PROGRESS");

  const after = await sessionStore.getSession(sessionId);
  assert.deepEqual(after, before, "a refused edit must not touch the record");
});

// The partial-patch property is the one most likely to regress into blanking
// a field: only the key the caller actually sent should move. Checked in
// both directions - editing teamName must not disturb result (or anything
// else), and editing result must not disturb teamName.
test("editing only teamName leaves every other field exactly as it was", async () => {
  const record = await finishedGame({ result: "ESCAPED" });

  const outcome = await updateSessionRecord({
    sessionId: record.sessionId,
    teamName: "The Renamed Vault",
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.record.teamName, "The Renamed Vault");

  const { teamName: _before, ...restBefore } = record;
  const { teamName: _after, ...restAfter } = outcome.record;
  assert.deepEqual(restAfter, restBefore, "nothing but teamName may change");
});

test("editing only result leaves teamName (and staffName) untouched", async () => {
  const record = await finishedGame({ result: "ESCAPED" });

  const outcome = await updateSessionRecord({
    sessionId: record.sessionId,
    result: "FAILED",
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.record.result, "FAILED");
  assert.equal(outcome.record.teamName, record.teamName);
  assert.equal(outcome.record.staffName, record.staffName);
});

// An abort with no reason is the one thing the Finish dialog's own validate()
// must not accept, and this handler re-runs the identical check for a
// leaderboard edit - a stray or scripted call reaching this channel directly
// must be held to the same rule.
test("changing the result to ABORTED with a reason succeeds", async () => {
  const record = await finishedGame({ result: "ESCAPED" });

  const outcome = await updateSessionRecord({
    sessionId: record.sessionId,
    result: "ABORTED",
    abortReason: "Fire alarm - building evacuated at 12 minutes",
  });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.record.result, "ABORTED");
  assert.equal(outcome.record.aborted, true);
  assert.equal(outcome.record.abortReason, "Fire alarm - building evacuated at 12 minutes");
});

test("changing the result to ABORTED with no reason is INVALID and leaves the record unchanged", async () => {
  const record = await finishedGame({ result: "ESCAPED" });
  const before = await sessionStore.getSession(record.sessionId);

  const outcome = await updateSessionRecord({ sessionId: record.sessionId, result: "ABORTED" });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "INVALID");

  const after = await sessionStore.getSession(record.sessionId);
  assert.deepEqual(after, before, "a rejected edit must not touch the record");
});

// A human just chose this result through the leaderboard editor - it is no
// longer Stop's unconfirmed guess, and resumeSession()'s relaxation (see
// test/autoFinalize.test.js) must not be reachable for it any more.
test("changing the result clears autoFinalized", async () => {
  const record = await finishedGame({ result: "ESCAPED", autoFinalized: true });
  assert.equal(record.autoFinalized, true);

  const outcome = await updateSessionRecord({ sessionId: record.sessionId, result: "FAILED" });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.record.autoFinalized, false);
});

// Whether FAILED is ticked or unticked for the leaderboard is
// gameResults.defaultEligibility()'s call, not this handler's, and it is
// exactly the kind of default that can silently drift. Rather than hardcode
// true or false here, this compares the edited record against what
// finalizeSession() itself produces for a FRESH game recorded as FAILED under
// the same clock-frozen conditions (endGame() already ran, so the "unknown
// completion time" fallback that also forces ineligibility does not apply to
// either side) - so a future change to the default moves both sides of this
// assertion together, or the test fails honestly instead of guessing.
test("changing the result to FAILED sets leaderboardEligible the same way finalizeSession() does for a fresh FAILED game", async () => {
  const record = await finishedGame({ result: "ESCAPED", autoFinalized: true });

  const outcome = await updateSessionRecord({ sessionId: record.sessionId, result: "FAILED" });
  assert.equal(outcome.ok, true);

  const freshFailed = await finishedGame({ result: "FAILED", autoFinalized: false, minutes: 5 });
  assert.equal(outcome.record.leaderboardEligible, freshFailed.leaderboardEligible);
});

test("update-session-record resolves rather than rejects in every case above", async () => {
  const record = await finishedGame({ result: "ESCAPED" });

  await assert.doesNotReject(() => updateSessionRecord(undefined));
  await assert.doesNotReject(() => updateSessionRecord({}));
  await assert.doesNotReject(() => updateSessionRecord({ sessionId: "SG-nope" }));
  await assert.doesNotReject(() =>
    updateSessionRecord({ sessionId: record.sessionId, result: "ABORTED" })
  );
  await assert.doesNotReject(() =>
    updateSessionRecord({ sessionId: record.sessionId, teamName: "Resolved, Not Rejected" })
  );
});

// The `export` field comes from the real workbook exporter (runWorkbookExport
// -> excelExporter.exportWorkbook()) and may legitimately fail in a bare temp
// folder - no prior workbook, exceljs writing into a throwaway directory,
// etc. The journal write above is authoritative and already asserted on its
// own; the workbook is only ever derived from it, so a failed export must
// never read as a failed edit and `export.ok` is deliberately not asserted
// anywhere in this file. See test/deleteSession.test.js's identical note.
