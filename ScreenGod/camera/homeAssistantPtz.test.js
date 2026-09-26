// camera/homeAssistantPtz.js turns held pad presses into repeated
// foscam.ptz calls. These tests never touch the network or a real clock:
// callService is a fake that only ever records what it was asked to send,
// and the timer functions are a hand-rolled fake clock (FakeClock below) that
// the test advances explicitly - nothing here waits on a real setInterval.

const test = require("node:test");
const assert = require("node:assert/strict");

const { HomeAssistantPtz, MAX_MOVE_MS, NUDGE_TRAVEL_TIME_S, NUDGE_INTERVAL_MS, BUTTON_PRESS_INTERVAL_MS } = require("./homeAssistantPtz.js");

// A minimal fake clock: setTimeout/setInterval register a due time instead of
// actually scheduling anything, and advance(ms) fires whatever is due, in
// time order, rescheduling intervals as it goes - the same semantics a real
// clock gives the controller, just driven by hand.
function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map(); // id -> { time, intervalMs (null for a one-shot), cb }

  function setTimeoutFn(cb, delay) {
    const id = nextId++;
    timers.set(id, { time: now + delay, intervalMs: null, cb });
    return id;
  }
  function clearTimeoutFn(id) {
    timers.delete(id);
  }
  function setIntervalFn(cb, delay) {
    const id = nextId++;
    timers.set(id, { time: now + delay, intervalMs: delay, cb });
    return id;
  }
  function clearIntervalFn(id) {
    timers.delete(id);
  }

  function advance(ms) {
    const target = now + ms;
    for (;;) {
      let dueId = null;
      let due = null;
      for (const [id, timer] of timers) {
        if (timer.time <= target && (!due || timer.time < due.time)) {
          dueId = id;
          due = timer;
        }
      }
      if (!due) break;
      now = due.time;
      if (due.intervalMs !== null) {
        due.time = now + due.intervalMs; // reschedule before firing, like a real interval
      } else {
        timers.delete(dueId);
      }
      due.cb();
    }
    now = target;
  }

  return { setTimeoutFn, clearTimeoutFn, setIntervalFn, clearIntervalFn, advance };
}

// A fake Home Assistant. `outcomes` lets a test queue a specific result (or
// failure) per call; once exhausted every further call uses the last entry.
function fakeCallService(outcomes = [{ ok: true }]) {
  const calls = [];
  return {
    calls,
    callService: (domain, service, serviceData) => {
      calls.push({ domain, service, serviceData });
      const outcome = outcomes[Math.min(calls.length - 1, outcomes.length - 1)];
      return outcome.ok ? Promise.resolve() : Promise.reject(new Error(outcome.error || "boom"));
    },
  };
}

function makeController(outcomes) {
  const clock = createFakeClock();
  const ha = fakeCallService(outcomes);
  const ptz = new HomeAssistantPtz({
    callService: ha.callService,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
  });
  return { ptz, clock, calls: ha.calls };
}

// Same wiring as makeController, but with a resolveButtons hook so a test
// can drive the button-camera path (tapo_control: button.<name>_move_up and
// friends) instead of foscam.ptz.
function makeButtonController({ resolveButtons, outcomes } = {}) {
  const clock = createFakeClock();
  const ha = fakeCallService(outcomes);
  const ptz = new HomeAssistantPtz({
    callService: ha.callService,
    resolveButtons,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
  });
  return { ptz, clock, calls: ha.calls };
}

const FOUR_BUTTONS = {
  up: "button.jp1_move_up",
  down: "button.jp1_move_down",
  left: "button.jp1_move_left",
  right: "button.jp1_move_right",
};

test("a press sends one immediate nudge with the right movement and entity", async () => {
  const { ptz, calls } = makeController();

  const result = await ptz.move("camera.jp_4", "up");

  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    domain: "foscam",
    service: "ptz",
    serviceData: { entity_id: "camera.jp_4", movement: "up", travel_time: NUDGE_TRAVEL_TIME_S },
  });
});

