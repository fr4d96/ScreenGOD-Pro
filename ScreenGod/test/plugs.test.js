// The room's smart plugs (ipc/plugHandlers.js): the Special Effects page's
// on/off buttons. Every Home Assistant client here is a fake - nothing
// switches a real plug.

const test = require("node:test");
const assert = require("node:assert/strict");

const plugHandlers = require("../ipc/plugHandlers.js");
const { ADMIN_ONLY_CHANNELS, ROOM_LOCKED_CHANNELS } = require("../server/localServer.js");

function fakeRoom(plugs = []) {
  let saved = plugs;
  return {
    id: "plug-room",
    loadPlugs: () => saved,
    savePlugs: (list) => {
      saved = list;
    },
    // A plug must never be read as one of the room's lights.
    loadLights: () => [],
  };
}

function fakeClient(states = [], registry = []) {
  const calls = [];
  return {
    calls,
    isAuthenticated: true,
    getStates: async () => states,
    getEntityRegistry: async () => registry,
    callService: async (...args) => {
      calls.push(args);
    },
  };
}

const PLUG = { entity_id: "switch.dropping_smart_plug", state: "on", attributes: { friendly_name: "JP dropping smart plug" } };

test("saving keeps only switch entities, once each, with a trimmed label", () => {
  const room = fakeRoom();
  const saved = plugHandlers.saveRoomPlugs(room, [
    { entityId: "switch.dropping_smart_plug", label: "  Drop ", extra: "x" },
    { entityId: "switch.dropping_smart_plug", label: "dupe" },
  ]);
  assert.deepEqual(saved, [{ entityId: "switch.dropping_smart_plug", label: "Drop" }]);
  assert.deepEqual(room.loadPlugs(), saved);
  assert.throws(() => plugHandlers.saveRoomPlugs(room, [{ entityId: "light.bulb" }]), /Invalid plug/);
  assert.throws(() => plugHandlers.saveRoomPlugs(room, "nope"), /must be an array/);
});

test("status reports each saved plug's HA state, and HA's name for a blank label", async () => {
  const room = fakeRoom([{ entityId: "switch.dropping_smart_plug", label: "" }]);
  const status = await plugHandlers.getRoomPlugs(fakeClient([PLUG]), room);
  assert.equal(status.connected, true);
  assert.deepEqual(status.plugs, [
    {
      entityId: "switch.dropping_smart_plug",
      label: "JP dropping smart plug",
      name: "JP dropping smart plug",
      state: "on",
    },
  ]);
  const offline = await plugHandlers.getRoomPlugs({ isAuthenticated: false }, room);
  assert.equal(offline.connected, false);
  assert.equal(offline.plugs[0].state, "unknown");
});

test("on and off switch only a plug the room names", async () => {
  const room = fakeRoom([{ entityId: "switch.dropping_smart_plug", label: "" }]);
  const ha = fakeClient();
  await plugHandlers.setRoomPlug(ha, room, "switch.dropping_smart_plug", "off");
  await plugHandlers.setRoomPlug(ha, room, "switch.dropping_smart_plug", "on");
  assert.deepEqual(ha.calls, [
    ["switch", "turn_off", { entity_id: "switch.dropping_smart_plug" }],
    ["switch", "turn_on", { entity_id: "switch.dropping_smart_plug" }],
  ]);
  await assert.rejects(plugHandlers.setRoomPlug(ha, room, "switch.tailscale", "off"), /not configured/);
  await assert.rejects(plugHandlers.setRoomPlug(ha, room, "switch.dropping_smart_plug", "toggle"), /on or off/);
  await assert.rejects(
    plugHandlers.setRoomPlug({ isAuthenticated: false }, room, "switch.dropping_smart_plug", "on"),
    /not connected/
  );
  assert.equal(ha.calls.length, 2);
});

test("the admin's choice lists plugs, not camera settings or HA add-ons", async () => {
  const states = [
    PLUG,
    { entity_id: "switch.jackpot_jp_2_flip", state: "on", attributes: { friendly_name: "JP 2 Flip" } },
    { entity_id: "switch.jp1_indicator_led", state: "on", attributes: { friendly_name: "JP1 Indicator LED" } },
    { entity_id: "switch.tailscale", state: "on", attributes: { friendly_name: "Tailscale" } },
    { entity_id: "light.bulb", state: "on", attributes: {} },
  ];
  const registry = [
    { entity_id: "switch.dropping_smart_plug", platform: "tplink", entity_category: null },
    { entity_id: "switch.jackpot_jp_2_flip", platform: "foscam", entity_category: null },
    { entity_id: "switch.jp1_indicator_led", platform: "tapo_control", entity_category: "config" },
    { entity_id: "switch.tailscale", platform: "hassio", entity_category: null },
  ];
  const list = await plugHandlers.getAvailablePlugs(fakeClient(states, registry));
  assert.deepEqual(list.map((p) => p.entityId), ["switch.dropping_smart_plug"]);
});

test("saving plugs is admin-only; switching one is pinned to the room", () => {
  assert.ok(ADMIN_ONLY_CHANNELS.has("save-room-plugs"));
  assert.ok(ROOM_LOCKED_CHANNELS.has("plug-set"));
  assert.equal(ADMIN_ONLY_CHANNELS.has("plug-set"), false);
});
