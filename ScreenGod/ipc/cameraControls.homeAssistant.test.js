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

const { ptzCommand, cameraControl, cameraControlState, TEST_RESULTS } = require("./cameraHandlers.js");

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
