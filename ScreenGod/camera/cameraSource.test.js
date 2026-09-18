// Backend-only coverage for the two-source camera model (CAMERA_PLAN.md-style
// change): every camera now picks "mediamtx" (the historical, only option) or
// "homeassistant" (camera/homeAssistantCamera.js) via a `source` field.
//
// What matters here is the back-compat guarantee — a stored camera record
// with no `source` field at all must keep validating as "mediamtx", exactly
// as it always has — plus the two places that must never treat a Home
// Assistant camera as a MediaMTX one: validateCamera() (Foscam fields become
// optional) and buildMediaMtxPaths() (no paths entry, ever).
//
// No live Home Assistant, no MediaMTX, no socket: everything below is either
// a pure function (validateCamera) or a CameraConfigStore pointed at a throw-
// away temp directory with a stub safeStorage, same as the rest of this
// module is built to allow (see the class's own constructor comment).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { CameraConfigStore, validateCamera } = require("./cameraConfigStore.js");

// A minimal, otherwise-valid mediamtx camera record with no `source` at all -
// the shape every camera stored before this change has.
function legacyMediaMtxRecord(overrides = {}) {
  return {
    name: "Front Door",
    host: "192.168.178.50",
    rtspPort: 554,
    username: "admin",
    ...overrides,
  };
}

function homeAssistantRecord(overrides = {}) {
  return {
    name: "Foyer",
    source: "homeassistant",
    haEntityId: "camera.foyer",
    ...overrides,
  };
}

// A throwaway CameraConfigStore, backed by a temp room folder and a stub
// safeStorage that "encrypts" and "decrypts" without touching the OS
// keychain/DPAPI - the same style test/tlsConfig.test.js uses temp dirs for.
function makeStore() {
  const roomFolder = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-camera-room-"));
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-camera-userdata-"));
  const store = new CameraConfigStore({
    userDataPath,
    // save() calls room.ensureFolder() before writing cameras.json - the temp
    // dir above already exists, so this is a no-op stand-in for the real
    // room's folder-creation logic (server/room.js).
    room: { id: "jackpot", folderPath: roomFolder, ensureFolder: () => {} },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (plaintext) => Buffer.from(String(plaintext)),
      decryptString: () => "totally-secret-password",
    },
  });
  store.ensureLoaded();
  return store;
}

test("a camera record with no source validates as mediamtx (back-compat)", () => {
  const result = validateCamera(legacyMediaMtxRecord());
  assert.equal(result.ok, true);
  assert.equal(result.camera.source, "mediamtx");
  assert.equal(result.camera.haEntityId, null);
});

test("source homeassistant without a valid haEntityId is rejected", () => {
  const missing = validateCamera(homeAssistantRecord({ haEntityId: undefined }));
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((message) => /entity id/i.test(message)));

  const malformed = validateCamera(homeAssistantRecord({ haEntityId: "not-a-camera-entity" }));
  assert.equal(malformed.ok, false);
  assert.ok(malformed.errors.some((message) => /entity id/i.test(message)));
});

test("source homeassistant with a valid haEntityId validates without host/rtspPort/username", () => {
  const result = validateCamera(homeAssistantRecord());
  assert.equal(result.ok, true);
  assert.equal(result.camera.source, "homeassistant");
  assert.equal(result.camera.haEntityId, "camera.foyer");
  // The Foscam/MediaMTX fields are meaningless for this camera - null, not
  // required, and no error was raised over their absence above.
  assert.equal(result.camera.host, null);
  assert.equal(result.camera.rtspPort, null);
  assert.equal(result.camera.httpPort, null);
  assert.equal(result.camera.username, null);
  assert.equal(result.camera.subStreamPath, null);
  assert.equal(result.camera.mainStreamPath, null);
  assert.equal(result.camera.transport, null);
});

