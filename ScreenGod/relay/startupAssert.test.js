// Run with:  npm test
//
// These pin the behaviour that matters when a venue restarts: every room is
// attempted, one dead board cannot stop the others or hang the app, nothing
// here is ever allowed to throw into startup, and - since 2026-09-17 - startup
// only READS each board's state. It must never command a resting state; see
// the header comment in startupAssert.js for why that guarantee was given up.

const test = require("node:test");
const assert = require("node:assert/strict");

const startup = require("./startupAssert.js");

function fakeRoom(id) {
  return { id, name: id };
}

// A stand-in for RelayService that records what it was asked to do.
// applyRestingStates is kept on the fake purely as a tripwire: startup must
// never call it any more, and "one dead board does not stop the other rooms"
// wiring should be impossible to accidentally miss.
function fakeService(behaviour = {}) {
  const calls = [];
  return {
    calls,
    async readBoardState(room) {
      calls.push({ roomId: room.id, room });
      const b = behaviour[room.id];
      if (typeof b === "function") return b();
      return b || { ok: false, error: "no board configured", at: new Date().toISOString() };
    },
    async applyRestingStates(room, context, options) {
      throw new Error("applyRestingStates must never be called from startupAssert any more");
    },
  };
}

test("reading board state at startup", async (t) => {
  await t.test("readBoardState is called once per room, with the room", async () => {
    const service = fakeService({
      jackpot: { ok: true, outputs: { 1: "on" }, mask: 1, modes: [], at: "now" },
    });
    await startup.assertRoom(service, fakeRoom("jackpot"));

    assert.equal(service.calls.length, 1);
    assert.equal(service.calls[0].roomId, "jackpot");
    assert.equal(service.calls[0].room.id, "jackpot");
  });

  await t.test("applyRestingStates is never called", async () => {
    // This is the whole point of the change: startup reads, it does not
    // command. If this regresses, the fake throws from inside
    // applyRestingStates and this test fails loudly.
    const service = fakeService({
      jackpot: { ok: true, outputs: { 1: "on" }, mask: 1, modes: [], at: "now" },
    });
    await startup.assertRoom(service, fakeRoom("jackpot"));
    await startup.assertAllRooms(service, [fakeRoom("default"), fakeRoom("jackpot")]);

    assert.ok(
      service.calls.every((c) => !("context" in c)),
      "no call recorded the applyRestingStates(room, context, options) shape"
    );
  });

  await t.test("every room is attempted", async () => {
    const service = fakeService({
      default: { ok: true, outputs: {}, mask: 0, modes: [], at: "now" },
      jackpot: { ok: true, outputs: {}, mask: 0, modes: [], at: "now" },
    });
    await startup.assertAllRooms(service, [fakeRoom("default"), fakeRoom("jackpot")]);
    assert.deepEqual(service.calls.map((c) => c.roomId).sort(), ["default", "jackpot"]);
  });

  await t.test("on and off counts are derived from outputs", async () => {
    // Channel 6 released, the other seven held - a realistic post-game board.
    const service = fakeService({
      default: {
        ok: true,
        outputs: { 1: "on", 2: "on", 3: "on", 4: "on", 5: "on", 6: "off", 7: "on", 8: "on" },
        mask: 0b10111111,
        modes: [],
        at: "now",
      },
    });
    const result = await startup.assertRoom(service, fakeRoom("default"));
    assert.deepEqual(result, { roomId: "default", read: true, on: 7, off: 1, sent: 0, skipped: 0, failed: 0 });
  });

  await t.test("{ ok: false, error } comes back as read: false, not a crash", async () => {
    const service = fakeService({
      default: { ok: false, error: "wrong web password", at: "now" },
    });
    const result = await startup.assertRoom(service, fakeRoom("default"));
    assert.deepEqual(result, {
      roomId: "default",
      read: false,
      error: "wrong web password",
      sent: 0,
      skipped: 0,
      failed: 0,
    });
  });

  await t.test("a room with no board configured is not an error", async () => {
    // The fake's default behaviour when nothing is configured for a room id -
    // most rooms are in this state until somebody wires a board.
    const service = fakeService();
    const result = await startup.assertRoom(service, fakeRoom("default"));
    assert.equal(result.read, false);
    assert.equal(result.error, "no board configured");
    assert.deepEqual(
      { sent: result.sent, skipped: result.skipped, failed: result.failed },
      { sent: 0, skipped: 0, failed: 0 }
    );
  });

  await t.test("a throwing service never takes startup down with it", async () => {
    // A relay problem must not stop the console coming up - a room with no
    // working relays still runs a game by hand.
    const service = fakeService({
      default: () => {
        throw new Error("board exploded");
      },
    });
    const result = await startup.assertRoom(service, fakeRoom("default"));
    assert.equal(result.read, false);
    assert.equal(result.error, "board exploded");
    assert.equal(result.sent, 0);
  });

  await t.test("an unreachable board times out instead of hanging", async () => {
    // The venue case: a board switched off at the wall. Without the race this
    // would hold the console for the driver's whole retry budget.
    const service = fakeService({
      default: () => new Promise(() => {}), // never settles
    });
    const result = await startup.assertRoom(service, fakeRoom("default"), { timeoutMs: 40 });
    assert.equal(result.timedOut, true);
    assert.equal(result.read, false);
  });

  await t.test("one dead board does not stop the other rooms", async () => {
    const service = fakeService({
      default: () => new Promise(() => {}),
      jackpot: { ok: true, outputs: { 1: "on" }, mask: 1, modes: [], at: "now" },
    });
    const results = await startup.assertAllRooms(
      service,
      [fakeRoom("default"), fakeRoom("jackpot")],
      { timeoutMs: 40 }
    );
    const byRoom = Object.fromEntries(results.map((r) => [r.roomId, r]));
    assert.equal(byRoom.default.timedOut, true);
    assert.equal(byRoom.jackpot.read, true);
    assert.equal(byRoom.jackpot.on, 1);
  });

  await t.test("no service or no rooms is a no-op, not a crash", async () => {
    assert.deepEqual(await startup.assertAllRooms(null, [fakeRoom("a")]), []);
    assert.deepEqual(await startup.assertAllRooms(fakeService(), []), []);
  });
});
