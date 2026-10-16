// The per-room "Special effects" switch (Rooms page > Room setup,
// config.special_effects). Off unless it is exactly true. While off the server
// refuses every sound or light effect START; turning it off ends a running
// Mine flicker. All lights here are fakes - nothing touches a real bulb.

const test = require("node:test");
const assert = require("node:assert/strict");

const lightHandlers = require("../ipc/lightHandlers.js");
const { sfxToggle, afterClueFileSettings, ADMIN_ONLY_CHANNELS, ROOM_LOCKED_CHANNELS } = require("../server/localServer.js");
const displayHub = require("../server/displayHub.js");

const OFF = /Special effects are turned off for this room in Room setup\./;
let n = 0;

function fakeRoom(config) {
  const saved = { ...config };
  return {
    id: `fx-${++n}`,
    displayClients: new Set([{ send() {}, readyState: 1 }]),
    previewClients: new Set(),
    loadConfig: () => ({ ...saved }),
    updateConfig: (key, value) => {
      saved[key] = value;
    },
    loadLights: () => [
      { entityId: "light.strip", label: "", effect: { kind: "thunder", name: "Thunder", sound: "T.mp3", leadMs: 400 } },
      { entityId: "light.bulb", label: "" },
    ],
  };
}

function fakeClient(states = []) {
  const calls = [];
  return {
    calls,
    isAuthenticated: true,
    getStates: async () => {
      calls.push("getStates");
      return states;
    },
    callService: async (...args) => {
      calls.push(args);
    },
  };
}

test("it is off for a room with no saved value, or a non-true value", () => {
  assert.equal(lightHandlers.specialEffectsEnabled(fakeRoom({})), false);
  assert.equal(lightHandlers.specialEffectsEnabled(fakeRoom({ special_effects: "yes" })), false);
  assert.equal(lightHandlers.specialEffectsEnabled(fakeRoom({ special_effects: false })), false);
  assert.equal(lightHandlers.specialEffectsEnabled({ loadConfig: () => { throw new Error("x"); } }), false);
  assert.equal(lightHandlers.specialEffectsEnabled(fakeRoom({ special_effects: true })), true);
});

test("saving the switch is an admin channel and sticks in the room's config", () => {
  assert.ok(ADMIN_ONLY_CHANNELS.has("set-room-special-effects"));
  assert.ok(ROOM_LOCKED_CHANNELS.has("sfx-enabled"));
  const room = fakeRoom({});
  room.updateConfig("special_effects", true);
  assert.equal(lightHandlers.specialEffectsEnabled(room), true);
  room.updateConfig("special_effects", false);
  assert.equal(lightHandlers.specialEffectsEnabled(room), false);
});

test("while off, no light effect, Cleaning or Mine start reaches Home Assistant", async () => {
  const room = fakeRoom({});
  const client = fakeClient();
  await assert.rejects(() => lightHandlers.startRoomLightEffect(client, room, "light.strip"), OFF);
  await assert.rejects(() => lightHandlers.startRoomCleaning(client, room), OFF);
  await assert.rejects(() => lightHandlers.startRoomMine(client, room), OFF);
  assert.deepEqual(client.calls, []);
});

test("while off, Mine lights does not start by itself when a bulb is switched on", () => {
  const room = fakeRoom({});
  const client = fakeClient();
  const data = {
    entity_id: "light.bulb",
    old_state: { entity_id: "light.bulb", state: "off", attributes: {} },
    new_state: { entity_id: "light.bulb", state: "on", attributes: { brightness: 200 } },
  };
  assert.equal(lightHandlers.handleMineStateChanged(client, room, data), null);
  assert.deepEqual(client.calls, []);
});

test("while off, a sound effect will not start, but one can still be stopped", () => {
  const room = fakeRoom({});
  const sent = [];
  const original = displayHub.toDisplay;
  displayHub.toDisplay = (channel, data) => sent.push([channel, data]);
  try {
    assert.throws(() => sfxToggle(room, "knocking", "play"), OFF);
    assert.deepEqual(sent, []);
    assert.deepEqual(sfxToggle(room, "knocking", "stop").playing, []);
  } finally {
    displayHub.toDisplay = original;
  }
});

