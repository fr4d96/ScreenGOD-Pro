// Browser recordings of Home Assistant cameras: CameraRecorder's start /
// appendChunk / stop / stale handling, the camera-recording handler's "browser"
// mode, and the POST /camera-recording/<room>/<id> route. The recording is made
// by the browser; the server only chooses the file and appends what it is sent.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const { CameraRecorder, MAX_CHUNK_BYTES, STALE_MS } = require("../camera/cameraRecorder.js");
const { cameraRecording } = require("./cameraHandlers.js");

const ha = { id: "pow-2", roomId: "default", enabled: true, source: "homeassistant", haEntityId: "camera.pow_2" };

function make(clock) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rec-browser-"));
  const recorder = new CameraRecorder({
    getDataDir: () => dataDir,
    request: async () => {
      throw new Error("MediaMTX must not be called for a browser recording");
    },
    clock,
  });
  return { recorder, dataDir };
}

test("start issues a server-side id and file <camera>-YYYY-MM-DD_HH-MM-SS.webm", async () => {
  const at = new Date(2026, 9, 5, 18, 30, 7).getTime();
  const { recorder, dataDir } = make(() => at);
  const result = await recorder.start("default", ha, { mode: "browser" });

  assert.equal(result.ok, true);
  assert.match(result.recordingId, /^[0-9a-f]{32}$/);
  assert.ok(fs.existsSync(path.join(dataDir, "recordings", "default", "pow-2-2026-10-05_18-30-07.webm")));
});

test("append writes pieces in order to that file, and stop closes it", async () => {
  const { recorder, dataDir } = make();
  const { recordingId } = await recorder.start("default", ha, { mode: "browser" });
  assert.equal(recorder.appendChunk("default", recordingId, Buffer.from("abc")).ok, true);
  assert.equal(recorder.appendChunk("default", recordingId, Buffer.from("def")).ok, true);

  const stopped = await recorder.stop("default", "pow-2");
  assert.equal(stopped.ok, true);
  const folder = path.join(dataDir, "recordings", "default");
  const [file] = fs.readdirSync(folder);
  assert.equal(fs.readFileSync(path.join(folder, file), "utf8"), "abcdef");

  const after = recorder.appendChunk("default", recordingId, Buffer.from("x"));
  assert.equal(after.ok, false);
  assert.equal(after.stopped, true);
});

test("only a server-issued id for the same room is accepted", async () => {
  const { recorder } = make();
  const { recordingId } = await recorder.start("default", ha, { mode: "browser" });
  for (const bad of ["../../etc/passwd", "", "abc", "g".repeat(32), recordingId.toUpperCase(), null, 5]) {
    assert.equal(recorder.appendChunk("default", bad, Buffer.from("x")).ok, false, String(bad));
  }
  assert.equal(recorder.appendChunk("other-room", recordingId, Buffer.from("x")).ok, false);
});

test("a piece over the size limit is refused and writes nothing", async () => {
  const { recorder, dataDir } = make();
  const { recordingId } = await recorder.start("default", ha, { mode: "browser" });
  const result = recorder.appendChunk("default", recordingId, Buffer.alloc(MAX_CHUNK_BYTES + 1));
  assert.equal(result.ok, false);
  assert.equal(result.status, 413);
  assert.equal(recorder.statusFor("default")["pow-2"].recording, true);
  await recorder.stop("default", "pow-2");
  // nothing was written, so no empty file is left behind
  assert.deepEqual(fs.readdirSync(path.join(dataDir, "recordings", "default")), []);
});

test("newFile continues in a part-2 file after a dropped stream", async () => {
  const { recorder, dataDir } = make();
  const { recordingId } = await recorder.start("default", ha, { mode: "browser" });
  recorder.appendChunk("default", recordingId, Buffer.from("one"));
  recorder.appendChunk("default", recordingId, Buffer.from("two"), { newFile: true });
  await recorder.stop("default", "pow-2");
  const files = fs.readdirSync(path.join(dataDir, "recordings", "default")).sort();
  assert.equal(files.length, 2);
  assert.ok(files.some((name) => name.includes("-part2")));
});

test("a recording with no piece for the stale window is closed as ended", async () => {
  let now = 1000;
  const { recorder } = make(() => now);
  const { recordingId } = await recorder.start("default", ha, { mode: "browser" });
  now += STALE_MS - 1;
  recorder.appendChunk("default", recordingId, Buffer.from("x"));
  now += STALE_MS - 1;
  assert.equal(recorder.sweepStale(), 0);
  assert.ok(recorder.statusFor("default")["pow-2"]);

  now += 2;
  assert.equal(recorder.sweepStale(), 1);
  assert.deepEqual(recorder.statusFor("default"), {});
  assert.equal(recorder.appendChunk("default", recordingId, Buffer.from("x")).stopped, true);
});

