// camera/homeAssistantCameraControls.js discovers a camera's Home Assistant
// controls from plain registry/state fixtures. Nothing here touches the
// network or a real Home Assistant - every fixture below is just the shape
// `config/entity_registry/list`, `config/device_registry/list` and
// `get_states` would hand back.

const test = require("node:test");
const assert = require("node:assert/strict");

const { discoverCameraControls, planControlCall, CameraControlsDirectory } = require("./homeAssistantCameraControls.js");

function state(entity_id, value, attributes = {}) {
  return { entity_id, state: value, attributes };
}

// A real TP-Link C212 device ("dev-c212"), trimmed to what discovery cares
// about: two camera streams (one disabled by the integration), the four PTZ
// move buttons plus two buttons with no Home Assistant equivalent
// (calibrate/reboot), the detection selects, the speaker/microphone volume
// numbers, a microphone mute switch, a decoy "_zones" sub-switch listed
// BEFORE the bare privacy switch (registry order must not matter), and a
// siren. `microphoneMuteState` lets a test flip the mute switch's state.
function c212Fixture({ microphoneMuteState = "on" } = {}) {
  const entityRegistry = [
    { entity_id: "camera.jp1_sd_stream", device_id: "dev-c212", original_name: "SD Stream", name: null, disabled_by: null },
    { entity_id: "camera.jp1_hd_stream_direct", device_id: "dev-c212", original_name: "HD Stream Direct", name: null, disabled_by: "integration" },
    { entity_id: "button.jp1_move_up", device_id: "dev-c212", original_name: "Move Up", name: null, disabled_by: null },
    { entity_id: "button.jp1_move_down", device_id: "dev-c212", original_name: "Move Down", name: null, disabled_by: null },
    { entity_id: "button.jp1_move_left", device_id: "dev-c212", original_name: "Move Left", name: null, disabled_by: null },
    { entity_id: "button.jp1_move_right", device_id: "dev-c212", original_name: "Move Right", name: null, disabled_by: null },
    { entity_id: "button.jp1_calibrate", device_id: "dev-c212", original_name: "Calibrate", name: null, disabled_by: null },
    { entity_id: "button.jp1_reboot", device_id: "dev-c212", original_name: "Reboot", name: null, disabled_by: null },
    { entity_id: "select.jp1_motion_detection", device_id: "dev-c212", original_name: "Motion Detection", name: null, disabled_by: null },
    { entity_id: "select.jp1_person_detection", device_id: "dev-c212", original_name: "Person Detection", name: null, disabled_by: null },
    { entity_id: "select.jp1_baby_cry_detection", device_id: "dev-c212", original_name: "Baby Cry Detection", name: null, disabled_by: null },
    { entity_id: "select.jp1_tamper_detection", device_id: "dev-c212", original_name: "Tamper Detection", name: null, disabled_by: null },
    { entity_id: "select.jp1_night_vision_switching", device_id: "dev-c212", original_name: "Night Vision Switching", name: null, disabled_by: null },
    { entity_id: "select.jp1_automatic_alarm", device_id: "dev-c212", original_name: "Automatic Alarm", name: null, disabled_by: null },
    { entity_id: "number.jp1_speaker_volume", device_id: "dev-c212", original_name: "Speaker Volume", name: null, disabled_by: null },
    { entity_id: "number.jp1_microphone_volume", device_id: "dev-c212", original_name: "Microphone Volume", name: null, disabled_by: null },
    { entity_id: "number.jp1_motion_detection_digital_sensitivity", device_id: "dev-c212", original_name: "Motion Detection Digital Sensitivity", name: null, disabled_by: null },
    { entity_id: "number.jp1_movement_angle", device_id: "dev-c212", original_name: "Movement Angle", name: null, disabled_by: null },
    { entity_id: "switch.jp1_microphone_mute", device_id: "dev-c212", original_name: "Microphone Mute", name: null, disabled_by: null },
    { entity_id: "switch.jp1_microphone_noise_cancellation", device_id: "dev-c212", original_name: "Microphone Noise Cancellation", name: null, disabled_by: null },
    { entity_id: "switch.jp1_privacy_zones", device_id: "dev-c212", original_name: "Privacy Zones", name: null, disabled_by: null },
    { entity_id: "switch.jp1_privacy", device_id: "dev-c212", original_name: "Privacy", name: null, disabled_by: null },
    { entity_id: "switch.jp1_indicator_led", device_id: "dev-c212", original_name: "Indicator LED", name: null, disabled_by: null },
    { entity_id: "switch.jp1_auto_track", device_id: "dev-c212", original_name: "Auto Track", name: null, disabled_by: null },
    { entity_id: "siren.jp1_siren", device_id: "dev-c212", original_name: "Siren", name: null, disabled_by: null },
  ];
  const deviceRegistry = [{ id: "dev-c212", name: "JP1", manufacturer: "TP-Link", model: "C212" }];
  const options4 = ["high", "normal", "low", "off"];
  const states = [
    state("camera.jp1_sd_stream", "idle"),
    state("button.jp1_move_up", "unknown"),
    state("button.jp1_move_down", "unknown"),
    state("button.jp1_move_left", "unknown"),
    state("button.jp1_move_right", "unknown"),
    state("button.jp1_calibrate", "unknown"),
    state("button.jp1_reboot", "unknown"),
    state("select.jp1_motion_detection", "off", { options: options4 }),
    state("select.jp1_person_detection", "normal", { options: options4 }),
    state("select.jp1_baby_cry_detection", "off", { options: options4 }),
    state("select.jp1_tamper_detection", "off", { options: options4 }),
    state("select.jp1_night_vision_switching", "auto", { options: ["auto", "on", "off"] }),
    state("select.jp1_automatic_alarm", "off", { options: ["both", "light", "sound", "off"] }),
    state("number.jp1_speaker_volume", "100", { min: 0, max: 100, step: 1 }),
    state("number.jp1_microphone_volume", "80", { min: 0, max: 100, step: 1 }),
    state("number.jp1_motion_detection_digital_sensitivity", "50"),
    state("number.jp1_movement_angle", "15", { min: 5, max: 120, step: 5 }),
    state("switch.jp1_microphone_mute", microphoneMuteState),
    state("switch.jp1_microphone_noise_cancellation", "on"),
    state("switch.jp1_privacy_zones", "on"),
    state("switch.jp1_privacy", "off"),
    state("switch.jp1_indicator_led", "on"),
    state("switch.jp1_auto_track", "off"),
    state("siren.jp1_siren", "off"),
  ];
  return { entityRegistry, deviceRegistry, states };
}

