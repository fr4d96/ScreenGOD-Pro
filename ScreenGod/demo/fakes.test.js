const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

const demoData = require("./demoData.js");
const networkGuard = require("./networkGuard.js");
const fakeSafeStorage = require("./fakeSafeStorage.js");
const { FakeHomeAssistantClient, FakeHaWebrtcSessions } = require("./fakeHomeAssistant.js");
const { DemoRelayService } = require("./fakeRelay.js");
const { FakeCameraService, FakeCameraRecorder } = require("./fakeCameras.js");
const { buildDemoCameraChannels } = require("./demoChannels.js");
const roomRegistry = require("../server/roomRegistry.js");
const lightHandlers = require("../ipc/lightHandlers.js");
const plugHandlers = require("../ipc/plugHandlers.js");
const relayHandlers = require("../ipc/relayHandlers.js");
const cameraHandlers = require("../ipc/cameraHandlers.js");

// Everything below runs under the network guard: if any fake tried to open an
// outbound connection it would be refused and show up in blockedHosts().
const base = fs.mkdtempSync(path.join(os.tmpdir(), "sg-demo-fakes-"));
const dir = path.join(base, "demo-data");
const userData = demoData.userDataDir(dir);
demoData.ensureDemoData({ dir });
roomRegistry.configure({ getDataFolderPath: () => dir });
networkGuard.install({ log() {} });

test.after(() => {
  networkGuard.uninstall();
  fs.rmSync(base, { recursive: true, force: true });
});

const room = (id) => roomRegistry.getRoom(id);
const CONSERVATORY = "clockwork-conservatory";

// ---- Home Assistant --------------------------------------------------------

test("the pretend Home Assistant connects, lists lights and plugs, and toggles them", async () => {
  const logs = [];
  const ha = new FakeHomeAssistantClient({ log: (line) => logs.push(line) });
  assert.equal(ha.isAuthenticated, false);

  let authenticated = false;
  ha.on("authenticated", () => (authenticated = true));
  await ha.connect();
  assert.equal(ha.isAuthenticated, true);
  assert.equal(authenticated, true);

  const events = [];
  ha.on("event", (event) => events.push(event));

  const lights = await lightHandlers.getRoomLights(ha, room(CONSERVATORY));
  assert.equal(lights.connected, true);
  assert.equal(lights.lights.length, 3);
  assert.ok(lights.lights.every((light) => light.state === "on"));

  await lightHandlers.setRoomLight(ha, room(CONSERVATORY), "light.demo_conservatory_ceiling", { state: "off" });
  const after = await lightHandlers.getRoomLights(ha, room(CONSERVATORY));
  assert.equal(after.lights.find((l) => l.entityId === "light.demo_conservatory_ceiling").state, "off");
  assert.ok(events.some((e) => e.event_type === "state_changed" && e.data.new_state.state === "off"));
  assert.ok(logs.some((line) => line.includes("light.turn_off")));

  await plugHandlers.setRoomPlug(ha, room(CONSERVATORY), "switch.demo_conservatory_fog", "on");
  const plugs = await plugHandlers.getRoomPlugs(ha, room(CONSERVATORY));
  assert.equal(plugs.plugs[0].state, "on");
});

test("the pretend lights accept their own effects and refuse unknown ones, like the real thing", async () => {
  const ha = new FakeHomeAssistantClient({ log() {} });
  await ha.connect();
  await ha.callService("light", "turn_on", { entity_id: "light.demo_conservatory_lamp", effect: "Candle", brightness: 120 });
  const [lamp] = (await ha.getStates()).filter((s) => s.entity_id === "light.demo_conservatory_lamp");
  assert.equal(lamp.attributes.effect, "Candle");
  assert.equal(lamp.attributes.brightness, 120);
  await assert.rejects(
    ha.callService("light", "turn_on", { entity_id: "light.demo_conservatory_lamp", effect: "Nonsense" }),
    /not supported/
  );
  await assert.rejects(ha.callService("light", "turn_on", { entity_id: "light.nope" }), /not found/);
});

test("the pretend WebRTC sessions never negotiate anything", async () => {
  const sessions = new FakeHaWebrtcSessions();
  await assert.rejects(sessions.startSession("camera.x", "sdp"), /not available in the demo/);
  assert.deepEqual(sessions.listSessions(), []);
});

// ---- Relays ----------------------------------------------------------------

function relayService() {
  return new DemoRelayService({ userDataPath: userData, safeStorage: fakeSafeStorage });
}

