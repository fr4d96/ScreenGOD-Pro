// The camera wall decides whether to tear a tile down and reconnect it from the
// status it polls (control_section/cameras.js signatureOf). A Home Assistant
// tile's WebRTC session is bound to one entity when it connects, so the status
// has to say which entity - and which source - each camera uses. Without that,
// picking a different Home Assistant camera for a tile saved correctly but the
// tile kept playing the old camera until the page was reloaded (2.0.4).

const test = require("node:test");
const assert = require("node:assert/strict");

const { getCameraStatus } = require("./cameraHandlers.js");

function serviceReporting(cameras) {
  return { getStatus: () => ({ state: "online", lastError: null, cameras }) };
}

test("camera status says where each camera's picture comes from", () => {
  const status = getCameraStatus(
    serviceReporting([
      { id: "jp-4", name: "JP 4", enabled: true, state: "connecting", source: "homeassistant", haEntityId: "camera.jackpot_jp_2" },
      { id: "gh-1", name: "GH 1", enabled: true, state: "online", source: "mediamtx", haEntityId: null },
    ]),
    null
  );

  const byId = Object.fromEntries(status.cameras.map((camera) => [camera.id, camera]));
  assert.equal(byId["jp-4"].source, "homeassistant");
  assert.equal(byId["jp-4"].haEntityId, "camera.jackpot_jp_2");
  assert.equal(byId["gh-1"].source, "mediamtx");
  assert.equal(byId["gh-1"].haEntityId, null);
});

test("a camera stored before sources existed is reported as mediamtx", () => {
  const status = getCameraStatus(serviceReporting([{ id: "gh-1", name: "GH 1", enabled: true, state: "online" }]), null);
  assert.equal(status.cameras[0].source, "mediamtx");
  assert.equal(status.cameras[0].haEntityId, null);
});

test("switching a tile's Home Assistant camera changes what the status reports", () => {
  const report = (entity) =>
    getCameraStatus(
      serviceReporting([{ id: "jp-4", name: "JP 4", enabled: true, state: "connecting", source: "homeassistant", haEntityId: entity }]),
      null
    ).cameras[0];

  // Same id, name and enabled flag - the only difference is the camera behind
  // the tile, and that is exactly the change the wall has to be able to see.
  assert.notDeepEqual(report("camera.jackpot_jp_4"), report("camera.jackpot_jp_2"));
});

// The wall builds its tiles from this status, not from get-cameras - so a
// rotation the store saved but the status dropped showed every camera upright.
test("camera status carries each camera's rotation, defaulting to 0", () => {
  const status = getCameraStatus(
    serviceReporting([
      { id: "jp-1", name: "JP 1", enabled: true, state: "online", source: "homeassistant", rotation: 90 },
      { id: "gh-1", name: "GH 1", enabled: true, state: "online" },
    ]),
    null
  );
  const byId = Object.fromEntries(status.cameras.map((camera) => [camera.id, camera]));
  assert.equal(byId["jp-1"].rotation, 90);
  assert.equal(byId["gh-1"].rotation, 0);
});