test("a diagonal action is translated to Home Assistant's underscore spelling", async () => {
  const { ptz, calls } = makeController();

  await ptz.move("camera.jp_4", "top-left");

  assert.equal(calls[0].serviceData.movement, "top_left");
});

test("holding the pad keeps re-sending a nudge on the repeat interval", async () => {
  const { ptz, clock, calls } = makeController();

  await ptz.move("camera.jp_4", "left");
  assert.equal(calls.length, 1);

  clock.advance(NUDGE_INTERVAL_MS);
  assert.equal(calls.length, 2);

  clock.advance(NUDGE_INTERVAL_MS);
  assert.equal(calls.length, 3);
  assert.ok(
    calls.every((call) => call.serviceData.entity_id === "camera.jp_4" && call.serviceData.movement === "left")
  );
});

test("stop cancels the repeat", async () => {
  const { ptz, clock, calls } = makeController();

  await ptz.move("camera.jp_4", "down");
  ptz.stop("camera.jp_4");

  clock.advance(5000);
  assert.equal(calls.length, 1, "no nudge should fire after stop()");
});

test("stop on a camera with no active move is a harmless no-op", () => {
  const { ptz } = makeController();
  assert.doesNotThrow(() => ptz.stop("camera.jp_4"));
});

test("the hard cap stops the repeat even if stop() never arrives", async () => {
  const { ptz, clock, calls } = makeController();

  await ptz.move("camera.jp_4", "right");
  clock.advance(MAX_MOVE_MS);
  const callsAtCap = calls.length;

  clock.advance(5000);
  assert.equal(calls.length, callsAtCap, "the cap must stop further nudges, with no stop() ever sent");
});

test("a new move replaces the previous one instead of running both", async () => {
  const { ptz, clock, calls } = makeController();

  await ptz.move("camera.jp_4", "up");
  clock.advance(100); // well under NUDGE_INTERVAL_MS - "up" has not repeated yet
  await ptz.move("camera.jp_4", "left");

  clock.advance(NUDGE_INTERVAL_MS * 2);

  const movements = calls.map((call) => call.serviceData.movement);
  assert.equal(movements.filter((movement) => movement === "up").length, 1, "the old direction must not keep repeating");
  assert.ok(movements.filter((movement) => movement === "left").length >= 2, "the new direction must keep repeating");
});

test("a callService failure stops the repeat and is reported to the caller", async () => {
  const { ptz, clock, calls } = makeController([{ ok: false, error: "Home Assistant said no." }]);

  const result = await ptz.move("camera.jp_4", "up");

  assert.equal(result.ok, false);
  assert.equal(result.error, "Home Assistant said no.");

  clock.advance(5000);
  assert.equal(calls.length, 1, "a failed nudge must not keep repeating");
});

test("a repeat's own failure stops it without anyone left to report to", async () => {
  // The first nudge succeeds (so move() resolves ok), the second one fails.
  const { ptz, clock, calls } = makeController([{ ok: true }, { ok: false, error: "Home Assistant said no." }]);

  const result = await ptz.move("camera.jp_4", "up");
  assert.equal(result.ok, true);

  clock.advance(NUDGE_INTERVAL_MS); // this nudge fails
  assert.equal(calls.length, 2);

  // stop() runs inside that failed nudge's .catch handler, a microtask this
  // synchronous advance() call queues but does not itself wait for - flush it
  // before advancing again, or the interval (not yet cleared) would still be
  // live to catch the next advance.
  await new Promise((resolve) => setImmediate(resolve));

  clock.advance(5000);
  assert.equal(calls.length, 2, "the repeat must stop itself once a nudge fails");
});

test("an invalid entity id is rejected before Home Assistant is ever called", async () => {
  const { ptz, calls } = makeController();

  const result = await ptz.move("not-a-camera-entity", "up");

  assert.equal(result.ok, false);
  assert.match(result.error, /entity/i);
  assert.equal(calls.length, 0);
});

test("an unrecognised movement is rejected before Home Assistant is ever called", async () => {
  const { ptz, calls } = makeController();

  const result = await ptz.move("camera.jp_4", "reset");

  assert.equal(result.ok, false);
  assert.equal(calls.length, 0);
});

