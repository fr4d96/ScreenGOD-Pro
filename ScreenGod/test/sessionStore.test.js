// Stage 1 unit tests (LEADERBOARD_PLAN.md "Verification" — node:test, zero
// dependencies). These cover the parts where a silent error corrupts a
// permanent record: journal creation, atomicity, and write ordering.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const sessionStore = require("../storage/sessionStore.js");

function freshDataFolder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-store-"));
  sessionStore.configure({ dataFolderPath: dir });
  return dir;
}

test("init() creates the journals and the backups folder when missing", async () => {
  const dir = freshDataFolder();
  const result = await sessionStore.init();

  for (const name of ["sessions.json", "hint-events.json", "staff.json", "inventory-events.json", "issues.json", "todos.json"]) {
    const file = path.join(dir, name);
    assert.ok(fs.existsSync(file), `${name} should have been created`);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(parsed.schemaVersion, sessionStore.SCHEMA_VERSION);
  }

  assert.ok(fs.existsSync(path.join(dir, "backups")));
  // 6 named journals + the backups folder. No per-room (or venue) inventory
  // file is pre-created — see init()'s doc comment for why.
  assert.equal(result.created.length, 7);
  assert.equal(fs.existsSync(path.join(dir, "inventory-_venue.json")), false);

  assert.deepEqual(await sessionStore.readSessions(), []);
  assert.deepEqual(await sessionStore.readHintEvents(), []);
  assert.deepEqual(await sessionStore.readStaff(), []);
  assert.deepEqual(await sessionStore.readInventoryEvents(), []);
  assert.deepEqual(await sessionStore.readAllInventory(), []);
  assert.deepEqual(await sessionStore.listInventoryRoomIds(), []);
  assert.deepEqual(await sessionStore.readIssues(), []);
});

test("init() is idempotent and never rewrites an existing journal", async () => {
  const dir = freshDataFolder();
  await sessionStore.init();
  await sessionStore.appendSession({ sessionId: "SG-20260830-0001" });

  const second = await sessionStore.init();
  assert.deepEqual(second.created, []);

  const sessions = await sessionStore.readSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].sessionId, "SG-20260830-0001");
});

test("reads tolerate a missing file without creating one", async () => {
  const dir = freshDataFolder();
  assert.deepEqual(await sessionStore.readSessions(), []);
  assert.equal(fs.existsSync(path.join(dir, "sessions.json")), false);
});

test("a corrupt journal throws instead of being silently replaced", async () => {
  const dir = freshDataFolder();
  fs.writeFileSync(path.join(dir, "sessions.json"), "{ not json", "utf8");

  await assert.rejects(() => sessionStore.readSessions(), (err) => {
    assert.equal(err.code, "JOURNAL_CORRUPT");
    return true;
  });

  // The bad file must be left exactly as it was, for hand recovery.
  assert.equal(fs.readFileSync(path.join(dir, "sessions.json"), "utf8"), "{ not json");
});

test("atomic write: a failed rename leaves the previous file intact and no temp file", async () => {
  const dir = freshDataFolder();
  await sessionStore.init();
  await sessionStore.appendSession({ sessionId: "SG-20260830-0001", teamName: "Original" });

  const before = fs.readFileSync(path.join(dir, "sessions.json"), "utf8");

  // Simulate a crash at the exact moment that matters: the bytes for the new
  // version are on disk in the temp file, but the swap never happens.
  const realRename = fsp.rename;
  fsp.rename = async () => {
    const err = new Error("simulated crash during rename");
    err.code = "EIO";
    throw err;
  };

  try {
    await assert.rejects(() =>
      sessionStore.appendSession({ sessionId: "SG-20260830-0002", teamName: "Doomed" })
    );
  } finally {
    fsp.rename = realRename;
  }

  // The old file survives byte-for-byte - never truncated, never half-written.
  assert.equal(fs.readFileSync(path.join(dir, "sessions.json"), "utf8"), before);
  // And no debris was left behind.
  assert.deepEqual(
    fs.readdirSync(dir).filter((f) => f.endsWith(".tmp")),
    []
  );

  // The queue is not poisoned by the failure: the next write still works.
  await sessionStore.appendSession({ sessionId: "SG-20260830-0003", teamName: "After" });
  const sessions = await sessionStore.readSessions();
  assert.deepEqual(
    sessions.map((s) => s.sessionId),
    ["SG-20260830-0001", "SG-20260830-0003"]
  );
});