// A realistic Tapo-like device: a camera entity plus motion/person, a
// speaker volume number, a microphone volume number, privacy, a siren and
// four PTZ buttons, all sharing device id "dev1".
function tapoFixture() {
  const entityRegistry = [
    { entity_id: "camera.jp1_hd", device_id: "dev1", original_name: "HD Stream", name: null, disabled_by: null },
    { entity_id: "switch.jp1_motion_detection", device_id: "dev1", original_name: "Motion Detection", name: null, disabled_by: null },
    { entity_id: "switch.jp1_person_detection", device_id: "dev1", original_name: "Person Detection", name: null, disabled_by: null },
    { entity_id: "number.jp1_speaker_volume", device_id: "dev1", original_name: "Speaker Volume", name: null, disabled_by: null },
    { entity_id: "number.jp1_microphone_volume", device_id: "dev1", original_name: "Microphone Volume", name: null, disabled_by: null },
    { entity_id: "switch.jp1_privacy_mode", device_id: "dev1", original_name: "Privacy Mode", name: null, disabled_by: null },
    { entity_id: "siren.jp1_siren", device_id: "dev1", original_name: "Siren", name: null, disabled_by: null },
    { entity_id: "button.jp1_move_up", device_id: "dev1", original_name: "Move Up", name: null, disabled_by: null },
    { entity_id: "button.jp1_move_down", device_id: "dev1", original_name: "Move Down", name: null, disabled_by: null },
    { entity_id: "button.jp1_move_left", device_id: "dev1", original_name: "Move Left", name: null, disabled_by: null },
    { entity_id: "button.jp1_move_right", device_id: "dev1", original_name: "Move Right", name: null, disabled_by: null },
  ];
  const deviceRegistry = [{ id: "dev1", name: "Tapo C212", name_by_user: null, model: "C212", manufacturer: "Tapo" }];
  const states = [
    state("camera.jp1_hd", "recording"),
    state("switch.jp1_motion_detection", "on"),
    state("switch.jp1_person_detection", "off"),
    state("number.jp1_speaker_volume", "60", { min: 0, max: 100, step: 1 }),
    state("number.jp1_microphone_volume", "40", { min: 0, max: 100, step: 1 }),
    state("switch.jp1_privacy_mode", "off"),
    state("siren.jp1_siren", "off"),
    state("button.jp1_move_up", "2026-09-25T00:00:00+00:00"),
    state("button.jp1_move_down", "2026-09-25T00:00:00+00:00"),
    state("button.jp1_move_left", "2026-09-25T00:00:00+00:00"),
    state("button.jp1_move_right", "2026-09-25T00:00:00+00:00"),
  ];
  return { entityRegistry, deviceRegistry, states };
}

test("a Tapo-like device yields motion/speaker/microphone/privacy/siren controls and a four-button PTZ", async () => {
  const { entityRegistry, deviceRegistry, states } = tapoFixture();

  const result = await discoverCameraControls({ entityRegistry, deviceRegistry, states, entityId: "camera.jp1_hd" });

  assert.equal(result.ok, true);
  assert.equal(result.deviceId, "dev1");
  assert.equal(result.deviceName, "Tapo C212");

  const byKey = Object.fromEntries(result.controls.map((c) => [c.key, c]));
  assert.equal(byKey.motion.entityId, "switch.jp1_motion_detection");
  assert.equal(byKey.motion.kind, "toggle");
  assert.equal(byKey.motion.state, true);
  assert.equal(byKey.person.state, false);

  assert.equal(byKey.speaker.domain, "number");
  assert.equal(byKey.speaker.kind, "toggle+slider");
  assert.equal(byKey.speaker.state, 60);
  assert.equal(byKey.speaker.min, 0);
  assert.equal(byKey.speaker.max, 100);

  assert.equal(byKey.microphone.domain, "number");
  assert.equal(byKey.microphone.state, 40);

  assert.equal(byKey.privacy.state, false);
  assert.equal(byKey.siren.domain, "siren");
  assert.equal(byKey.siren.state, false);

  assert.deepEqual(result.ptz, {
    kind: "buttons",
    buttons: {
      up: "button.jp1_move_up",
      down: "button.jp1_move_down",
      left: "button.jp1_move_left",
      right: "button.jp1_move_right",
    },
  });
});

