// test/deleteSession.test.js
//
// The "delete-session" invoke handler (ipc/sessionHandlers.js), driven
// directly through invokeHandlers as a plain `(data) => ...` function - the
// same shape test/excelSummarySheets.test.js and test/channelGates.test.js
// use, deliberately NOT ipcMain's `(event, data)` shape (server/localServer.js
// and ipc/sessionHandlers.js's register() both adapt to that separately).
//
// The handler must NEVER reject - every failure, including a real journal
// error, comes back as a `{ ok: false, error, code }` value - so every test
// here awaits the handler directly rather than wrapping it in assert.rejects.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const sessionStore = require("../storage/sessionStore.js");
const sessionHandlers = require("../ipc/sessionHandlers.js");

const deleteSession = sessionHandlers.invokeHandlers["delete-session"];

function freshDataFolder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-deletesession-"));
  sessionStore.configure({ dataFolderPath: dir });
  return dir;
}

test("delete-session is registered as an invoke handler", () => {
  assert.equal(typeof deleteSession, "function");
});

test("a blank, missing or non-string sessionId is refused as MISSING_SESSION_ID", async () => {
  freshDataFolder();
  await sessionStore.init();

  for (const payload of [{ sessionId: "" }, { sessionId: "   " }, {}, undefined, { sessionId: 42 }]) {
    const outcome = await deleteSession(payload);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.code, "MISSING_SESSION_ID");
  }
});

test("an unknown sessionId is refused as SESSION_NOT_FOUND", async () => {
  freshDataFolder();
  await sessionStore.init();
  await sessionStore.appendSession({ sessionId: "SG-20260830-0001", result: "ESCAPED" });

  const outcome = await deleteSession({ sessionId: "SG-20260830-9999" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "SESSION_NOT_FOUND");
});

// THE MOST IMPORTANT TEST IN THIS FILE.
//
// A session whose result is still "IN_PROGRESS" is a live game, or a stopped
// game still waiting on the Finish Game dialog - either way, something else
// (gameSessionService's finalizeSession, via the "finalize-session" channel)
// still owns that journal row and will patch it by sessionId later. If this
// handler deleted the row anyway, the refusal would be worthless: the GM
// would go on to finish the game, see the Finish Game dialog report success,
// and the result would silently never reach the journal because the row it
// was meant to patch no longer exists. So this is not just "check the error
// code" - it has to prove the record is still there afterwards.
test("a session with result IN_PROGRESS is refused as SESSION_IN_PROGRESS and is NOT deleted", async () => {
  freshDataFolder();
  await sessionStore.init();
  await sessionStore.appendSession({
    sessionId: "SG-20260830-0001",
    teamName: "Still Playing",
    result: "IN_PROGRESS",
  });

  const outcome = await deleteSession({ sessionId: "SG-20260830-0001" });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, "SESSION_IN_PROGRESS");

  // The refusal is meaningless unless the row genuinely survived it.
  const stillThere = await sessionStore.getSession("SG-20260830-0001");
  assert.ok(stillThere, "the IN_PROGRESS session must still be in the journal");
  assert.equal(stillThere.result, "IN_PROGRESS");
});

test("a finished session (ESCAPED) is deleted: ok:true, gone from the journal, removedHintEvents correct", async () => {
  freshDataFolder();
  await sessionStore.init();
  await sessionStore.appendSession({
    sessionId: "SG-20260830-0001",
    teamName: "The Keys",
    result: "ESCAPED",
  });
  await sessionStore.appendHintEvent({ sessionId: "SG-20260830-0001", clueLabel: "A1" });
  await sessionStore.appendHintEvent({ sessionId: "SG-20260830-0001", clueLabel: "A2" });

  const outcome = await deleteSession({ sessionId: "SG-20260830-0001" });

  assert.equal(outcome.ok, true);
  assert.equal(outcome.sessionId, "SG-20260830-0001");
  assert.equal(outcome.removedHintEvents, 2);

  // The `export` field comes from the real workbook exporter and may
  // legitimately fail in a bare temp folder (no prior workbook, exceljs
  // writing into a throwaway directory, etc). The journal is authoritative
  // and the workbook is only ever derived from it - runWorkbookExport()
  // cannot throw and is never allowed to turn a completed delete back into a
  // failure, so `export.ok` is deliberately NOT asserted here. Only the
  // delete itself, and the journal it actually wrote, are checked.
  assert.equal(await sessionStore.getSession("SG-20260830-0001"), null);
});

test("other results (FAILED, ABORTED) also delete cleanly", async () => {
  freshDataFolder();
  await sessionStore.init();
  await sessionStore.appendSession({ sessionId: "SG-20260830-0001", result: "FAILED" });
  await sessionStore.appendSession({ sessionId: "SG-20260830-0002", result: "ABORTED" });

  const failedOutcome = await deleteSession({ sessionId: "SG-20260830-0001" });
  assert.equal(failedOutcome.ok, true);
  assert.equal(await sessionStore.getSession("SG-20260830-0001"), null);

  const abortedOutcome = await deleteSession({ sessionId: "SG-20260830-0002" });
  assert.equal(abortedOutcome.ok, true);
  assert.equal(await sessionStore.getSession("SG-20260830-0002"), null);
});

test("delete-session resolves rather than rejects in every case above", async () => {
  freshDataFolder();
  await sessionStore.init();
  await sessionStore.appendSession({
    sessionId: "SG-20260830-0001",
    result: "IN_PROGRESS",
  });
  await sessionStore.appendSession({
    sessionId: "SG-20260830-0002",
    result: "ESCAPED",
  });

  // Every call below must settle, never reject - a rejected invoke is exactly
  // what the handler's try/catch and the SESSION_IN_PROGRESS / NOT_FOUND /
  // MISSING_SESSION_ID branches exist to avoid.
  await assert.doesNotReject(() => deleteSession({ sessionId: "" }));
  await assert.doesNotReject(() => deleteSession({ sessionId: "SG-nope" }));
  await assert.doesNotReject(() => deleteSession({ sessionId: "SG-20260830-0001" }));
  await assert.doesNotReject(() => deleteSession({ sessionId: "SG-20260830-0002" }));
});

test.after(() => {
  sessionStore.configure({ dataFolderPath: null });
});

// ---------------------------------------------------------------------------
// server/localServer.js's ADMIN_ONLY_CHANNELS
// ---------------------------------------------------------------------------
//
// Following test/channelGates.test.js's style: a pure data assertion against
// the exported Set, no server or socket started. Permanently destroying the
// record of a game that was already played must not quietly become available
// to any operator - if "delete-session" is ever left out of (or dropped
// from) ADMIN_ONLY_CHANNELS, this is what would catch it.

test("delete-session requires the admin password (ADMIN_ONLY_CHANNELS)", () => {
  const { ADMIN_ONLY_CHANNELS } = require("../server/localServer.js");
  assert.equal(ADMIN_ONLY_CHANNELS.has("delete-session"), true);
});
