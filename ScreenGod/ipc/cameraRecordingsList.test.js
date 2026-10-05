// The Recordings window's server side: listing a room's recordings, the
// file-name / path rules that decide what may be served, Range parsing, and the
// GET /camera-recordings/<room>/<file> route. Plus the container a browser
// recording is saved in (mp4 or webm, chosen by the server from a whitelist).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const {
  CameraRecorder,
  isRecordingFileName,
  parseRecordingName,
  resolveRecordingFile,
} = require("../camera/cameraRecorder.js");
const { parseRange } = require("../server/rangeFile.js");
const { cameraRecordingsList } = require("./cameraHandlers.js");

// Windows refuses symlinks without admin rights or Developer Mode (EPERM). The
// link assertions still hold when it is missing - a missing file is refused too.
function trySymlink(target, link) {
  try {
    fs.symlinkSync(target, link, "file");
  } catch (error) {
    if (error.code !== "EPERM") throw error;
  }
}

const ha = { id: "jp-1-tapo", source: "homeassistant", haEntityId: "camera.jp_1" };

function make(clock) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rec-list-"));
  const recorder = new CameraRecorder({ getDataDir: () => dataDir, request: async () => ({ ok: true, status: 200, body: {} }), clock });
  return { recorder, dataDir, dir: (room) => path.join(dataDir, "recordings", room) };
}

test("the browser container decides the extension, from a whitelist", async () => {
  for (const [container, ext] of [["mp4", ".mp4"], ["webm", ".webm"], [undefined, ".webm"], ["../../x.exe", ".webm"], ["MP4", ".webm"]]) {
    const { recorder, dir } = make();
    await recorder.start("room-a", ha, { mode: "browser", container });
    const [file] = fs.readdirSync(dir("room-a"));
    assert.ok(file.endsWith(ext), `${container} -> ${file}`);
    assert.match(file, /^jp-1-tapo-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.(mp4|webm)$/);
    await recorder.stopAll();
  }
});

test("a new part after a drop keeps the container", async () => {
  const { recorder, dir } = make();
  const { recordingId } = await recorder.start("room-a", ha, { mode: "browser", container: "mp4" });
  recorder.appendChunk("room-a", recordingId, Buffer.from("one"));
  recorder.appendChunk("room-a", recordingId, Buffer.from("two"), { newFile: true });
  await recorder.stopAll();
  const files = fs.readdirSync(dir("room-a")).sort();
  assert.equal(files.length, 2);
  assert.ok(files.every((name) => name.endsWith(".mp4")));
  assert.ok(files.some((name) => name.includes("-part2")));
});

test("file names: only plain names with an mp4 or webm extension qualify", () => {
  for (const good of ["jp-1-tapo-2026-10-05_20-41-03.webm", "cam-room-x-main-2026-10-05_20-41-03.mp4", "a.mp4"]) {
    assert.equal(isRecordingFileName(good), true, good);
  }
  for (const bad of ["../a.mp4", "a/b.mp4", "a\\b.mp4", ".hidden.mp4", "a.mp4.exe", "a.txt", "", null, undefined, "a b.mp4", "x".repeat(200) + ".mp4", "a\0.mp4"]) {
    assert.equal(isRecordingFileName(bad), false, String(bad));
  }
});

test("a name says which camera and when", () => {
  const parsed = parseRecordingName("jp-1-tapo-2026-10-05_20-41-03-part2.mp4");
  assert.equal(parsed.prefix, "jp-1-tapo");
  assert.equal(parsed.startedAt, new Date(2026, 9, 5, 20, 41, 3).getTime());
});

test("listing is newest first, names cameras, reads MediaMTX names, and marks what is being written", async () => {
  const { recorder, dir } = make();
  const folder = dir("room-a");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "jp-1-tapo-2026-10-05_20-41-03.webm"), "old");
  fs.writeFileSync(path.join(folder, "cam-room-a-lobby-main-2026-10-06_09-00-00.mp4"), "mtx");
  fs.writeFileSync(path.join(folder, "notes.txt"), "ignored");
  fs.mkdirSync(path.join(folder, "sub.mp4"));

  let list = recorder.listRecordings("room-a", { "jp-1-tapo": "JP 1 Tapo", lobby: "Lobby" });
  assert.deepEqual(list.map((item) => item.file), [
    "cam-room-a-lobby-main-2026-10-06_09-00-00.mp4",
    "jp-1-tapo-2026-10-05_20-41-03.webm",
  ]);
  assert.deepEqual(list.map((item) => item.cameraName), ["Lobby", "JP 1 Tapo"]);
  assert.equal(list[1].size, 3);
  assert.equal(list.some((item) => item.recording), false);

  const started = await recorder.start("room-a", { ...ha, id: "pow-2" }, { mode: "browser", container: "mp4" });
  recorder.appendChunk("room-a", started.recordingId, Buffer.from("x"));
  list = recorder.listRecordings("room-a");
  const live = list.filter((item) => item.recording);
  assert.equal(live.length, 1);
  assert.equal(live[0].cameraId, "pow-2");
  assert.equal(live[0].cameraName, "pow-2");
  await recorder.stopAll();

  assert.deepEqual(recorder.listRecordings("other-room"), []);
});

