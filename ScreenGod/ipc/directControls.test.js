// Direct controls on a Home Assistant camera: the camera's own address and
// login, kept beside its Home Assistant entity, so the controls Home
// Assistant's Foscam integration lacks - presets, cruise, mirror/flip, night
// vision, recentre - can reach the camera's CGI API (ipc/cameraHandlers.js
// resolveControlDevice). Pan/tilt must keep going through Home Assistant.
//
// The camera here is a tiny HTTP server on 127.0.0.1 that answers Foscam CGI
// the way the venue's FI9831Ws do, so the real request path, the real store
// and its real decryption call all run - only the OS keychain is stubbed.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

const { CameraConfigStore, validateCamera } = require("../camera/cameraConfigStore.js");
const handlers = require("./cameraHandlers.js");

// A fake Foscam. Records every command with the login it arrived with.
function startFakeFoscam({ presets = ["Door", "Safe"], presetResult = "0" } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://camera");
    const cmd = url.searchParams.get("cmd");
    seen.push({ cmd, usr: url.searchParams.get("usr"), pwd: url.searchParams.get("pwd"), name: url.searchParams.get("name") });
    if (url.searchParams.get("pwd") !== "cam-pass") {
      res.end("<CGI_Result><result>-2</result></CGI_Result>");
      return;
    }
    if (cmd === "getPTZPresetPointList") {
      const points = presets.map((p, i) => `<point${i}>${p}</point${i}>`).join("");
      res.end(`<CGI_Result><result>${presetResult}</result><cnt>${presets.length}</cnt>${points}</CGI_Result>`);
      return;
    }
    res.end("<CGI_Result><result>0</result></CGI_Result>");
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, seen }));
  });
}

function makeStore() {
  const roomFolder = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-direct-room-"));
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-direct-userdata-"));
  const store = new CameraConfigStore({
    userDataPath,
    room: { id: "gold", folderPath: roomFolder, ensureFolder: () => {} },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (plaintext) => Buffer.from(`enc:${plaintext}`),
      decryptString: (buffer) => buffer.toString().replace(/^enc:/, ""),
    },
  });
  store.ensureLoaded();
  return store;
}

const room = { id: "gold" };

// A directory that must never be asked: a camera with direct controls lists
// its presets from the camera, not from Home Assistant.
const untouchableDirectory = {
  discover: async () => {
    throw new Error("Home Assistant was asked for presets");
  },
};

async function setUp({ password = "cam-pass", withHost = true, foscam = {} } = {}) {
  const camera = await startFakeFoscam(foscam);
  const store = makeStore();
  const added = store.addCamera({
    name: "GH 1",
    source: "homeassistant",
    haEntityId: "camera.gold_heist_gh_1",
    ...(withHost ? { host: "127.0.0.1", httpPort: camera.port, username: "admin" } : {}),
    ...(password ? { password } : {}),
  });
  assert.equal(added.ok, true, JSON.stringify(added.errors));
  const service = { storeFor: () => store };
  return { camera, store, service, id: added.camera.id };
}

test("a Home Assistant camera with direct controls lists its presets from the camera itself", async (t) => {
  const { camera, service, id } = await setUp();
  t.after(() => camera.server.close());

  const result = await handlers.cameraPresetList(service, room, id, untouchableDirectory);

  assert.deepEqual(result, { ok: true, supported: true, names: ["Door", "Safe"], canSave: true, canDelete: true });
  assert.deepEqual(camera.seen.map((s) => [s.cmd, s.usr, s.pwd]), [["getPTZPresetPointList", "admin", "cam-pass"]]);
});

test("going to and saving a preset reach the camera with the stored login", async (t) => {
  const { camera, service, id } = await setUp();
  t.after(() => camera.server.close());

  assert.deepEqual(await handlers.cameraPreset(service, room, id, "goto", "Safe", untouchableDirectory, null), { ok: true });
  assert.deepEqual(await handlers.cameraPreset(service, room, id, "save", "Desk", untouchableDirectory, null), { ok: true });
  assert.deepEqual(
    camera.seen.map((s) => [s.cmd, s.name]),
    [
      ["ptzGotoPresetPoint", "Safe"],
      ["ptzAddPresetPoint", "Desk"],
    ]
  );
});

test("pan/tilt still goes through Home Assistant, while recentre goes to the camera", async (t) => {
  const { camera, service, id } = await setUp();
  t.after(() => camera.server.close());
  const moves = [];
  const haPtz = { move: async (entityId, action) => (moves.push([entityId, action]), { ok: true }), stop: () => {} };

  assert.deepEqual(await handlers.ptzCommand(service, room, id, "up", haPtz), { ok: true });
  assert.deepEqual(moves, [["camera.gold_heist_gh_1", "up"]]);
  assert.equal(camera.seen.length, 0, "a movement must not reach the camera directly");

  assert.deepEqual(await handlers.ptzCommand(service, room, id, "reset", haPtz), { ok: true });
  assert.deepEqual(camera.seen.map((s) => s.cmd), ["ptzReset"]);
});