test("a device with only a motion switch has no PTZ", async () => {
  const entityRegistry = [
    { entity_id: "camera.gh1_hd", device_id: "dev2", original_name: "HD Stream", name: null, disabled_by: null },
    { entity_id: "switch.gh1_motion_detection", device_id: "dev2", original_name: "Motion Detection", name: null, disabled_by: null },
  ];
  const deviceRegistry = [{ id: "dev2", name: "Generic Cam", name_by_user: null, model: "Generic", manufacturer: "Foscam" }];
  const states = [state("camera.gh1_hd", "recording"), state("switch.gh1_motion_detection", "on")];

  const result = await discoverCameraControls({ entityRegistry, deviceRegistry, states, entityId: "camera.gh1_hd" });

  assert.equal(result.ok, true);
  assert.equal(result.controls.length, 1);
  assert.equal(result.controls[0].key, "motion");
  assert.equal(result.ptz, null);
});

test("a disabled entity is skipped even though it would otherwise match", async () => {
  const entityRegistry = [
    { entity_id: "camera.pow1_hd", device_id: "dev3", original_name: "HD Stream", name: null, disabled_by: null },
    { entity_id: "switch.pow1_motion_detection", device_id: "dev3", original_name: "Motion Detection", name: null, disabled_by: "user" },
  ];
  const deviceRegistry = [{ id: "dev3", name: "Cam", name_by_user: null, model: "Cam", manufacturer: "X" }];
  const states = [state("camera.pow1_hd", "recording"), state("switch.pow1_motion_detection", "on")];

  const result = await discoverCameraControls({ entityRegistry, deviceRegistry, states, entityId: "camera.pow1_hd" });

  assert.equal(result.ok, true);
  assert.equal(result.controls.length, 0);
});

test("duplicate keys keep the first match and prefer a number entity over a switch", async () => {
  const entityRegistry = [
    { entity_id: "camera.jp1_hd", device_id: "dev1", original_name: "HD Stream", name: null, disabled_by: null },
    { entity_id: "switch.jp1_speaker", device_id: "dev1", original_name: "Speaker", name: null, disabled_by: null },
    { entity_id: "number.jp1_speaker_volume", device_id: "dev1", original_name: "Speaker Volume", name: null, disabled_by: null },
  ];
  const deviceRegistry = [{ id: "dev1", name: "Cam", name_by_user: null, model: "Cam", manufacturer: "X" }];
  const states = [
    state("camera.jp1_hd", "recording"),
    state("switch.jp1_speaker", "on"),
    state("number.jp1_speaker_volume", "75", { min: 0, max: 100, step: 1 }),
  ];

  const result = await discoverCameraControls({ entityRegistry, deviceRegistry, states, entityId: "camera.jp1_hd" });

  const speakerControls = result.controls.filter((c) => c.key === "speaker");
  assert.equal(speakerControls.length, 1, "only one speaker control should be returned");
  assert.equal(speakerControls[0].domain, "number", "the number entity takes priority over the switch");
});

test("an unknown camera entity id returns ok:false with empty controls", async () => {
  const result = await discoverCameraControls({
    entityRegistry: [],
    deviceRegistry: [],
    states: [],
    entityId: "camera.does_not_exist",
  });

  assert.equal(result.ok, false);
  assert.match(result.error, /camera\.does_not_exist/);
  assert.deepEqual(result.controls, []);
  assert.equal(result.ptz, null);
});

test("a camera entity with no device_id also returns ok:false", async () => {
  const entityRegistry = [{ entity_id: "camera.jp1_hd", device_id: null, original_name: "HD Stream", name: null, disabled_by: null }];

  const result = await discoverCameraControls({ entityRegistry, deviceRegistry: [], states: [], entityId: "camera.jp1_hd" });

  assert.equal(result.ok, false);
  assert.equal(result.controls.length, 0);
});

test("an unavailable or unknown state produces unavailable:true and state:null", async () => {
  const entityRegistry = [
    { entity_id: "camera.jp1_hd", device_id: "dev1", original_name: "HD Stream", name: null, disabled_by: null },
    { entity_id: "switch.jp1_motion_detection", device_id: "dev1", original_name: "Motion Detection", name: null, disabled_by: null },
    { entity_id: "number.jp1_speaker_volume", device_id: "dev1", original_name: "Speaker Volume", name: null, disabled_by: null },
  ];
  const deviceRegistry = [{ id: "dev1", name: "Cam", name_by_user: null, model: "Cam", manufacturer: "X" }];
  const states = [
    state("camera.jp1_hd", "recording"),
    state("switch.jp1_motion_detection", "unavailable"),
    // microphone/speaker entity has no matching state record at all.
  ];

  const result = await discoverCameraControls({ entityRegistry, deviceRegistry, states, entityId: "camera.jp1_hd" });

  const motion = result.controls.find((c) => c.key === "motion");
  const speaker = result.controls.find((c) => c.key === "speaker");

  assert.equal(motion.unavailable, true);
  assert.equal(motion.state, null);
  assert.equal(speaker.unavailable, true, "a missing state record must also count as unavailable");
  assert.equal(speaker.state, null);
});

