// The demo's camera layer, in memory.
//
// main.js constructs FakeCameraService INSTEAD of camera/cameraService.js when
// demo mode is on, so:
//   - MediaMTX is never located, configured or spawned (this file does not
//     import camera/mediamtx*.js or child_process),
//   - no Foscam, RTSP URL or Home Assistant camera is ever contacted,
//   - the cameras shown are the rooms' own cameras.json (seeded, invented),
//     reported as online, and drawn in the browser as an animated
//     "Simulated camera" feed (control_section/cameraStream.js, streamKind
//     "simulated").
//
// It exposes the same surface the handlers and localServer use: start, stop,
// restart, storeFor, getCameras, getStatus, reorderCameras, recorder. Saving
// or deleting a camera is refused (and is also locked at the server gate).

const { CameraConfigStore, subPathNameFor, mainPathNameFor } = require("../camera/cameraConfigStore.js");

const SIMULATED_NOTE = "Simulated camera";
const REFUSED = "Camera settings are switched off in the demo.";

// Stand-in for camera/cameraRecorder.js. Same calls, nothing written: a demo
// recording just counts time, and the Recordings window stays empty.
class FakeCameraRecorder {
  constructor({ clock = () => Date.now() } = {}) {
    this.clock = clock;
    this.active = new Map(); // "room|camera" -> { startedAt, recordingId }
    this.sequence = 0;
  }

  key(roomId, cameraId) {
    return `${roomId}|${cameraId}`;
  }

  async start(roomId, camera, { mode = null } = {}) {
    if (!camera) return { ok: false, error: "That camera no longer exists." };
    const key = this.key(roomId, camera.id);
    const existing = this.active.get(key);
    if (existing) return { ok: true, elapsedMs: this.clock() - existing.startedAt, already: true };
    this.sequence += 1;
    const entry = { startedAt: this.clock(), recordingId: `demo-${this.sequence}` };
    this.active.set(key, entry);
    return { ok: true, elapsedMs: 0, ...(mode === "browser" ? { recordingId: entry.recordingId } : {}) };
  }

  async stop(roomId, cameraId) {
    const key = this.key(roomId, cameraId);
    const entry = this.active.get(key);
    this.active.delete(key);
    return { elapsedMs: entry ? this.clock() - entry.startedAt : 0 };
  }

  async stopAll() {
    this.active.clear();
  }

  statusFor(roomId) {
    const status = {};
    for (const [key, entry] of this.active) {
      const [room, camera] = key.split("|");
      if (room === roomId) status[camera] = { elapsedMs: this.clock() - entry.startedAt };
    }
    return status;
  }

  // A browser recording uploads pieces to /camera-recording/...; they are
  // dropped, and the page is told the upload worked.
  appendChunk() {
    return { ok: true };
  }

  recordingsDir() {
    return null;
  }

  listRecordings() {
    return [];
  }

  deleteRecording() {
    return { ok: false, error: "There are no recordings in the demo." };
  }

  sweepStale() {}

  applyToPaths(paths) {
    return paths;
  }
}

class FakeCameraService {
  constructor({ userDataPath, safeStorage = null, listRooms = null, getActiveRoom = null } = {}) {
    this.userDataPath = userDataPath;
    this.safeStorage = safeStorage;
    this.listRooms = listRooms;
    this.getActiveRoom = getActiveRoom;
    this.storesByRoomId = new Map();
    this.recorder = new FakeCameraRecorder();
    this.state = "stopped";
    this.lastError = null;
    this.isFake = true;
  }

  // The "service" is just a flag: there is no process to start.
  async start() {
    this.state = "online";
    return this.getStatus();
  }

  async stop() {
    this.state = "stopped";
    await this.recorder.stopAll();
  }

  async restart() {
    return this.start();
  }

  isRunning() {
    return this.state === "online";
  }

  storeFor(room) {
    if (!room) throw new Error("A room is required to read or change cameras.");
    let store = this.storesByRoomId.get(room.id);
    if (!store) {
      store = new CameraConfigStore({ userDataPath: this.userDataPath, safeStorage: this.safeStorage, room });
      store.ensureLoaded();
      this.storesByRoomId.set(room.id, store);
    }
    return store;
  }

  getCameras(room) {
    return this.storeFor(room).listCameras();
  }

  // Rebuilt from the stores on every read, so a reorder shows at once and
  // there is no second copy to keep in step.
  get cameras() {
    const rooms = this.listRooms ? this.listRooms() : [];
    const all = [];
    for (const room of rooms) {
      for (const camera of this.storeFor(room).listCameras()) {
        all.push({
          id: camera.id,
          name: camera.name,
          enabled: camera.enabled,
          source: "mediamtx",
          haEntityId: null,
          rotation: camera.rotation || 0,
          roomId: room.id,
          subPathName: subPathNameFor(room.id, camera.id),
          mainPathName: camera.mainStreamPath ? mainPathNameFor(room.id, camera.id) : null,
          state: camera.enabled ? "online" : "disabled",
          error: null,
        });
      }
    }
    return all;
  }

  getStatus() {
    return {
      state: this.state,
      running: this.isRunning(),
      pid: null,
      version: SIMULATED_NOTE,
      binaryPath: null,
      configPath: null,
      storePath: null,
      credentialsPath: null,
      roomId: this.getActiveRoom && this.getActiveRoom() ? this.getActiveRoom().id : null,
      controlApi: null,
      lastError: this.lastError,
      cameras: this.cameras,
    };
  }

  reorderCameras(room, ids) {
    return this.storeFor(room).reorderCameras(ids);
  }

  async saveCamera() {
    return { ok: false, errors: [REFUSED] };
  }

  async deleteCamera() {
    return { ok: false, errors: [REFUSED] };
  }

  async setCameraEnabled() {
    return { ok: false, errors: [REFUSED] };
  }

  async reloadCameras() {
    return { ok: true, hotReloaded: false, restarted: false };
  }
}

module.exports = { FakeCameraService, FakeCameraRecorder, SIMULATED_NOTE };
