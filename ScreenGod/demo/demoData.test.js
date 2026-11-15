const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const demoData = require("./demoData.js");
const catalog = require("./demoCatalog.js");
const { CameraConfigStore } = require("../camera/cameraConfigStore.js");
const { RelayConfigStore } = require("../relay/relayConfigStore.js");
const { sanitiseLight } = (() => {
  // sanitiseLight is not exported; saveRoomLights is, and runs it over every entry.
  const lights = require("../ipc/lightHandlers.js");
  return { sanitiseLight: (entry) => lights.saveRoomLights({ saveLights() {} }, [entry])[0] };
})();

const SEED = demoData.SEED_DIR;

function tempDemoFolder() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "sg-demo-"));
  return { base, dir: path.join(base, "demo-data") };
}

function roomFolder(dir, id) {
  return path.join(dir, "rooms", id);
}

function read(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

test("the first demo start builds demo-data from the seed, once", () => {
  const { base, dir } = tempDemoFolder();
  const first = demoData.ensureDemoData({ dir });
  assert.equal(first.created, true);
  assert.ok(fs.existsSync(path.join(dir, "sessions.json")));
  assert.deepEqual(fs.readdirSync(path.join(dir, "rooms")).sort(), catalog.ROOMS.map((room) => room.id).sort());

  // A visitor's changes survive the next start.
  fs.writeFileSync(path.join(dir, "visitor.txt"), "hello");
  const second = demoData.ensureDemoData({ dir });
  assert.equal(second.created, false);
  assert.ok(fs.existsSync(path.join(dir, "visitor.txt")));
  fs.rmSync(base, { recursive: true, force: true });
});

test("a half-built folder (no marker) is rebuilt, not trusted", () => {
  const { base, dir } = tempDemoFolder();
  fs.mkdirSync(path.join(dir, "rooms", "stale"), { recursive: true });
  const result = demoData.ensureDemoData({ dir });
  assert.equal(result.created, true);
  assert.ok(!fs.existsSync(path.join(dir, "rooms", "stale")));
  fs.rmSync(base, { recursive: true, force: true });
});

test("reset restores the seed and throws visitor changes away", () => {
  const { base, dir } = tempDemoFolder();
  demoData.ensureDemoData({ dir });
  fs.writeFileSync(path.join(dir, "sessions.json"), "{}");
  fs.writeFileSync(path.join(dir, "visitor.txt"), "hello");

  demoData.resetDemoData({ dir });
  assert.equal(read(path.join(dir, "sessions.json")).sessions.length, 15);
  assert.ok(!fs.existsSync(path.join(dir, "visitor.txt")));
  fs.rmSync(base, { recursive: true, force: true });
});

test("the demo folder helpers refuse anything not named demo-data", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "sg-demo-"));
  const real = path.join(base, "data");
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, "keep.txt"), "real");

  assert.throws(() => demoData.resetDemoData({ dir: real }), /must be named demo-data/);
  assert.throws(() => demoData.ensureDemoData({ dir: real }), /must be named demo-data/);
  assert.ok(fs.existsSync(path.join(real, "keep.txt")));
  assert.equal(demoData.dataDir("/x/y"), path.join("/x/y", "demo-data"));
  fs.rmSync(base, { recursive: true, force: true });
});

test("a missing seed is reported, not silently replaced by an empty folder", () => {
  const { base, dir } = tempDemoFolder();
  assert.throws(() => demoData.ensureDemoData({ dir, seedDir: path.join(base, "nope") }), /demo seed is missing/);
  fs.rmSync(base, { recursive: true, force: true });
});

test("sample sessions are moved forward so the newest is recent", () => {
  const { base, dir } = tempDemoFolder();
  const today = new Date("2027-03-10T12:00:00Z");
  demoData.ensureDemoData({ dir, today });

  const sessions = read(path.join(dir, "sessions.json")).sessions;
  const newest = sessions.map((s) => s.gameDate).sort().pop();
  assert.equal(newest, "2027-03-10");

  // Hint events follow their session, ids included.
  const ids = new Set(sessions.map((s) => s.sessionId));
  for (const event of read(path.join(dir, "hint-events.json")).hintEvents) {
    assert.ok(ids.has(event.sessionId), `${event.sessionId} should still match a session`);
  }
  assert.ok(sessions.every((s) => s.sessionId.startsWith(`SG-${s.gameDate.replace(/-/g, "")}-`)));
  fs.rmSync(base, { recursive: true, force: true });
});

