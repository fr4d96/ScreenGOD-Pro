// Mine lights: the Special Effects page's button that makes a room's plain
// bulbs flicker like old mine lamps (ipc/lightHandlers.js startRoomMine).
//
// These pin: only lights with no effect of their own flicker (JP's Thunder
// strip is left alone), each bulb runs its own random loop in lantern white,
// a dip or blackout is always followed by a snap back up, the second press puts
// every bulb back as it was, and Cleaning, a manual switch and a double tap all
// behave. Timers are fake so the loop is stepped by hand.

const test = require("node:test");
const assert = require("node:assert/strict");

const lightHandlers = require("../ipc/lightHandlers.js");

const BULB = (id, brightness = 180) => ({
  entity_id: id,
  state: "on",
  attributes: {
    brightness,
    color_mode: "color_temp",
    color_temp_kelvin: 4000,
    supported_color_modes: ["color_temp", "hs"],
    min_color_temp_kelvin: 2500,
    max_color_temp_kelvin: 6500,
  },
});

let roomCount = 0;
function setup({ lights, states, failing = new Set() } = {}) {
  const room = {
    id: `mine-${++roomCount}`,
    loadConfig: () => ({ special_effects: true }),
    loadLights: () =>
      lights || [
        { entityId: "light.strip", label: "", effect: { kind: "thunder", name: "Thunder", sound: "Thunder.mp3", leadMs: 400 } },
        { entityId: "light.bulb_a", label: "" },
        { entityId: "light.bulb_b", label: "" },
      ],
  };
  const calls = [];
  const client = {
    isAuthenticated: true,
    getStates: async () => states || [BULB("light.strip"), BULB("light.bulb_a"), BULB("light.bulb_b", 90)],
    callService: async (domain, service, data) => {
      calls.push({ service, ...data });
      if (failing.has(data.entity_id)) throw new Error("bulb offline");
    },
  };
  const timers = new Map();
  let nextId = 1;
  const options = {
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    random: () => 0.5,
  };
  // Run every timer that is due now, once.
  const tick = async () => {
    const due = [...timers.entries()];
    timers.clear();
    for (const [, t] of due) await t.fn();
  };
  return { room, client, calls, timers, options, tick };
}

test("only plain bulbs flicker, in lantern white within what the bulb can do", async () => {
  const { room, client, calls, options, tick } = setup();
  assert.deepEqual(await lightHandlers.startRoomMine(client, room, options), { success: true, mine: true });

  const touched = new Set(calls.map((c) => c.entity_id));
  assert.deepEqual([...touched].sort(), ["light.bulb_a", "light.bulb_b"]);
  // Colour bulbs go amber: the Tapo bulbs' warmest white (2500 K) is barely
  // warmer than they already sit at.
  assert.ok(calls.every((c) => c.hs_color && c.hs_color[0] === 30 && c.color_temp_kelvin === undefined));

  calls.length = 0;
  await tick();
  await tick();
  assert.equal(calls.length, 4, "each bulb keeps stepping on its own timer");
  assert.ok(calls.every((c) => c.entity_id !== "light.strip"));
  assert.equal((await lightHandlers.getRoomLights(client, room)).mine, true);
  await lightHandlers.stopRoomMine(client, room);
});

test("a dip or blackout is always followed by a snap back up", () => {
  const rolls = [0.05, 0.5, 0.5, 0.2, 0.5, 0.5];
  let i = 0;
  const random = () => rolls[i++ % rolls.length];
  const blackout = lightHandlers.nextMineStep(random, null);
  assert.equal(blackout.brightness, 3);
  assert.equal(blackout.dark, true);
  const after = lightHandlers.nextMineStep(random, blackout);
  assert.ok(after.brightness >= 170, `recovered to ${after.brightness}`);
  assert.ok(!after.dark);

  for (let n = 0; n < 500; n++) {
    const step = lightHandlers.nextMineStep(Math.random, null);
    assert.ok(step.brightness >= 1 && step.brightness <= 255);
    assert.ok(step.holdMs >= 100 && step.holdMs <= 2500);
  }
});