test("cameraRecordingsList resolves names from the room's cameras", async () => {
  const { recorder, dir } = make();
  fs.mkdirSync(dir("room-a"), { recursive: true });
  fs.writeFileSync(path.join(dir("room-a"), "jp-1-tapo-2026-10-05_20-41-03.webm"), "x");
  const service = { recorder, getCameras: () => [{ id: "jp-1-tapo", name: "JP 1 Tapo" }] };
  const result = await cameraRecordingsList(service, { id: "room-a" });
  assert.equal(result.ok, true);
  assert.equal(result.recordings[0].cameraName, "JP 1 Tapo");
  assert.equal(JSON.stringify(result).includes(os.tmpdir()), false, "no server path is sent");
});

test("resolveRecordingFile stays inside the room's folder", () => {
  const { dir } = make();
  const folder = dir("room-a");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "ok-2026-10-05_20-41-03.mp4"), "x");
  const outside = path.join(path.dirname(folder), "secret.mp4");
  fs.writeFileSync(outside, "secret");
  trySymlink(outside, path.join(folder, "link-2026-10-05_20-41-03.mp4"));
  fs.mkdirSync(path.join(folder, "dir.mp4"));

  assert.equal(resolveRecordingFile(folder, "ok-2026-10-05_20-41-03.mp4"), fs.realpathSync(path.join(folder, "ok-2026-10-05_20-41-03.mp4")));
  assert.equal(resolveRecordingFile(folder, "link-2026-10-05_20-41-03.mp4"), null, "a symlink out is refused");
  assert.equal(resolveRecordingFile(folder, "../secret.mp4"), null);
  assert.equal(resolveRecordingFile(folder, "dir.mp4"), null, "a directory is not a recording");
  assert.equal(resolveRecordingFile(folder, "missing.mp4"), null);
  assert.equal(resolveRecordingFile(path.join(folder, "nope"), "ok.mp4"), null);
});

test("Range headers", () => {
  assert.deepEqual(parseRange("bytes=0-99", 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRange("bytes=900-", 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange("bytes=-100", 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange("bytes=0-99999", 1000), { start: 0, end: 999 });
  assert.equal(parseRange("bytes=1000-", 1000), "unsatisfiable");
  assert.equal(parseRange("bytes=5-2", 1000), "unsatisfiable");
  assert.equal(parseRange("bytes=-0", 1000), "unsatisfiable");
  assert.equal(parseRange(undefined, 1000), null);
  assert.equal(parseRange("items=0-5", 1000), null);
  assert.equal(parseRange("bytes=-", 1000), null);
  assert.equal(parseRange("bytes=0-1,5-9", 1000), null);
});

function get(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: urlPath, headers }, (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
      })
      .on("error", reject);
  });
}

test("GET /camera-recordings serves ranges and refuses anything else", async () => {
  const roomRegistry = require("../server/roomRegistry.js");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "rec-get-"));
  roomRegistry.configure({ getDataFolderPath: () => dataDir });
  const roomId = roomRegistry.listRooms()[0].id;
  const { startLocalServer } = require("../server/localServer.js");
  const recorder = new CameraRecorder({ getDataDir: () => dataDir });

  const folder = path.join(dataDir, "recordings", roomId);
  fs.mkdirSync(folder, { recursive: true });
  const name = "jp-1-tapo-2026-10-05_20-41-03.mp4";
  fs.writeFileSync(path.join(folder, name), "0123456789");
  fs.writeFileSync(path.join(dataDir, "recordings", "secret.mp4"), "secret");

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
    const base = `/camera-recordings/${encodeURIComponent(roomId)}`;

    const whole = await get(port, `${base}/${name}`);
    assert.equal(whole.status, 200);
    assert.equal(whole.headers["content-type"], "video/mp4");
    assert.equal(whole.headers["accept-ranges"], "bytes");
    assert.equal(whole.body.toString(), "0123456789");

    const part = await get(port, `${base}/${name}`, { Range: "bytes=2-5" });
    assert.equal(part.status, 206);
    assert.equal(part.headers["content-range"], "bytes 2-5/10");
    assert.equal(part.body.toString(), "2345");

    const tail = await get(port, `${base}/${name}`, { Range: "bytes=-3" });
    assert.equal(tail.body.toString(), "789");

    const past = await get(port, `${base}/${name}`, { Range: "bytes=50-" });
    assert.equal(past.status, 416);
    assert.equal(past.headers["content-range"], "bytes */10");

    assert.equal((await get(port, `${base}/..%2Fsecret.mp4`)).status, 404);
    assert.equal((await get(port, `${base}/%2e%2e/secret.mp4`)).status, 404);
    assert.equal((await get(port, `${base}/missing.mp4`)).status, 404);
    assert.equal((await get(port, `/camera-recordings/nope/${name}`)).status, 404);
    assert.equal((await get(port, `${base}/notes.txt`)).status, 404);
  } finally {
    await server.stop();
  }
});