test("malformed or missing inputs never throw", async () => {
  await assert.doesNotReject(() => discoverCameraControls());
  await assert.doesNotReject(() => discoverCameraControls({}));
  await assert.doesNotReject(() =>
    discoverCameraControls({ entityRegistry: "nope", deviceRegistry: null, states: 42, entityId: "camera.jp1_hd" })
  );

  const result = await discoverCameraControls({ entityRegistry: undefined, deviceRegistry: undefined, states: undefined, entityId: "camera.jp1_hd" });
  assert.equal(result.ok, false);
  assert.deepEqual(result.controls, []);
  assert.equal(result.ptz, null);

  const noEntityId = await discoverCameraControls({ entityRegistry: [], deviceRegistry: [], states: [] });
  assert.equal(noEntityId.ok, false);
});

test("a real C212 device: detection selects, speaker/microphone sliders, privacy, siren, night vision and a four-button PTZ", async () => {
  const { entityRegistry, deviceRegistry, states } = c212Fixture({ microphoneMuteState: "on" });

  const result = await discoverCameraControls({ entityRegistry, deviceRegistry, states, entityId: "camera.jp1_sd_stream" });

  assert.equal(result.ok, true);
  assert.equal(result.deviceId, "dev-c212");
  assert.equal(result.deviceName, "JP1");

  const byKey = Object.fromEntries(result.controls.map((c) => [c.key, c]));

  for (const key of ["motion", "person", "babyCry", "tamper"]) {
    assert.equal(byKey[key].kind, "toggle+select", `${key} should be toggle+select`);
  }
  assert.equal(byKey.person.level, "normal");
  assert.equal(byKey.motion.state, "off");
  assert.equal("level" in byKey.motion, false, "an off detection select must not carry a stale level");
  assert.equal("level" in byKey.babyCry, false);
  assert.equal("level" in byKey.tamper, false);

  assert.equal(byKey.speaker.kind, "toggle+slider");
  assert.equal(byKey.speaker.state, 100);

  assert.equal(byKey.microphone.kind, "toggle+slider");
  assert.equal(byKey.microphone.state, 0);
  assert.equal(byKey.microphone.level, 80);
  assert.equal(byKey.microphone.muteEntityId, "switch.jp1_microphone_mute");

  assert.equal(byKey.privacy.entityId, "switch.jp1_privacy", "the bare switch, not switch.jp1_privacy_zones, despite registry order");

  assert.equal(byKey.siren.entityId, "siren.jp1_siren");

  assert.equal(byKey.nightVision.kind, "select");

  const controlEntityIds = result.controls.map((c) => c.entityId);
  for (const entityId of [
    "select.jp1_automatic_alarm",
    "switch.jp1_microphone_noise_cancellation",
    "button.jp1_calibrate",
    "button.jp1_reboot",
    "number.jp1_movement_angle",
  ]) {
    assert.ok(!controlEntityIds.includes(entityId), `${entityId} should not have produced a control`);
  }

  assert.deepEqual(result.ptz, {
    kind: "buttons",
    buttons: {
      up: "button.jp1_move_up",
      down: "button.jp1_move_down",
      left: "button.jp1_move_left",
      right: "button.jp1_move_right",
    },
  });
});

test("with the microphone mute switch off, the microphone reads its own level and carries no `level`", async () => {
  const { entityRegistry, deviceRegistry, states } = c212Fixture({ microphoneMuteState: "off" });

  const result = await discoverCameraControls({ entityRegistry, deviceRegistry, states, entityId: "camera.jp1_sd_stream" });

  const microphone = result.controls.find((c) => c.key === "microphone");
  assert.equal(microphone.state, 80);
  assert.equal("level" in microphone, false);
});

test("planControlCall: toggle switch/siren", () => {
  const toggleSwitch = { key: "privacy", label: "Privacy mode", kind: "toggle", entityId: "switch.jp1_privacy", domain: "switch", unavailable: false };

  assert.deepEqual(planControlCall(toggleSwitch, true).calls, [{ domain: "switch", service: "turn_on", data: { entity_id: "switch.jp1_privacy" } }]);
  assert.deepEqual(planControlCall(toggleSwitch, false).calls, [{ domain: "switch", service: "turn_off", data: { entity_id: "switch.jp1_privacy" } }]);

  const toggleSiren = { key: "siren", label: "Siren", kind: "toggle", entityId: "siren.jp1_siren", domain: "siren", unavailable: false };
  assert.deepEqual(planControlCall(toggleSiren, true).calls, [{ domain: "siren", service: "turn_on", data: { entity_id: "siren.jp1_siren" } }]);

  assert.equal(planControlCall(toggleSwitch, "on").ok, false, "a non-boolean toggle value must be rejected");
});

test("planControlCall: toggle+select", () => {
  const motion = {
    key: "motion",
    label: "Motion detection",
    kind: "toggle+select",
    entityId: "select.jp1_motion_detection",
    domain: "select",
    options: ["high", "normal", "low", "off"],
    unavailable: false,
  };

  assert.deepEqual(planControlCall(motion, "normal").calls, [
    { domain: "select", service: "select_option", data: { entity_id: "select.jp1_motion_detection", option: "normal" } },
  ]);
  assert.equal(planControlCall(motion, "bogus").ok, false);
});