test("the second press stops the loop and puts every bulb back as it was", async () => {
  const { room, client, calls, timers, options, tick } = setup();
  await lightHandlers.startRoomMine(client, room, options);
  await tick();
  calls.length = 0;

  assert.deepEqual(await lightHandlers.stopRoomMine(client, room), { success: true, mine: false });
  assert.equal(timers.size, 0, "no step left scheduled");
  const back = Object.fromEntries(calls.map((c) => [c.entity_id, c]));
  assert.equal(back["light.bulb_a"].brightness, 180);
  assert.equal(back["light.bulb_b"].brightness, 90);
  assert.equal(back["light.bulb_a"].color_temp_kelvin, 4000);
  assert.equal((await lightHandlers.getRoomLights(client, room)).mine, false);
});

test("a double tap does not take a second snapshot of the flicker", async () => {
  const { room, client, calls, options } = setup();
  await lightHandlers.startRoomMine(client, room, options);
  const count = calls.length;
  assert.deepEqual(await lightHandlers.startRoomMine(client, room, options), { success: true, mine: true });
  assert.equal(calls.length, count);
  await lightHandlers.stopRoomMine(client, room);
});

test("Cleaning/Reset takes over, and turning it off starts the flicker again", async () => {
  const { room, client, calls, timers, options, tick } = setup();
  await lightHandlers.startRoomMine(client, room, options);
  await tick();

  await lightHandlers.startRoomCleaning(client, room);
  assert.equal(timers.size, 0, "the flicker stopped");
  assert.equal((await lightHandlers.getRoomLights(client, room)).mine, false);

  await assert.rejects(lightHandlers.startRoomMine(client, room, options), /Cleaning is on/);

  calls.length = 0;
  const result = await lightHandlers.stopRoomCleaning(client, room, options);
  assert.equal(result.mine, true);
  assert.equal((await lightHandlers.getRoomLights(client, room)).mine, true);
  const bulbs = new Set(calls.filter((c) => c.entity_id !== "light.strip").map((c) => c.entity_id));
  assert.deepEqual([...bulbs].sort(), ["light.bulb_a", "light.bulb_b"]);
  const rechecks = [...timers.values()].filter((t) => RECHECK_MS.includes(t.ms));
  assert.equal(timers.size - rechecks.length, 2, "one flicker loop per bulb");
  assert.deepEqual(rechecks.map((t) => t.ms), RECHECK_MS, "and three looks again after it");
  await lightHandlers.stopRoomMine(client, room);
});

// Cleaning/Reset's Off looks again at 3, 10 and 30 seconds.
const RECHECK_MS = [3000, 10000, 30000];

// Runs only the due re-checks, leaving the flicker loops' timers alone.
async function runRechecks(timers) {
  for (const [id, t] of [...timers.entries()]) {
    if (!RECHECK_MS.includes(t.ms)) continue;
    timers.delete(id);
    await t.fn();
  }
}

function quietly(fn) {
  const error = console.error;
  const warn = console.warn;
  const log = console.log;
  console.error = console.warn = console.log = () => {};
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      console.error = error;
      console.warn = warn;
      console.log = log;
    });
}

test("after Cleaning, one bulb failing its first step does not stop the others", async () => {
  const { room, client, calls, timers, options } = setup();
  await lightHandlers.startRoomCleaning(client, room);
  client.callService = async (domain, service, data) => {
    calls.push({ service, ...data });
    if (data.entity_id === "light.bulb_a" && data.brightness === 200) throw new Error("bulb slow to answer");
  };
  calls.length = 0;
  const result = await quietly(() => lightHandlers.stopRoomCleaning(client, room, options));
  assert.equal(result.mine, true);
  assert.equal(result.warning, undefined);
  const loops = [...timers.values()].filter((t) => !RECHECK_MS.includes(t.ms));
  assert.equal(loops.length, 2, "both bulbs flicker - bulb_a's loop retries");
  assert.ok(!calls.some((c) => c.entity_id === "light.bulb_b" && c.color_temp_kelvin === 2700 && c.brightness === undefined),
    "bulb_b is not put back to Cleaning's white");
  await lightHandlers.stopRoomMine(client, room);
});