test("deleteRecording removes only the named file, and refuses everything unsafe", async () => {
  const { recorder, dir } = make();
  const folder = dir("room-a");
  fs.mkdirSync(folder, { recursive: true });
  const a = "jp-1-tapo-2026-10-05_20-41-03.mp4";
  const part2 = "jp-1-tapo-2026-10-05_20-41-03-part2.mp4";
  fs.writeFileSync(path.join(folder, a), "a");
  fs.writeFileSync(path.join(folder, part2), "b");
  const outside = path.join(path.dirname(folder), "secret.mp4");
  fs.writeFileSync(outside, "secret");
  trySymlink(outside, path.join(folder, "link-2026-10-05_20-41-03.mp4"));
  fs.mkdirSync(path.join(folder, "dir.mp4"));

  assert.deepEqual(recorder.deleteRecording("room-a", a), { ok: true });
  assert.equal(fs.existsSync(path.join(folder, a)), false);
  assert.equal(fs.existsSync(path.join(folder, part2)), true, "a -partN sibling is its own recording");

  for (const bad of ["../secret.mp4", "a/b.mp4", "notes.txt", "", null, ".x.mp4"]) {
    assert.equal(recorder.deleteRecording("room-a", bad).ok, false, String(bad));
  }
  assert.equal(recorder.deleteRecording("room-a", "link-2026-10-05_20-41-03.mp4").ok, false);
  assert.equal(fs.existsSync(outside), true, "a symlink target outside the folder is untouched");
  assert.equal(recorder.deleteRecording("room-a", "dir.mp4").ok, false);
  assert.match(recorder.deleteRecording("room-a", a).error, /already gone/);
  assert.equal(recorder.deleteRecording("room-b", part2).ok, false, "another room's folder is not reachable");
});

test("deleteRecording refuses a browser recording still being written, then allows it once stopped", async () => {
  const { recorder, dir } = make();
  const started = await recorder.start("room-a", ha, { mode: "browser", container: "mp4" });
  recorder.appendChunk("room-a", started.recordingId, Buffer.from("x"));
  const [file] = fs.readdirSync(dir("room-a"));

  const refused = recorder.deleteRecording("room-a", file);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /still being made/);
  assert.ok(fs.existsSync(path.join(dir("room-a"), file)));

  await recorder.stop("room-a", "jp-1-tapo");
  assert.equal(recorder.deleteRecording("room-a", file).ok, true);
});

test("deleteRecording refuses the MediaMTX file being recorded", async () => {
  const { dir } = make();
  const recorder = new CameraRecorder({
    getDataDir: () => path.dirname(path.dirname(dir("room-a"))),
    request: async (method) => ({ ok: true, status: 200, body: { ready: true } }),
  });
  const mtx = { id: "lobby", source: "mediamtx", mainPathName: "cam-room-a-lobby-main" };
  fs.mkdirSync(dir("room-a"), { recursive: true });
  const older = "cam-room-a-lobby-main-2026-10-05_09-00-00.mp4";
  const newest = "cam-room-a-lobby-main-2026-10-05_10-00-00.mp4";
  fs.writeFileSync(path.join(dir("room-a"), older), "o");
  fs.writeFileSync(path.join(dir("room-a"), newest), "n");
  assert.equal((await recorder.start("room-a", mtx)).ok, true);

  assert.equal(recorder.deleteRecording("room-a", newest).ok, false);
  assert.equal(recorder.deleteRecording("room-a", older).ok, true);
});

test("cameraRecordingDelete answers through the handler without a path", async () => {
  const { recorder, dir } = make();
  fs.mkdirSync(dir("room-a"), { recursive: true });
  fs.writeFileSync(path.join(dir("room-a"), "x-2026-10-05_09-00-00.webm"), "x");
  const { cameraRecordingDelete } = require("./cameraHandlers.js");
  const service = { recorder };
  assert.deepEqual(await cameraRecordingDelete(service, { id: "room-a" }, "x-2026-10-05_09-00-00.webm"), { ok: true });
  const gone = await cameraRecordingDelete(service, { id: "room-a" }, "x-2026-10-05_09-00-00.webm");
  assert.equal(gone.ok, false);
  assert.equal(JSON.stringify(gone).includes(os.tmpdir()), false);
  assert.equal((await cameraRecordingDelete(null, { id: "room-a" }, "x.mp4")).ok, false);
});
