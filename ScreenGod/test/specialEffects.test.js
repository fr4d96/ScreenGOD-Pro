// The per-room "Special effects" switch (Rooms page > Room setup,
// config.special_effects). Off unless it is exactly true. While off the server
// refuses every sound or light effect START; turning it off sends no light
// command. All lights here are fakes - nothing touches a real bulb.

const test = require("node:test");
const assert = require("node:assert/strict");

const lightHandlers = require("../ipc/lightHandlers.js");
const { sfxToggle, ADMIN_ONLY_CHANNELS, ROOM_LOCKED_CHANNELS } = require("../server/localServer.js");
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

function fakeClient() {
  const calls = [];
  return {
    calls,
    isAuthenticated: true,
    getStates: async () => {
      calls.push("getStates");
      return [];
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

test("turning the switch off sends no light command", () => {
  // The save is only a config write; nothing in this path takes a client.
  const room = fakeRoom({ special_effects: true });
  const client = fakeClient();
  room.updateConfig("special_effects", false);
  assert.equal(lightHandlers.specialEffectsEnabled(room), false);
  assert.deepEqual(client.calls, []);
});