test("a bulb unavailable when Cleaning ends joins the flicker at a later look", async () => {
  const gone = { entity_id: "light.bulb_b", state: "unavailable", attributes: {} };
  const states = [BULB("light.strip"), BULB("light.bulb_a"), BULB("light.bulb_b")];
  const { room, client, calls, timers, options } = setup({ states });
  await lightHandlers.startRoomCleaning(client, room);
  states[2] = gone;
  await quietly(() => lightHandlers.stopRoomCleaning(client, room, options));
  assert.ok(!calls.slice(-2).some((c) => c.entity_id === "light.bulb_b"));

  states[2] = BULB("light.bulb_b", 255);
  calls.length = 0;
  await quietly(() => runRechecks(timers));
  const loops = [...timers.values()].filter((t) => !RECHECK_MS.includes(t.ms));
  assert.equal(loops.length, 2, "bulb_b has its own loop now");
  const before = timers.size;
  await quietly(() => runRechecks(timers));
  assert.equal(timers.size, before, "the next looks add nothing: it is already in");
  await lightHandlers.stopRoomMine(client, room);
});

test("a bulb dropped after failing steps is brought back by a later look", async () => {
  const { room, client, calls, timers, options } = setup();
  await lightHandlers.startRoomCleaning(client, room);
  await lightHandlers.stopRoomCleaning(client, room, options);
  const ok = client.callService;
  client.callService = async (domain, service, data) => {
    calls.push({ service, ...data });
    if (data.entity_id === "light.bulb_a") throw new Error("bulb offline");
  };
  // Five failed steps on bulb_a drop it; the looks are not run yet.
  await quietly(async () => {
    for (let n = 0; n < 6; n++) {
      for (const [id, t] of [...timers.entries()]) {
        if (RECHECK_MS.includes(t.ms)) continue;
        timers.delete(id);
        await t.fn();
      }
    }
  });
  assert.equal([...timers.values()].filter((t) => !RECHECK_MS.includes(t.ms)).length, 1, "only bulb_b still flickers");

  client.callService = ok;
  await quietly(() => runRechecks(timers));
  assert.equal([...timers.values()].filter((t) => !RECHECK_MS.includes(t.ms)).length, 2, "bulb_a is back in");
  await lightHandlers.stopRoomMine(client, room);
});

test("Stop all, Cleaning again or a bulb switched by hand are not undone by the looks", async () => {
  // Stop all: nothing joins afterwards.
  {
    const { room, client, timers, options } = setup();
    await lightHandlers.startRoomCleaning(client, room);
    await lightHandlers.stopRoomCleaning(client, room, options);
    await lightHandlers.stopRoomMine(client, room);
    assert.equal(timers.size, 0, "the looks were cancelled with the flicker");
    assert.equal((await lightHandlers.getRoomLights(client, room)).mine, false);
  }
  // Cleaning on again: the looks are cancelled.
  {
    const { room, client, timers, options } = setup();
    await lightHandlers.startRoomCleaning(client, room);
    await lightHandlers.stopRoomCleaning(client, room, options);
    await lightHandlers.startRoomCleaning(client, room);
    assert.equal(timers.size, 0);
    await lightHandlers.stopRoomCleaning(client, room, options);
    await lightHandlers.stopRoomMine(client, room);
  }
  // A bulb set by hand stays as the GM left it.
  {
    const { room, client, timers, options } = setup();
    await lightHandlers.startRoomCleaning(client, room);
    await lightHandlers.stopRoomCleaning(client, room, options);
    await lightHandlers.setRoomLight(client, room, "light.bulb_a", { state: "on", brightnessPct: 40 });
    await quietly(() => runRechecks(timers));
    const loops = [...timers.values()].filter((t) => !RECHECK_MS.includes(t.ms));
    assert.equal(loops.length, 1, "only bulb_b flickers; bulb_a keeps the GM's 40%");
    await lightHandlers.stopRoomMine(client, room);
  }
});