test("when on, starts get past the switch (and fail only for their own reasons)", async () => {
  const room = fakeRoom({ special_effects: true });
  const original = displayHub.toDisplay;
  displayHub.toDisplay = () => {};
  try {
    assert.deepEqual(sfxToggle(room, "knocking", "play").playing, ["knocking"]);
    sfxToggle(room, "knocking", "stop");
  } finally {
    displayHub.toDisplay = original;
  }
  const client = { isAuthenticated: false };
  await assert.rejects(() => lightHandlers.startRoomCleaning(client, room), /Home Assistant is not connected/);
  await assert.rejects(() => lightHandlers.startRoomMine(client, room), /Home Assistant is not connected/);
});

test("turning the switch off leaves lights that are off alone", async () => {
  const room = fakeRoom({ special_effects: true });
  const client = fakeClient([
    { entity_id: "light.bulb", state: "off", attributes: {} },
    { entity_id: "light.strip", state: "unavailable", attributes: {} },
  ]);
  room.updateConfig("special_effects", false);
  afterClueFileSettings(room, { changed: { special_effects: false } }, client);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(client.calls, ["getStates"]);
});

test("a clue file that turns the switch off ends Mine lights and sets the lights to normal at 100%", async () => {
  // The Halloween file left the bulbs flickering; a plain Jackpot file must
  // leave the room plainly lit - not back to a snapshot caught mid-flicker.
  const room = fakeRoom({ special_effects: true });
  const orange = {
    entity_id: "light.bulb",
    state: "on",
    attributes: {
      brightness: 196,
      color_mode: "hs",
      hs_color: [30, 85],
      supported_color_modes: ["color_temp", "hs"],
      min_color_temp_kelvin: 2500,
      max_color_temp_kelvin: 6500,
    },
  };
  const strip = { entity_id: "light.strip", state: "on", attributes: { supported_color_modes: ["hs"], effect: "Rainbow" } };
  const client = fakeClient([orange, strip]);
  const timers = [];
  const options = { setTimer: (fn) => (timers.push(fn), timers.length), clearTimer: () => {}, random: () => 0.5 };
  const data = {
    entity_id: "light.bulb",
    old_state: { entity_id: "light.bulb", state: "off", attributes: {} },
    new_state: orange,
  };
  assert.equal(lightHandlers.handleMineStateChanged(client, room, data, options), "joined");

  room.updateConfig("special_effects", false);
  const original = displayHub.toDisplay;
  displayHub.toDisplay = () => {};
  try {
    afterClueFileSettings(room, { changed: { special_effects: false } }, client);
  } finally {
    displayHub.toDisplay = original;
  }
  await new Promise((resolve) => setImmediate(resolve));

  const commands = client.calls.filter((call) => call !== "getStates");
  assert.deepEqual(commands, [
    ["light", "turn_on", { entity_id: "light.strip", brightness_pct: 100, hs_color: [0, 0], effect: "Off" }],
    ["light", "turn_on", { entity_id: "light.bulb", brightness_pct: 100, color_temp_kelvin: 2700 }],
  ]);

  // The flicker is gone: a pending step does nothing, and the same bulb
  // switched on again is not taken back in.
  for (const step of timers) await step();
  assert.equal(client.calls.filter((call) => call !== "getStates").length, 2);
  assert.equal(lightHandlers.handleMineStateChanged(client, room, data, options), null);
});

test("Room setup's Reset lights stops Thunder and its sound but leaves Special effects on", async () => {
  // reset-room-lights runs normaliseRoomLights directly, not the switch.
  assert.ok(ADMIN_ONLY_CHANNELS.has("reset-room-lights"));
  const room = fakeRoom({ special_effects: true });
  const client = fakeClient([
    { entity_id: "light.strip", state: "on", attributes: { brightness: 100, color_mode: "hs", hs_color: [217, 54], supported_color_modes: ["hs"] } },
    { entity_id: "light.bulb", state: "off", attributes: {} },
  ]);
  let stopped = 0;
  await lightHandlers.startRoomLightEffect(client, room, "light.strip", {
    sound: { play() {}, stop: () => stopped++ },
  });
  const result = await lightHandlers.normaliseRoomLights(client, room, { thunderOff: true });
  assert.equal(stopped, 1);
  // The Thunder strip goes off, as Thunder's own Stop leaves it - not white.
  assert.deepEqual(result.lights, []);
  assert.deepEqual(result.off, ["light.strip"]);
  assert.deepEqual(client.calls.at(-1), ["light", "turn_off", { entity_id: "light.strip" }]);
  const status = await lightHandlers.getRoomLights(client, room);
  assert.equal(status.lights.find((l) => l.entityId === "light.strip").effectPlaying, false);
  assert.equal(lightHandlers.specialEffectsEnabled(room), true);
});