test("an invalid source string is rejected", () => {
  const result = validateCamera(legacyMediaMtxRecord({ source: "rtmp" }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((message) => /source/i.test(message)));
});

test("a mediamtx camera is still validated exactly as strictly as before", () => {
  // Dropping a required Foscam field on an (implicit) mediamtx camera must
  // still fail - the new optionality only applies to homeassistant cameras.
  const result = validateCamera(legacyMediaMtxRecord({ host: "" }));
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((message) => /IP address or hostname/i.test(message)));
});

test("buildMediaMtxPaths omits homeassistant cameras but still includes mediamtx ones", () => {
  const store = makeStore();

  const mediamtx = validateCamera(legacyMediaMtxRecord({ name: "Entrance" }), {
    existingIds: new Set(),
  }).camera;
  const homeassistant = validateCamera(homeAssistantRecord({ name: "Foyer" }), {
    existingIds: new Set([mediamtx.id]),
  }).camera;

  store.config.cameras.push({ ...mediamtx, enabled: true }, { ...homeassistant, enabled: true });
  // Only the mediamtx camera has a password to decrypt - buildMediaMtxPaths()
  // is the store's one decryption point, so this is how a real save would
  // have gotten there too.
  store.credentials[mediamtx.id] = "ZmFrZS1jaXBoZXJ0ZXh0";

  const built = store.buildMediaMtxPaths();

  const mediamtxSubPath = `cam-jackpot-${mediamtx.id}-sub`;
  const haSubPath = `cam-jackpot-${homeassistant.id}-sub`;

  assert.ok(Object.prototype.hasOwnProperty.call(built.paths, mediamtxSubPath));
  assert.ok(!Object.prototype.hasOwnProperty.call(built.paths, haSubPath));

  // No key in `paths` derived from the homeassistant camera's id at all -
  // belt and braces beyond the specific sub-path check above.
  for (const pathName of Object.keys(built.paths)) {
    assert.ok(!pathName.includes(homeassistant.id));
  }

  const haDescription = built.cameras.find((entry) => entry.id === homeassistant.id);
  assert.ok(haDescription);
  assert.equal(haDescription.subWhepUrl, null);
  assert.equal(haDescription.mainWhepUrl, null);
  assert.equal(haDescription.source, "homeassistant");
  assert.equal(haDescription.haEntityId, "camera.foyer");

  const mediamtxDescription = built.cameras.find((entry) => entry.id === mediamtx.id);
  assert.ok(mediamtxDescription);
  assert.equal(mediamtxDescription.source, "mediamtx");
  assert.match(mediamtxDescription.subWhepUrl, /\/whep$/);
});

test("adding a homeassistant camera with no password field succeeds", () => {
  const store = makeStore();

  const result = store.addCamera(homeAssistantRecord());
  assert.equal(result.ok, true);
  assert.equal(result.camera.source, "homeassistant");
});

test("adding a homeassistant camera writes no credential entry for it", () => {
  const store = makeStore();

  const result = store.addCamera(homeAssistantRecord());
  assert.equal(result.ok, true);
  assert.equal(store.hasPassword(result.camera.id), false);
  assert.equal(Object.prototype.hasOwnProperty.call(store.credentials, result.camera.id), false);
});

test("adding a mediamtx camera with no password still fails, mentioning a password", () => {
  const store = makeStore();

  const result = store.addCamera(legacyMediaMtxRecord());
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((message) => /password/i.test(message)));
});

test("adding a mediamtx camera with a password still succeeds and is stored", () => {
  const store = makeStore();

  const result = store.addCamera(legacyMediaMtxRecord({ password: "hunter2" }));
  assert.equal(result.ok, true);
  assert.equal(result.camera.source, "mediamtx");
  assert.equal(store.hasPassword(result.camera.id), true);
});