test("switching a bulb by hand takes it out of the flicker; the rest carry on", async () => {
  const { room, client, calls, options, tick } = setup();
  await lightHandlers.startRoomMine(client, room, options);
  await lightHandlers.setRoomLight(client, room, "light.bulb_a", { state: "on", brightnessPct: 50 });

  calls.length = 0;
  await tick();
  assert.deepEqual(calls.map((c) => c.entity_id), ["light.bulb_b"]);

  calls.length = 0;
  await lightHandlers.stopRoomMine(client, room);
  assert.deepEqual(calls.map((c) => c.entity_id), ["light.bulb_b"], "the GM's own setting on bulb_a is kept");
});

test("a white-only bulb gets its warmest white instead", async () => {
  const white = (id) => ({
    entity_id: id,
    state: "on",
    attributes: { brightness: 200, color_mode: "color_temp", color_temp_kelvin: 4000, supported_color_modes: ["color_temp"], min_color_temp_kelvin: 2500, max_color_temp_kelvin: 6500 },
  });
  const { room, client, calls, options } = setup({
    lights: [{ entityId: "light.white", label: "" }],
    states: [white("light.white")],
  });
  await lightHandlers.startRoomMine(client, room, options);
  assert.equal(calls[0].color_temp_kelvin, 2500, "2200 K clamped to the bulb's own limit");
  assert.equal(calls[0].hs_color, undefined);
  await lightHandlers.stopRoomMine(client, room);
});

test("a room with no plain bulbs, or no Home Assistant, says so", async () => {
  const onlyStrip = setup({
    lights: [{ entityId: "light.strip", label: "", effect: { kind: "thunder" } }],
  });
  await assert.rejects(lightHandlers.startRoomMine(onlyStrip.client, onlyStrip.room, onlyStrip.options), /no lights for Mine lights/);

  const noneTicked = setup({ lights: [{ entityId: "light.bulb_a", label: "", flicker: false }] });
  await assert.rejects(
    lightHandlers.startRoomMine(noneTicked.client, noneTicked.room, noneTicked.options),
    /Flicker unticked/
  );

  const { room, options } = setup();
  await assert.rejects(
    lightHandlers.startRoomMine({ isAuthenticated: false }, room, options),
    /Home Assistant is not connected/
  );
});

test("a bulb that keeps failing is dropped; the others keep flickering", async () => {
  const { room, client, calls, options, tick } = setup({ failing: new Set() });
  await lightHandlers.startRoomMine(client, room, options);
  client.callService = async (domain, service, data) => {
    calls.push({ service, ...data });
    if (data.entity_id === "light.bulb_a") throw new Error("bulb offline");
  };
  const errors = console.error;
  console.error = () => {};
  try {
    for (let n = 0; n < 6; n++) await tick();
  } finally {
    console.error = errors;
  }
  calls.length = 0;
  await tick();
  assert.deepEqual(calls.map((c) => c.entity_id), ["light.bulb_b"]);
  await lightHandlers.stopRoomMine(client, room);
});

test("the channel is pinned to the console's own room", () => {
  const { ROOM_LOCKED_CHANNELS, ADMIN_ONLY_CHANNELS } = require("../server/localServer.js");
  assert.equal(ROOM_LOCKED_CHANNELS.has("light-mine"), true);
  assert.equal(ADMIN_ONLY_CHANNELS.has("light-mine"), false);
});

// --- started by the bulbs being switched on ----------------------------------

// Mine lights on switch-on comes with the room's Special effects switch.
function autoSetup(auto = true) {
  const env = setup();
  env.room.loadConfig = () => ({ special_effects: auto });
  const change = (id, from, to) => ({
    entity_id: id,
    old_state: from ? { entity_id: id, state: from, attributes: {} } : null,
    new_state: { ...BULB(id, 255), state: to },
  });
  return { ...env, change };
}

