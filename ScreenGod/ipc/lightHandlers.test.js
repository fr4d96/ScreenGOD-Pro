const test = require("node:test");
const assert = require("node:assert/strict");

const lightHandlers = require("./lightHandlers.js");

function fakeRoom(lights = []) {
  let saved = null;
  return {
    id: "test",
    loadLights: () => lights,
    saveLights: (l) => {
      saved = l;
    },
    get saved() {
      return saved;
    },
  };
}

function fakeClient({ states = [], authenticated = true } = {}) {
  const calls = [];
  return {
    isAuthenticated: authenticated,
    getStates: async () => states,
    callService: async (...args) => {
      calls.push(args);
    },
    calls,
  };
}

test("setRoomLight", async (t) => {
  await t.test("rejects an entity not on the room's allow-list, never calling HA", async () => {
    const room = fakeRoom([{ entityId: "light.hallway", label: "Hallway" }]);
    const client = fakeClient();
    await assert.rejects(
      () => lightHandlers.setRoomLight(client, room, "light.kitchen", { state: "on" }),
      /not configured for this room/
    );
    assert.equal(client.calls.length, 0);
  });

  await t.test("rejects an id that isn't in the light domain", async () => {
    const room = fakeRoom([{ entityId: "light.hallway", label: "" }]);
    const client = fakeClient();
    await assert.rejects(
      () => lightHandlers.setRoomLight(client, room, "switch.hallway", { state: "on" }),
      /not configured for this room/
    );
    assert.equal(client.calls.length, 0);
  });

  await t.test("off calls turn_off with just the entity id", async () => {
    const room = fakeRoom([{ entityId: "light.hallway", label: "" }]);
    const client = fakeClient();
    const result = await lightHandlers.setRoomLight(client, room, "light.hallway", { state: "off" });
    assert.deepEqual(result, { success: true });
    assert.deepEqual(client.calls, [["light", "turn_off", { entity_id: "light.hallway" }]]);
  });

  await t.test("on with brightnessPct 40 calls turn_on with brightness_pct 40", async () => {
    const room = fakeRoom([{ entityId: "light.hallway", label: "" }]);
    const client = fakeClient();
    await lightHandlers.setRoomLight(client, room, "light.hallway", { state: "on", brightnessPct: 40 });
    assert.deepEqual(client.calls, [
      ["light", "turn_on", { entity_id: "light.hallway", brightness_pct: 40 }],
    ]);
  });

  await t.test("on without brightness has no brightness_pct key", async () => {
    const room = fakeRoom([{ entityId: "light.hallway", label: "" }]);
    const client = fakeClient();
    await lightHandlers.setRoomLight(client, room, "light.hallway", { state: "on" });
    assert.deepEqual(client.calls, [["light", "turn_on", { entity_id: "light.hallway" }]]);
  });

  await t.test("brightnessPct 0 with state on clamps to 1", async () => {
    const room = fakeRoom([{ entityId: "light.hallway", label: "" }]);
    const client = fakeClient();
    await lightHandlers.setRoomLight(client, room, "light.hallway", { state: "on", brightnessPct: 0 });
    assert.deepEqual(client.calls, [
      ["light", "turn_on", { entity_id: "light.hallway", brightness_pct: 1 }],
    ]);
  });

  await t.test("not connected throws and never calls HA", async () => {
    const room = fakeRoom([{ entityId: "light.hallway", label: "" }]);
    const client = fakeClient({ authenticated: false });
    await assert.rejects(
      () => lightHandlers.setRoomLight(client, room, "light.hallway", { state: "on" }),
      /Home Assistant is not connected/
    );
    assert.equal(client.calls.length, 0);
  });
});

