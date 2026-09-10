// Stage 4 tests: hint event tracking.
//
// Two halves, matching the code's own split:
//
//   1. control_section/hintDetails.js — the pure identity rules (label source,
//      truncation, image filename, PRESET vs CUSTOM, markup, normalization of
//      whatever arrives over the wire). No clock, no fs.
//
//   2. gameSessionService.recordHintSent() driven through a whole game with an
//      injected clock and a temp-folder sessionStore, asserting on the rows
//      that actually land in hint-events.json.
//
// The renderer's own funnel (sendCurrentClue's system flag) is exercised in
// part 3 by replaying the exact call pattern clues.js produces — a clear sends
// null, Start and Stop are flagged `system` — against the same service, since
// clues.js itself needs a DOM to load.
//
// Nothing here loads Electron.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const hintDetails = require("../control_section/hintDetails.js");
const service = require("../analytics/gameSessionService.js");
const sessionStore = require("../storage/sessionStore.js");

const MINUTE = 60 * 1000;

// ---------------------------------------------------------------------------
// 1. Clue identity — the pure rules
// ---------------------------------------------------------------------------

test("a text clue's label is its own text — clues have no name field", () => {
  const clue = { uniqueID: 3, container: 1, type: "text", text: "  Look under the rug  " };
  const sent = hintDetails.describeSend({ clue, containerName: "Study" });

  assert.equal(sent.clueLabel, "Look under the rug");
  assert.equal(sent.clueText, "Look under the rug");
  assert.equal(sent.hintType, "PRESET");
  assert.equal(sent.clueId, 3);
  assert.equal(sent.containerId, 1);
  assert.equal(sent.containerName, "Study");
});

test("an image clue's label is its FILENAME, not the literal 'image hint'", () => {
  // history.js:144-171 logs "image hint" for every image because it scrapes the
  // DOM and an <img> with no alt has nothing else to say. That would collapse
  // every image in the building into one row of "Most Used Clues".
  const clue = {
    uniqueID: 9,
    container: 2,
    type: "image",
    path: "media/images/padlock-code.png",
  };
  const sent = hintDetails.describeSend({ clue, containerName: "Vault" });

  assert.equal(sent.clueLabel, "padlock-code.png");
  assert.notEqual(sent.clueLabel, "image hint");
  assert.equal(sent.clueText, "media/images/padlock-code.png");
});

test("a Windows-style image path still yields just the filename", () => {
  assert.equal(hintDetails.imageFileName("media\\images\\safe.jpg"), "safe.jpg");
});

test("display markup is flattened so two spellings do not become two clues", () => {
  const clue = { uniqueID: 1, container: 1, type: "text", text: "Line one<br><br>Line two" };
  const sent = hintDetails.describeSend({ clue });
  assert.equal(sent.clueLabel, "Line one Line two");
});

test("a long clue's label is truncated but its full text is kept", () => {
  const long = "x".repeat(400);
  const clue = { uniqueID: 1, container: 1, type: "text", text: long };
  const sent = hintDetails.describeSend({ clue });

  assert.equal(sent.clueLabel.length, hintDetails.MAX_LABEL_LENGTH);
  assert.ok(sent.clueLabel.endsWith("…"));
  assert.equal(sent.clueText.length, 400, "clueText is not truncated");
});

test("a custom hint is CUSTOM with null ids — it carries no identity at all", () => {
  // clues.js:129-139 builds exactly this object: no uniqueID, no container,
  // no value.
  const clue = { type: "text", text: "Check the third drawer" };
  const sent = hintDetails.describeSend({ clue });

  assert.equal(sent.hintType, "CUSTOM");
  assert.equal(sent.clueId, null);
  assert.equal(sent.containerId, null);
  assert.equal(sent.containerName, null);
  assert.equal(sent.clueLabel, "Check the third drawer");
});

test("a translated clue records the translation as text and the ORIGINAL as label", () => {
  // clueText is what the players actually saw. clueLabel is the grouping key
  // and must NOT vary by language, or one clue becomes one row per language.
  const clue = { uniqueID: 4, container: 1, type: "text", text: "Look under the rug" };
  const sentClue = { uniqueID: 4, container: 1, type: "text", text: "Regarde sous le tapis" };
  const sent = hintDetails.describeSend({ clue, sentClue, containerName: "Study" });

  assert.equal(sent.clueText, "Regarde sous le tapis");
  assert.equal(sent.clueLabel, "Look under the rug");
});

