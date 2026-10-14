// Edit hints: the Rooms page opens a named clue file of a room on hints.html,
// which reads and saves THAT file rather than the one the room is playing.
//
// The two things that must hold:
//   1. A save from the edit page lands in the named file, keeps that file's
//      settings record, and leaves the room's assigned file alone.
//   2. A save that goes to the approval queue remembers its file. Approving it
//      writes there even if the room has been given another clue file in the
//      meantime - before, approval wrote to whatever was assigned at that
//      moment, which could put the normal hints into the Halloween file.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { Room } = require("../server/room.js");
const pendingChanges = require("../server/pendingChanges.js");
const { buildEventHandlers, PROPOSAL_CHANNELS, applyPendingChange } = require("../server/localServer.js");

const NORMAL = [{ uniqueID: 1, name: "Normal", clues: [] }];
const HALLOWEEN = [{ uniqueID: 1, name: "Skeleton Heads", clues: [] }];
const RECORD = { theme: "halloween" };

function makeRoom() {
  const folderPath = fs.mkdtempSync(path.join(os.tmpdir(), "hint-edit-"));
  const room = new Room({ id: "jp", name: "JP", folderPath });
  fs.writeFileSync(path.join(folderPath, "Jackpot.json"), JSON.stringify(NORMAL));
  fs.writeFileSync(
    path.join(folderPath, "Jackpot Halloween.json"),
    JSON.stringify({ settings: RECORD, containers: HALLOWEEN })
  );
  room.saveConfig({ lastOpenedFile: "Jackpot Halloween.json" });
  return room;
}

function onDisk(room, name) {
  return JSON.parse(fs.readFileSync(path.join(room.folderPath, name), "utf8"));
}

// The event handlers reply through ctx; capture what they say.
function ctxFor(room) {
  const replies = [];
  return { replies, ctx: { room, ws: {}, reply: (channel, data) => replies.push({ channel, data }) } };
}

// ---- Room.saveClues to a named file -----------------------------------------------

test("saving to a named clue file writes that file, not the assigned one", () => {
  const room = makeRoom();
  const edited = [{ uniqueID: 1, name: "Normal, edited", clues: [] }];
  assert.equal(room.saveClues(edited, "Jackpot.json"), "Jackpot.json");

  assert.deepEqual(onDisk(room, "Jackpot.json"), edited);
  assert.deepEqual(onDisk(room, "Jackpot Halloween.json"), { settings: RECORD, containers: HALLOWEEN });
});

test("saving to a named file keeps that file's settings record", () => {
  const room = makeRoom();
  room.saveConfig({ lastOpenedFile: "Jackpot.json" });
  const edited = [{ uniqueID: 1, name: "Skulls", clues: [] }];
  room.saveClues(edited, "Jackpot Halloween.json");
  assert.deepEqual(onDisk(room, "Jackpot Halloween.json"), { settings: RECORD, containers: edited });
});

test("saving to a named file that does not exist fails rather than creating it", () => {
  const room = makeRoom();
  assert.throws(() => room.saveClues(NORMAL, "Nope.json"));
  assert.equal(fs.existsSync(path.join(room.folderPath, "Nope.json")), false);
});

// ---- the save-clues event --------------------------------------------------------

test("save-clues with a file name saves that file and says so", () => {
  const room = makeRoom();
  const { replies, ctx } = ctxFor(room);
  const edited = [{ uniqueID: 1, name: "Edited on hints.html", clues: [] }];

  buildEventHandlers()["save-clues"]({ containers: edited, fileName: "Jackpot.json" }, ctx);

  assert.deepEqual(onDisk(room, "Jackpot.json"), edited);
  assert.equal(replies[0].data.ok, true);
  assert.equal(replies[0].data.fileName, "Jackpot.json");
});

test("save-clues with a plain board still saves the assigned file", () => {
  const room = makeRoom();
  const { ctx } = ctxFor(room);
  buildEventHandlers()["save-clues"](NORMAL, ctx);
  assert.deepEqual(onDisk(room, "Jackpot Halloween.json"), { settings: RECORD, containers: NORMAL });
});

test("save-clues refuses a file that is not in the room folder", () => {
  const room = makeRoom();
  const { replies, ctx } = ctxFor(room);
  buildEventHandlers()["save-clues"]({ containers: NORMAL, fileName: "../escape.json" }, ctx);
  assert.equal(replies[0].data.ok, false);
});

// ---- the approval queue ----------------------------------------------------------

test("a queued board from the edit page is pinned to the file being edited", () => {
  const room = makeRoom();
  const proposal = PROPOSAL_CHANNELS["save-clues"](room, [{ containers: NORMAL, fileName: "Jackpot.json" }]);
  assert.equal(proposal.fileName, "Jackpot.json");
  assert.deepEqual(proposal.payload, NORMAL);
  assert.match(proposal.summary, /Jackpot\.json/);
});

test("a queued board from the console is pinned to the file the room was playing", () => {
  const room = makeRoom();
  const proposal = PROPOSAL_CHANNELS["save-clues"](room, [HALLOWEEN]);
  assert.equal(proposal.fileName, "Jackpot Halloween.json");
});

test("the queue keeps the file name", () => {
  const room = makeRoom();
  const entry = pendingChanges.propose(room, {
    kind: "clues",
    summary: "test",
    payload: NORMAL,
    fileName: "Jackpot.json",
  });
  assert.equal(pendingChanges.readEntry(room, entry.id).fileName, "Jackpot.json");
});

test("approving writes to the pinned file even after the room switched clue files", async () => {
  const room = makeRoom();
  room.saveConfig({ lastOpenedFile: "Jackpot.json" });
  // A GM queued normal-hint edits while Jackpot.json was playing...
  const edited = [{ uniqueID: 1, name: "Normal, edited", clues: [] }];
  const entry = pendingChanges.propose(room, {
    ...PROPOSAL_CHANNELS["save-clues"](room, [edited]),
    requestedBy: "test",
  });
  // ...then the room went Halloween before an admin approved them.
  room.saveConfig({ lastOpenedFile: "Jackpot Halloween.json" });

  const result = await applyPendingChange(room, pendingChanges.readEntry(room, entry.id));
  assert.equal(result.success, true);
  assert.deepEqual(onDisk(room, "Jackpot.json"), edited);
  assert.deepEqual(onDisk(room, "Jackpot Halloween.json"), { settings: RECORD, containers: HALLOWEEN });
});

test("an old queue entry with no file name still goes to the assigned file", async () => {
  const room = makeRoom();
  const result = await applyPendingChange(room, { kind: "clues", payload: NORMAL });
  assert.equal(result.success, true);
  assert.deepEqual(onDisk(room, "Jackpot Halloween.json"), { settings: RECORD, containers: NORMAL });
});

// A section's staff-only `solution` is just another field on the container:
// it must come back from a save exactly as written, and a file without one
// must still load and save without gaining one.
test("a container's solution survives a save and a reload", () => {
  const room = makeRoom();
  const withSolution = [
    { uniqueID: 1, name: "A", solution: "Step 1\nCode 458", clues: [] },
    { uniqueID: 2, name: "B", clues: [] },
  ];
  room.saveClues(withSolution, "Jackpot.json");
  const back = onDisk(room, "Jackpot.json");
  assert.equal(back[0].solution, "Step 1\nCode 458");
  assert.equal("solution" in back[1], false);
});
