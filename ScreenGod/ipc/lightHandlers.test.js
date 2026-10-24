const test = require("node:test");
const assert = require("node:assert/strict");

const lightHandlers = require("./lightHandlers.js");

function fakeRoom(lights = []) {
  let saved = null;
  return {
    id: "test",
    loadLights: () => lights,
    loadConfig: () => ({ special_effects: true }),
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

  await t.test("keeps Flicker off and brightness limits, and only when set", () => {
    const room = fakeRoom();
    const result = lightHandlers.saveRoomLights(room, [
      { entityId: "light.a", label: "", flicker: false, minBrightnessPct: 10.4, maxBrightnessPct: "80" },
      { entityId: "light.b", label: "", flicker: true, minBrightnessPct: "", maxBrightnessPct: null },
      { entityId: "light.c", label: "", minBrightnessPct: 0, maxBrightnessPct: 250 },
    ]);
    assert.deepEqual(result, [
      { entityId: "light.a", label: "", flicker: false, minBrightnessPct: 10, maxBrightnessPct: 80 },
      { entityId: "light.b", label: "" },
      { entityId: "light.c", label: "", minBrightnessPct: 1, maxBrightnessPct: 100 },
    ]);
  });

  await t.test("refuses a min above the max, or a limit that is not a number", () => {
    const room = fakeRoom();
    assert.throws(
      () => lightHandlers.saveRoomLights(room, [{ entityId: "light.a", label: "", minBrightnessPct: 70, maxBrightnessPct: 40 }]),
      /min brightness/
    );
    assert.throws(() => lightHandlers.saveRoomLights(room, [{ entityId: "light.a", label: "", maxBrightnessPct: "lots" }]));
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
      { entityId: "light.aaa", name: "Aaa Lamp", state: "on", effects: [] },
      { entityId: "light.zzz", name: "Zzz Lamp", state: "off", effects: [] },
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
  const room = { id: "t", loadConfig: () => ({}), loadLights: () => [{ entityId: "light.a", label: "" }] };
  await assert.rejects(
    () => lightHandlers.setRoomLight(client, room, "light.a", { state: "dim" }),
    /on or off/
  );
  await assert.rejects(() => lightHandlers.setRoomLight(client, room, "light.a", undefined), /on or off/);
  assert.equal(calls.length, 0);
});

test("saveRoomLights keeps a sanitised effect", () => {
  const room = fakeRoom();
  const result = lightHandlers.saveRoomLights(room, [
    { entityId: "light.strip", label: "", effect: { name: " Lightning ", strikeSeconds: "500", pauseSeconds: -2 } },
    { entityId: "light.a", label: "", effect: { name: "Off" } },
    { entityId: "light.b", label: "", effect: { name: "Ocean" } },
  ]);
  assert.deepEqual(result, [
    { entityId: "light.strip", label: "", effect: { name: "Lightning", strikeSeconds: 60, pauseSeconds: 0 } },
    { entityId: "light.a", label: "" },
    { entityId: "light.b", label: "", effect: { name: "Ocean", strikeSeconds: 2, pauseSeconds: 4 } },
  ]);
});

test("getAvailableLights lists each light's effects without Off", async () => {
  const client = fakeClient({
    states: [
      { entity_id: "light.strip", state: "off", attributes: { effect_list: ["Off", "Lightning", "Ocean"] } },
    ],
  });
  const [strip] = await lightHandlers.getAvailableLights(client);
  assert.deepEqual(strip.effects, ["Lightning", "Ocean"]);
});

test("light effect loop", async (t) => {
  // A hand-cranked clock: each timer waits in `pending` until the test runs it.
  function clock() {
    const pending = [];
    return {
      setTimer: (fn, ms) => {
        const timer = { fn, ms, cleared: false };
        pending.push(timer);
        return timer;
      },
      clearTimer: (timer) => {
        if (timer) timer.cleared = true;
      },
      random: () => 0.5,
      pending,
      async tick() {
        const timer = pending.shift();
        if (!timer.cleared) await timer.fn();
        return timer;
      },
    };
  }
  const strip = (effect) => ({
    entityId: "light.strip",
    label: "",
    effect: { name: "Lightning", strikeSeconds: 2, pauseSeconds: 4, ...effect },
  });
  const offStates = () => [{ entity_id: "light.strip", state: "off", attributes: {} }];
  const strike = ["light", "turn_on", { entity_id: "light.strip", effect: "Lightning" }];
  const off = ["light", "turn_off", { entity_id: "light.strip" }];
  const clearEffect = ["light", "turn_on", { entity_id: "light.strip", effect: "Off" }];

  await t.test("refuses a light with no saved effect, never calling HA", async () => {
    const client = fakeClient();
    const room = fakeRoom([{ entityId: "light.strip", label: "" }]);
    await assert.rejects(() => lightHandlers.startRoomLightEffect(client, room, "light.strip"), /no effect/);
    assert.equal(client.calls.length, 0);
  });

  await t.test("refuses a light not on the allow-list", async () => {
    const client = fakeClient();
    await assert.rejects(
      () => lightHandlers.startRoomLightEffect(client, fakeRoom([strip()]), "light.other"),
      /not configured/
    );
    assert.equal(client.calls.length, 0);
  });

  await t.test("strikes, rests dark, strikes again, and restores on stop", async () => {
    const client = fakeClient({ states: offStates() });
    const room = fakeRoom([strip()]);
    const c = clock();
    await lightHandlers.startRoomLightEffect(client, room, "light.strip", c);
    assert.equal(c.pending[0].ms, 2000);
    await c.tick(); // strike over -> rest
    assert.equal(c.pending[0].ms, 4000); // 75%-125% jitter, random() = 0.5
    await c.tick(); // rest over -> strike
    assert.deepEqual(client.calls, [strike, off, strike]);

    const { lights } = await lightHandlers.getRoomLights(client, room);
    assert.equal(lights[0].effectPlaying, true);

    await lightHandlers.stopRoomLightEffect(client, room, "light.strip");
    assert.equal(c.pending[0].cleared, true);
    assert.deepEqual(client.calls.slice(3), [clearEffect, off]);
    const after = await lightHandlers.getRoomLights(client, room);
    assert.equal(after.lights[0].effectPlaying, false);
  });

  await t.test("a pause of 0 keeps the effect running with no timer", async () => {
    const client = fakeClient({ states: offStates() });
    const room = fakeRoom([strip({ pauseSeconds: 0 })]);
    const c = clock();
    await lightHandlers.startRoomLightEffect(client, room, "light.strip", c);
    assert.equal(c.pending.length, 0);
    await lightHandlers.stopRoomLightEffect(client, room, "light.strip");
  });

  await t.test("a second start while running does not re-snapshot", async () => {
    const states = offStates();
    const client = fakeClient({ states });
    const room = fakeRoom([strip()]);
    const c = clock();
    await lightHandlers.startRoomLightEffect(client, room, "light.strip", c);
    states[0] = { entity_id: "light.strip", state: "on", attributes: { effect: "Lightning" } };
    await lightHandlers.startRoomLightEffect(client, room, "light.strip", c);
    assert.deepEqual(client.calls, [strike]);
    await lightHandlers.stopRoomLightEffect(client, room, "light.strip");
    assert.deepEqual(client.calls.slice(1), [clearEffect, off]);
  });

  await t.test("an on light rests and ends on its own colour", async () => {
    const client = fakeClient({
      states: [
        {
          entity_id: "light.strip",
          state: "on",
          attributes: { brightness: 128, color_mode: "hs", hs_color: [30, 80], effect: null },
        },
      ],
    });
    const room = fakeRoom([strip()]);
    const c = clock();
    await lightHandlers.startRoomLightEffect(client, room, "light.strip", c);
    await c.tick();
    const base = ["light", "turn_on", { entity_id: "light.strip", brightness: 128, hs_color: [30, 80] }];
    assert.deepEqual(client.calls, [strike, base]);
    await lightHandlers.stopRoomLightEffect(client, room, "light.strip");
    assert.deepEqual(client.calls.slice(2), [base]);
  });

  await t.test("the GM's Off button takes the light over from the loop", async () => {
    const client = fakeClient({ states: offStates() });
    const room = fakeRoom([strip()]);
    const c = clock();
    await lightHandlers.startRoomLightEffect(client, room, "light.strip", c);
    await lightHandlers.setRoomLight(client, room, "light.strip", { state: "off" });
    assert.equal(c.pending[0].cleared, true);
    assert.deepEqual(client.calls, [strike, clearEffect, off]);
  });
});

test("setRoomLight sends a clamped rgb colour", async () => {
  const client = fakeClient();
  const room = fakeRoom([{ entityId: "light.strip", label: "" }]);
  await lightHandlers.setRoomLight(client, room, "light.strip", { state: "on", rgbColor: [300, -4, 12.6] });
  assert.deepEqual(client.calls[0], ["light", "turn_on", { entity_id: "light.strip", rgb_color: [255, 0, 13] }]);
  await assert.rejects(
    () => lightHandlers.setRoomLight(client, room, "light.strip", { state: "on", rgbColor: "red" }),
    /three numbers/
  );
});

test("getRoomLights reports colour support and the current colour", async () => {
  const client = fakeClient({
    states: [
      {
        entity_id: "light.strip",
        state: "on",
        attributes: { supported_color_modes: ["color_temp", "hs"], rgb_color: [255, 0, 0] },
      },
    ],
  });
  const { lights } = await lightHandlers.getRoomLights(client, fakeRoom([{ entityId: "light.strip", label: "" }]));
  assert.equal(lights[0].supportsColor, true);
  assert.deepEqual(lights[0].rgbColor, [255, 0, 0]);
});

test("thunder effect", async (t) => {
  const { THUNDER_CLAP_SECONDS, THUNDER_DURATION_SECONDS } = require("./thunderCues.js");
  const thunder = { entityId: "light.strip", label: "", effect: { kind: "thunder", sound: "Thunder.mp3", leadMs: 400 } };
  function fakeSound() {
    const log = [];
    return { play: (file) => log.push(["play", file]), stop: () => log.push(["stop"]), log };
  }
  function clock(start = 1000) {
    let time = start;
    const pending = [];
    return {
      setTimer: (fn, ms) => {
        const timer = { fn, ms, cleared: false };
        pending.push(timer);
        return timer;
      },
      clearTimer: (timer) => {
        if (timer) timer.cleared = true;
      },
      random: () => 0,
      now: () => time,
      sleep: async () => {},
      pending,
      async fireNext() {
        const timer = pending.shift();
        time += timer.ms;
        if (!timer.cleared) await timer.fn();
        // let the un-awaited flash finish
        for (let i = 0; i < 20; i += 1) await Promise.resolve();
      },
    };
  }

  await t.test("saves with defaults and refuses a sound outside the room folder", () => {
    const room = fakeRoom();
    const [saved] = lightHandlers.saveRoomLights(room, [{ entityId: "light.strip", label: "", effect: { kind: "thunder" } }]);
    assert.deepEqual(saved.effect, { kind: "thunder", name: "Thunder", sound: "Thunder.mp3", leadMs: 1500 });
    for (const sound of ["../secret.mp3", "sub/Thunder.mp3", "notes.txt", ".hidden.mp3"]) {
      assert.throws(
        () => lightHandlers.saveRoomLights(room, [{ entityId: "light.strip", label: "", effect: { kind: "thunder", sound } }]),
        /audio file/
      );
    }
  });

  await t.test("plays the sound and flashes white on each clap, early by leadMs", async () => {
    const client = fakeClient({
      states: [
        { entity_id: "light.strip", state: "off", attributes: { supported_color_modes: ["color_temp", "hs"] } },
      ],
    });
    const room = fakeRoom([thunder]);
    const sound = fakeSound();
    const c = clock();
    await lightHandlers.startRoomLightEffect(client, room, "light.strip", { ...c, sound });
    assert.deepEqual(sound.log, [["play", "Thunder.mp3"]]);
    // The flash's own HA call (starting guess 450 ms) is allowed for, so the
    // flash itself lands leadMs ahead of the clap.
    assert.equal(c.pending[0].ms, THUNDER_CLAP_SECONDS[0] * 1000 - 400 - 450);
    await c.fireNext();
    const blue = ["light", "turn_on", { entity_id: "light.strip", brightness: 115, hs_color: [217, 54] }];
    const red = ["light", "turn_on", { entity_id: "light.strip", brightness: 255, hs_color: [0, 100] }];
    // Storm blue at once, then before the clap: one red flash and back to blue.
    // No call carries a transition - the L900 ignores a switch-on with one.
    assert.deepEqual(client.calls, [blue, red, blue]);

    await lightHandlers.stopRoomLightEffect(client, room, "light.strip");
    assert.deepEqual(sound.log.at(-1), ["stop"]);
    assert.equal(c.pending[0].cleared, true);
    // Stop ends on the storm blue. No HA effect was ever set, so no effect
    // "Off" (and no flash of old colour).
    assert.deepEqual(client.calls.at(-1), blue);
    assert.equal(client.calls.filter((call) => call[2].effect).length, 0);
  });

  await t.test("a strip with brightness limits rests at its min and flashes at its max", async () => {
    const client = fakeClient({
      states: [{ entity_id: "light.strip", state: "off", attributes: { supported_color_modes: ["hs"] } }],
    });
    const limited = { ...thunder, minBrightnessPct: 20, maxBrightnessPct: 80 };
    const room = fakeRoom([limited]);
    const c = clock();
    await lightHandlers.startRoomLightEffect(client, room, "light.strip", { ...c, sound: fakeSound() });
    await c.fireNext();
    assert.deepEqual(
      client.calls.map((call) => call[2].brightness),
      [51, 204, 51]
    );
    // A max below the default rest pulls the rest down with it.
    const room2 = fakeRoom([{ ...thunder, entityId: "light.strip", maxBrightnessPct: 30 }]);
    await lightHandlers.stopRoomLightEffect(client, room, "light.strip");
    client.calls.length = 0;
    const c2 = clock();
    await lightHandlers.startRoomLightEffect(client, room2, "light.strip", { ...c2, sound: fakeSound() });
    await c2.fireNext();
    assert.deepEqual(
      client.calls.map((call) => call[2].brightness),
      [77, 77, 77]
    );
    await lightHandlers.stopRoomLightEffect(client, room2, "light.strip");
  });

  await t.test("an on strip rests in storm blue, whatever its colour was", async () => {
    const client = fakeClient({
      states: [
        {
          entity_id: "light.strip",
          state: "on",
          attributes: {
            supported_color_modes: ["color_temp", "hs"],
            color_mode: "hs",
            hs_color: [120, 100],
            brightness: 255,
          },
        },
      ],
    });
    const room = fakeRoom([thunder]);
    const c = clock();
    await lightHandlers.startRoomLightEffect(client, room, "light.strip", { ...c, sound: fakeSound() });
    await c.fireNext();
    // The strip's own colour is never sent back while Thunder runs: blue between claps.
    assert.deepEqual(client.calls.at(-1), ["light", "turn_on", { entity_id: "light.strip", brightness: 115, hs_color: [217, 54] }]);
    assert.ok(client.calls.every((call) => call[2].transition === undefined));
    await lightHandlers.stopRoomLightEffect(client, room, "light.strip");
    // Stop leaves the strip glowing storm blue, not off and not its old colour.
    assert.deepEqual(client.calls.at(-1), ["light", "turn_on", { entity_id: "light.strip", brightness: 115, hs_color: [217, 54] }]);
  });

  await t.test("laps back to the first clap when the track loops", async () => {
    const client = fakeClient({ states: [{ entity_id: "light.strip", state: "off", attributes: {} }] });
    const room = fakeRoom([thunder]);
    const c = clock(0);
    await lightHandlers.startRoomLightEffect(client, room, "light.strip", { ...c, sound: fakeSound() });
    for (let i = 0; i < THUNDER_CLAP_SECONDS.length; i += 1) await c.fireNext();
    // Lap 2's first clap is one track length after lap 1's. The build-up
    // shrinks as the (instant) fake HA calls are measured, so only the gap
    // between the claps themselves is checked.
    const gap = (THUNDER_DURATION_SECONDS - THUNDER_CLAP_SECONDS.at(-1) + THUNDER_CLAP_SECONDS[0]) * 1000;
    assert.ok(c.pending[0].ms > gap && c.pending[0].ms < gap + 2000);
    await lightHandlers.stopRoomLightEffect(client, room, "light.strip");
  });

  await t.test("a sound that cannot play stops it before the light is touched", async () => {
    const client = fakeClient({ states: [{ entity_id: "light.strip", state: "off", attributes: {} }] });
    const room = fakeRoom([thunder]);
    const sound = { play: () => { throw new Error("The room display is not connected"); }, stop() {} };
    await assert.rejects(
      () => lightHandlers.startRoomLightEffect(client, room, "light.strip", { ...clock(), sound }),
      /display is not connected/
    );
    assert.equal(client.calls.length, 0);
    const { lights } = await lightHandlers.getRoomLights(client, room);
    assert.equal(lights[0].effectPlaying, false);
  });

  await t.test("the GM's Off button stops the sound too", async () => {
    const client = fakeClient({ states: [{ entity_id: "light.strip", state: "off", attributes: {} }] });
    const room = fakeRoom([thunder]);
    const sound = fakeSound();
    await lightHandlers.startRoomLightEffect(client, room, "light.strip", { ...clock(), sound });
    await lightHandlers.setRoomLight(client, room, "light.strip", { state: "off" });
    assert.deepEqual(sound.log.at(-1), ["stop"]);
    assert.deepEqual(client.calls.at(-1), ["light", "turn_off", { entity_id: "light.strip" }]);
  });
});

test("room Cleaning/Reset", async (t) => {
  // A plain bulb (Mine lights) and a strip carrying Thunder.
  const lights = [
    { entityId: "light.strip", label: "Strip", effect: { kind: "thunder", sound: "Thunder.mp3", leadMs: 400 } },
    { entityId: "light.lamp", label: "Lamp" },
  ];
  const states = [
    {
      entity_id: "light.strip",
      state: "on",
      attributes: {
        brightness: 40,
        color_mode: "hs",
        hs_color: [217, 54],
        supported_color_modes: ["hs", "color_temp"],
        min_color_temp_kelvin: 2500,
        max_color_temp_kelvin: 6500,
      },
    },
    { entity_id: "light.lamp", state: "off", attributes: { supported_color_modes: ["brightness"] } },
  ];
  // Mine lights' timers, so the flicker Cleaning/Reset starts again never runs.
  const fakeTimers = () => ({ setTimer: () => 1, clearTimer: () => {}, random: () => 0.5 });

  await t.test("turns every light to its default white at 100% and reports it on", async () => {
    const room = { ...fakeRoom(lights), id: "cleaning-a" };
    const client = fakeClient({ states });
    assert.deepEqual(await lightHandlers.startRoomCleaning(client, room), { success: true, cleaning: true });
    assert.deepEqual(client.calls, [
      ["light", "turn_on", { entity_id: "light.strip", brightness_pct: 100, color_temp_kelvin: 2700 }],
      ["light", "turn_on", { entity_id: "light.lamp", brightness_pct: 100 }],
    ]);
    assert.equal((await lightHandlers.getRoomLights(client, room)).cleaning, true);
    await lightHandlers.stopRoomCleaning(client, room, fakeTimers());
    await lightHandlers.stopRoomMine(client, room);
  });

  await t.test("a colour-only light goes plain white, and an effect from the Tapo app is cleared", async () => {
    const room = { ...fakeRoom([{ entityId: "light.rgb", label: "" }]), id: "cleaning-colour" };
    const client = fakeClient({
      states: [{ entity_id: "light.rgb", state: "on", attributes: { supported_color_modes: ["hs"], effect: "Rainbow" } }],
    });
    await lightHandlers.startRoomCleaning(client, room);
    assert.deepEqual(client.calls, [
      ["light", "turn_on", { entity_id: "light.rgb", brightness_pct: 100, hs_color: [0, 0], effect: "Off" }],
    ]);
    await lightHandlers.stopRoomCleaning(client, room, fakeTimers());
    await lightHandlers.stopRoomMine(client, room);
  });

  await t.test("a second start sends nothing, so the snapshot is not overwritten", async () => {
    const room = { ...fakeRoom(lights), id: "cleaning-b" };
    const client = fakeClient({ states });
    await lightHandlers.startRoomCleaning(client, room);
    client.calls.length = 0;
    await lightHandlers.startRoomCleaning(client, room);
    assert.deepEqual(client.calls, []);
    await lightHandlers.stopRoomCleaning(client, room, fakeTimers());
    await lightHandlers.stopRoomMine(client, room);
  });

  await t.test("stop starts Mine lights on the bulbs and puts the other lights back with no effect", async () => {
    const room = { ...fakeRoom(lights), id: "cleaning-c" };
    const client = fakeClient({ states });
    await lightHandlers.startRoomCleaning(client, room);
    client.calls.length = 0;
    assert.deepEqual(await lightHandlers.stopRoomCleaning(client, room, fakeTimers()), {
      success: true,
      cleaning: false,
      mine: true,
    });
    // The Thunder strip goes off: only Cleaning's Off ends its blue glow.
    assert.deepEqual(client.calls[0], ["light", "turn_off", { entity_id: "light.strip" }]);
    assert.ok(
      client.calls.slice(1).every(([, , data]) => data.entity_id === "light.lamp"),
      "only the bulb joins Mine lights"
    );
    const status = await lightHandlers.getRoomLights(client, room);
    assert.equal(status.cleaning, false);
    assert.equal(status.mine, true);
    assert.equal(status.lights.find((l) => l.entityId === "light.strip").effectPlaying, false);
    await lightHandlers.stopRoomMine(client, room);
  });

  await t.test("a light taken from Thunder ends off, and Thunder does not start again", async () => {
    const room = { ...fakeRoom(lights), id: "cleaning-thunder" };
    const client = fakeClient({ states });
    const sound = { log: [], play(file) { this.log.push(["play", file]); }, stop() { this.log.push(["stop"]); } };
    await lightHandlers.startRoomLightEffect(client, room, "light.strip", {
      sound,
      setTimer: () => 1,
      clearTimer: () => {},
    });
    await lightHandlers.startRoomCleaning(client, room);
    assert.deepEqual(sound.log.at(-1), ["stop"]);
    client.calls.length = 0;
    await lightHandlers.stopRoomCleaning(client, room, fakeTimers());
    assert.deepEqual(client.calls[0], ["light", "turn_off", { entity_id: "light.strip" }]);
    assert.equal(sound.log.filter(([what]) => what === "play").length, 1, "the thunder sound is not played again");
    await lightHandlers.stopRoomMine(client, room);
  });

  await t.test("Thunder's Stop leaves the strip blue until Cleaning is switched off", async () => {
    const room = { ...fakeRoom(lights), id: "cleaning-after-thunder" };
    const client = fakeClient({ states });
    const sound = { log: [], play(file) { this.log.push(["play", file]); }, stop() { this.log.push(["stop"]); } };
    await lightHandlers.startRoomLightEffect(client, room, "light.strip", {
      sound,
      setTimer: () => 1,
      clearTimer: () => {},
    });
    await lightHandlers.stopRoomLightEffect(client, room, "light.strip");
    assert.deepEqual(sound.log.at(-1), ["stop"]);
    assert.deepEqual(client.calls.at(-1), ["light", "turn_on", { entity_id: "light.strip", brightness: 115, hs_color: [217, 54] }]);
    assert.ok(!client.calls.some(([, service]) => service === "turn_off"), "the strip is never switched off by Stop");
    await lightHandlers.startRoomCleaning(client, room);
    client.calls.length = 0;
    await lightHandlers.stopRoomCleaning(client, room, fakeTimers());
    assert.deepEqual(client.calls[0], ["light", "turn_off", { entity_id: "light.strip" }]);
    await lightHandlers.stopRoomMine(client, room);
  });

  await t.test("a bulb that cannot be reached still ends Cleaning, with a warning", async () => {
    const room = { ...fakeRoom(lights), id: "cleaning-unreachable" };
    const client = fakeClient({ states });
    await lightHandlers.startRoomCleaning(client, room);
    client.getStates = async () => [states[0], { entity_id: "light.lamp", state: "unavailable", attributes: {} }];
    const result = await lightHandlers.stopRoomCleaning(client, room, fakeTimers());
    assert.equal(result.cleaning, false);
    assert.equal(result.mine, false);
    assert.match(result.warning, /Mine lights did not start again/);
  });

  await t.test("stop when not cleaning does nothing", async () => {
    const room = { ...fakeRoom(lights), id: "cleaning-d" };
    const client = fakeClient({ states });
    assert.deepEqual(await lightHandlers.stopRoomCleaning(client, room), { success: true, cleaning: false });
    assert.deepEqual(client.calls, []);
  });

  await t.test("refuses without Home Assistant or without lights", async () => {
    const room = { ...fakeRoom(lights), id: "cleaning-e" };
    await assert.rejects(
      lightHandlers.startRoomCleaning(fakeClient({ authenticated: false }), room),
      /Home Assistant is not connected/
    );
    await assert.rejects(
      lightHandlers.startRoomCleaning(fakeClient(), { ...fakeRoom([]), id: "cleaning-f" }),
      /no lights set up/
    );
  });
});