test("normalize() distrusts the wire: string ids become numbers, junk is dropped", () => {
  const normalized = hintDetails.normalize({
    clueId: "7",
    containerId: "2",
    containerName: "  Vault  ",
    clueLabel: "A <b>label</b>",
    clueText: "A label",
    hintType: "NONSENSE",
  });

  assert.equal(normalized.clueId, 7);
  assert.equal(normalized.containerId, 2);
  assert.equal(normalized.containerName, "Vault");
  assert.equal(normalized.clueLabel, "A label");
  assert.equal(normalized.hintType, "PRESET", "an unknown type is not preserved");

  assert.equal(hintDetails.normalize(null), null);
  assert.equal(hintDetails.normalize({ clueLabel: "", clueText: "" }), null);
});

test("normalize() strips ids off a CUSTOM hint even if a caller supplies them", () => {
  const normalized = hintDetails.normalize({
    hintType: "CUSTOM",
    clueId: 5,
    containerId: 2,
    containerName: "Vault",
    clueLabel: "made up",
    clueText: "made up",
  });
  assert.equal(normalized.clueId, null);
  assert.equal(normalized.containerId, null);
  assert.equal(normalized.containerName, null);
});

// ---------------------------------------------------------------------------
// 2. Recording, end to end
// ---------------------------------------------------------------------------

const tempDataFolder = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-hints-"));

let clock = Date.parse("2026-08-31T10:00:00.000Z");
const advance = (ms) => {
  clock += ms;
};

/** The payload clues.js would build for a grid clue. */
function presetClue(uniqueID, container, text) {
  return { uniqueID, container, value: 1, type: "text", text };
}

function sendPreset(clue, containerName) {
  return service.recordHintSent(
    hintDetails.describeSend({ clue, containerName })
  );
}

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
  clock = Date.parse("2026-08-31T10:00:00.000Z");
  for (const file of ["sessions.json", "hint-events.json", "staff.json"]) {
    fs.rmSync(path.join(tempDataFolder, file), { force: true });
  }
});

test("a sent preset clue produces exactly one row", async () => {
  await service.startGame({ teamName: "The Ravens", staffId: "S001", staffName: "Tristan" });
  service.notifyTimerRunning();

  advance(5 * MINUTE);
  await sendPreset(presetClue(1, 1, "Look under the rug"), "Study");

  const rows = await sessionStore.readHintEvents();
  assert.equal(rows.length, 1);

  const [row] = rows;
  assert.equal(row.sequenceNumber, 1);
  assert.equal(row.roomId, "default");
  assert.equal(row.clueId, 1);
  assert.equal(row.containerId, 1);
  assert.equal(row.containerName, "Study");
  assert.equal(row.clueLabel, "Look under the rug");
  assert.equal(row.hintType, "PRESET");
  assert.equal(row.elapsedSeconds, 300);
  assert.equal(row.staffId, "S001");
  assert.equal(row.staffName, "Tristan");
  assert.equal(row.sentAt, new Date(clock).toISOString());
  assert.ok(row.sessionId.startsWith("SG-"));
});

test("re-showing a previously used clue counts AGAIN, with the next sequence number", async () => {
  // The user's decision: show at 14:00, clear, show again at 32:00 => two rows.
  await service.startGame();
  service.notifyTimerRunning();
  const clue = presetClue(1, 1, "Look under the rug");

  advance(14 * MINUTE);
  await sendPreset(clue, "Study");
  await service.recordHintSent(null); // the clear in between records nothing
  advance(18 * MINUTE);
  await sendPreset(clue, "Study");

  const rows = await sessionStore.readHintEvents();
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((r) => [r.sequenceNumber, r.elapsedSeconds]),
    [
      [1, 14 * 60],
      [2, 32 * 60],
    ]
  );
});