test("switching a bulb on starts its flicker; the others stay as they are", async () => {
  const { room, client, calls, timers, options, tick, change } = autoSetup();
  assert.equal(lightHandlers.handleMineStateChanged(client, room, change("light.bulb_a", "off", "on"), options), "joined");
  assert.equal((await lightHandlers.getRoomLights(client, room)).mine, true);

  await tick();
  assert.deepEqual(calls.map((c) => c.entity_id), ["light.bulb_a"]);
  assert.equal(calls[0].hs_color[0], 30, "lamp amber");
  assert.equal(timers.size, 1);

  // Power back at the wall comes through as unavailable -> on.
  assert.equal(lightHandlers.handleMineStateChanged(client, room, change("light.bulb_b", "unavailable", "on"), options), "joined");
  calls.length = 0;
  await tick();
  assert.deepEqual(calls.map((c) => c.entity_id).sort(), ["light.bulb_a", "light.bulb_b"]);
  await lightHandlers.stopRoomMine(client, room);
});

test("switching a bulb off takes it out and leaves it off; the last one off ends the effect", async () => {
  const { room, client, calls, timers, options, tick, change } = autoSetup();
  lightHandlers.handleMineStateChanged(client, room, change("light.bulb_a", "off", "on"), options);
  lightHandlers.handleMineStateChanged(client, room, change("light.bulb_b", "off", "on"), options);

  assert.equal(lightHandlers.handleMineStateChanged(client, room, change("light.bulb_a", "on", "off"), options), "left");
  calls.length = 0;
  await tick();
  assert.deepEqual(calls.map((c) => c.entity_id), ["light.bulb_b"], "nothing switches bulb_a back on");

  lightHandlers.handleMineStateChanged(client, room, change("light.bulb_b", "on", "off"), options);
  assert.equal(timers.size, 0);
  assert.equal((await lightHandlers.getRoomLights(client, room)).mine, false);
});

test("a bulb switched off and on again runs one loop, not two", async () => {
  const { room, client, calls, options, tick, change } = autoSetup();
  lightHandlers.handleMineStateChanged(client, room, change("light.bulb_a", "off", "on"), options);
  lightHandlers.handleMineStateChanged(client, room, change("light.bulb_b", "off", "on"), options);
  // A step of bulb_a's loop is waiting on HA when it is switched off and on.
  let release;
  const slow = new Promise((resolve) => (release = resolve));
  const original = client.callService;
  client.callService = async (domain, service, data) => {
    calls.push({ service, ...data });
    if (data.entity_id === "light.bulb_a") await slow;
  };
  const pending = tick();
  lightHandlers.handleMineStateChanged(client, room, change("light.bulb_a", "on", "off"), options);
  lightHandlers.handleMineStateChanged(client, room, change("light.bulb_a", "off", "on"), options);
  release();
  await pending;
  client.callService = original;

  calls.length = 0;
  await tick();
  assert.equal(calls.filter((c) => c.entity_id === "light.bulb_a").length, 1);
  await lightHandlers.stopRoomMine(client, room);
});

test("the flicker's own changes, brightness changes and the Thunder strip are ignored", async () => {
  const { room, client, timers, options, change } = autoSetup();
  // Already flickering (the button switched it on): no second loop.
  await lightHandlers.startRoomMine(client, room, options);
  const before = timers.size;
  assert.equal(lightHandlers.handleMineStateChanged(client, room, change("light.bulb_a", "off", "on"), options), "flickering");
  assert.equal(timers.size, before);
  // on -> on is a flicker step or a GM's dimmer, not a switch-on.
  assert.equal(lightHandlers.handleMineStateChanged(client, room, change("light.bulb_a", "on", "on"), options), null);
  assert.equal(lightHandlers.handleMineStateChanged(client, room, change("light.strip", "off", "on"), options), null);
  assert.equal(lightHandlers.handleMineStateChanged(client, room, change("light.not_in_room", "off", "on"), options), null);
  await lightHandlers.stopRoomMine(client, room);
});