test("the write queue serializes concurrent appends and preserves order", async () => {
  freshDataFolder();
  await sessionStore.init();

  // Fired without awaiting: without the queue these read-modify-write cycles
  // would interleave and all but the last record would be lost.
  const pending = [];
  for (let i = 1; i <= 25; i += 1) {
    pending.push(
      sessionStore.appendSession({ sessionId: `SG-20260830-${String(i).padStart(4, "0")}` })
    );
  }
  await Promise.all(pending);

  const sessions = await sessionStore.readSessions();
  assert.equal(sessions.length, 25);
  assert.deepEqual(
    sessions.map((s) => s.sessionId),
    Array.from({ length: 25 }, (_, i) => `SG-20260830-${String(i + 1).padStart(4, "0")}`)
  );
});

test("the write queue interleaves writes across different journals safely", async () => {
  freshDataFolder();
  await sessionStore.init();

  await Promise.all([
    sessionStore.appendSession({ sessionId: "SG-20260830-0001" }),
    sessionStore.appendHintEvent({ sessionId: "SG-20260830-0001", clueLabel: "A" }),
    sessionStore.appendStaff({ staffId: "S001", staffName: "Tristan" }),
    sessionStore.appendHintEvent({ sessionId: "SG-20260830-0001", clueLabel: "B" }),
    sessionStore.appendStaff({ staffId: "S002", staffName: "Sarah" }),
  ]);

  assert.equal((await sessionStore.readSessions()).length, 1);
  assert.equal((await sessionStore.readStaff()).length, 2);

  const hints = await sessionStore.readHintEventsForSession("SG-20260830-0001");
  assert.deepEqual(
    hints.map((h) => [h.sequenceNumber, h.clueLabel]),
    [
      [1, "A"],
      [2, "B"],
    ]
  );
});

test("updateSession shallow-merges and rejects unknown ids", async () => {
  freshDataFolder();
  await sessionStore.init();
  await sessionStore.appendSession({
    sessionId: "SG-20260830-0001",
    teamName: "The Keys",
    result: "IN_PROGRESS",
  });

  const updated = await sessionStore.updateSession("SG-20260830-0001", {
    result: "ESCAPED",
    completionSeconds: 2932,
  });
  assert.equal(updated.teamName, "The Keys");
  assert.equal(updated.result, "ESCAPED");
  assert.equal(updated.completionSeconds, 2932);

  assert.equal((await sessionStore.getSession("SG-20260830-0001")).result, "ESCAPED");
  await assert.rejects(() => sessionStore.updateSession("SG-nope", { result: "FAILED" }));
});

test("appendSession rejects a duplicate sessionId", async () => {
  freshDataFolder();
  await sessionStore.init();
  await sessionStore.appendSession({ sessionId: "SG-20260830-0001" });
  await assert.rejects(() => sessionStore.appendSession({ sessionId: "SG-20260830-0001" }));
  assert.equal((await sessionStore.readSessions()).length, 1);
});

test("nextSessionId numbers per calendar day", async () => {
  freshDataFolder();
  await sessionStore.init();
  const day = new Date(2026, 7, 30); // 2026-08-30, local time

  assert.equal(await sessionStore.nextSessionId(day), "SG-20260830-0001");
  await sessionStore.appendSession({ sessionId: "SG-20260830-0001" });
  assert.equal(await sessionStore.nextSessionId(day), "SG-20260830-0002");

  // A different day restarts at 0001.
  assert.equal(await sessionStore.nextSessionId(new Date(2026, 7, 31)), "SG-20260831-0001");
});

test("staff: deactivation keeps the record and nextStaffId increments", async () => {
  freshDataFolder();
  await sessionStore.init();

  assert.equal(await sessionStore.nextStaffId(), "S001");
  await sessionStore.appendStaff({ staffId: "S001", staffName: "Tristan" });
  assert.equal(await sessionStore.nextStaffId(), "S002");
  await sessionStore.appendStaff({ staffId: "S002", staffName: "Sarah" });

  await sessionStore.updateStaff("S002", { active: false });

  assert.equal((await sessionStore.readStaff()).length, 2);
  assert.deepEqual(
    (await sessionStore.readActiveStaff()).map((s) => s.staffId),
    ["S001"]
  );
});

