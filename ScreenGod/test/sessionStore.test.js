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

  for (const name of ["sessions.json", "hint-events.json", "staff.json"]) {
    const file = path.join(dir, name);
    assert.ok(fs.existsSync(file), `${name} should have been created`);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(parsed.schemaVersion, sessionStore.SCHEMA_VERSION);
  }

  assert.ok(fs.existsSync(path.join(dir, "backups")));
  assert.equal(result.created.length, 4);

  assert.deepEqual(await sessionStore.readSessions(), []);
  assert.deepEqual(await sessionStore.readHintEvents(), []);
  assert.deepEqual(await sessionStore.readStaff(), []);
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

test.after(async () => {
  sessionStore.configure({ dataFolderPath: null });
});