test("planControlCall: microphone with a mute switch mutes below zero, unmutes-then-sets above", () => {
  const microphone = {
    key: "microphone",
    label: "Microphone",
    kind: "toggle+slider",
    entityId: "number.jp1_microphone_volume",
    domain: "number",
    muteEntityId: "switch.jp1_microphone_mute",
    min: 0,
    max: 100,
    step: 1,
    unavailable: false,
  };

  const muted = planControlCall(microphone, 0);
  assert.deepEqual(muted.calls, [{ domain: "switch", service: "turn_on", data: { entity_id: "switch.jp1_microphone_mute" } }]);

  const unmuted = planControlCall(microphone, 60);
  assert.deepEqual(unmuted.calls, [
    { domain: "switch", service: "turn_off", data: { entity_id: "switch.jp1_microphone_mute" } },
    { domain: "number", service: "set_value", data: { entity_id: "number.jp1_microphone_volume", value: 60 } },
  ]);
});

test("planControlCall: speaker with no mute switch just sets the value, including 0", () => {
  const speaker = {
    key: "speaker",
    label: "Speaker",
    kind: "toggle+slider",
    entityId: "number.jp1_speaker_volume",
    domain: "number",
    min: 0,
    max: 100,
    step: 1,
    unavailable: false,
  };

  assert.deepEqual(planControlCall(speaker, 0).calls, [
    { domain: "number", service: "set_value", data: { entity_id: "number.jp1_speaker_volume", value: 0 } },
  ]);
});

test("planControlCall: a slider value is clamped to max and snapped to step", () => {
  const speaker = {
    key: "speaker",
    label: "Speaker",
    kind: "toggle+slider",
    entityId: "number.jp1_speaker_volume",
    domain: "number",
    min: 0,
    max: 100,
    step: 1,
    unavailable: false,
  };
  assert.equal(planControlCall(speaker, 150).calls[0].data.value, 100);

  const movementAngle = {
    key: "movementAngle",
    label: "Movement angle",
    kind: "slider",
    entityId: "number.jp1_movement_angle",
    domain: "number",
    min: 5,
    max: 120,
    step: 5,
    unavailable: false,
  };
  assert.equal(planControlCall(movementAngle, 12).calls[0].data.value, 10);
});

test("planControlCall: a mute-capable control with min above 0 still mutes rather than clamping to min", () => {
  const microphone = {
    key: "microphone",
    label: "Microphone",
    kind: "toggle+slider",
    entityId: "number.jp1_microphone_volume",
    domain: "number",
    muteEntityId: "switch.jp1_microphone_mute",
    min: 1,
    max: 100,
    step: 1,
    unavailable: false,
  };

  const plan = planControlCall(microphone, 0);
  assert.deepEqual(plan.calls, [{ domain: "switch", service: "turn_on", data: { entity_id: "switch.jp1_microphone_mute" } }]);
});

test("planControlCall: unavailable control, unknown kind, and null control all fail without throwing", () => {
  const unavailable = { key: "privacy", label: "Privacy mode", kind: "toggle", entityId: "switch.jp1_privacy", domain: "switch", unavailable: true };
  assert.equal(planControlCall(unavailable, true).ok, false);

  const unknownKind = { key: "weird", label: "Weird", kind: "not-a-real-kind", entityId: "x.y", domain: "x", unavailable: false };
  assert.equal(planControlCall(unknownKind, 1).ok, false);

  assert.equal(planControlCall(null, true).ok, false);
});

// A fake HomeAssistantClient: getEntityRegistry/getDeviceRegistry/getStates
// each just count how often they were called and hand back the fixture, so
// a test can assert on caching behaviour without a real connection.
function fakeHaClient(fixture) {
  const calls = { entities: 0, devices: 0, states: 0 };
  return {
    calls,
    getEntityRegistry: async () => {
      calls.entities += 1;
      return fixture.entityRegistry;
    },
    getDeviceRegistry: async () => {
      calls.devices += 1;
      return fixture.deviceRegistry;
    },
    getStates: async () => {
      calls.states += 1;
      return fixture.states;
    },
  };
}

test("CameraControlsDirectory caches registries within the ttl but always re-fetches states", async () => {
  const fixture = c212Fixture();
  const client = fakeHaClient(fixture);
  let now = 0;
  const directory = new CameraControlsDirectory({ getClient: () => client, now: () => now, ttlMs: 1000 });

  await directory.discover("camera.jp1_sd_stream");
  assert.equal(client.calls.entities, 1);
  assert.equal(client.calls.devices, 1);
  assert.equal(client.calls.states, 1);

  now = 500; // still within the ttl
  await directory.discover("camera.jp1_sd_stream");
  assert.equal(client.calls.entities, 1, "registries must not be re-fetched within the ttl");
  assert.equal(client.calls.devices, 1);
  assert.equal(client.calls.states, 2, "states must be fetched fresh on every discover()");

  now = 1500; // past the ttl
  await directory.discover("camera.jp1_sd_stream");
  assert.equal(client.calls.entities, 2, "registries must be re-fetched once the ttl elapses");
  assert.equal(client.calls.devices, 2);
});

test("CameraControlsDirectory.discover resolves ok:false instead of throwing when getClient returns null", async () => {
  const directory = new CameraControlsDirectory({ getClient: () => null });

  const result = await directory.discover("camera.jp1_sd_stream");
  assert.equal(result.ok, false);
  assert.deepEqual(result.controls, []);
});