test("runExclusive gives Stage 2 an indivisible multi-file update", async () => {
  freshDataFolder();
  await sessionStore.init();

  const order = [];
  const slow = sessionStore.runExclusive(async () => {
    order.push("slow-start");
    await new Promise((resolve) => setTimeout(resolve, 20));
    order.push("slow-end");
  });
  const fast = sessionStore.runExclusive(() => {
    order.push("fast");
  });

  await Promise.all([slow, fast]);
  assert.deepEqual(order, ["slow-start", "slow-end", "fast"]);
});

// ---------------------------------------------------------------------------
// deleteSession — permanently forgetting a finished game
// ---------------------------------------------------------------------------
//
// The property that matters here is that BOTH journals end up right: the one
// session row is gone from sessions.json, and only ITS hint events are gone
// from hint-events.json. Getting either half wrong corrupts a permanent
// record silently - a stray hint event left behind keeps contributing to
// every future analytics total for a game the store was told to forget, and
// a hint event removed for the wrong session quietly erases another team's
// hint history.

test("deleteSession removes the session and only that session's hint events", async () => {
  freshDataFolder();
  await sessionStore.init();
  await sessionStore.appendSession({ sessionId: "SG-20260830-0001", teamName: "A" });
  await sessionStore.appendSession({ sessionId: "SG-20260830-0002", teamName: "B" });
  await sessionStore.appendHintEvent({ sessionId: "SG-20260830-0001", clueLabel: "A1" });
  await sessionStore.appendHintEvent({ sessionId: "SG-20260830-0001", clueLabel: "A2" });
  await sessionStore.appendHintEvent({ sessionId: "SG-20260830-0002", clueLabel: "B1" });

  await sessionStore.deleteSession("SG-20260830-0001");

  // Re-read via the store rather than trusting the return value alone - what
  // matters is what is actually on disk afterwards.
  const sessions = await sessionStore.readSessions();
  assert.deepEqual(
    sessions.map((s) => s.sessionId),
    ["SG-20260830-0002"]
  );

  assert.deepEqual(await sessionStore.readHintEventsForSession("SG-20260830-0001"), []);
  const remainingHints = await sessionStore.readHintEventsForSession("SG-20260830-0002");
  assert.equal(remainingHints.length, 1);
  assert.equal(remainingHints[0].clueLabel, "B1");
});

test("deleteSession's return value reports removed, removedHintEvents and the session", async () => {
  freshDataFolder();
  await sessionStore.init();
  const stored = await sessionStore.appendSession({
    sessionId: "SG-20260830-0001",
    teamName: "The Keys",
    result: "ESCAPED",
  });
  await sessionStore.appendHintEvent({ sessionId: "SG-20260830-0001", clueLabel: "A1" });
  await sessionStore.appendHintEvent({ sessionId: "SG-20260830-0001", clueLabel: "A2" });

  const result = await sessionStore.deleteSession("SG-20260830-0001");
  assert.equal(result.removed, true);
  assert.equal(result.removedHintEvents, 2);
  assert.deepEqual(result.session, stored);
});

test("deleting an unknown session id resolves removed:false and leaves both journals untouched", async () => {
  const dir = freshDataFolder();
  await sessionStore.init();
  await sessionStore.appendSession({ sessionId: "SG-20260830-0001", teamName: "A" });
  await sessionStore.appendHintEvent({ sessionId: "SG-20260830-0001", clueLabel: "A1" });

  const sessionsBefore = fs.readFileSync(path.join(dir, "sessions.json"), "utf8");
  const hintEventsBefore = fs.readFileSync(path.join(dir, "hint-events.json"), "utf8");

  // A normal outcome, not a throw - the caller (the "delete-session" IPC
  // handler) treats an unknown id as SESSION_NOT_FOUND, not a crash.
  const result = await sessionStore.deleteSession("SG-nope-0000");
  assert.deepEqual(result, { removed: false, removedHintEvents: 0 });

  assert.equal(fs.readFileSync(path.join(dir, "sessions.json"), "utf8"), sessionsBefore);
  assert.equal(fs.readFileSync(path.join(dir, "hint-events.json"), "utf8"), hintEventsBefore);
});

test("deleteSession on a session with zero hint events removedHintEvents is 0", async () => {
  freshDataFolder();
  await sessionStore.init();
  await sessionStore.appendSession({ sessionId: "SG-20260830-0001", teamName: "No Hints" });

  const result = await sessionStore.deleteSession("SG-20260830-0001");
  assert.equal(result.removed, true);
  assert.equal(result.removedHintEvents, 0);
  assert.deepEqual(await sessionStore.readSessions(), []);
});