test("the seed has 3 rooms, 15 finished sessions and some of each result", () => {
  const sessions = read(path.join(SEED, "sessions.json")).sessions;
  assert.equal(catalog.ROOMS.length, 3);
  assert.equal(sessions.length, 15);
  const results = new Set(sessions.map((s) => s.result));
  assert.ok(results.has("ESCAPED") && results.has("FAILED"));
  assert.ok(sessions.every((s) => catalog.ROOMS.some((room) => room.id === s.roomId)));
  assert.ok(sessions.every((s) => typeof s.completionSeconds === "number"));
  assert.ok(read(path.join(SEED, "staff.json")).staff.length >= 2);
});

test("each seeded room has clues with text and images, and solutions", () => {
  for (const room of catalog.ROOMS) {
    const dir = roomFolder(SEED, room.id);
    const config = read(path.join(dir, "config.json"));
    assert.equal(config.roomName, room.name);
    const containers = read(path.join(dir, config.lastOpenedFile));
    assert.ok(containers.length >= 4);
    for (const container of containers) {
      assert.ok(container.solution && container.solution.length > 10, `${room.id}/${container.name} needs a solution`);
      const types = new Set(container.clues.map((clue) => clue.type));
      assert.ok(types.has("text") && types.has("image"));
      for (const clue of container.clues.filter((c) => c.type === "image")) {
        // PNG: an SVG hint's thumbnail is served with the wrong type and breaks.
        assert.equal(fs.readFileSync(path.join(dir, clue.path)).subarray(1, 4).toString(), "PNG");
      }
      // The console reads a text hint from `text`, not `path`.
      for (const clue of container.clues.filter((c) => c.type === "text")) {
        assert.ok(typeof clue.text === "string" && clue.text.length > 5);
      }
    }
    assert.ok(fs.existsSync(path.join(dir, config.video)), "the intro video exists");
  }
});

test("seeded cameras load as they are written: 2 to 4 per room, none dropped", () => {
  for (const room of catalog.ROOMS) {
    const store = new CameraConfigStore({ userDataPath: os.tmpdir(), room: { id: room.id, folderPath: roomFolder(SEED, room.id) } });
    const cameras = store.load().cameras;
    const written = read(path.join(roomFolder(SEED, room.id), "cameras.json")).cameras;
    assert.equal(cameras.length, written.length, `${room.id}: a camera failed validation`);
    assert.ok(cameras.length >= 2 && cameras.length <= 4);
    assert.ok(cameras.every((camera) => camera.host.endsWith(".invalid")));
  }
});

test("seeded relay boards load: one board, only locks and doors, doors signed off", () => {
  for (const room of catalog.ROOMS) {
    const store = new RelayConfigStore({ userDataPath: os.tmpdir(), room: { id: room.id, folderPath: roomFolder(SEED, room.id) } });
    store.load();
    const config = store.ensureLoaded();
    const written = read(path.join(roomFolder(SEED, room.id), "relay.json")).channels;
    assert.ok(config.board && !config.board2, "exactly one board");
    assert.equal(config.channels.length, written.length, `${room.id}: a channel failed validation`);
    assert.ok(config.channels.length >= 3);
    for (const channel of config.channels) {
      assert.ok(channel.kind === "lock" || channel.kind === "door");
      if (channel.kind === "door") assert.equal(channel.signedOff, true);
    }
    assert.ok(config.channels.some((c) => c.kind === "lock") && config.channels.some((c) => c.kind === "door"));
  }
});

test("seeded lights and plugs are valid and exist in the pretend Home Assistant", () => {
  const known = new Set([...catalog.LIGHTS, ...catalog.PLUGS].map((entry) => entry.entityId));
  for (const room of catalog.ROOMS) {
    const dir = roomFolder(SEED, room.id);
    for (const light of read(path.join(dir, "lights.json"))) {
      assert.doesNotThrow(() => sanitiseLight(light));
      assert.ok(known.has(light.entityId));
      if (light.effect && light.effect.kind === "thunder") {
        assert.ok(fs.existsSync(path.join(dir, light.effect.sound)));
      }
    }
    for (const plug of read(path.join(dir, "plugs.json"))) assert.ok(known.has(plug.entityId));
  }
});

test("nothing in the seed comes from the real venue", () => {
  const forbidden = [
    /gold heist/i, /jackpot/i, /prince of wales/i, /miner/i, /foscam/i,
    /\b192\.168\.\d+\.\d+\b/, /\b10\.\d+\.\d+\.\d+\b/, /\b100\.\d+\.\d+\.\d+\b/,
  ];
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]
    );
  for (const file of walk(SEED)) {
    if (/\.(mp4|wav)$/i.test(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    for (const pattern of forbidden) {
      assert.ok(!pattern.test(text) && !pattern.test(path.basename(file)), `${path.relative(SEED, file)} matches ${pattern}`);
    }
  }
});