test("CameraControlsDirectory.ptzButtons returns the four button ids, fetching states at most once per ttl", async () => {
  const fixture = c212Fixture();
  const client = fakeHaClient(fixture);
  let now = 0;
  const directory = new CameraControlsDirectory({ getClient: () => client, now: () => now, ttlMs: 1000 });

  const buttons = await directory.ptzButtons("camera.jp1_sd_stream");
  now = 500;
  await directory.ptzButtons("camera.jp1_sd_stream");

  assert.deepEqual(buttons, {
    up: "button.jp1_move_up",
    down: "button.jp1_move_down",
    left: "button.jp1_move_left",
    right: "button.jp1_move_right",
  });
  assert.equal(client.calls.states, 1, "a second press within the ttl must not wait on get_states");
});

// --- discoverPresence / CameraControlsDirectory#presenceSensor -----------
//
// A real Tapo C212 ("dev-c212") carries, beside its camera.jp1_sd_stream
// entity, three binary_sensor entities on the same device, all
// device_class "motion" in Home Assistant's states:
//   binary_sensor.tapo_camera_jp1_person_detection      "Person Detection"
//   binary_sensor.tapo_camera_jp1_cell_motion_detection "Cell Motion Detection"
//   binary_sensor.tapo_camera_jp1_motion_alarm          "Motion Alarm"
// In real HA the person sensor pulses: "on" for about a second per
// detection, then back "off" - irrelevant to discovery, which only reads
// the registry and (for the motion fallback) device_class, never state.

function presenceEntity(entity_id, original_name, extra = {}) {
  return { entity_id, device_id: "dev-c212", original_name, name: null, disabled_by: null, ...extra };
}

test("presence: with all three binary sensors, the person sensor wins even when the motion ones are registered first", async () => {
  const entityRegistry = [
    { entity_id: "camera.jp1_sd_stream", device_id: "dev-c212", original_name: "SD Stream", name: null, disabled_by: null },
    presenceEntity("binary_sensor.tapo_camera_jp1_cell_motion_detection", "Cell Motion Detection"),
    presenceEntity("binary_sensor.tapo_camera_jp1_motion_alarm", "Motion Alarm"),
    presenceEntity("binary_sensor.tapo_camera_jp1_person_detection", "Person Detection"),
  ];
  const deviceRegistry = [{ id: "dev-c212", name: "JP1", manufacturer: "TP-Link", model: "C212" }];
  const states = [
    state("camera.jp1_sd_stream", "idle"),
    state("binary_sensor.tapo_camera_jp1_cell_motion_detection", "off", { device_class: "motion" }),
    state("binary_sensor.tapo_camera_jp1_motion_alarm", "off", { device_class: "motion" }),
    state("binary_sensor.tapo_camera_jp1_person_detection", "off", { device_class: "motion" }),
  ];

  const result = await discoverCameraControls({ entityRegistry, deviceRegistry, states, entityId: "camera.jp1_sd_stream" });

  assert.equal(result.ok, true);
  assert.deepEqual(result.presence, { entityId: "binary_sensor.tapo_camera_jp1_person_detection", kind: "person" });
});

test("presence: only the two motion sensors present yields kind:motion", async () => {
  const entityRegistry = [
    { entity_id: "camera.jp1_sd_stream", device_id: "dev-c212", original_name: "SD Stream", name: null, disabled_by: null },
    presenceEntity("binary_sensor.tapo_camera_jp1_cell_motion_detection", "Cell Motion Detection"),
    presenceEntity("binary_sensor.tapo_camera_jp1_motion_alarm", "Motion Alarm"),
  ];
  const deviceRegistry = [{ id: "dev-c212", name: "JP1", manufacturer: "TP-Link", model: "C212" }];
  const states = [
    state("camera.jp1_sd_stream", "idle"),
    state("binary_sensor.tapo_camera_jp1_cell_motion_detection", "off", { device_class: "motion" }),
    state("binary_sensor.tapo_camera_jp1_motion_alarm", "off", { device_class: "motion" }),
  ];

  const result = await discoverCameraControls({ entityRegistry, deviceRegistry, states, entityId: "camera.jp1_sd_stream" });

  assert.equal(result.presence.kind, "motion");
});

test("presence: a non-motion binary sensor is ignored, and device_class alone (no name match) still finds a motion sensor", async () => {
  const entityRegistry = [
    { entity_id: "camera.jp1_sd_stream", device_id: "dev-c212", original_name: "SD Stream", name: null, disabled_by: null },
    presenceEntity("binary_sensor.jp1_door", "Door"),
  ];
  const deviceRegistry = [{ id: "dev-c212", name: "JP1", manufacturer: "TP-Link", model: "C212" }];
  const doorStates = [state("camera.jp1_sd_stream", "idle"), state("binary_sensor.jp1_door", "off", { device_class: "door" })];

  const doorOnly = await discoverCameraControls({ entityRegistry, deviceRegistry, states: doorStates, entityId: "camera.jp1_sd_stream" });
  assert.equal(doorOnly.presence, null, "a door contact must not be picked up as presence");

  const entityRegistry2 = [
    { entity_id: "camera.jp1_sd_stream", device_id: "dev-c212", original_name: "SD Stream", name: null, disabled_by: null },
    presenceEntity("binary_sensor.jp1_occupancy", "Occupancy"),
  ];
  const occupancyStates = [
    state("camera.jp1_sd_stream", "idle"),
    state("binary_sensor.jp1_occupancy", "off", { device_class: "motion" }),
  ];
  const byDeviceClass = await discoverCameraControls({
    entityRegistry: entityRegistry2,
    deviceRegistry,
    states: occupancyStates,
    entityId: "camera.jp1_sd_stream",
  });
  assert.deepEqual(byDeviceClass.presence, { entityId: "binary_sensor.jp1_occupancy", kind: "motion" });
});