test("a deleteSession fired alongside a concurrent appendSession loses neither write", async () => {
  freshDataFolder();
  await sessionStore.init();
  await sessionStore.appendSession({ sessionId: "SG-20260830-0001", teamName: "A" });
  await sessionStore.appendSession({ sessionId: "SG-20260830-0002", teamName: "B" });
  await sessionStore.appendHintEvent({ sessionId: "SG-20260830-0001", clueLabel: "A1" });

  // Fired without awaiting in between: without the single write queue, one of
  // these read-modify-write cycles would read the array before the other's
  // change landed and clobber it on write-back.
  const deletePromise = sessionStore.deleteSession("SG-20260830-0001");
  const appendPromise = sessionStore.appendSession({
    sessionId: "SG-20260830-0003",
    teamName: "C",
  });
  const [deleteResult] = await Promise.all([deletePromise, appendPromise]);

  assert.equal(deleteResult.removed, true);
  assert.equal(deleteResult.removedHintEvents, 1);

  const sessions = await sessionStore.readSessions();
  assert.deepEqual(
    sessions.map((s) => s.sessionId).sort(),
    ["SG-20260830-0002", "SG-20260830-0003"]
  );

  // The deleted session's hint took the write queue with it; the surviving
  // session's hint history (none, here) is untouched.
  assert.deepEqual(await sessionStore.readHintEventsForSession("SG-20260830-0001"), []);
  assert.deepEqual(await sessionStore.readHintEventsForSession("SG-20260830-0003"), []);
});

// ---------------------------------------------------------------------------
// Inventory events — the append-only history beside `inventory`'s current
// state.
// ---------------------------------------------------------------------------

test("appendInventoryEvent then readInventoryEvents round-trips the record", async () => {
  freshDataFolder();
  await sessionStore.init();

  const stored = await sessionStore.appendInventoryEvent({
    eventId: "E001",
    itemId: "I001",
    itemName: "Brass padlock",
    roomId: "jackpot",
    at: "2026-09-20T00:00:00.000Z",
    kind: "created",
    from: null,
    to: null,
  });

  assert.equal(stored.eventId, "E001");
  const events = await sessionStore.readInventoryEvents();
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], stored);
});

test("appendInventoryEvent rejects an event with no itemId", async () => {
  freshDataFolder();
  await sessionStore.init();

  await assert.rejects(() =>
    sessionStore.appendInventoryEvent({ eventId: "E001", kind: "created" })
  );
  assert.deepEqual(await sessionStore.readInventoryEvents(), []);
});

test("readInventoryEventsForItem filters by item and returns [] for an unknown id", async () => {
  freshDataFolder();
  await sessionStore.init();

  await sessionStore.appendInventoryEvent({
    eventId: "E001",
    itemId: "I001",
    itemName: "Brass padlock",
    roomId: "jackpot",
    at: "2026-09-20T00:00:00.000Z",
    kind: "created",
    from: null,
    to: null,
  });
  await sessionStore.appendInventoryEvent({
    eventId: "E002",
    itemId: "I002",
    itemName: "UV torch",
    roomId: "jackpot",
    at: "2026-09-20T00:01:00.000Z",
    kind: "created",
    from: null,
    to: null,
  });

  const forI001 = await sessionStore.readInventoryEventsForItem("I001");
  assert.deepEqual(forI001.map((e) => e.eventId), ["E001"]);

  assert.deepEqual(await sessionStore.readInventoryEventsForItem("I-nope"), []);
});

test("nextInventoryEventId produces E001 then E002", async () => {
  freshDataFolder();
  await sessionStore.init();

  assert.equal(await sessionStore.nextInventoryEventId(), "E001");
  await sessionStore.appendInventoryEvent({
    eventId: "E001",
    itemId: "I001",
    itemName: "Brass padlock",
    roomId: "jackpot",
    at: "2026-09-20T00:00:00.000Z",
    kind: "created",
    from: null,
    to: null,
  });
  assert.equal(await sessionStore.nextInventoryEventId(), "E002");
});