test("nothing happens unless the room has it switched on, or while Cleaning is on", async () => {
  const off = autoSetup(false);
  assert.equal(lightHandlers.handleMineStateChanged(off.client, off.room, off.change("light.bulb_a", "off", "on"), off.options), null);
  assert.equal(off.timers.size, 0);

  const { room, client, options, change } = autoSetup();
  await lightHandlers.startRoomCleaning(client, room);
  assert.equal(lightHandlers.handleMineStateChanged(client, room, change("light.bulb_a", "off", "on"), options), null);
  await lightHandlers.stopRoomCleaning(client, room, options);
  await lightHandlers.stopRoomMine(client, room);
});

test("the button's stop puts switched-on bulbs back on, steady", async () => {
  const { room, client, calls, options, change } = autoSetup();
  lightHandlers.handleMineStateChanged(client, room, change("light.bulb_a", "off", "on"), options);
  calls.length = 0;
  await lightHandlers.stopRoomMine(client, room);
  assert.deepEqual(calls.map((c) => [c.entity_id, c.service, c.brightness]), [["light.bulb_a", "turn_on", 255]]);
});

// --- bulbs that are off at the wall are left alone -----------------------------

test("the button only starts bulbs HA can reach", async () => {
  const { room, client, calls, timers, options, tick } = setup({
    states: [BULB("light.strip"), BULB("light.bulb_a"), { entity_id: "light.bulb_b", state: "unavailable", attributes: {} }],
  });
  await lightHandlers.startRoomMine(client, room, options);
  assert.deepEqual([...new Set(calls.map((c) => c.entity_id))], ["light.bulb_a"]);
  assert.equal(timers.size, 1);
  calls.length = 0;
  for (let n = 0; n < 5; n++) await tick();
  assert.ok(calls.every((c) => c.entity_id === "light.bulb_a"), "nothing is ever sent to the unavailable bulb");
  await lightHandlers.stopRoomMine(client, room);
});

test("the button says so when every bulb is off at the wall, and sends nothing", async () => {
  const gone = (id) => ({ entity_id: id, state: "unavailable", attributes: {} });
  const { room, client, calls, timers, options } = setup({
    states: [BULB("light.strip"), gone("light.bulb_a"), gone("light.bulb_b")],
  });
  await assert.rejects(lightHandlers.startRoomMine(client, room, options), /switched on at the wall/);
  assert.deepEqual(calls, []);
  assert.equal(timers.size, 0);
  assert.equal((await lightHandlers.getRoomLights(client, room)).mine, false);
});

test("a bulb going unavailable mid-flicker leaves it, even without the room's auto setting", async () => {
  const { room, client, calls, timers, options, tick } = setup();
  await lightHandlers.startRoomMine(client, room, options);
  const unplug = (id) => ({
    entity_id: id,
    old_state: { entity_id: id, state: "on", attributes: {} },
    new_state: { entity_id: id, state: "unavailable", attributes: {} },
  });
  assert.equal(lightHandlers.handleMineStateChanged(client, room, unplug("light.bulb_a"), options), "left");
  calls.length = 0;
  for (let n = 0; n < 5; n++) await tick();
  assert.ok(calls.length > 0 && calls.every((c) => c.entity_id === "light.bulb_b"));

  assert.equal(lightHandlers.handleMineStateChanged(client, room, unplug("light.bulb_b"), options), "left");
  assert.equal(timers.size, 0, "no timers left running for bulbs that are off");
  assert.equal((await lightHandlers.getRoomLights(client, room)).mine, false);
});

test("Mine lights start by themselves only on the packaged server PC", () => {
  // A dev copy shares the venue's Home Assistant but not its rooms' settings.
  const allowed = lightHandlers.mineAutoStartAllowed;
  assert.equal(allowed({ packaged: true, env: {} }), true);
  assert.equal(allowed({ packaged: false, env: {} }), false);
  assert.equal(allowed({ packaged: false, env: { AUTO_MINE_LIGHTS: "true" } }), true);
  assert.equal(allowed({ packaged: true, env: { AUTO_MINE_LIGHTS: "false" } }), false);
  assert.equal(allowed({ packaged: false, env: { AUTO_MINE_LIGHTS: "yes" } }), false, "only the word true");
  assert.equal(allowed(), false);
});

