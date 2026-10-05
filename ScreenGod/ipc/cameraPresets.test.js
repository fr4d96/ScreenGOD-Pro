// cameraPresetList / cameraPreset in ipc/cameraHandlers.js - the channels
// behind a camera tile's Presets button. A fake directory and a fake Home
// Assistant client stand in for the real ones, so nothing here opens a
// connection; the direct-Foscam path is covered as far as its refusal for a
// camera with no stored password.

const test = require("node:test");
const assert = require("node:assert/strict");

const { cameraPresetList, cameraPreset } = require("./cameraHandlers.js");

function serviceWith(camera) {
  const store = {
    ensureLoaded: () => ({ enabled: true, cameras: [camera] }),
    getCamera: (id) => (id === camera.id ? camera : null),
    buildMediaMtxPaths: () => ({ paths: {}, cameras: [{ id: camera.id, subPathName: "cam-x-sub", error: null }] }),
    isServiceEnabled: () => true,
  };
  return { storeFor: () => store };
}

const tapo = {
  id: "jp-1-tapo",
  name: "JP 1 Tapo",
  enabled: true,
  source: "homeassistant",
  haEntityId: "camera.jp_1_hd_stream",
  host: null,
};

const room = { id: "jackpot" };

const livePresets = {
  entityId: "select.jp_1_move_to_preset",
  cameraEntityId: "camera.jp_1_hd_stream",
  names: ["Viewpoint 1", "Viewpoint 2"],
  unavailable: false,
  canSave: true,
  canDelete: true,
};

function directoryWith(presets, { ok = true, error = "" } = {}) {
  const asked = [];
  return {
    asked,
    discover: async (entityId) => {
      asked.push(entityId);
      return ok ? { ok: true, controls: [], ptz: null, presence: null, presets } : { ok: false, error };
    },
  };
}

function fakeClient({ fail = false } = {}) {
  const calls = [];
  return {
    calls,
    callService: async (domain, service, data) => {
      calls.push({ domain, service, data });
      if (fail) throw new Error("Service not found");
    },
  };
}

test("a Tapo camera's list carries names and abilities, and never an entity id", async () => {
  const directory = directoryWith(livePresets);
  const result = await cameraPresetList(serviceWith(tapo), room, "jp-1-tapo", directory);
  assert.deepEqual(result, { ok: true, supported: true, names: ["Viewpoint 1", "Viewpoint 2"], canSave: true, canDelete: true });
  assert.deepEqual(directory.asked, ["camera.jp_1_hd_stream"]);
  assert.equal(JSON.stringify(result).includes("select."), false);
});

test("a Home Assistant camera with no presets, or unavailable ones, says why instead of listing nothing", async () => {
  const none = await cameraPresetList(serviceWith(tapo), room, "jp-1-tapo", directoryWith(null));
  assert.equal(none.ok, true);
  assert.equal(none.supported, false);
  assert.match(none.reason, /does not list presets/);

  const dead = await cameraPresetList(serviceWith(tapo), room, "jp-1-tapo", directoryWith({ ...livePresets, unavailable: true, names: [] }));
  assert.equal(dead.supported, false);
  assert.match(dead.reason, /unavailable/);
});

test("Home Assistant being unreachable is a failure, not an empty list", async () => {
  const result = await cameraPresetList(serviceWith(tapo), room, "jp-1-tapo", directoryWith(null, { ok: false, error: "Home Assistant is not connected." }));
  assert.equal(result.ok, false);
  assert.match(result.error, /not connected/);
});

test("going to a preset sends the planned select call through the client", async () => {
  const client = fakeClient();
  const result = await cameraPreset(serviceWith(tapo), room, "jp-1-tapo", "goto", "Viewpoint 1", directoryWith(livePresets), () => client);
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(client.calls, [
    { domain: "select", service: "select_option", data: { entity_id: "select.jp_1_move_to_preset", option: "Viewpoint 1" } },
  ]);
});

test("saving and deleting reach tapo_control on the camera entity", async () => {
  const client = fakeClient();
  await cameraPreset(serviceWith(tapo), room, "jp-1-tapo", "save", "Safe", directoryWith(livePresets), () => client);
  await cameraPreset(serviceWith(tapo), room, "jp-1-tapo", "delete", "Viewpoint 2", directoryWith(livePresets), () => client);
  assert.deepEqual(client.calls, [
    { domain: "tapo_control", service: "save_preset", data: { entity_id: "camera.jp_1_hd_stream", name: "Safe" } },
    { domain: "tapo_control", service: "delete_preset", data: { entity_id: "camera.jp_1_hd_stream", preset: "Viewpoint 2" } },
  ]);
});

test("an unknown action or an unlisted name never reaches Home Assistant", async () => {
  const client = fakeClient();
  const unknown = await cameraPreset(serviceWith(tapo), room, "jp-1-tapo", "reboot", "Viewpoint 1", directoryWith(livePresets), () => client);
  const unlisted = await cameraPreset(serviceWith(tapo), room, "jp-1-tapo", "goto", "Nowhere", directoryWith(livePresets), () => client);
  assert.equal(unknown.ok, false);
  assert.equal(unlisted.ok, false);
  assert.equal(client.calls.length, 0);
});

test("a Home Assistant refusal is reported back, not thrown", async () => {
  const result = await cameraPreset(serviceWith(tapo), room, "jp-1-tapo", "goto", "Viewpoint 1", directoryWith(livePresets), () => fakeClient({ fail: true }));
  assert.equal(result.ok, false);
  assert.match(result.error, /Service not found/);
});

test("a direct Foscam with no stored password gets the password message, not a preset list", async () => {
  const foscam = { id: "pow-1", name: "POW 1", enabled: true, source: "mediamtx", host: "192.168.178.43", rtspPort: 88, username: "Admin" };
  const list = await cameraPresetList(serviceWith(foscam), room, "pow-1", null);
  const go = await cameraPreset(serviceWith(foscam), room, "pow-1", "goto", "Door", null, null);
  assert.equal(list.ok, false);
  assert.equal(go.ok, false);
  assert.match(list.error, /password/i);
});