test("inventory events survive the item they describe being deleted (denormalisation)", async () => {
  freshDataFolder();
  await sessionStore.init();

  await sessionStore.appendInventoryItem("jackpot", {
    itemId: "I001",
    name: "Brass padlock",
    roomId: "jackpot",
    quantity: 1,
    status: "OK",
  });
  await sessionStore.appendInventoryEvent({
    eventId: "E001",
    itemId: "I001",
    itemName: "Brass padlock",
    roomId: "jackpot",
    at: "2026-09-20T00:00:00.000Z",
    kind: "created",
    from: null,
    to: null,
  });

  await sessionStore.deleteInventoryItem("jackpot", "I001");

  const events = await sessionStore.readInventoryEventsForItem("I001");
  assert.equal(events.length, 1);
  assert.equal(events[0].itemName, "Brass padlock");
  assert.equal(events[0].roomId, "jackpot");
});

// ---------------------------------------------------------------------------
// Inventory — split into one file per room (plus one venue-wide file for
// roomId: null), replacing the old single inventory.json.
// ---------------------------------------------------------------------------

test("inventoryFileName builds a per-room name and rejects unsafe roomIds", () => {
  assert.equal(sessionStore.inventoryFileName("jackpot"), "inventory-jackpot.json");
  assert.equal(sessionStore.inventoryFileName("north-annex"), "inventory-north-annex.json");

  for (const bad of ["../evil", "", "   ", "UPPER", "has/slash", "has\\backslash", "a.b", "..", undefined]) {
    assert.throws(() => sessionStore.inventoryFileName(bad), `expected ${JSON.stringify(bad)} to be rejected`);
  }
});

test("inventoryFileName(null) is the venue file, distinct from any room's file", () => {
  assert.equal(sessionStore.inventoryFileName(null), "inventory-_venue.json");
  // A room literally named "venue" must never collide with the venue file -
  // the leading underscore is what prevents that.
  assert.equal(sessionStore.inventoryFileName("venue"), "inventory-venue.json");
  assert.notEqual(sessionStore.inventoryFileName("venue"), sessionStore.inventoryFileName(null));
});

test("appendInventoryItem/readInventory round-trip one room, and rooms stay independent", async () => {
  const dir = freshDataFolder();
  await sessionStore.init();

  await sessionStore.appendInventoryItem("jackpot", {
    itemId: "I001",
    name: "Brass padlock",
    roomId: "jackpot",
    quantity: 1,
  });
  await sessionStore.appendInventoryItem("north-annex", {
    itemId: "I002",
    name: "UV torch",
    roomId: "north-annex",
    quantity: 3,
  });

  assert.deepEqual(
    (await sessionStore.readInventory("jackpot")).map((i) => i.itemId),
    ["I001"]
  );
  assert.deepEqual(
    (await sessionStore.readInventory("north-annex")).map((i) => i.itemId),
    ["I002"]
  );
  // An untouched room reads as [], not an error.
  assert.deepEqual(await sessionStore.readInventory("empty-room"), []);

  assert.ok(fs.existsSync(path.join(dir, "inventory-jackpot.json")));
  assert.ok(fs.existsSync(path.join(dir, "inventory-north-annex.json")));
});

test("readAllInventory merges every room in room-id order", async () => {
  freshDataFolder();
  await sessionStore.init();

  // Appended out of alphabetical order on purpose.
  await sessionStore.appendInventoryItem("zephyr", { itemId: "I003", name: "Z item" });
  await sessionStore.appendInventoryItem("alpha", { itemId: "I001", name: "A item" });
  await sessionStore.appendInventoryItem("mid", { itemId: "I002", name: "M item" });

  const all = await sessionStore.readAllInventory();
  assert.deepEqual(all.map((i) => i.itemId), ["I001", "I002", "I003"]);
});

test("a venue-wide item (roomId: null) round-trips through its own file", async () => {
  const dir = freshDataFolder();
  await sessionStore.init();

  await sessionStore.appendInventoryItem(null, {
    itemId: "I001",
    name: "Spare padlock",
    roomId: null,
    quantity: 5,
  });

  assert.deepEqual(
    (await sessionStore.readInventory(null)).map((i) => i.itemId),
    ["I001"]
  );
  assert.ok(fs.existsSync(path.join(dir, "inventory-_venue.json")));

  const updated = await sessionStore.updateInventoryItem(null, "I001", { quantity: 4 });
  assert.equal(updated.quantity, 4);

  assert.equal(await sessionStore.deleteInventoryItem(null, "I001"), true);
  assert.deepEqual(await sessionStore.readInventory(null), []);
});