// ---------------------------------------------------------------------------
// Round trip through disk
// ---------------------------------------------------------------------------
//
// These exist because of a bug that a green suite completely missed. `source`
// and `haEntityId` were added to validateCamera (the WRITE path) but not to
// normalizeStoredConfig (the READ path), which rebuilds every camera from a
// whitelist and silently drops any field it does not name. The fields reached
// disk intact and then evaporated on load, so a Home Assistant camera came
// back as a MediaMTX one with no password and the app reported it dead.
//
// Every other test in this file builds cameras in memory, which is exactly why
// none of them could see it. A store is only correct if what it writes is what
// the NEXT process reads, so these open a second store over the same folder.

// Two stores over one folder: `first` writes, `second` is a cold read of what
// landed on disk, standing in for the next app start.
function makeStorePair() {
  const roomFolder = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-camera-room-"));
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-camera-userdata-"));
  const build = () => {
    const store = new CameraConfigStore({
      userDataPath,
      room: { id: "jackpot", folderPath: roomFolder, ensureFolder: () => {} },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (plaintext) => Buffer.from(String(plaintext)),
        decryptString: () => "totally-secret-password",
      },
    });
    store.ensureLoaded();
    return store;
  };
  return { first: build(), reopen: build };
}

test("a homeassistant camera survives a save and reload with its source intact", () => {
  const { first, reopen } = makeStorePair();

  const added = first.addCamera(homeAssistantRecord({ haEntityId: "camera.fi9900e" }));
  assert.equal(added.ok, true);

  const reloaded = reopen().listCameras().find((camera) => camera.id === added.camera.id);
  assert.ok(reloaded, "the camera should still exist after a reload");
  assert.equal(reloaded.source, "homeassistant");
  assert.equal(reloaded.haEntityId, "camera.fi9900e");
});

test("a reloaded homeassistant camera still generates no MediaMTX path", () => {
  const { first, reopen } = makeStorePair();
  first.addCamera(homeAssistantRecord({ haEntityId: "camera.fi9900e" }));

  // The real symptom of the dropped field: read back as a mediamtx camera, it
  // would be sent to _decrypt, fail for want of a password, and be reported
  // broken - so assert on the paths, not just on the field.
  const built = reopen().buildMediaMtxPaths();
  assert.deepEqual(Object.keys(built.paths), []);
  assert.equal(built.cameras.length, 1);
  assert.equal(built.cameras[0].error, null, "a Home Assistant camera must not be reported as broken");
});

test("a mediamtx camera survives a save and reload unchanged", () => {
  const { first, reopen } = makeStorePair();

  const added = first.addCamera(legacyMediaMtxRecord({ password: "hunter2" }));
  assert.equal(added.ok, true);

  const second = reopen();
  const reloaded = second.listCameras().find((camera) => camera.id === added.camera.id);
  assert.ok(reloaded);
  assert.equal(reloaded.source, "mediamtx");
  assert.equal(reloaded.haEntityId, null);
  assert.equal(reloaded.host, "192.168.178.50");
  assert.equal(second.hasPassword(added.camera.id), true);
});

test("a camera stored before `source` existed reads back as mediamtx", () => {
  // Written the way every camera on disk today looks: no `source` key at all.
  const roomFolder = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-camera-room-"));
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-camera-userdata-"));
  fs.writeFileSync(
    path.join(roomFolder, "cameras.json"),
    JSON.stringify({
      schemaVersion: 1,
      enabled: true,
      cameras: [
        {
          id: "gh-1",
          name: "GH 1",
          enabled: true,
          host: "192.168.178.40",
          rtspPort: 88,
          username: "Admin",
          subStreamPath: "videoSub",
          transport: "tcp",
        },
      ],
    })
  );

  const store = new CameraConfigStore({
    userDataPath,
    room: { id: "default", folderPath: roomFolder, ensureFolder: () => {} },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (plaintext) => Buffer.from(String(plaintext)),
      decryptString: () => "totally-secret-password",
    },
  });
  store.ensureLoaded();

  const camera = store.listCameras().find((entry) => entry.id === "gh-1");
  assert.ok(camera, "a pre-existing camera must not be dropped by the new field");
  assert.equal(camera.source, "mediamtx");
  assert.equal(camera.haEntityId, null);
});