test("relay channels toggle, report state, and the board starts at its resting state", async () => {
  const service = relayService();
  const target = room(CONSERVATORY);

  const first = await relayHandlers.getRelayStatus(service, target);
  const cabinet = first.channels.find((c) => c.id === "lock.brass-cabinet");
  assert.equal(first.configured, true);
  assert.equal(cabinet.canFire, true);

  // The board reads back what it was last told: locks rest on (locked).
  const read = await service.readBoardState(target);
  assert.equal(read.ok, true);
  assert.equal(read.outputs[1], "on");

  const released = await service.setOutput(target, "lock.brass-cabinet", "off", { origin: "on-site" });
  assert.equal(released.ok, true);
  assert.equal((await service.readBoardState(target)).outputs[1], "off");
  const status = service.getStatus(target);
  assert.equal(status.channels.find((c) => c.id === "lock.brass-cabinet").commandedState, "off");
  assert.equal(status.channels.find((c) => c.id === "lock.brass-cabinet").observedState, "off");

  await service.setOutput(target, "lock.brass-cabinet", "on");
  assert.equal((await service.readBoardState(target)).outputs[1], "on");
});

test("doors work (they are signed off in the seed) and every command lands in the audit log", async () => {
  const service = relayService();
  const target = room(CONSERVATORY);
  const result = await service.setOutput(target, "door.exit", "off", { origin: "remote", client: "demo" });
  assert.equal(result.ok, true);
  const audit = service.readAudit(target, 10);
  assert.ok(audit.length >= 1);
  assert.equal(audit[0].semanticChannel, "door.exit");
  assert.equal(audit[0].outcome, "confirmed");
  assert.equal(audit[0].origin, "remote");
});

test("an unknown channel is refused by the real gate", async () => {
  const result = await relayService().setOutput(room(CONSERVATORY), "lock.not-there", "on");
  assert.equal(result.ok, false);
  assert.match(result.error, /No channel/);
});

test("the relay connection test passes without a socket", async () => {
  const result = await relayService().testConnection(room(CONSERVATORY), 1);
  assert.equal(result.ok, true);
});

test("each room has its own board", async () => {
  const service = relayService();
  const a = room("clockwork-conservatory");
  const b = room("orbit-station-nine");
  await service.setOutput(a, "lock.brass-cabinet", "off");
  const other = await service.readBoardState(b);
  assert.equal(other.outputs[1], "on", "another room's board is unaffected");
});

// ---- Cameras ---------------------------------------------------------------

function cameraService() {
  return new FakeCameraService({
    userDataPath: userData,
    safeStorage: fakeSafeStorage,
    getActiveRoom: () => roomRegistry.getActiveRoom(),
    listRooms: () => roomRegistry.listRooms(),
  });
}

test("the fake camera service starts without MediaMTX and reports every seeded camera online", async () => {
  const service = cameraService();
  assert.equal(service.isRunning(), false);
  await service.start();
  assert.equal(service.isRunning(), true);

  const status = service.getStatus();
  assert.equal(status.state, "online");
  assert.equal(status.cameras.length, 3 + 2 + 4);
  assert.ok(status.cameras.every((camera) => camera.state === "online" && camera.source === "mediamtx"));

  const forRoom = cameraHandlers.getCameraStatus(service, room("orbit-station-nine"));
  assert.equal(forRoom.service, "online");
  assert.equal(forRoom.cameras.length, 4);
  assert.ok(forRoom.cameras.every((camera) => camera.recordUnsupported === null));
  await service.stop();
});

test("camera lists carry no credentials and cannot be edited", async () => {
  const service = cameraService();
  const list = cameraHandlers.getCameras(service, room(CONSERVATORY));
  assert.equal(list.length, 3);
  assert.ok(list.every((camera) => !("encryptedPassword" in camera)));

  const saved = await cameraHandlers.saveCamera(service, room(CONSERVATORY), { name: "New", host: "x.invalid" });
  assert.equal(saved.ok, false);
  const deleted = await cameraHandlers.deleteCamera(service, room(CONSERVATORY), "attic");
  assert.equal(deleted.ok, false);
  assert.equal(cameraHandlers.getCameras(service, room(CONSERVATORY)).length, 3);
});

test("the camera wall can be reordered", () => {
  const service = cameraService();
  const target = room(CONSERVATORY);
  const ids = service.getCameras(target).map((c) => c.id);
  const reversed = ids.slice().reverse();
  assert.equal(cameraHandlers.reorderCameras(service, target, reversed).ok, true);
  assert.deepEqual(
    service.getStatus().cameras.filter((c) => c.roomId === CONSERVATORY).map((c) => c.id),
    reversed
  );
});