// ---- Flicker per light, and brightness limits (Configure, 2026-10-21) ---------

test("a bulb with Flicker unticked never joins, by the button or by being switched on", async () => {
  const lights = [
    { entityId: "light.bulb_a", label: "" },
    { entityId: "light.bulb_b", label: "", flicker: false },
  ];
  const { room, client, calls, options } = setup({ lights });
  await lightHandlers.startRoomMine(client, room, options);
  assert.deepEqual([...new Set(calls.map((c) => c.entity_id))], ["light.bulb_a"]);
  await lightHandlers.stopRoomMine(client, room);

  const switchedOn = {
    entity_id: "light.bulb_b",
    old_state: { state: "off" },
    new_state: BULB("light.bulb_b"),
  };
  assert.equal(lightHandlers.handleMineStateChanged(client, room, switchedOn, options), null);
});

test("unticking Flicker in Configure stops that bulb now and puts it back; the rest carry on", async () => {
  const lights = [
    { entityId: "light.bulb_a", label: "" },
    { entityId: "light.bulb_b", label: "" },
  ];
  const { room, client, calls, timers, options, tick } = setup({ lights });
  await lightHandlers.startRoomMine(client, room, options);
  await tick();
  calls.length = 0;

  lights[1].flicker = false;
  assert.deepEqual(await lightHandlers.applyLightSettings(client, room), ["light.bulb_b"]);
  // Back as it was before the flicker: brightness 90, 4000 K.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].entity_id, "light.bulb_b");
  assert.equal(calls[0].brightness, 90);
  assert.equal(calls[0].color_temp_kelvin, 4000);

  calls.length = 0;
  await tick();
  assert.deepEqual([...new Set(calls.map((c) => c.entity_id))], ["light.bulb_a"]);
  assert.equal(timers.size, 1);
  assert.equal((await lightHandlers.getRoomLights(client, room)).lights[1].flicker, false);
  await lightHandlers.stopRoomMine(client, room);
});

test("the flicker stays between a bulb's min and max brightness", async () => {
  const lights = [{ entityId: "light.bulb_a", label: "", minBrightnessPct: 20, maxBrightnessPct: 60 }];
  const { room, client, calls, options, tick } = setup({ lights });
  // Every kind of step: blackout, dip, lit, and the snap back after a blackout.
  const rolls = [0.05, 0.5, 0.2, 0.5, 0.9, 0.0, 1.0];
  let i = 0;
  options.random = () => rolls[i++ % rolls.length];
  await lightHandlers.startRoomMine(client, room, options);
  for (let n = 0; n < 12; n++) await tick();
  const levels = calls.map((c) => c.brightness);
  assert.ok(levels.length > 10);
  // 20% and 60% of 255.
  assert.ok(levels.every((b) => b >= 51 && b <= 153), levels.join(","));
  assert.ok(levels.includes(51), "the blackout lands on the min");

  // Changed in Configure while running: the next step follows it.
  lights[0].maxBrightnessPct = 30;
  await lightHandlers.applyLightSettings(client, room);
  calls.length = 0;
  for (let n = 0; n < 6; n++) await tick();
  assert.ok(calls.every((c) => c.brightness >= 51 && c.brightness <= 77), calls.map((c) => c.brightness).join(","));
  await lightHandlers.stopRoomMine(client, room);
});

test("without limits the flicker is exactly as before", async () => {
  const { room, client, calls, options, tick } = setup({ lights: [{ entityId: "light.bulb_a", label: "" }] });
  options.random = () => 0.05; // a blackout every other step
  await lightHandlers.startRoomMine(client, room, options);
  await tick();
  assert.equal(calls[0].brightness, 200);
  assert.equal(calls[1].brightness, 3);
  await lightHandlers.stopRoomMine(client, room);
});