test("getRoomLights", async (t) => {
  await t.test("not connected gives connected:false and every light state unknown", async () => {
    const room = fakeRoom([{ entityId: "light.hallway", label: "Hallway" }]);
    const client = fakeClient({ authenticated: false });
    const result = await lightHandlers.getRoomLights(client, room);
    assert.equal(result.connected, false);
    assert.equal(result.lights.length, 1);
    assert.equal(result.lights[0].state, "unknown");
  });

  await t.test("brightness attribute 128 becomes 50 percent", async () => {
    const room = fakeRoom([{ entityId: "light.hallway", label: "" }]);
    const client = fakeClient({
      states: [
        {
          entity_id: "light.hallway",
          state: "on",
          attributes: { friendly_name: "Hallway", brightness: 128, supported_color_modes: ["brightness"] },
        },
      ],
    });
    const result = await lightHandlers.getRoomLights(client, room);
    assert.equal(result.connected, true);
    assert.equal(result.lights[0].brightnessPct, 50);
    assert.equal(result.lights[0].supportsBrightness, true);
  });

  await t.test('supported_color_modes ["onoff"] gives supportsBrightness false', async () => {
    const room = fakeRoom([{ entityId: "light.hallway", label: "" }]);
    const client = fakeClient({
      states: [
        {
          entity_id: "light.hallway",
          state: "off",
          attributes: { friendly_name: "Hallway", supported_color_modes: ["onoff"] },
        },
      ],
    });
    const result = await lightHandlers.getRoomLights(client, room);
    assert.equal(result.lights[0].supportsBrightness, false);
    assert.equal(result.lights[0].brightnessPct, null);
  });
});

test("saveRoomLights", async (t) => {
  await t.test("dedupes by entityId, keeping the first", () => {
    const room = fakeRoom();
    const result = lightHandlers.saveRoomLights(room, [
      { entityId: "light.hallway", label: "First" },
      { entityId: "light.hallway", label: "Second" },
    ]);
    assert.deepEqual(result, [{ entityId: "light.hallway", label: "First" }]);
    assert.deepEqual(room.saved, [{ entityId: "light.hallway", label: "First" }]);
  });

  await t.test('rejects a non-"light." id', () => {
    const room = fakeRoom();
    assert.throws(() => lightHandlers.saveRoomLights(room, [{ entityId: "switch.hallway", label: "" }]));
  });

  await t.test("strips unknown keys", () => {
    const room = fakeRoom();
    const result = lightHandlers.saveRoomLights(room, [
      { entityId: "light.hallway", label: "Hallway", extra: "nope" },
    ]);
    assert.deepEqual(result, [{ entityId: "light.hallway", label: "Hallway" }]);
  });
});

test("getAvailableLights", async (t) => {
  await t.test("filters to the light domain and sorts by name", async () => {
    const client = fakeClient({
      states: [
        { entity_id: "switch.fan", state: "on", attributes: { friendly_name: "Fan" } },
        { entity_id: "light.zzz", state: "off", attributes: { friendly_name: "Zzz Lamp" } },
        { entity_id: "light.aaa", state: "on", attributes: { friendly_name: "Aaa Lamp" } },
      ],
    });
    const result = await lightHandlers.getAvailableLights(client);
    assert.deepEqual(result, [
      { entityId: "light.aaa", name: "Aaa Lamp", state: "on" },
      { entityId: "light.zzz", name: "Zzz Lamp", state: "off" },
    ]);
  });

  await t.test("not connected gives an empty array", async () => {
    const client = fakeClient({ authenticated: false });
    assert.deepEqual(await lightHandlers.getAvailableLights(client), []);
  });
});

test("setRoomLight refuses a command that is neither on nor off", async () => {
  const calls = [];
  const client = { isAuthenticated: true, getStates: async () => [], callService: async (...a) => { calls.push(a); } };
  const room = { id: "t", loadLights: () => [{ entityId: "light.a", label: "" }] };
  await assert.rejects(
    () => lightHandlers.setRoomLight(client, room, "light.a", { state: "dim" }),
    /on or off/
  );
  await assert.rejects(() => lightHandlers.setRoomLight(client, room, "light.a", undefined), /on or off/);
  assert.equal(calls.length, 0);
});
