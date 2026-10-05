// CameraRecorder (camera/cameraRecorder.js) and cameraRecording /
// getCameraStatus in ipc/cameraHandlers.js - the channel behind a camera
// tile's Record button. A fake Control API stands in for MediaMTX, so nothing
// here starts a process or opens a socket.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { CameraRecorder } = require("../camera/cameraRecorder.js");
const { cameraRecording, getCameraStatus } = require("./cameraHandlers.js");

const room = { id: "jackpot" };
const camera = { id: "lobby", roomId: "jackpot", enabled: true, source: "mediamtx", mainPathName: "cam-jackpot-lobby-main" };

function fakeApi({ ready = true, patchOk = true, down = false } = {}) {
  const calls = [];
  const request = async (method, apiPath, body) => {
    calls.push({ method, apiPath, body });
    if (down) return { ok: false, status: 0, error: "ECONNREFUSED" };
    if (method === "GET") return { ok: true, status: 200, body: { ready } };
    return patchOk ? { ok: true, status: 200, body: { status: "ok" } } : { ok: false, status: 400, body: null };
  };
  return { calls, request };
}

function recorderWith(api, clock) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rec-test-"));
  const recorder = new CameraRecorder({ getDataDir: () => dataDir, request: api.request, clock });
  return { recorder, dataDir };
}

test("start patches the main path to record fmp4 under <data>/recordings/<room>", async () => {
  const api = fakeApi();
  const { recorder, dataDir } = recorderWith(api);
  const result = await recorder.start("jackpot", camera);

  assert.equal(result.ok, true);
  const patch = api.calls.find((call) => call.method === "PATCH");
  assert.equal(patch.apiPath, "/v3/config/paths/patch/cam-jackpot-lobby-main");
  assert.equal(patch.body.record, true);
  assert.equal(patch.body.recordFormat, "fmp4");
  assert.equal(patch.body.recordDeleteAfter, "0s");
  assert.match(patch.body.recordPath, /%path/);
  assert.match(patch.body.recordPath, /%Y-%m-%d_%H-%M-%S$/);
  assert.ok(patch.body.recordPath.startsWith(path.join(dataDir, "recordings", "jackpot").split(path.sep).join("/")));
  assert.ok(fs.existsSync(path.join(dataDir, "recordings", "jackpot")));
});

test("stop switches recording off, and a second stop is harmless", async () => {
  const api = fakeApi();
  let now = 1000;
  const { recorder } = recorderWith(api, () => now);
  await recorder.start("jackpot", camera);
  now = 66000;

  const stopped = await recorder.stop("jackpot", "lobby");
  assert.equal(stopped.ok, true);
  assert.equal(stopped.elapsedMs, 65000);
  assert.deepEqual(api.calls.at(-1).body, { record: false });
  assert.deepEqual(recorder.statusFor("jackpot"), {});

  const callsBefore = api.calls.length;
  assert.equal((await recorder.stop("jackpot", "lobby")).ok, true);
  assert.equal(api.calls.length, callsBefore);
});

test("status is per room and reports elapsed time from the server clock", async () => {
  let now = 5000;
  const { recorder } = recorderWith(fakeApi(), () => now);
  await recorder.start("jackpot", camera);
  now = 8000;
  assert.equal(recorder.statusFor("jackpot").lobby.elapsedMs, 3000);
  assert.deepEqual(recorder.statusFor("other-room"), {});
});

test("starting twice does not patch twice", async () => {
  const api = fakeApi();
  const { recorder } = recorderWith(api);
  await recorder.start("jackpot", camera);
  const again = await recorder.start("jackpot", camera);
  assert.equal(again.ok, true);
  assert.equal(api.calls.filter((call) => call.method === "PATCH").length, 1);
});

test("a Home Assistant camera, or one with no main stream, cannot be recorded", async () => {
  const api = fakeApi();
  const { recorder } = recorderWith(api);
  const ha = await recorder.start("jackpot", { ...camera, source: "homeassistant", mainPathName: null });
  assert.equal(ha.ok, false);
  assert.match(ha.error, /Home Assistant/);
  const noMain = await recorder.start("jackpot", { ...camera, mainPathName: null });
  assert.equal(noMain.ok, false);
  assert.match(noMain.error, /main stream/);
  assert.equal(api.calls.length, 0);
});

