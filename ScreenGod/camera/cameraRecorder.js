const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");

const mediamtxConfig = require("./mediamtxConfig.js");

// Records a camera's MAIN stream to the server PC using MediaMTX's own
// recorder: nothing is decoded or re-encoded, the RTSP packets MediaMTX is
// already pulling are written straight into fragmented MP4 (fmp4), which stays
// playable even if the machine loses power mid-recording.
//
// Recording is switched on and off at runtime with the Control API
// (PATCH /v3/config/paths/patch/<name>, loopback only). The state lives HERE,
// in the main process, so every client - the server PC's own window and any
// browser console - sees the same thing. A camera config reload rewrites the
// MediaMTX config file, which would otherwise quietly turn recording off, so
// applyToPaths() carries the active recordings into the generated YAML.
//
// Files (MediaMTX cameras): <data>/recordings/<room>/<mediamtx path>-YYYY-MM-DD_HH-MM-SS.mp4
// Files (Home Assistant cameras, recorded by the browser):
//   <data>/recordings/<room>/<camera id>-YYYY-MM-DD_HH-MM-SS.mp4 (.webm if the
//   browser has no MP4 recorder)
// MediaMTX requires %path in recordPath, so the file is named after the
// stream path (cam-<room>-<camera>-main), not the camera's display name.
//
// Nothing here ever touches a camera credential: only path names and the
// local recordings folder are sent to MediaMTX.

const RECORDINGS_FOLDER = "recordings";
// One file per recording: MediaMTX rotates a segment at this length, and a
// recording longer than a day is rare enough that a second file is acceptable.
const SEGMENT_DURATION = "24h";
// MediaMTX deletes recordings after a day by default. "0s" turns that off - a
// recording the staff asked for must not vanish on its own.
const DELETE_AFTER = "0s";
const REQUEST_TIMEOUT_MS = 5000;

// A Home Assistant camera never touches MediaMTX, so it cannot be recorded
// there. Its picture reaches the browser over WebRTC instead, so the browser
// records it and streams the pieces up to the server (a "browser" recording,
// below). The server never sees the video any other way.
const BROWSER_MODE = "browser";
// Largest piece the server accepts in one request. A browser sends ~3s per
// piece, which is well under this even for a very high bitrate camera.
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
// A browser recording with no piece for this long has lost its page (closed,
// asleep, crashed) and is closed as ended.
const STALE_MS = 20000;
const SWEEP_INTERVAL_MS = 5000;
// What the browser's MediaRecorder actually produced decides the extension: the
// client says which container it got and the server maps that onto this list,
// never trusting a client-supplied extension or name.
const BROWSER_CONTAINERS = { mp4: ".mp4", webm: ".webm" };
const DEFAULT_BROWSER_CONTAINER = "webm";
const RECORDING_ID_PATTERN = /^[0-9a-f]{32}$/;

const HOME_ASSISTANT_REASON =
  "This Home Assistant camera has no stream to record.";
const BROWSER_ONLY_REASON = "This camera is recorded from the browser, not by the server.";
const NO_MAIN_STREAM_REASON = "This camera has no main stream to record.";

function safeSegment(value) {
  return String(value == null ? "" : value).replace(/[^A-Za-z0-9._-]/g, "_") || "_";
}

// Why a camera cannot be recorded, or null when it can. Used by the UI (via
// the camera list) and by start().
function unsupportedReason(camera) {
  if (!camera) return "That camera no longer exists.";
  // Home Assistant cameras record from the browser; whether THIS browser can
  // (MediaRecorder) is the page's to say.
  if (camera.source === "homeassistant") return camera.haEntityId ? null : HOME_ASSISTANT_REASON;
  if (!camera.mainPathName) return NO_MAIN_STREAM_REASON;
  return null;
}