test("three different clues get sequence 1, 2, 3 with increasing elapsed", async () => {
  await service.startGame();
  service.notifyTimerRunning();

  advance(2 * MINUTE);
  await sendPreset(presetClue(1, 1, "First"), "Study");
  advance(3 * MINUTE);
  await sendPreset(presetClue(2, 1, "Second"), "Study");
  advance(4 * MINUTE);
  await sendPreset(presetClue(3, 2, "Third"), "Vault");

  const rows = await sessionStore.readHintEvents();
  assert.deepEqual(
    rows.map((r) => [r.sequenceNumber, r.clueLabel, r.elapsedSeconds]),
    [
      [1, "First", 120],
      [2, "Second", 300],
      [3, "Third", 540],
    ]
  );
});

test("a clear produces no row and no count", async () => {
  await service.startGame();
  service.notifyTimerRunning();

  // sendCurrentClue() with currentClueObject === null never calls through at
  // all (clues.js:recordHintSent returns early), but the service must also
  // refuse an empty payload arriving from anywhere else.
  assert.equal(await service.recordHintSent(null), null);
  assert.equal(await service.recordHintSent(undefined), null);
  assert.equal(await service.recordHintSent({}), null);

  assert.equal((await sessionStore.readHintEvents()).length, 0);
  assert.equal(service.getActiveSession().hintCount, 0);
});

test("a custom hint records as CUSTOM with null ids", async () => {
  await service.startGame();
  service.notifyTimerRunning();
  advance(MINUTE);

  await service.recordHintSent(
    hintDetails.describeSend({ clue: { type: "text", text: "Try the third drawer" } })
  );

  const [row] = await sessionStore.readHintEvents();
  assert.equal(row.hintType, "CUSTOM");
  assert.equal(row.clueId, null);
  assert.equal(row.containerId, null);
  assert.equal(row.containerName, null);
  assert.equal(row.clueLabel, "Try the third drawer");
  assert.equal(row.sequenceNumber, 1);
});

test("elapsedSeconds excludes pause time", async () => {
  await service.startGame();
  service.notifyTimerRunning();

  advance(10 * MINUTE);
  service.notifyTimerPaused();
  advance(5 * MINUTE);

  // Sent WHILE paused: the open pause is closed at `now` for the computation,
  // so the 5 minutes so far are already excluded.
  await sendPreset(presetClue(1, 1, "Sent while paused"), "Study");

  service.notifyTimerRunning(); // resume
  advance(10 * MINUTE);
  await sendPreset(presetClue(2, 1, "Sent after resume"), "Study");

  const rows = await sessionStore.readHintEvents();
  assert.equal(rows[0].elapsedSeconds, 10 * 60, "wall clock 15:00, official 10:00");
  assert.equal(rows[1].elapsedSeconds, 20 * 60, "wall clock 25:00, official 20:00");
});

test("a hint sent before the countdown starts has elapsed 0", async () => {
  await service.startGame();
  advance(45 * 1000); // still in the intro video

  await sendPreset(presetClue(1, 1, "Early"), "Study");

  const [row] = await sessionStore.readHintEvents();
  assert.equal(row.elapsedSeconds, 0);
});

test("hintCount on the finalized session matches the row count", async () => {
  await service.startGame();
  service.notifyTimerRunning();

  for (let i = 1; i <= 5; i += 1) {
    advance(MINUTE);
    await sendPreset(presetClue(i, 1, `Clue ${i}`), "Study");
  }
  advance(MINUTE);
  const record = await service.stopGame();

  const rows = await sessionStore.readHintEvents();
  assert.equal(rows.length, 5);
  assert.equal(record.hintCount, 5);

  const [stored] = await sessionStore.readSessions();
  assert.equal(stored.hintCount, 5);
});

test("a clue sent with no active session is silently ignored", async () => {
  // Not an error: the GM is allowed to push a clue to the display outside a
  // game. It is simply not part of any session's record.
  const result = await sendPreset(presetClue(1, 1, "No game running"), "Study");

  assert.equal(result, null);
  assert.equal((await sessionStore.readHintEvents()).length, 0);
  assert.equal(await sessionStore.readSessions().then((s) => s.length), 0);
});

