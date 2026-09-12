// Run with:  npm test
//
// These pin the behaviour that matters when a venue restarts: every room is
// attempted, one dead board cannot stop the others or hang the app, and
// nothing here is ever allowed to throw into startup.

const test = require("node:test");
const assert = require("node:assert/strict");

const startup = require("./startupAssert.js");

function fakeRoom(id) {
  return { id, name: id };
}

// A stand-in for RelayService that records what it was asked to do.
function fakeService(behaviour = {}) {
  const calls = [];
  return {
    calls,
    async applyRestingStates(room, context, options) {
      calls.push({ roomId: room.id, context, options });
      const b = behaviour[room.id];
      if (typeof b === "function") return b();
      return b || [];
    },
  };
}

test("asserting resting states at startup", async (t) => {
  await t.test("asks for each channel's OWN resting state, not a blanket on", async () => {
    const service = fakeService({ jackpot: [{ channel: "c1", state: "on", ok: true }] });
    await startup.assertRoom(service, fakeRoom("jackpot"));

    // onlyUnknown MUST be false here. The service rebuilds its "what did I
    // command" memory from the audit log on restart, so on any venue that has
    // run before, true would skip everything - measured on the real config as
    // 0 sent, 15 skipped. Asserting at startup is the whole point of this
    // module, so it overrides that memory deliberately.
    assert.equal(service.calls[0].options.onlyUnknown, false);
    // Stamped so the audit trail says this was the app, not an operator.
    assert.equal(service.calls[0].context.source, "startup");
  });

  await t.test("every room is attempted", async () => {
    const service = fakeService();
    await startup.assertAllRooms(service, [fakeRoom("default"), fakeRoom("jackpot")]);
    assert.deepEqual(service.calls.map((c) => c.roomId).sort(), ["default", "jackpot"]);
  });

  await t.test("a room with no board configured is not an error", async () => {
    // restingStates() returns nothing when no board is set up. Most rooms are
    // in this state until somebody wires one.
    const service = fakeService({ default: [] });
    const result = await startup.assertRoom(service, fakeRoom("default"));
    assert.deepEqual(result, { roomId: "default", sent: 0, skipped: 0, failed: 0 });
  });

  await t.test("counts what was sent, skipped and failed", async () => {
    const service = fakeService({
      default: [
        { channel: "c1", state: "on", ok: true },
        { channel: "c2", skipped: "already commanded this session" },
        { channel: "c3", state: "on", ok: false },
      ],
    });
    const result = await startup.assertRoom(service, fakeRoom("default"));
    assert.deepEqual(result, { roomId: "default", sent: 1, skipped: 1, failed: 1 });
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
  });

  await t.test("one dead board does not stop the other rooms", async () => {
    const service = fakeService({
      default: () => new Promise(() => {}),
      jackpot: [{ channel: "c1", state: "on", ok: true }],
    });
    const results = await startup.assertAllRooms(
      service,
      [fakeRoom("default"), fakeRoom("jackpot")],
      { timeoutMs: 40 }
    );
    const byRoom = Object.fromEntries(results.map((r) => [r.roomId, r]));
    assert.equal(byRoom.default.timedOut, true);
    assert.equal(byRoom.jackpot.sent, 1);
  });

  await t.test("no service or no rooms is a no-op, not a crash", async () => {
    assert.deepEqual(await startup.assertAllRooms(null, [fakeRoom("a")]), []);
    assert.deepEqual(await startup.assertAllRooms(fakeService(), []), []);
  });
});