test("the pad's controls panel reads the camera instead of saying the controls do not apply", async (t) => {
  const { camera, service, id } = await setUp();
  t.after(() => camera.server.close());

  const state = await handlers.cameraControlState(service, room, id);
  assert.equal(state.ok, true);
  assert.equal(state.supported.presets, true);
  assert.deepEqual(state.presets, ["Door", "Safe"]);
});

test("direct controls with no password on this machine say so, without falling back to Home Assistant", async (t) => {
  const { camera, service, id } = await setUp({ password: null });
  t.after(() => camera.server.close());

  const result = await handlers.cameraPresetList(service, room, id, untouchableDirectory);
  assert.equal(result.ok, false);
  assert.match(result.error, /password/i);
  assert.equal(camera.seen.length, 0);
});

test("Test on a Home Assistant camera checks the direct-controls login", async (t) => {
  const { camera, service, id } = await setUp();
  t.after(() => camera.server.close());

  const good = await handlers.testCamera(service, room, { id, source: "homeassistant", haEntityId: "camera.gold_heist_gh_1", host: "127.0.0.1", httpPort: camera.port, username: "admin" });
  assert.equal(good.ok, true, good.message);
  assert.match(good.message, /controls login works/);

  const wrong = await handlers.testCamera(service, room, { id, source: "homeassistant", haEntityId: "camera.gold_heist_gh_1", host: "127.0.0.1", httpPort: camera.port, username: "admin", password: "nope" });
  assert.equal(wrong.ok, false);
  assert.match(wrong.message, /username or password/);

  const noHost = await handlers.testCamera(service, room, { source: "homeassistant", haEntityId: "camera.gold_heist_gh_1", name: "X" });
  assert.equal(noHost.ok, false);
  assert.match(noHost.message, /Direct controls/);
});

test("a fixed camera that logs in but has no presets is a successful test with a note", async (t) => {
  const { camera, service, id } = await setUp({ foscam: { presetResult: "-8" } });
  t.after(() => camera.server.close());

  const result = await handlers.testCamera(service, room, { id, source: "homeassistant", haEntityId: "camera.gold_heist_gh_1", host: "127.0.0.1", httpPort: camera.port, username: "admin" });
  assert.equal(result.ok, true);
  assert.match(result.message, /no presets/);
});

test("a Home Assistant camera without an address has no direct controls, whatever else is sent", () => {
  const result = validateCamera({ name: "GH 2", source: "homeassistant", haEntityId: "camera.gh_2", username: "admin", httpPort: 88 });
  assert.equal(result.ok, true);
  assert.equal(result.camera.host, null);
  assert.equal(result.camera.username, null);
  assert.equal(result.camera.httpPort, null);
  assert.equal(result.camera.rtspPort, null);
});

test("an address without a username is refused, and a bad address or port is refused", () => {
  const base = { name: "GH 2", source: "homeassistant", haEntityId: "camera.gh_2" };
  assert.equal(validateCamera({ ...base, host: "192.168.178.36" }).ok, false);
  assert.equal(validateCamera({ ...base, host: "not a host!", username: "admin" }).ok, false);
  assert.equal(validateCamera({ ...base, host: "192.168.178.36", username: "admin", httpPort: 70000 }).ok, false);
  const ok = validateCamera({ ...base, host: "192.168.178.36", username: "admin" });
  assert.equal(ok.ok, true);
  assert.equal(ok.camera.host, "192.168.178.36");
  assert.equal(ok.camera.rtspPort, null, "the picture still comes from Home Assistant");
});

test("clearing the address removes direct controls and the stored password with them", async (t) => {
  const { camera, store, id } = await setUp();
  t.after(() => camera.server.close());
  assert.equal(store.hasPassword(id), true);

  const updated = store.updateCamera(id, { host: "" });
  assert.equal(updated.ok, true, JSON.stringify(updated.errors));
  assert.equal(updated.camera.host, null);
  assert.equal(store.hasPassword(id), false);
});

test("controlPassword refuses anything but a Home Assistant camera with direct controls", async (t) => {
  const { camera, store } = await setUp({ withHost: false, password: null });
  t.after(() => camera.server.close());
  const foscam = store.addCamera({ name: "POW 1", host: "192.168.178.43", rtspPort: 88, username: "admin", password: "x" });
  assert.equal(foscam.ok, true);
  assert.equal(store.controlPassword(foscam.camera.id).ok, false);
  assert.equal(store.controlPassword("gh-1").ok, false);
});
