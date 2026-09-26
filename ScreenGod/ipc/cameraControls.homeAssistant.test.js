// The image/night-vision/audio/preset controls and the settings read
// (cameraControl, cameraControlState) reach a Foscam directly over its CGI
// API, so they need the camera's own address and password. A Home Assistant
// camera has neither on this machine. In 2.0.3, clicking one of those tiles
// in the grid answered "Enter the camera password before testing", because
// the password lookup builds a MediaMTX path and a Home Assistant camera
// never has one; resolveDevice's Home Assistant guard in
// ipc/cameraHandlers.js fixed that to a plain "Not available" answer instead.
//
// Pan/tilt (ptzCommand) is different: Home Assistant's foscam.ptz service
// gives it a real equivalent (camera/homeAssistantPtz.js), so it no longer
// hits that guard at all for a movement or a stop - it routes through the
// injected `haPtz` controller instead. These tests pin that routing with a
// fake controller (no real network, ever), and pin that the CONTROLS panel
// (cameraControl / cameraControlState) still answers "not available" for a
// Home Assistant camera, since mirror/flip/night-vision/presets etc. have no
// Home Assistant equivalent. A MediaMTX camera without a password still gets
// the password message either way, so the fix did not quietly change what a
// real Foscam reports.

const test = require("node:test");
const assert = require("node:assert/strict");

const { ptzCommand, cameraControl, cameraControlState, cameraSettingsList, cameraSettingSet, TEST_RESULTS } = require("./cameraHandlers.js");

// Just enough of CameraService for resolveDevice(): a room's store that can
// hand back one camera. buildMediaMtxPaths() is what the password lookup
// calls, so a Home Assistant camera that reached it would show up as a call.
function serviceWith(camera) {
  const calls = { buildMediaMtxPaths: 0 };
  const config = { enabled: true, cameras: [camera] };
  const store = {
    ensureLoaded: () => config,
    getCamera: (id) => (id === camera.id ? camera : null),
    buildMediaMtxPaths: () => {
      calls.buildMediaMtxPaths += 1;
      return { paths: {}, cameras: [{ id: camera.id, subPathName: "cam-x-sub", error: null }] };
    },
    isServiceEnabled: () => true,
  };
  return { service: { storeFor: () => store }, calls };
}

// A fake camera/homeAssistantPtz.js controller. It never opens a socket and
// never touches Home Assistant - it just records what ptzCommand asked it to
// do, so these tests can assert on the ROUTING without depending on the
// controller's own timing (that lives in homeAssistantPtz.test.js).
function fakeHaPtz(moveResult = { ok: true }) {
  const calls = { move: [], stop: [] };
  return {
    calls,
    move: async (entityId, action) => {
      calls.move.push({ entityId, action });
      return moveResult;
    },
    stop: (entityId) => {
      calls.stop.push(entityId);
    },
  };
}

const homeAssistantCamera = {
  id: "jp-4",
  name: "JP 4",
  enabled: true,
  source: "homeassistant",
  haEntityId: "camera.jackpot_jp_4",
  host: null,
};

const room = { id: "jackpot" };

for (const [label, call] of [
  ["a camera control", (service) => cameraControl(service, room, "jp-4", "mirror", true)],
  ["reading the control state", (service) => cameraControlState(service, room, "jp-4")],
]) {
  test(`${label} on a Home Assistant camera says the controls do not apply, not that a password is missing`, async () => {
    const { service, calls } = serviceWith(homeAssistantCamera);
    const result = await call(service);

    assert.equal(result.ok, false);
    assert.match(result.error, /available for Home Assistant cameras/);
    assert.doesNotMatch(result.error, /password/i);
    assert.equal(calls.buildMediaMtxPaths, 0, "a Home Assistant camera must never reach the MediaMTX password lookup");
  });
}