test("listInventoryRoomIds discovers files on disk, with null (the venue) first", async () => {
  freshDataFolder();
  await sessionStore.init();

  await sessionStore.appendInventoryItem("zephyr", { itemId: "I001" });
  await sessionStore.appendInventoryItem("alpha", { itemId: "I002" });
  await sessionStore.appendInventoryItem(null, { itemId: "I003" });

  assert.deepEqual(await sessionStore.listInventoryRoomIds(), [null, "alpha", "zephyr"]);
});

test("listInventoryRoomIds omits the venue slot when there is no venue file", async () => {
  freshDataFolder();
  await sessionStore.init();
  await sessionStore.appendInventoryItem("jackpot", { itemId: "I001" });

  assert.deepEqual(await sessionStore.listInventoryRoomIds(), ["jackpot"]);
});

test("nextInventoryId is unique across rooms and the venue file, not per file", async () => {
  freshDataFolder();
  await sessionStore.init();

  assert.equal(await sessionStore.nextInventoryId(), "I001");
  await sessionStore.appendInventoryItem("alpha", { itemId: "I001", name: "First" });

  // A second room must not also hand out I001.
  assert.equal(await sessionStore.nextInventoryId(), "I002");
  await sessionStore.appendInventoryItem("bravo", { itemId: "I002", name: "Second" });

  // Nor must the venue file.
  assert.equal(await sessionStore.nextInventoryId(), "I003");
  await sessionStore.appendInventoryItem(null, { itemId: "I003", name: "Third", roomId: null });

  assert.equal(await sessionStore.nextInventoryId(), "I004");
});

test("appendInventoryItem/updateInventoryItem/deleteInventoryItem reject an unsafe roomId and create no file", async () => {
  const dir = freshDataFolder();
  await sessionStore.init();

  for (const bad of ["../evil", "", "   ", "UPPER"]) {
    await assert.rejects(() => sessionStore.appendInventoryItem(bad, { itemId: "I001" }));
    await assert.rejects(() => sessionStore.updateInventoryItem(bad, "I001", { quantity: 1 }));
    await assert.rejects(() => sessionStore.deleteInventoryItem(bad, "I001"));
  }

  // Nothing on disk should have been touched by any of the rejected calls.
  const entries = fs.readdirSync(dir).filter((f) => f.startsWith("inventory-"));
  assert.deepEqual(entries, ["inventory-events.json"]);
});

test("updateInventoryItem throws for an unknown itemId in an existing room", async () => {
  freshDataFolder();
  await sessionStore.init();
  await sessionStore.appendInventoryItem("jackpot", { itemId: "I001", name: "Brass padlock" });

  await assert.rejects(() => sessionStore.updateInventoryItem("jackpot", "I-nope", { quantity: 1 }));
});

test("deleteInventoryItem returns false for an unknown id instead of throwing", async () => {
  freshDataFolder();
  await sessionStore.init();
  await sessionStore.appendInventoryItem("jackpot", { itemId: "I001" });

  assert.equal(await sessionStore.deleteInventoryItem("jackpot", "I-nope"), false);
  assert.equal(await sessionStore.deleteInventoryItem("empty-room", "I-nope"), false);
  // The real item survives an unrelated delete.
  assert.deepEqual(
    (await sessionStore.readInventory("jackpot")).map((i) => i.itemId),
    ["I001"]
  );
});

test("appendInventoryItem rejects an item with no itemId, in a room and in the venue", async () => {
  freshDataFolder();
  await sessionStore.init();

  await assert.rejects(() => sessionStore.appendInventoryItem("jackpot", { name: "No id" }));
  await assert.rejects(() => sessionStore.appendInventoryItem(null, { name: "No id" }));
});

// ---------------------------------------------------------------------------
// Inventory migration — folding a pre-split single inventory.json into the
// per-room (and venue) files above, once, on whatever install still has it.
// ---------------------------------------------------------------------------

function seedLegacyInventory(dir, items) {
  fs.writeFileSync(
    path.join(dir, "inventory.json"),
    JSON.stringify({ schemaVersion: sessionStore.SCHEMA_VERSION, inventory: items }, null, 2)
  );
}