test("an offline camera, a refused patch and a dead service all fail without recording", async () => {
  for (const [options, pattern] of [
    [{ ready: false }, /offline/],
    [{ patchOk: false }, /refused/],
    [{ down: true }, /not running/],
  ]) {
    const { recorder } = recorderWith(fakeApi(options));
    const result = await recorder.start("jackpot", camera);
    assert.equal(result.ok, false);
    assert.match(result.error, pattern);
    assert.deepEqual(recorder.statusFor("jackpot"), {});
  }
});

test("a data folder containing % is refused (MediaMTX would read it as a variable)", async () => {
  const request = fakeApi().request;
  const recorder = new CameraRecorder({ getDataDir: () => path.join(os.tmpdir(), "100%data"), request });
  const result = await recorder.start("jackpot", camera);
  assert.equal(result.ok, false);
  assert.match(result.error, /%/);
});

test("stopAll closes every recording (app quit)", async () => {
  const api = fakeApi();
  const { recorder } = recorderWith(api);
  await recorder.start("jackpot", camera);
  await recorder.start("jackpot", { ...camera, id: "exit", mainPathName: "cam-jackpot-exit-main" });
  await recorder.stopAll();
  assert.deepEqual(recorder.statusFor("jackpot"), {});
  assert.equal(api.calls.filter((call) => call.method === "PATCH" && call.body.record === false).length, 2);
});

test("applyToPaths keeps a live recording across a config rewrite and drops a deleted camera's", async () => {
  const { recorder } = recorderWith(fakeApi());
  await recorder.start("jackpot", camera);
  const paths = recorder.applyToPaths({ "cam-jackpot-lobby-main": { source: "rtsp://x" }, "cam-jackpot-exit-main": { source: "rtsp://y" } });
  assert.equal(paths["cam-jackpot-lobby-main"].record, true);
  assert.equal(paths["cam-jackpot-exit-main"].record, undefined);

  recorder.applyToPaths({});
  assert.deepEqual(recorder.statusFor("jackpot"), {});
});

function serviceWith(recorder, cameras = [camera]) {
  return {
    recorder,
    cameras,
    getStatus: () => ({ state: "online", cameras: cameras.map((entry) => ({ ...entry, state: "online" })) }),
  };
}

test("cameraRecording validates the action and starts and stops through the service", async () => {
  const { recorder } = recorderWith(fakeApi());
  const service = serviceWith(recorder);

  assert.equal((await cameraRecording(service, room, "lobby", "explode")).ok, false);

  const started = await cameraRecording(service, room, "lobby", "start");
  assert.deepEqual({ ok: started.ok, recording: started.recording }, { ok: true, recording: true });

  const status = getCameraStatus(service, room).cameras[0];
  assert.equal(typeof status.recording.elapsedMs, "number");
  assert.equal(status.recordUnsupported, null);

  const stopped = await cameraRecording(service, room, "lobby", "stop");
  assert.deepEqual({ ok: stopped.ok, recording: stopped.recording }, { ok: true, recording: false });
  assert.equal(getCameraStatus(service, room).cameras[0].recording, null);
});

test("cameraRecording refuses an unknown camera and reports why a Home Assistant one is unsupported", async () => {
  const { recorder } = recorderWith(fakeApi());
  const ha = { ...camera, id: "tapo", source: "homeassistant", mainPathName: null };
  const service = serviceWith(recorder, [camera, ha]);

  assert.equal((await cameraRecording(service, room, "nope", "start")).ok, false);
  assert.equal((await cameraRecording(service, room, "tapo", "start")).ok, false);
  const tapo = getCameraStatus(service, room).cameras.find((entry) => entry.id === "tapo");
  assert.match(tapo.recordUnsupported, /Home Assistant/);
});