test("demo camera channels answer with a simulated stream and never dial a camera", async () => {
  const service = cameraService();
  const channels = buildDemoCameraChannels({ getCameraService: () => service });
  const target = room(CONSERVATORY);

  const info = await channels["get-camera-stream-info"](target, "workshop");
  assert.equal(info.streamKind, "simulated");
  assert.equal(info.simulated, true);
  assert.equal(info.subWhepUrl, null);
  assert.equal(info.mainWhepUrl, null);
  assert.equal(info.streamAuth, null);
  assert.equal(await channels["get-camera-stream-info"](target, "nope"), null);

  assert.deepEqual(await channels["camera-ptz"](target, "workshop", "left"), { ok: true });
  assert.equal((await channels["camera-ptz"](target, "nope", "left")).ok, false);
  assert.deepEqual(await channels["camera-control"](target, "attic", "mirror", true), { ok: true });

  const state = await channels["camera-control-state"](target, "workshop");
  assert.equal(state.ok, true);
  assert.ok(state.presets.length > 0);
  assert.equal((await channels["camera-presets-list"](target, "workshop")).supported, true);
  assert.equal((await channels["list-ha-cameras"]()).cameras.length, 0);
  assert.equal((await channels["camera-webrtc-offer"](target, "workshop", "sdp")).ok, false);
  assert.equal((await channels["test-camera"](target, {})).ok, true);
});

test("a fake recording counts time, lists nothing, and discards uploads", async () => {
  let now = 1000;
  const recorder = new FakeCameraRecorder({ clock: () => now });
  const camera = { id: "workshop", mainPathName: "main" };

  const started = await recorder.start("r1", camera, { mode: "browser" });
  assert.equal(started.ok, true);
  assert.ok(started.recordingId);
  now += 5000;
  assert.equal(recorder.statusFor("r1").workshop.elapsedMs, 5000);
  assert.deepEqual(recorder.statusFor("other"), {});
  assert.equal(recorder.appendChunk().ok, true);
  assert.equal((await recorder.stop("r1", "workshop")).elapsedMs, 5000);
  assert.deepEqual(recorder.statusFor("r1"), {});
  assert.deepEqual(recorder.listRecordings("r1"), []);
});

test("recording through the real handler works against the fake service", async () => {
  const service = cameraService();
  const target = room(CONSERVATORY);
  const start = await cameraHandlers.cameraRecording(service, target, "workshop", "start");
  assert.equal(start.ok, true);
  assert.ok("workshop" in service.recorder.statusFor(target.id));
  const stop = await cameraHandlers.cameraRecording(service, target, "workshop", "stop");
  assert.equal(stop.ok, true);
});

// ---- The network guard -----------------------------------------------------

test("the guard refuses outbound connections and allows this machine", async () => {
  const outbound = new net.Socket();
  const refused = new Promise((resolve) => outbound.once("error", resolve));
  outbound.connect({ host: "203.0.113.7", port: 80 });
  const error = await refused;
  assert.equal(error.code, "EDEMOBLOCKED");
  assert.ok(networkGuard.blockedHosts().includes("203.0.113.7"));

  // A hostname is judged by name, before any DNS lookup.
  const named = new net.Socket();
  const namedRefused = new Promise((resolve) => named.once("error", resolve));
  named.connect(443, "homeassistant.local");
  assert.equal((await namedRefused).code, "EDEMOBLOCKED");

  const server = net.createServer((socket) => socket.end("hi"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const reply = await new Promise((resolve, reject) => {
    const client = net.connect({ host: "127.0.0.1", port: server.address().port });
    client.once("data", (data) => resolve(String(data)));
    client.once("error", reject);
  });
  assert.equal(reply, "hi");
  await new Promise((resolve) => server.close(resolve));
});

test("no fake above reached for the network", () => {
  const unexpected = networkGuard.blockedHosts().filter((host) => host !== "203.0.113.7" && host !== "homeassistant.local");
  assert.deepEqual(unexpected, []);
});

test("the guard recognises loopback names only", () => {
  for (const host of ["localhost", "127.0.0.1", "::1", "[::1]", "127.8.9.1"]) assert.equal(networkGuard.isLocalHost(host), true, host);
  for (const host of ["192.168.1.5", "example.com", "100.64.0.1", "8.8.8.8", ""]) assert.equal(networkGuard.isLocalHost(host), false, host);
});