test("pan/tilt on a Home Assistant camera calls the Home Assistant service, not a Foscam CGI request", async () => {
  const { service, calls } = serviceWith(homeAssistantCamera);
  const haPtz = fakeHaPtz();

  const result = await ptzCommand(service, room, "jp-4", "up", haPtz);

  assert.equal(result.ok, true);
  assert.deepEqual(haPtz.calls.move, [{ entityId: "camera.jackpot_jp_4", action: "up" }]);
  assert.equal(calls.buildMediaMtxPaths, 0, "a Home Assistant camera must never reach the MediaMTX password lookup");
});

test("stop on a Home Assistant camera cancels the controller's repeat instead of sending a CGI stop", async () => {
  const { service } = serviceWith(homeAssistantCamera);
  const haPtz = fakeHaPtz();

  const result = await ptzCommand(service, room, "jp-4", "stop", haPtz);

  assert.equal(result.ok, true);
  assert.deepEqual(haPtz.calls.stop, ["camera.jackpot_jp_4"]);
  assert.equal(haPtz.calls.move.length, 0);
});

test("a pad action with no Home Assistant equivalent still says the controls do not apply", async () => {
  const { service } = serviceWith(homeAssistantCamera);
  const haPtz = fakeHaPtz();

  const result = await ptzCommand(service, room, "jp-4", "reset", haPtz);

  assert.equal(result.ok, false);
  assert.match(result.error, /available for Home Assistant cameras/);
  assert.equal(haPtz.calls.move.length, 0);
  assert.equal(haPtz.calls.stop.length, 0);
});

test("a failed Home Assistant nudge is reported back, not swallowed", async () => {
  const { service } = serviceWith(homeAssistantCamera);
  const haPtz = fakeHaPtz({ ok: false, error: "Home Assistant is not connected." });

  const result = await ptzCommand(service, room, "jp-4", "left", haPtz);

  assert.equal(result.ok, false);
  assert.match(result.error, /Home Assistant/);
});

test("pan/tilt on a Home Assistant camera with no controller available fails instead of throwing", async () => {
  const { service } = serviceWith(homeAssistantCamera);

  const result = await ptzCommand(service, room, "jp-4", "up", undefined);

  assert.equal(result.ok, false);
  assert.match(result.error, /Home Assistant/);
});

test("a MediaMTX camera with no stored password still reports the password message", async () => {
  const { service } = serviceWith({
    id: "jp-1",
    name: "JP 1",
    enabled: true,
    source: "mediamtx",
    host: "192.168.178.36",
    rtspPort: 88,
    username: "Admin",
  });

  const result = await cameraControlState(service, room, "jp-1");
  assert.equal(result.ok, false);
  assert.equal(result.error, TEST_RESULTS.noPassword);
});

// A fake camera/homeAssistantCameraControls.js CameraControlsDirectory: no
// real registries or states, just a canned discover() result so
// cameraSettingsList/cameraSettingSet can be tested without a live Home
// Assistant connection.
function fakeDirectory(discoverResult) {
  const calls = { discover: [] };
  return {
    calls,
    discover: async (entityId) => {
      calls.discover.push(entityId);
      return discoverResult;
    },
  };
}

// A fake HomeAssistantClient exposing just callService, the only method
// cameraSettingSet uses once it has a plan.
function fakeHaClient(outcome = { ok: true }) {
  const calls = [];
  return {
    calls,
    callService: (domain, service, data) => {
      calls.push({ domain, service, data });
      return outcome.ok ? Promise.resolve() : Promise.reject(new Error(outcome.error || "boom"));
    },
  };
}

test("cameraSettingsList strips entityId and muteEntityId before the controls reach the renderer", async () => {
  const { service } = serviceWith(homeAssistantCamera);
  const directory = fakeDirectory({
    ok: true,
    deviceName: "JP1",
    controls: [
      { key: "privacy", label: "Privacy mode", kind: "toggle", entityId: "switch.jp1_privacy", domain: "switch", state: false, unavailable: false },
      {
        key: "microphone",
        label: "Microphone",
        kind: "toggle+slider",
        entityId: "number.jp1_microphone_volume",
        muteEntityId: "switch.jp1_microphone_mute",
        domain: "number",
        state: 0,
        level: 80,
        min: 0,
        max: 100,
        step: 1,
        unavailable: false,
      },
    ],
    ptz: null,
  });

  const result = await cameraSettingsList(service, room, "jp-4", directory);

  assert.equal(result.ok, true);
  assert.equal(result.controls.length, 2);
  for (const control of result.controls) {
    assert.equal("entityId" in control, false, "entityId must never reach the renderer");
    assert.equal("muteEntityId" in control, false, "muteEntityId must never reach the renderer");
  }
  assert.deepEqual(result.controls.find((c) => c.key === "microphone"), {
    key: "microphone",
    label: "Microphone",
    kind: "toggle+slider",
    domain: "number",
    state: 0,
    level: 80,
    min: 0,
    max: 100,
    step: 1,
    unavailable: false,
  });
});