test("presence: a disabled person sensor is skipped, and a person sensor on a different device is not picked up", async () => {
  const entityRegistry = [
    { entity_id: "camera.jp1_sd_stream", device_id: "dev-c212", original_name: "SD Stream", name: null, disabled_by: null },
    presenceEntity("binary_sensor.tapo_camera_jp1_person_detection", "Person Detection", { disabled_by: "user" }),
    presenceEntity("binary_sensor.tapo_camera_jp1_cell_motion_detection", "Cell Motion Detection"),
    // A person sensor that belongs to a different device entirely.
    { entity_id: "binary_sensor.other_cam_person_detection", device_id: "dev-other", original_name: "Person Detection", name: null, disabled_by: null },
  ];
  const deviceRegistry = [
    { id: "dev-c212", name: "JP1", manufacturer: "TP-Link", model: "C212" },
    { id: "dev-other", name: "Other Cam", manufacturer: "TP-Link", model: "C212" },
  ];
  const states = [
    state("camera.jp1_sd_stream", "idle"),
    state("binary_sensor.tapo_camera_jp1_person_detection", "off", { device_class: "motion" }),
    state("binary_sensor.tapo_camera_jp1_cell_motion_detection", "off", { device_class: "motion" }),
    state("binary_sensor.other_cam_person_detection", "off", { device_class: "motion" }),
  ];

  const result = await discoverCameraControls({ entityRegistry, deviceRegistry, states, entityId: "camera.jp1_sd_stream" });

  assert.equal(result.presence.kind, "motion", "the disabled person sensor must not win, and the other device's person sensor must not be borrowed");
  assert.equal(result.presence.entityId, "binary_sensor.tapo_camera_jp1_cell_motion_detection");
});

test("presence: an unknown camera entity id yields ok:false and presence:null", async () => {
  const result = await discoverCameraControls({
    entityRegistry: [],
    deviceRegistry: [],
    states: [],
    entityId: "camera.does_not_exist",
  });

  assert.equal(result.ok, false);
  assert.equal(result.presence, null);
});

test("CameraControlsDirectory#presenceSensor returns the person sensor, reusing the states snapshot within the ttl", async () => {
  const entityRegistry = [
    { entity_id: "camera.jp1_sd_stream", device_id: "dev-c212", original_name: "SD Stream", name: null, disabled_by: null },
    presenceEntity("binary_sensor.tapo_camera_jp1_cell_motion_detection", "Cell Motion Detection"),
    presenceEntity("binary_sensor.tapo_camera_jp1_motion_alarm", "Motion Alarm"),
    presenceEntity("binary_sensor.tapo_camera_jp1_person_detection", "Person Detection"),
  ];
  const deviceRegistry = [{ id: "dev-c212", name: "JP1", manufacturer: "TP-Link", model: "C212" }];
  const client = fakeHaClient({ entityRegistry, deviceRegistry, states: [] });
  const directory = new CameraControlsDirectory({ getClient: () => client });

  const sensor = await directory.presenceSensor("camera.jp1_sd_stream");
  await directory.presenceSensor("camera.jp1_sd_stream");

  assert.deepEqual(sensor, { entityId: "binary_sensor.tapo_camera_jp1_person_detection", kind: "person" });
  assert.equal(client.calls.states, 1, "presenceSensor must reuse the states snapshot within the ttl");
});

// --- renamed entities: a dead duplicate beside every live one ---------------
//
// The venue's JP 1 C212, as Home Assistant really holds it: tapo_control
// renamed its entity ids (button.jp1_move_up -> button.tapo_camera_jp_1_tapo_
// move_up), and the old registry entries stayed on the SAME device, restored
// as "unavailable". The dead ids are shorter and registered first, so every
// name-based tie-break used to pick them - the pad pressed a dead button and
// the panel greyed out privacy/LED/speaker. The live move buttons read
// "unknown" because nobody has pressed them yet; that is alive, not dead.