test("with no callService configured, move() fails instead of throwing", async () => {
  const clock = createFakeClock();
  const ptz = new HomeAssistantPtz({
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
  });

  const result = await ptz.move("camera.jp_4", "up");
  assert.equal(result.ok, false);
  assert.match(result.error, /Home Assistant/);
});

test("a button camera presses its move button, not foscam.ptz, and repeats on BUTTON_PRESS_INTERVAL_MS", async () => {
  const { ptz, clock, calls } = makeButtonController({ resolveButtons: async () => FOUR_BUTTONS });

  const result = await ptz.move("camera.jp1_sd_stream", "up");
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    domain: "button",
    service: "press",
    serviceData: { entity_id: "button.jp1_move_up" },
  });

  clock.advance(NUDGE_INTERVAL_MS);
  assert.equal(calls.length, 1, "a button camera must not repeat on the (shorter) foscam nudge interval");

  clock.advance(BUTTON_PRESS_INTERVAL_MS - NUDGE_INTERVAL_MS);
  assert.equal(calls.length, 2, "a button camera repeats on BUTTON_PRESS_INTERVAL_MS");
});

test("a diagonal on a button camera presses both axis buttons", async () => {
  const { ptz, calls } = makeButtonController({ resolveButtons: async () => FOUR_BUTTONS });

  const result = await ptz.move("camera.jp1_sd_stream", "top-left");

  assert.equal(result.ok, true);
  const entityIds = calls.map((call) => call.serviceData.entity_id);
  assert.ok(entityIds.includes("button.jp1_move_up"));
  assert.ok(entityIds.includes("button.jp1_move_left"));
});

test("resolveButtons returning null falls back to foscam.ptz", async () => {
  const { ptz, calls } = makeButtonController({ resolveButtons: async () => null });

  const result = await ptz.move("camera.jp1_sd_stream", "up");

  assert.equal(result.ok, true);
  assert.equal(calls[0].domain, "foscam");
  assert.equal(calls[0].service, "ptz");
});

test("resolveButtons throwing also falls back to foscam.ptz", async () => {
  const { ptz, calls } = makeButtonController({
    resolveButtons: async () => {
      throw new Error("registry lookup failed");
    },
  });

  const result = await ptz.move("camera.jp1_sd_stream", "up");

  assert.equal(result.ok, true);
  assert.equal(calls[0].domain, "foscam");
  assert.equal(calls[0].service, "ptz");
});

test("a stop() that lands while resolveButtons is still pending leaves nothing running once it resolves", async () => {
  let resolveButtonsPromise;
  const pending = new Promise((resolve) => {
    resolveButtonsPromise = resolve;
  });
  const { ptz, clock, calls } = makeButtonController({ resolveButtons: () => pending });

  const movePromise = ptz.move("camera.jp1_sd_stream", "up");
  ptz.stop("camera.jp1_sd_stream"); // arrives before the button lookup resolves
  resolveButtonsPromise(FOUR_BUTTONS);

  const result = await movePromise;
  assert.equal(result.ok, true);
  assert.equal(calls.length, 0, "no press should have been sent for a move cancelled before it began");

  clock.advance(5000);
  assert.equal(calls.length, 0, "no interval or timeout should have been left active");
});

test("MAX_MOVE_MS still caps a button-camera repeat", async () => {
  const { ptz, clock, calls } = makeButtonController({ resolveButtons: async () => FOUR_BUTTONS });

  await ptz.move("camera.jp1_sd_stream", "right");
  clock.advance(MAX_MOVE_MS);
  const callsAtCap = calls.length;

  clock.advance(5000);
  assert.equal(calls.length, callsAtCap, "the cap must stop a button camera's repeat too, with no stop() ever sent");
});

test("stopAll clears every camera's repeat, for shutdown", async () => {
  const { ptz, clock, calls } = makeController();

  await ptz.move("camera.jp_1", "up");
  await ptz.move("camera.jp_2", "down");
  ptz.stopAll();

  clock.advance(5000);
  assert.equal(calls.length, 2, "only the two initial nudges, nothing from either repeat");
});
