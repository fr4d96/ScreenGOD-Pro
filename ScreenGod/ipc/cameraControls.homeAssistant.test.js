// Pan/tilt and the camera controls reach a Foscam directly over its CGI API, so
// they need the camera's own address and password. A Home Assistant camera has
// neither on this machine. In 2.0.3, clicking one of those tiles in the grid
// answered "Enter the camera password before testing", because the password
// lookup builds a MediaMTX path and a Home Assistant camera never has one.
//
// These pin the operator-facing answer: a plain statement that the controls do
// not apply, with no mention of a password - and they check that a MediaMTX
// camera without a password still gets the password message, so the fix did
// not quietly change what a real Foscam reports.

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
  ["pan/tilt", (service) => ptzCommand(service, room, "jp-4", "up")],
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