test("init() migrates a legacy inventory.json into per-room/venue files and renames the original", async () => {
  const dir = freshDataFolder();
  seedLegacyInventory(dir, [
    { itemId: "I001", name: "Brass padlock", roomId: "jackpot", quantity: 1 },
    { itemId: "I002", name: "UV torch", roomId: "jackpot", quantity: 2 },
    { itemId: "I003", name: "Cipher wheel", roomId: "north-annex", quantity: 1 },
    { itemId: "I004", name: "Spare batteries", roomId: null, quantity: 10 },
  ]);

  await sessionStore.init();

  assert.deepEqual(
    (await sessionStore.readInventory("jackpot")).map((i) => i.itemId).sort(),
    ["I001", "I002"]
  );
  assert.deepEqual(
    (await sessionStore.readInventory("north-annex")).map((i) => i.itemId),
    ["I003"]
  );
  assert.deepEqual((await sessionStore.readInventory(null)).map((i) => i.itemId), ["I004"]);

  assert.equal(fs.existsSync(path.join(dir, "inventory.json")), false);
  assert.ok(fs.existsSync(path.join(dir, "inventory.json.migrated")));
  const migratedRaw = JSON.parse(fs.readFileSync(path.join(dir, "inventory.json.migrated"), "utf8"));
  assert.equal(migratedRaw.inventory.length, 4);
});

test("migration routes an item with a missing/null roomId to the venue file, not a room", async () => {
  const dir = freshDataFolder();
  seedLegacyInventory(dir, [
    { itemId: "I001", name: "No room field at all", quantity: 1 },
    { itemId: "I002", name: "Explicit null room", roomId: null, quantity: 1 },
  ]);

  await sessionStore.init();

  assert.deepEqual(
    (await sessionStore.readInventory(null)).map((i) => i.itemId).sort(),
    ["I001", "I002"]
  );
  assert.deepEqual(await sessionStore.listInventoryRoomIds(), [null]);
});

test("migration routes an item with an invalid (non-null) roomId to the venue file and warns, without throwing", async () => {
  const dir = freshDataFolder();
  seedLegacyInventory(dir, [
    { itemId: "I001", name: "Bad room", roomId: "../evil", quantity: 1 },
    { itemId: "I002", name: "Good room", roomId: "jackpot", quantity: 1 },
  ]);

  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    await sessionStore.init();
  } finally {
    console.warn = originalWarn;
  }

  assert.ok(warnings.some((w) => w.includes("I001")));
  assert.deepEqual((await sessionStore.readInventory(null)).map((i) => i.itemId), ["I001"]);
  assert.deepEqual((await sessionStore.readInventory("jackpot")).map((i) => i.itemId), ["I002"]);
  // The bad roomId must never have reached a file path - only the venue file
  // and the one valid room's file exist, nothing named after "../evil".
  assert.deepEqual(
    fs.readdirSync(dir).filter((f) => f.startsWith("inventory-")).sort(),
    ["inventory-_venue.json", "inventory-events.json", "inventory-jackpot.json"]
  );
});

test("the legacy inventory.json migration is idempotent", async () => {
  const dir = freshDataFolder();
  seedLegacyInventory(dir, [{ itemId: "I001", name: "Brass padlock", roomId: "jackpot", quantity: 1 }]);

  await sessionStore.init();
  assert.equal((await sessionStore.readInventory("jackpot")).length, 1);

  // Second init(): no inventory.json left to re-import, and no failure.
  await sessionStore.init();
  assert.equal((await sessionStore.readInventory("jackpot")).length, 1);
  assert.ok(fs.existsSync(path.join(dir, "inventory.json.migrated")));
});

test("init() with no legacy inventory.json present migrates nothing and never fails", async () => {
  const dir = freshDataFolder();
  await sessionStore.init();

  assert.equal(fs.existsSync(path.join(dir, "inventory.json")), false);
  assert.equal(fs.existsSync(path.join(dir, "inventory.json.migrated")), false);
  assert.deepEqual(await sessionStore.readAllInventory(), []);
});

// ---------------------------------------------------------------------------
// Troubleshooting issues — cross-room, one file, resolve-in-place (mirrors
// the appendInventoryEvent tests above, plus the update behaviour staff has).
// ---------------------------------------------------------------------------

test("appendIssue then readIssues/readIssuesForRoom round-trips the record", async () => {
  freshDataFolder();
  await sessionStore.init();

  const stored = await sessionStore.appendIssue({
    id: "ISS001",
    roomId: "jackpot",
    title: "Camera 2 is frozen",
    description: "Frame stuck since this morning's reset.",
    reportedBy: "S001",
    reportedAt: "2026-09-27T00:00:00.000Z",
    status: "open",
    resolvedAt: null,
    resolvedBy: null,
  });

  assert.equal(stored.id, "ISS001");
  assert.deepEqual(await sessionStore.readIssues(), [stored]);
  assert.deepEqual(await sessionStore.readIssuesForRoom("jackpot"), [stored]);
  assert.deepEqual(await sessionStore.readIssuesForRoom("greatheist"), []);
});

