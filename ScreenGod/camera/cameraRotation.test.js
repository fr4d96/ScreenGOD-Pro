// Coverage for the per-camera display `rotation` field (0/90/180/270).
//
// Rotation is cosmetic (a CSS transform on the room card), so the contract is
// lenient: a valid value persists, anything else silently becomes 0, and a bad
// value must never stop a camera from validating, saving or loading.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { CameraConfigStore, validateCamera } = require("./cameraConfigStore.js");

function record(overrides = {}) {
  return {
    name: "Front Door",
    host: "192.168.178.50",
    rtspPort: 554,
    username: "admin",
    ...overrides,
  };
}

function makeStore(folders = {}) {
  const roomFolder = folders.roomFolder || fs.mkdtempSync(path.join(os.tmpdir(), "screengod-rot-room-"));
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-rot-userdata-"));
  const store = new CameraConfigStore({
    userDataPath,
    room: { id: "jackpot", folderPath: roomFolder, ensureFolder: () => {} },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (plaintext) => Buffer.from(String(plaintext)),
      decryptString: () => "pw",
    },
  });
  store.ensureLoaded();
  return { store, roomFolder };
}

test("each valid rotation validates and is kept", () => {
  for (const deg of [0, 90, 180, 270]) {
    const result = validateCamera(record({ rotation: deg }));
    assert.equal(result.ok, true);
    assert.equal(result.camera.rotation, deg);
  }
  // A form may submit it as a string.
  assert.equal(validateCamera(record({ rotation: "270" })).camera.rotation, 270);
});

test("a missing rotation defaults to 0", () => {
  const result = validateCamera(record());
  assert.equal(result.ok, true);
  assert.equal(result.camera.rotation, 0);
});

test("garbage rotation defaults to 0, does not throw, and does not block validation", () => {
  for (const bad of ["left", 45, null, -90, 360, NaN, true, {}, []]) {
    let result;
    assert.doesNotThrow(() => {
      result = validateCamera(record({ rotation: bad }));
    });
    assert.equal(result.ok, true, `rotation ${String(bad)} must not be a validation error`);
    assert.equal(result.camera.rotation, 0);
  }
});

test("a saved rotation round-trips through the store and a reload", () => {
  const { store, roomFolder } = makeStore();
  const added = store.addCamera({ ...record(), password: "x", rotation: 90 });
  assert.equal(added.ok, true);
  assert.equal(store.listCameras().find((c) => c.id === added.camera.id).rotation, 90);

  const { store: reloaded } = makeStore({ roomFolder });
  assert.equal(reloaded.listCameras().find((c) => c.id === added.camera.id).rotation, 90);
});

test("a stored camera with no rotation key loads as 0, and a garbage stored value too", () => {
  const roomFolder = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-rot-room-"));
  fs.writeFileSync(
    path.join(roomFolder, "cameras.json"),
    JSON.stringify({
      enabled: true,
      cameras: [
        { id: "old-1", name: "Old", host: "10.0.0.1", rtspPort: 554, username: "a", subStreamPath: "videoSub" },
        { id: "bad-1", name: "Bad", host: "10.0.0.2", rtspPort: 554, username: "a", subStreamPath: "videoSub", rotation: "left" },
      ],
    })
  );
  const { store } = makeStore({ roomFolder });
  const cameras = store.listCameras();
  assert.equal(cameras.find((c) => c.id === "old-1").rotation, 0);
  assert.equal(cameras.find((c) => c.id === "bad-1").rotation, 0);
});

// The tile's rotate button sends only { id, rotation }; the store must merge it
// over the saved record, so a Home Assistant camera keeps its entity and source.
test("a rotation-only update keeps the rest of a Home Assistant camera", () => {
  const { store } = makeStore();
  const added = store.addCamera({ name: "JP 1 Tapo", source: "homeassistant", haEntityId: "camera.jp1_hd_stream" });
  assert.equal(added.ok, true, JSON.stringify(added.errors));

  const updated = store.updateCamera(added.camera.id, { id: added.camera.id, rotation: 90 });
  assert.equal(updated.ok, true, JSON.stringify(updated.errors));

  const saved = store.listCameras().find((camera) => camera.id === added.camera.id);
  assert.equal(saved.rotation, 90);
  assert.equal(saved.source, "homeassistant");
  assert.equal(saved.haEntityId, "camera.jp1_hd_stream");
  assert.equal(saved.name, "JP 1 Tapo");
});