test("hints belong to the session that was live when they were sent", async () => {
  await service.startGame({ teamName: "Game One" });
  service.notifyTimerRunning();
  advance(MINUTE);
  await sendPreset(presetClue(1, 1, "One"), "Study");
  advance(MINUTE);
  const first = await service.stopGame();

  await service.startGame({ teamName: "Game Two" });
  service.notifyTimerRunning();
  advance(MINUTE);
  await sendPreset(presetClue(1, 1, "Two"), "Study");
  const second = await service.stopGame();

  const firstRows = await sessionStore.readHintEventsForSession(first.sessionId);
  const secondRows = await sessionStore.readHintEventsForSession(second.sessionId);

  assert.equal(firstRows.length, 1);
  assert.equal(secondRows.length, 1);
  assert.equal(firstRows[0].clueLabel, "One");
  assert.equal(secondRows[0].clueLabel, "Two");
  // Sequence numbers restart per session — they are the hint's position in
  // THIS game, not a global counter.
  assert.equal(secondRows[0].sequenceNumber, 1);
});

test("two hints fired in the same tick get 1 and 2, never the same number", async () => {
  await service.startGame();
  service.notifyTimerRunning();

  await Promise.all([
    sendPreset(presetClue(1, 1, "A"), "Study"),
    sendPreset(presetClue(2, 1, "B"), "Study"),
  ]);

  const rows = await sessionStore.readHintEvents();
  assert.deepEqual(rows.map((r) => r.sequenceNumber).sort(), [1, 2]);
});

// ---------------------------------------------------------------------------
// 3. The renderer's funnel, replayed
// ---------------------------------------------------------------------------
//
// clues.js needs a DOM, so instead of loading it these tests reproduce exactly
// the sequence of sendCurrentClue() calls it makes, and assert that only the
// hints land.

test("Start's and Stop's system sends produce no rows", async () => {
  await service.startGame();
  service.notifyTimerRunning();

  // startGame(): sendCurrentClue({ system: true }) with a null clue.
  // Both the flag and the null are reasons not to record; neither reaches here.

  advance(MINUTE);
  await sendPreset(presetClue(1, 1, "A real hint"), "Study");

  // stopGame(): the ESCAPED message is a NON-null clue object going through the
  // same funnel. It is flagged `system`, so clues.js never calls the service —
  // but assert what would happen if it did, so the flag's importance is visible:
  // it would otherwise be recorded as a CUSTOM hint.
  const wouldBe = hintDetails.describeSend({
    clue: { type: "text", text: "ESCAPED!<br><br> Time : 42:13 " },
  });
  assert.equal(wouldBe.hintType, "CUSTOM");
  assert.equal(wouldBe.clueLabel, "ESCAPED! Time : 42:13");

  advance(MINUTE);
  const record = await service.stopGame();

  const rows = await sessionStore.readHintEvents();
  assert.equal(rows.length, 1, "only the real hint");
  assert.equal(rows[0].clueLabel, "A real hint");
  assert.equal(record.hintCount, 1, "no phantom ESCAPED hint");
});

test("the full Stage 4 scenario: 3 sends, a re-show, clears, a custom hint", async () => {
  await service.startGame({ teamName: "The Ravens", staffId: "S001", staffName: "Tristan" });
  service.notifyTimerRunning();

  const one = presetClue(1, 1, "Look under the rug");
  const two = presetClue(2, 1, "Count the candles");
  const three = presetClue(3, 2, "The safe code is even");

  advance(2 * MINUTE);
  await sendPreset(one, "Study");
  advance(2 * MINUTE);
  await sendPreset(two, "Study");
  advance(2 * MINUTE);
  await sendPreset(three, "Vault");

  advance(2 * MINUTE);
  await sendPreset(one, "Study"); // re-show

  // A clear (clue box toggled off) and Remove Hint: both send null.
  await service.recordHintSent(null);
  await service.recordHintSent(null);

  advance(2 * MINUTE);
  await service.recordHintSent(
    hintDetails.describeSend({ clue: { type: "text", text: "You are very close" } })
  );

  advance(2 * MINUTE);
  const record = await service.stopGame();

  const rows = await sessionStore.readHintEventsForSession(record.sessionId);
  assert.deepEqual(
    rows.map((r) => [r.sequenceNumber, r.hintType, r.clueLabel, r.elapsedSeconds]),
    [
      [1, "PRESET", "Look under the rug", 120],
      [2, "PRESET", "Count the candles", 240],
      [3, "PRESET", "The safe code is even", 360],
      [4, "PRESET", "Look under the rug", 480],
      [5, "CUSTOM", "You are very close", 600],
    ]
  );
  assert.equal(record.hintCount, 5);
});