test("appendIssue rejects an issue with no id", async () => {
  freshDataFolder();
  await sessionStore.init();

  await assert.rejects(() => sessionStore.appendIssue({ roomId: "jackpot", title: "No id" }));
  assert.deepEqual(await sessionStore.readIssues(), []);
});

test("updateIssue resolves an issue in place — the record stays, only status/resolvedAt/resolvedBy change", async () => {
  freshDataFolder();
  await sessionStore.init();

  await sessionStore.appendIssue({
    id: "ISS001",
    roomId: "jackpot",
    title: "Camera 2 is frozen",
    description: "",
    reportedBy: "S001",
    reportedAt: "2026-09-27T00:00:00.000Z",
    status: "open",
    resolvedAt: null,
    resolvedBy: null,
  });

  const resolved = await sessionStore.updateIssue("ISS001", {
    status: "resolved",
    resolvedAt: "2026-09-27T01:00:00.000Z",
    resolvedBy: "S002",
  });

  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.resolvedBy, "S002");
  assert.equal(resolved.title, "Camera 2 is frozen"); // untouched fields survive the merge

  const issues = await sessionStore.readIssues();
  assert.equal(issues.length, 1); // resolving is not deleting
  assert.equal(issues[0].status, "resolved");
});

test("deleteIssue removes only that record, leaves the others, and rejects an unknown id", async () => {
  freshDataFolder();
  await sessionStore.init();

  for (const id of ["ISS001", "ISS002", "ISS003"]) {
    await sessionStore.appendIssue({
      id,
      roomId: "jackpot",
      title: `Issue ${id}`,
      description: "",
      reportedBy: "S001",
      reportedAt: "2026-09-27T00:00:00.000Z",
      status: "open",
      resolvedAt: null,
      resolvedBy: null,
    });
  }

  const removed = await sessionStore.deleteIssue("ISS002");
  assert.equal(removed.id, "ISS002");

  const issues = await sessionStore.readIssues();
  assert.deepEqual(issues.map((i) => i.id), ["ISS001", "ISS003"]);
  assert.equal(issues[0].title, "Issue ISS001"); // the survivors are untouched

  await assert.rejects(() => sessionStore.deleteIssue("ISS002"), /Unknown issue ISS002/);
  await assert.rejects(() => sessionStore.deleteIssue("ISS999"), /Unknown issue ISS999/);
  assert.equal((await sessionStore.readIssues()).length, 2);
});

test("updateIssue carries a resolution through resolve, and unresolve clears it", async () => {
  freshDataFolder();
  await sessionStore.init();

  await sessionStore.appendIssue({
    id: "ISS001",
    roomId: "jackpot",
    title: "Camera 2 is frozen",
    description: "",
    reportedBy: "S001",
    reportedAt: "2026-09-27T00:00:00.000Z",
    status: "open",
    resolvedAt: null,
    resolvedBy: null,
    resolution: null,
  });

  const resolved = await sessionStore.updateIssue("ISS001", {
    status: "resolved",
    resolvedAt: "2026-09-27T01:00:00.000Z",
    resolvedBy: "S002",
    resolution: "Power-cycled the camera; it re-joined and holds focus now.",
  });

  assert.equal(
    resolved.resolution,
    "Power-cycled the camera; it re-joined and holds focus now."
  );

  const reopened = await sessionStore.updateIssue("ISS001", {
    status: "open",
    resolvedAt: null,
    resolvedBy: null,
    resolution: null,
  });

  assert.equal(reopened.resolution, null);
  assert.equal(reopened.status, "open");
});

test("updateIssue throws for an unknown id", async () => {
  freshDataFolder();
  await sessionStore.init();

  await assert.rejects(() => sessionStore.updateIssue("ISS-nope", { status: "resolved" }));
});

test("nextIssueId produces ISS001 then ISS002", async () => {
  freshDataFolder();
  await sessionStore.init();

  assert.equal(await sessionStore.nextIssueId(), "ISS001");
  await sessionStore.appendIssue({ id: "ISS001", roomId: "jackpot", title: "x" });
  assert.equal(await sessionStore.nextIssueId(), "ISS002");
});

test.after(async () => {
  sessionStore.configure({ dataFolderPath: null });
});