function renamedFixture() {
  const entity = (entity_id, original_name) => ({ entity_id, device_id: "dev-jp1", original_name, name: null, disabled_by: null });
  const entityRegistry = [
    entity("camera.jp1_hd_stream", "HD Stream"),
    entity("button.jp1_move_up", "Move Up"),
    entity("button.jp1_move_down", "Move Down"),
    entity("button.jp1_move_left", "Move Left"),
    entity("button.jp1_move_right", "Move Right"),
    entity("switch.jp1_privacy", "Privacy"),
    entity("number.jp1_speaker_volume", "Speaker volume"),
    entity("switch.jp1_microphone_mute", "Microphone - Mute"),
    entity("number.jp1_microphone_volume", "Microphone volume"),
    entity("binary_sensor.jp1_person_detection", "Person Detection"),
    entity("button.tapo_camera_jp_1_tapo_move_up", "Move Up"),
    entity("button.tapo_camera_jp_1_tapo_move_down", "Move Down"),
    entity("button.tapo_camera_jp_1_tapo_move_left", "Move Left"),
    entity("button.tapo_camera_jp_1_tapo_move_right", "Move Right"),
    entity("switch.tapo_camera_jp_1_tapo_privacy", "Privacy"),
    entity("number.tapo_camera_jp_1_tapo_speaker_volume", "Speaker volume"),
    entity("switch.tapo_camera_jp_1_tapo_microphone_mute", "Microphone - Mute"),
    entity("number.tapo_camera_jp_1_tapo_microphone_volume", "Microphone volume"),
    entity("binary_sensor.tapo_camera_jp_1_tapo_person_detection", "Person Detection"),
  ];
  const states = [
    state("camera.jp1_hd_stream", "idle"),
    ...entityRegistry
      .filter((e) => e.entity_id.includes(".jp1_") && !e.entity_id.startsWith("camera."))
      .map((e) => state(e.entity_id, "unavailable", { restored: true })),
    state("button.tapo_camera_jp_1_tapo_move_up", "unknown"),
    state("button.tapo_camera_jp_1_tapo_move_down", "unknown"),
    state("button.tapo_camera_jp_1_tapo_move_left", "unknown"),
    state("button.tapo_camera_jp_1_tapo_move_right", "unknown"),
    state("switch.tapo_camera_jp_1_tapo_privacy", "off"),
    state("number.tapo_camera_jp_1_tapo_speaker_volume", "100", { min: 0, max: 100, step: 1 }),
    state("switch.tapo_camera_jp_1_tapo_microphone_mute", "off"),
    state("number.tapo_camera_jp_1_tapo_microphone_volume", "80", { min: 0, max: 100, step: 1 }),
    state("binary_sensor.tapo_camera_jp_1_tapo_person_detection", "off", { device_class: "motion" }),
  ];
  const deviceRegistry = [{ id: "dev-jp1", name: "JP 1 TAPO", manufacturer: "TP-Link", model: "C212" }];
  return { entityRegistry, deviceRegistry, states };
}

test("renamed entities: the live duplicate wins every control, PTZ and presence over the shorter dead id", async () => {
  const fixture = renamedFixture();
  const result = await discoverCameraControls({ ...fixture, entityId: "camera.jp1_hd_stream" });

  assert.equal(result.ok, true);
  assert.deepEqual(result.ptz, {
    kind: "buttons",
    buttons: {
      up: "button.tapo_camera_jp_1_tapo_move_up",
      down: "button.tapo_camera_jp_1_tapo_move_down",
      left: "button.tapo_camera_jp_1_tapo_move_left",
      right: "button.tapo_camera_jp_1_tapo_move_right",
    },
  });
  const byKey = Object.fromEntries(result.controls.map((c) => [c.key, c]));
  assert.equal(byKey.privacy.entityId, "switch.tapo_camera_jp_1_tapo_privacy");
  assert.equal(byKey.privacy.unavailable, false);
  assert.equal(byKey.privacy.state, false);
  assert.equal(byKey.speaker.entityId, "number.tapo_camera_jp_1_tapo_speaker_volume");
  assert.equal(byKey.speaker.state, 100);
  assert.equal(byKey.microphone.entityId, "number.tapo_camera_jp_1_tapo_microphone_volume");
  assert.equal(byKey.microphone.muteEntityId, "switch.tapo_camera_jp_1_tapo_microphone_mute");
  assert.equal(byKey.microphone.state, 80);
  assert.deepEqual(result.presence, { entityId: "binary_sensor.tapo_camera_jp_1_tapo_person_detection", kind: "person" });
});

test("renamed entities: when every duplicate is dead, the old shortest-id choice still stands", async () => {
  const fixture = renamedFixture();
  const states = fixture.states.map((s) => (s.entity_id.startsWith("camera.") ? s : state(s.entity_id, "unavailable")));
  const result = await discoverCameraControls({ ...fixture, states, entityId: "camera.jp1_hd_stream" });

  const privacy = result.controls.find((c) => c.key === "privacy");
  assert.equal(privacy.entityId, "switch.jp1_privacy");
  assert.equal(privacy.unavailable, true);
  assert.equal(result.ptz.buttons.up, "button.jp1_move_up");
});

test("renamed entities: with no states at all, discovery falls back to registry order and shortest id", async () => {
  const fixture = renamedFixture();
  const result = await discoverCameraControls({ ...fixture, states: [], entityId: "camera.jp1_hd_stream" });

  assert.equal(result.ptz.buttons.right, "button.jp1_move_right");
  assert.equal(result.controls.find((c) => c.key === "privacy").entityId, "switch.jp1_privacy");
});

test("CameraControlsDirectory.ptzButtons picks the live buttons, and a failed get_states falls back without throwing", async () => {
  const fixture = renamedFixture();
  const client = fakeHaClient(fixture);
  const directory = new CameraControlsDirectory({ getClient: () => client });
  assert.equal((await directory.ptzButtons("camera.jp1_hd_stream")).right, "button.tapo_camera_jp_1_tapo_move_right");

  const failing = { ...fakeHaClient(fixture), getStates: async () => { throw new Error("socket closed"); } };
  const fallback = new CameraControlsDirectory({ getClient: () => failing });
  assert.equal((await fallback.ptzButtons("camera.jp1_hd_stream")).right, "button.jp1_move_right");
});