test("cameraSettingSet with an unknown key fails without ever calling Home Assistant", async () => {
  const { service } = serviceWith(homeAssistantCamera);
  const directory = fakeDirectory({ ok: true, deviceName: "JP1", controls: [], ptz: null });
  const client = fakeHaClient();

  const result = await cameraSettingSet(service, room, "jp-4", "bogus-key", true, directory, () => client);

  assert.equal(result.ok, false);
  assert.equal(client.calls.length, 0);
});

test("cameraSettingSet with a known key runs the planned calls in order through the client", async () => {
  const { service } = serviceWith(homeAssistantCamera);
  const directory = fakeDirectory({
    ok: true,
    deviceName: "JP1",
    controls: [
      {
        key: "microphone",
        label: "Microphone",
        kind: "toggle+slider",
        entityId: "number.jp1_microphone_volume",
        muteEntityId: "switch.jp1_microphone_mute",
        domain: "number",
        state: 80,
        min: 0,
        max: 100,
        step: 1,
        unavailable: false,
      },
    ],
    ptz: null,
  });
  const client = fakeHaClient();

  const result = await cameraSettingSet(service, room, "jp-4", "microphone", 60, directory, () => client);

  assert.equal(result.ok, true);
  assert.deepEqual(client.calls, [
    { domain: "switch", service: "turn_off", data: { entity_id: "switch.jp1_microphone_mute" } },
    { domain: "number", service: "set_value", data: { entity_id: "number.jp1_microphone_volume", value: 60 } },
  ]);
});

test("cameraSettingSet reports a callService rejection instead of throwing", async () => {
  const { service } = serviceWith(homeAssistantCamera);
  const directory = fakeDirectory({
    ok: true,
    deviceName: "JP1",
    controls: [{ key: "privacy", label: "Privacy mode", kind: "toggle", entityId: "switch.jp1_privacy", domain: "switch", state: false, unavailable: false }],
    ptz: null,
  });
  const client = fakeHaClient({ ok: false, error: "Home Assistant said no." });

  const result = await cameraSettingSet(service, room, "jp-4", "privacy", true, directory, () => client);

  assert.equal(result.ok, false);
  assert.match(result.error, /Home Assistant said no\./);
});

test("cameraSettingsList on a MediaMTX camera fails instead of listing controls", async () => {
  const { service } = serviceWith({
    id: "jp-1",
    name: "JP 1",
    enabled: true,
    source: "mediamtx",
    host: "192.168.178.36",
    rtspPort: 88,
    username: "Admin",
  });
  const directory = fakeDirectory({ ok: true, deviceName: "JP1", controls: [], ptz: null });

  const result = await cameraSettingsList(service, room, "jp-1", directory);

  assert.equal(result.ok, false);
  assert.deepEqual(result.controls, []);
  assert.equal(directory.calls.discover.length, 0, "a non-Home-Assistant camera must never reach discover()");
});

test("cameraSettingsList and cameraSettingSet fail instead of throwing when there is no directory", async () => {
  const { service } = serviceWith(homeAssistantCamera);

  const listResult = await cameraSettingsList(service, room, "jp-4", null);
  assert.equal(listResult.ok, false);

  const setResult = await cameraSettingSet(service, room, "jp-4", "privacy", true, null, () => fakeHaClient());
  assert.equal(setResult.ok, false);
});