// Minimal JSON request against the loopback Control API. Resolves, never
// rejects: { ok, status, body } or { ok: false, error }.
function defaultRequest(method, apiPath, body) {
  return new Promise((resolve) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const request = http.request(
      {
        host: mediamtxConfig.ENDPOINTS.host,
        port: mediamtxConfig.ENDPOINTS.apiPort,
        method,
        path: apiPath,
        timeout: REQUEST_TIMEOUT_MS,
        headers: payload
          ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
          : {},
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          text += chunk;
        });
        response.on("end", () => {
          let parsed = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = null;
          }
          resolve({ ok: response.statusCode >= 200 && response.statusCode < 300, status: response.statusCode, body: parsed });
        });
      }
    );
    request.on("timeout", () => request.destroy(new Error("Control API request timed out")));
    request.on("error", (error) => resolve({ ok: false, status: 0, error: error.message }));
    if (payload) request.write(payload);
    request.end();
  });
}

function pad(n) {
  return String(n).padStart(2, "0");
}

// YYYY-MM-DD_HH-MM-SS in local time, like MediaMTX's own file names.
function stamp(ms) {
  const d = new Date(ms);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_` +
    `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`
  );
}

class CameraRecorder {
  // `getDataDir` returns the same data folder as data/hint-events.json
  // (path.js getDataFolderPath) - looked up on use, so this module loads
  // outside Electron.
  constructor({ getDataDir, request = defaultRequest, clock = () => Date.now() } = {}) {
    this.getDataDir = getDataDir;
    this.request = request;
    this.clock = clock;
    // "<roomId>/<cameraId>" -> { roomId, cameraId, pathName, startedAt, recordPath }
    this.active = new Map();
    this.sweepTimer = null;
  }

  _key(roomId, cameraId) {
    return `${roomId}/${cameraId}`;
  }

  recordingsDir(roomId) {
    const base = this.getDataDir ? this.getDataDir() : null;
    if (!base) throw new Error("The data folder is not available.");
    return path.join(base, RECORDINGS_FOLDER, safeSegment(roomId));
  }

  // The MediaMTX recordPath template. Forward slashes: MediaMTX (Go) accepts
  // them on Windows, and they avoid any backslash-escape surprise.
  recordPathFor(roomId) {
    const dir = this.recordingsDir(roomId);
    if (dir.includes("%")) {
      throw new Error("The data folder path contains a % sign, which recording cannot use.");
    }
    return path.join(dir, "%path-%Y-%m-%d_%H-%M-%S").split(path.sep).join("/");
  }

  _settings(recordPath) {
    return {
      record: true,
      recordPath,
      recordFormat: "fmp4",
      recordSegmentDuration: SEGMENT_DURATION,
      recordDeleteAfter: DELETE_AFTER,
    };
  }

  // camera: a camera as cameraService reports it (id, source, mainPathName).
  async start(roomId, camera, { mode = null, container = null } = {}) {
    const reason = unsupportedReason(camera);
    if (reason) return { ok: false, error: reason };

    const key = this._key(roomId, camera.id);
    if (this.active.has(key)) return { ok: true, ...this._describe(this.active.get(key)), already: true };

    const fromHomeAssistant = camera.source === "homeassistant";
    if (fromHomeAssistant) {
      if (mode !== BROWSER_MODE) return { ok: false, error: BROWSER_ONLY_REASON };
      return this._startBrowser(roomId, camera, key, container);
    }
    if (mode === BROWSER_MODE) return { ok: false, error: "Only Home Assistant cameras record from the browser." };

    let recordPath;
    try {
      recordPath = this.recordPathFor(roomId);
      fs.mkdirSync(this.recordingsDir(roomId), { recursive: true });
    } catch (error) {
      return { ok: false, error: error.message };
    }

    const name = encodeURIComponent(camera.mainPathName);
    const live = await this.request("GET", `/v3/paths/get/${name}`);
    if (!live.ok && live.status === 0) return { ok: false, error: "The camera service is not running." };
    if (!live.ok || !live.body || !live.body.ready) {
      return { ok: false, error: "The camera is offline, so there is nothing to record." };
    }

    const patched = await this.request("PATCH", `/v3/config/paths/patch/${name}`, this._settings(recordPath));
    if (!patched.ok) return { ok: false, error: "The camera service refused to start recording." };

    const entry = {
      roomId,
      cameraId: camera.id,
      pathName: camera.mainPathName,
      startedAt: this.clock(),
      recordPath,
    };
    this.active.set(key, entry);
    return { ok: true, ...this._describe(entry) };
  }

  // ---- browser recordings (Home Assistant cameras) -------------------------

  // The server picks the file and issues the id; a client can only say "append
  // to recording <id>", never where, so no client-supplied path exists.
  _startBrowser(roomId, camera, key, container) {
    let dir;
    try {
      dir = this.recordingsDir(roomId);
      fs.mkdirSync(dir, { recursive: true });
    } catch (error) {
      return { ok: false, error: error.message };
    }

    const startedAt = this.clock();
    const entry = {
      kind: "browser",
      id: crypto.randomBytes(16).toString("hex"),
      roomId,
      cameraId: camera.id,
      startedAt,
      lastChunkAt: startedAt,
      dir,
      extension: BROWSER_CONTAINERS[container] || BROWSER_CONTAINERS[DEFAULT_BROWSER_CONTAINER],
      baseName: `${safeSegment(camera.id)}-${stamp(startedAt)}`,
      part: 0,
      fd: null,
      filePath: null,
      bytes: 0,
    };
    try {
      this._openPart(entry);
    } catch {
      return { ok: false, error: "Could not create the recording file." };
    }
    this.active.set(key, entry);
    this._ensureSweeper();
    return { ok: true, ...this._describe(entry), recordingId: entry.id };
  }

  // Part 1 is <base>.<ext>; a stream that drops and comes back continues in
  // <base>-part2.<ext>, because a new MediaRecorder writes a new header (WebM)
  // or init segment (fragmented MP4), so its output must not be appended to
  // the previous file.
  _openPart(entry) {
    this._closePart(entry);
    entry.part += 1;
    const suffix = entry.part === 1 ? "" : `-part${entry.part}`;
    let candidate = path.join(entry.dir, `${entry.baseName}${suffix}${entry.extension}`);
    let n = 2;
    while (fs.existsSync(candidate)) {
      candidate = path.join(entry.dir, `${entry.baseName}${suffix}-${n}${entry.extension}`);
      n += 1;
    }
    entry.fd = fs.openSync(candidate, "wx");
    entry.filePath = candidate;
    entry.partBytes = 0;
  }

  _closePart(entry) {
    if (entry.fd === null || entry.fd === undefined) return;
    try {
      fs.closeSync(entry.fd);
    } catch {
      /* already closed */
    }
    entry.fd = null;
    // A part that never received a byte is not a recording.
    if (!entry.partBytes && entry.filePath) {
      try {
        fs.rmSync(entry.filePath, { force: true });
      } catch {
        /* leave it */
      }
    }
  }

  // Appends one piece. `stopped: true` tells the client its recording is over
  // (stopped from another console, or closed as stale) so it stops recording.
  appendChunk(roomId, recordingId, buffer, { newFile = false } = {}) {
    const gone = { ok: false, status: 404, stopped: true, error: "This recording has ended." };
    if (typeof recordingId !== "string" || !RECORDING_ID_PATTERN.test(recordingId)) return gone;
    const entry = [...this.active.values()].find(
      (candidate) => candidate.kind === "browser" && candidate.id === recordingId && candidate.roomId === roomId
    );
    if (!entry) return gone;

    if (!Buffer.isBuffer(buffer)) return { ok: false, status: 400, error: "No data." };
    if (buffer.length > MAX_CHUNK_BYTES) return { ok: false, status: 413, error: "That piece is too large." };

    try {
      if (newFile && entry.partBytes > 0) this._openPart(entry);
      if (buffer.length) {
        fs.writeSync(entry.fd, buffer);
        entry.partBytes += buffer.length;
        entry.bytes += buffer.length;
      }
    } catch {
      this._finish(entry);
      return { ok: false, status: 500, error: "Could not write the recording." };
    }
    entry.lastChunkAt = this.clock();
    return { ok: true, status: 200, bytes: entry.bytes };
  }

  _finish(entry) {
    this.active.delete(this._key(entry.roomId, entry.cameraId));
    this._closePart(entry);
  }

  // Closes any browser recording that has gone quiet.
  sweepStale() {
    const now = this.clock();
    let closed = 0;
    for (const entry of [...this.active.values()]) {
      if (entry.kind === "browser" && now - entry.lastChunkAt > STALE_MS) {
        this._finish(entry);
        closed += 1;
      }
    }
    if (![...this.active.values()].some((entry) => entry.kind === "browser")) this._clearSweeper();
    return closed;
  }

  _ensureSweeper() {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sweepStale(), SWEEP_INTERVAL_MS);
    if (this.sweepTimer.unref) this.sweepTimer.unref();
  }

  _clearSweeper() {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  async stop(roomId, cameraId) {
    const key = this._key(roomId, cameraId);
    const entry = this.active.get(key);
    if (!entry) return { ok: true, recording: false };
    if (entry.kind === "browser") {
      this._finish(entry);
      return { ok: true, recording: false, elapsedMs: Math.max(0, this.clock() - entry.startedAt) };
    }
    this.active.delete(key);
    // If MediaMTX is gone or the path no longer exists, the recording has
    // ended anyway - the state is cleared either way.
    await this.request("PATCH", `/v3/config/paths/patch/${encodeURIComponent(entry.pathName)}`, { record: false });
    return { ok: true, recording: false, elapsedMs: Math.max(0, this.clock() - entry.startedAt) };
  }

  // Called before MediaMTX is stopped, so every file is closed cleanly.
  async stopAll() {
    const entries = [...this.active.values()];
    await Promise.all(entries.map((entry) => this.stop(entry.roomId, entry.cameraId)));
    this._clearSweeper();
  }

  _describe(entry) {
    return { recording: true, startedAt: entry.startedAt, elapsedMs: Math.max(0, this.clock() - entry.startedAt) };
  }

  // { [cameraId]: { startedAt, elapsedMs } } for one room.
  statusFor(roomId) {
    const result = {};
    for (const entry of this.active.values()) {
      if (entry.roomId === roomId) result[entry.cameraId] = this._describe(entry);
    }
    return result;
  }

  // Names of the files in `names` that a recorder is writing right now:
  // a browser recording's open part, or the newest file of a MediaMTX path
  // that is recording.
  _writingFiles(roomId, names) {
    const writing = new Set();
    const newestByPrefix = new Map();
    for (const name of names) {
      if (!isRecordingFileName(name)) continue;
      const { prefix, startedAt } = parseRecordingName(name);
      const best = newestByPrefix.get(prefix);
      if (!best || (startedAt || 0) > best.startedAt) newestByPrefix.set(prefix, { name, startedAt: startedAt || 0 });
    }
    for (const entry of this.active.values()) {
      if (entry.roomId !== roomId) continue;
      if (entry.kind === "browser") {
        if (entry.filePath) writing.add(path.basename(entry.filePath));
      } else {
        const newest = newestByPrefix.get(entry.pathName);
        if (newest) writing.add(newest.name);
      }
    }
    return writing;
  }

  // Deletes ONE recording of this room, by name. The name goes through the same
  // check as playback (strict pattern, real path directly inside the room's
  // recordings folder), and a file still being recorded is refused. Sibling
  // -partN files are separate recordings and are left alone.
  deleteRecording(roomId, name) {
    let dir;
    try {
      dir = this.recordingsDir(roomId);
    } catch (error) {
      return { ok: false, error: error.message };
    }
    if (!isRecordingFileName(name)) return { ok: false, error: "That is not a recording." };
    const file = resolveRecordingFile(dir, name);
    if (!file) return { ok: false, error: "That recording is already gone." };

    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      /* resolveRecordingFile already found the file */
    }
    if (this._writingFiles(roomId, names).has(name)) {
      return { ok: false, error: "That recording is still being made. Stop it first." };
    }
    try {
      fs.unlinkSync(file);
    } catch {
      return { ok: false, error: "Could not delete the recording." };
    }
    return { ok: true };
  }

  // The recordings folder of one room, newest first. `cameraNames` maps a camera
  // id to its display name; an unknown id is shown as the id. A file the
  // recorder is writing right now is marked `recording`.
  listRecordings(roomId, cameraNames = {}) {
    let dir;
    let names;
    try {
      dir = this.recordingsDir(roomId);
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }

    const writing = this._writingFiles(roomId, names);

    const items = [];
    for (const name of names) {
      if (!isRecordingFileName(name)) continue;
      let stats;
      try {
        stats = fs.statSync(path.join(dir, name));
      } catch {
        continue;
      }
      if (!stats.isFile()) continue;
      const { prefix, startedAt } = parseRecordingName(name);
      // MediaMTX names its files after the stream path: cam-<room>-<id>-main.
      const mediaMtx = new RegExp(`^cam-${roomId.replace(/[^A-Za-z0-9]/g, "[^A-Za-z0-9]")}-(.+)-main$`).exec(prefix);
      const cameraId = mediaMtx ? mediaMtx[1] : prefix;
      items.push({
        file: name,
        cameraId,
        cameraName: cameraNames[cameraId] || cameraId,
        startedAt: startedAt || Math.round(stats.birthtimeMs || stats.mtimeMs),
        size: stats.size,
        recording: writing.has(name),
      });
    }
    return items.sort((a, b) => b.startedAt - a.startedAt || (a.file < b.file ? 1 : -1));
  }

  // Adds the record settings to the path map about to be written to the YAML,
  // and forgets recordings whose camera is gone from it.
  applyToPaths(paths) {
    for (const [key, entry] of [...this.active]) {
      if (entry.kind === "browser") continue;
      if (!paths[entry.pathName]) {
        this.active.delete(key);
        continue;
      }
      Object.assign(paths[entry.pathName], this._settings(entry.recordPath));
    }
    return paths;
  }
}

// ---- listing and serving what has been recorded ----------------------------

// Only plain names of this shape are ever listed or served: no path separator,
// no leading dot, one of the two extensions the recorders write.
const RECORDING_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.(mp4|webm)$/;
const TIMESTAMP_PATTERN = /-(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})(?=-part\d+|-\d+|\.|$)/;

function isRecordingFileName(name) {
  return typeof name === "string" && RECORDING_FILE_PATTERN.test(name);
}

// What a file name says about it: the part before the timestamp (a camera id,
// or MediaMTX's cam-<room>-<id>-main) and when it started.
function parseRecordingName(name) {
  const match = TIMESTAMP_PATTERN.exec(name);
  if (!match) return { prefix: name.replace(/\.[^.]+$/, ""), startedAt: null };
  const [, y, mo, d, h, mi, sec] = match;
  return {
    prefix: name.slice(0, match.index),
    startedAt: new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec)).getTime(),
  };
}

// Absolute path of one recording of this room, or null. The name must match the
// strict pattern, the file must sit DIRECTLY in the room's recordings folder and
// its real path must still be inside that folder (a symlink cannot lead out).
function resolveRecordingFile(recordingsDir, name) {
  if (!isRecordingFileName(name)) return null;
  try {
    const folder = fs.realpathSync(recordingsDir);
    const candidate = path.join(folder, name);
    const real = fs.realpathSync(candidate);
    if (path.dirname(real) !== folder) return null;
    return fs.statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

module.exports = {
  CameraRecorder,
  isRecordingFileName,
  parseRecordingName,
  resolveRecordingFile,
  RECORDING_FILE_PATTERN,
  unsupportedReason,
  BROWSER_MODE,
  MAX_CHUNK_BYTES,
  STALE_MS,
  HOME_ASSISTANT_REASON,
  BROWSER_ONLY_REASON,
  NO_MAIN_STREAM_REASON,
  RECORDINGS_FOLDER,
};