test("one recording per camera: a second start is not a second file, and another console can stop it", async () => {
  const { recorder, dataDir } = make();
  const first = await recorder.start("default", ha, { mode: "browser" });
  const second = await recorder.start("default", ha, { mode: "browser" });
  assert.equal(second.ok, true);
  assert.equal(second.already, true);
  assert.equal(second.recordingId, undefined);
  assert.equal(fs.readdirSync(path.join(dataDir, "recordings", "default")).length, 1);

  await recorder.stop("default", "pow-2");
  assert.equal(recorder.appendChunk("default", first.recordingId, Buffer.from("x")).stopped, true);
});

test("stopAll closes browser recordings (app quit)", async () => {
  const { recorder } = make();
  await recorder.start("default", ha, { mode: "browser" });
  await recorder.start("default", { ...ha, id: "pow-3" }, { mode: "browser" });
  await recorder.stopAll();
  assert.deepEqual(recorder.statusFor("default"), {});
  assert.equal(recorder.sweepTimer, null);
});

test("a Home Assistant camera needs browser mode; a MediaMTX camera refuses it", async () => {
  const { recorder } = make();
  assert.equal((await recorder.start("default", ha)).ok, false);
  const mtx = { id: "lobby", source: "mediamtx", mainPathName: "cam-default-lobby-main" };
  const refused = await recorder.start("default", mtx, { mode: "browser" });
  assert.equal(refused.ok, false);
  const noEntity = await recorder.start("default", { ...ha, haEntityId: null }, { mode: "browser" });
  assert.equal(noEntity.ok, false);
});

test("the handler hands the recording id to the starting console only, and not through status", async () => {
  const { recorder } = make();
  const service = { recorder, cameras: [ha] };
  const room = { id: "default" };
  const started = await cameraRecording(service, room, "pow-2", "start", "browser");
  assert.equal(started.ok, true);
  assert.match(started.recordingId, /^[0-9a-f]{32}$/);
  assert.equal(JSON.stringify(recorder.statusFor("default")).includes(started.recordingId), false);

  const mtxStart = await cameraRecording(service, room, "pow-2", "start");
  assert.equal(mtxStart.recordingId, undefined);
  await cameraRecording(service, room, "pow-2", "stop");
});

function post(port, urlPath, body) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path: urlPath, method: "POST" }, (response) => {
      let text = "";
      response.on("data", (chunk) => (text += chunk));
      response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(text || "{}") }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

test("POST /camera-recording/<room>/<id> appends, refuses oversize, and reports a stopped recording", async () => {
  const roomRegistry = require("../server/roomRegistry.js");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rec-http-"));
  roomRegistry.configure({ getDataFolderPath: () => dataDir });
  const roomId = roomRegistry.listRooms()[0].id;
  const { startLocalServer } = require("../server/localServer.js");

  const recorder = new CameraRecorder({ getDataDir: () => dataDir });
  const server = startLocalServer({
    port: 0,
    host: "127.0.0.1",
    appRootPath: path.join(__dirname, ".."),
    getHaClient: () => null,
    getCameraService: () => ({ recorder }),
    getRelayService: () => null,
    installUpdate: () => {},
  });
  try {
    await server.ready;
    const port = server.httpServer.address().port;
    const { recordingId } = await recorder.start(roomId, { ...ha, roomId }, { mode: "browser" });
    const base = `/camera-recording/${encodeURIComponent(roomId)}/${recordingId}`;

    const ok = await post(port, base, Buffer.from("hello"));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.success, true);

    const huge = await post(port, base, Buffer.alloc(MAX_CHUNK_BYTES + 1024)).catch(() => ({ status: 413 }));
    assert.equal(huge.status, 413);

    const wrongRoom = await post(port, `/camera-recording/nope/${recordingId}`, Buffer.from("x"));
    assert.equal(wrongRoom.status, 404);

    await recorder.stop(roomId, "pow-2");
    const gone = await post(port, base, Buffer.from("x"));
    assert.equal(gone.status, 404);
    assert.equal(gone.body.stopped, true);

    const file = fs.readdirSync(path.join(dataDir, "recordings", roomId))[0];
    assert.equal(fs.readFileSync(path.join(dataDir, "recordings", roomId, file), "utf8"), "hello");
  } finally {
    await recorder.stopAll();
    await server.stop();
  }
});
