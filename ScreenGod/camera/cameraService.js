const fs = require("fs");
const http = require("http");

const { resolveMediaMtxBinary } = require("./mediamtxBinary.js");
const mediamtxConfig = require("./mediamtxConfig.js");
const { MediaMtxProcess } = require("./mediamtxProcess.js");
const cameraConfigStore = require("./cameraConfigStore.js");
const { CameraRecorder } = require("./cameraRecorder.js");
const { CameraConfigStore } = cameraConfigStore;

// Phase C1/C2/C3 (CAMERA_PLAN.md): the single object main.js talks to for
// cameras.
//
// It orchestrates the pieces below it and owns none of their detail:
//   mediamtxBinary.js      - where the executable is
//   mediamtxConfig.js      - what configuration it runs with, and where that lives
//   mediamtxProcess.js     - the child process lifecycle
//   cameraConfigStore.js   - which cameras exist, and their (encrypted) credentials
//
// Phase C3 replaced the temporary `.env` test camera with the persistent store
// and added hot reload: a camera can be added, edited, disabled or deleted and
// MediaMTX picks the change up WITHOUT the process being restarted and without
// ScreenGod being restarted.

const LOG_PREFIX = "[Camera]";

// How long to wait for the Control API to answer after spawning MediaMTX.
const HEALTH_CHECK_TIMEOUT_MS = 10000;
const HEALTH_CHECK_INTERVAL_MS = 250;
const HEALTH_CHECK_REQUEST_TIMEOUT_MS = 2000;

// How often to ask the Control API whether the configured paths are actually
// receiving their camera. 3s is responsive enough for a Game Master console
// without hammering the API (MediaMTX serves it on the same goroutine pool as
// media, so a tight poll is not free).
const PATH_POLL_INTERVAL_MS = 3000;

// Grace window after the monitor starts, during which a path that has never
// been online yet is treated as "still connecting" rather than offline. It only
// suppresses the *first* offline announcement for a never-seen path; a camera
// that is genuinely unreachable is reported as offline once this expires.
const SOURCE_CONNECT_GRACE_MS = 15000;

// How long to wait for MediaMTX to notice a rewritten config file and apply it.
// MediaMTX watches its config file and reloads in-process; this is the proof
// that it actually did, rather than an assumption that it did.
const HOT_RELOAD_TIMEOUT_MS = 8000;
const HOT_RELOAD_INTERVAL_MS = 200;
// The second, forced attempt gets a shorter budget so a genuinely wedged
// MediaMTX still answers the operator inside ~15s rather than 16s+.
const HOT_RELOAD_RETRY_TIMEOUT_MS = 5000;

// MediaMTX's config-file watcher IGNORES a change that arrives less than one
// second after the change before it - it drops the event rather than deferring
// it, so nothing later re-applies the file and the running config stays behind
// the config on disk indefinitely. Reproduced against the vendored v1.20.1
// binary (Phase C7): two writes 200ms apart applied only the first; the same
// two writes 1.3s apart both applied. Phase C6 saw this as "two saves inside
// one reload window leave MediaMTX behind".
//
// So consecutive config writes are spaced at least this far apart. Reloads are
// already serialised, so the cost is a sub-second delay on the second of two
// rapid saves - never a dropped one.
const MIN_CONFIG_WRITE_INTERVAL_MS = 1100;

// Debounce for the camera-store file watcher, and how long our own writes
// suppress it (so a save we performed doesn't trigger a second reload).
const STORE_WATCH_DEBOUNCE_MS = 300;
const STORE_WATCH_SUPPRESS_MS = 1500;

class CameraService {
  // `userDataPath`, `appRootPath`, `resourcesPath`, `packaged` and
  // `safeStorage` are passed in rather than read from Electron here, so the
  // camera modules stay testable and free of an Electron import.
  constructor({
    userDataPath,
    appRootPath,
    resourcesPath,
    packaged,
    safeStorage = null,
    getActiveRoom = null,
    listRooms = null,
    getDataDir = null,
  }) {
    this.userDataPath = userDataPath;
    this.appRootPath = appRootPath;
    this.resourcesPath = resourcesPath;
    this.packaged = !!packaged;

    this.binary = null;
    this.process = null;
    this.configPath = null;

    // "stopped" | "starting" | "online" | "degraded" | "unavailable"
    this.state = "stopped";
    this.lastError = null;

    this.startPromise = null;
    this.exitHooksInstalled = false;

    // Cameras belong to a room, so there is one store per room rather than one
    // per machine. Lazily created and cached by room id.
    //
    // MediaMTX streams EVERY room's cameras, not just one.
    //
    // This reversed an earlier decision. The venue runs a single server PC that
    // holds all rooms' data, with a thin control PC per room, and all three
    // rooms are played at the same time - routinely, not exceptionally. So the
    // server carries every room's cameras concurrently (4 per room), and the
    // path map holds 12 entries rather than 4. Scoping the stream to an
    // "active room" would have left the other two control PCs looking at a dead
    // camera wall while their games were running.
    this.safeStorage = safeStorage;
    this.getActiveRoom = getActiveRoom;
    this.listRooms = listRooms;
    this.storesByRoomId = new Map();

    // Records a camera's main stream to <data>/recordings (camera/cameraRecorder.js).
    this.recorder = new CameraRecorder({ getDataDir });

    // Generated MediaMTX path definitions. This is the ONLY place in the
    // service a credentialed RTSP URL exists, and it exists only long enough to
    // be written into the generated YAML. Everything that logs or reports
    // status uses `this.cameras`, whose sources are pre-redacted.
    this.cameraPaths = {};
    this.cameras = [];

    // Only substream paths are monitored: a `cam-<id>-main` path is
    // sourceOnDemand, so it is legitimately "not ready" whenever nobody is
    // watching the expanded view, and reporting that as offline would be noise.
    this.monitoredPaths = [];
    // pathName -> "unknown" | "online" | "offline"
    this.pathStates = new Map();
    this.pathPollTimer = null;
    this.pathGraceDeadline = 0;

    // Serialises reloads so two rapid config changes can't interleave two
    // config writes and two verifications.
    this.reloadChain = Promise.resolve();
    // When the config file was last written, so the next write can be spaced
    // clear of MediaMTX's one-second watcher window.
    this.lastConfigWriteAt = 0;

    this.storeWatcher = null;
    this.storeWatchTimer = null;
    this.suppressStoreWatchUntil = 0;
  }

  // ---- lifecycle ----------------------------------------------------------

  // Never throws. A camera subsystem that can't come up must not stop
  // ScreenGod from starting (CAMERA_PLAN.md Phase C1), so every failure here
  // is logged and reported through getStatus() instead.
  async start() {
    // Idempotent: a second call while running (or while a first call is still
    // in flight) must not produce a second MediaMTX.
    if (this.process && this.process.isRunning()) {
      console.log(`${LOG_PREFIX} Camera service already running (MediaMTX pid ${this.process.getPid()}).`);
      return this.getStatus();
    }
    if (this.startPromise) return this.startPromise;

    this.startPromise = this._doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async _doStart() {
    this.state = "starting";
    this.lastError = null;

    // 1. Locate the vendored MediaMTX for this platform.
    this.binary = resolveMediaMtxBinary({
      packaged: this.packaged,
      appRootPath: this.appRootPath,
      resourcesPath: this.resourcesPath,
    });

    if (!this.binary.ok) {
      // Loud, but not fatal - the rest of ScreenGod carries on without cameras.
      console.error(`${LOG_PREFIX} MediaMTX is unavailable: ${this.binary.reason}`);
      console.error(`${LOG_PREFIX} Camera features are disabled for this session. ScreenGod will continue without them.`);
      return this._fail("unavailable", this.binary.reason);
    }

    console.log(
      `${LOG_PREFIX} MediaMTX ${this.binary.version || "(version unknown)"} ` +
        `resolved for ${this.binary.platformKey} ` +
        `(${this.binary.packaged ? "packaged" : "development"}): ${this.binary.binaryPath}`
    );

    // 2. Load the camera store (migrating the Phase C2 `.env` camera on first
    //    run) and turn it into MediaMTX paths, then generate the config under
    //    userData - never into the app directory.
    // Cameras resolve through the active room now, so this can throw where it
    // previously could not (no room registry, or no rooms yet). start() is
    // documented as never throwing - main.js awaits it during whenReady - so a
    // room failure has to become a reported service state, not a rejection.
    try {
      this._loadCameras({ migrate: true });
    } catch (error) {
      console.error(`${LOG_PREFIX} Could not resolve the active room's cameras: ${error.message}`);
      return this._fail("unavailable", `Could not resolve the active room's cameras: ${error.message}`);
    }

    try {
      mediamtxConfig.ensureMediaMtxDir(this.userDataPath);
      this.configPath = mediamtxConfig.writeConfig(this.userDataPath, { paths: this.cameraPaths });
      this.lastConfigWriteAt = Date.now();
      console.log(`${LOG_PREFIX} MediaMTX config written to ${this.configPath}`);
    } catch (error) {
      console.error(`${LOG_PREFIX} Could not write MediaMTX config:`, error.message);
      return this._fail("unavailable", `Could not write MediaMTX config: ${error.message}`);
    }

    // 3. Start the process.
    if (!this.process) {
      this.process = new MediaMtxProcess({
        binaryPath: this.binary.binaryPath,
        configPath: this.configPath,
        workingDir: mediamtxConfig.getMediaMtxDir(this.userDataPath),
        pidFilePath: mediamtxConfig.getPidFilePath(this.userDataPath),
      });
    }
    this._installExitHooks();

    const spawned = await this.process.start();
    if (!spawned) {
      return this._fail("unavailable", "MediaMTX failed to start - see the log above.");
    }

    // 4. Prove it's actually serving, not just running.
    const health = await this.waitForHealthy();
    if (!health.ok) {
      // The process is up but the API never answered. Leave MediaMTX running
      // (its own logs are the best diagnostic) and report degraded.
      console.error(`${LOG_PREFIX} MediaMTX Control API did not become reachable: ${health.error}`);
      this.state = "degraded";
      this.lastError = health.error;
      return this.getStatus();
    }

    this.state = "online";
    console.log(
      `${LOG_PREFIX} MediaMTX Control API is reachable at ${mediamtxConfig.CONTROL_API_BASE} ` +
        `(${health.pathCount} path(s) configured).`
    );

    // 5. Watch the configured paths and report online/offline transitions, and
    //    watch the camera store so an external edit is picked up live.
    this._startPathMonitor();
    this._startStoreWatcher();

    return this.getStatus();
  }

  async stop() {
    this._stopPathMonitor();
    this._stopStoreWatcher();
    // Close every recording while MediaMTX is still up to finish its files.
    try {
      await this.recorder.stopAll();
    } catch (error) {
      console.warn(`${LOG_PREFIX} Could not stop recordings cleanly:`, error.message);
    }
    if (!this.process) {
      this.state = "stopped";
      return;
    }
    await this.process.stop();
    this.state = "stopped";
  }

  async restart() {
    if (!this.process) return this.start();
    this._stopPathMonitor();

    // Regenerate the config first so a restart always picks up current settings.
    try {
      this._loadCameras();
    } catch (error) {
      console.error(`${LOG_PREFIX} Could not resolve the active room's cameras:`, error.message);
      return this._fail("unavailable", `Could not resolve the active room's cameras: ${error.message}`);
    }
    try {
      this.configPath = mediamtxConfig.writeConfig(this.userDataPath, { paths: this.cameraPaths });
      this.lastConfigWriteAt = Date.now();
    } catch (error) {
      console.error(`${LOG_PREFIX} Could not rewrite MediaMTX config before restart:`, error.message);
    }
    const ok = await this.process.restart();
    if (!ok) return this._fail("unavailable", "MediaMTX failed to restart.");
    const health = await this.waitForHealthy();
    this.state = health.ok ? "online" : "degraded";
    this.lastError = health.ok ? null : health.error;
    if (health.ok) {
      this._startPathMonitor();
      this._startStoreWatcher();
    }
    return this.getStatus();
  }

  isRunning() {
    return !!this.process && this.process.isRunning();
  }

  // The store for one room, created on first use. Throws rather than guessing
  // if there is no room - a camera with no room has nowhere to live.
  storeFor(room) {
    if (!room) throw new Error("A room is required to read or change cameras.");
    let store = this.storesByRoomId.get(room.id);
    if (!store) {
      store = new CameraConfigStore({
        userDataPath: this.userDataPath,
        safeStorage: this.safeStorage,
        room,
      });
      this.storesByRoomId.set(room.id, store);
    }
    return store;
  }

  // The room whose cameras this machine actually streams.
  activeRoom() {
    const room = this.getActiveRoom ? this.getActiveRoom() : null;
    if (!room) throw new Error("No active room - cameras cannot be resolved.");
    return room;
  }

  get configStore() {
    return this.storeFor(this.activeRoom());
  }

  // Every room's cameras are streamed now, so a change to ANY room has to reach
  // the running process rather than only the disk. Kept as a method (rather
  // than deleting the call sites) so the reason is visible where it is used.
  _isStreamedRoom() {
    return true;
  }

  getStatus() {
    return {
      state: this.state,
      running: this.isRunning(),
      pid: this.process ? this.process.getPid() : null,
      version: this.binary && this.binary.ok ? this.binary.version : null,
      binaryPath: this.binary ? this.binary.binaryPath || null : null,
      configPath: this.configPath,
      // Resolved lazily via the active room, so status stays reportable
      // even before a room is available (during early startup, say).
      storePath: this._activeStorePathOrNull(),
      credentialsPath: cameraConfigStore.getCredentialsPath(this.userDataPath),
      roomId: this.getActiveRoom && this.getActiveRoom() ? this.getActiveRoom().id : null,
      controlApi: mediamtxConfig.CONTROL_API_BASE,
      lastError: this.lastError,
      // Credential-free by construction: `this.cameras` comes from
      // cameraConfigStore.describeCamera(), which strips the ciphertext and
      // pre-redacts every source URL.
      cameras: this.cameras.map((camera) => ({
        ...camera,
        state: this._cameraState(camera),
      })),
    };
  }

  _activeStorePathOrNull() {
    try {
      return this.configStore.storePath;
    } catch {
      return null;
    }
  }

  // Safe (credential-free) camera list for one room. Administering a room this
  // machine does not stream is legitimate, so this takes the room rather than
  // assuming the active one.
  getCameras(room) {
    return this.storeFor(room).listCameras();
  }

  // ---- camera configuration (Phase C3) ------------------------------------

  // Reads the persisted cameras and turns them into MediaMTX paths.
  //
  // Everything credential-bearing stays inside `this.cameraPaths`, which goes
  // straight to the YAML generator. `this.cameras` is the redacted view used
  // for logging and status.
  _loadCameras({ migrate = false } = {}) {
    const previousStates = this.pathStates;

    if (migrate) {
      // Before anything reads a room's cameras, fold a pre-split venue-wide
      // store into the new layout. Runs once: it renames the old file aside.
      cameraConfigStore.migrateLegacyStore({
        userDataPath: this.userDataPath,
        safeStorage: this.safeStorage,
        rooms: this.listRooms ? this.listRooms() : [],
        fallbackRoom: this.getActiveRoom ? this.getActiveRoom() : null,
      });
    }

    if (migrate) {
      // The .env migration is a one-off for the original single camera, so it
      // lands in the active room rather than being applied to all of them.
      this.configStore.load();
      const result = this.configStore.migrateFromEnv(process.env);
      if (!result.migrated && result.reason) {
        console.log(`${LOG_PREFIX} No camera configuration migrated from .env: ${result.reason}.`);
      }
    }

    // Every room, because every room can be playing right now.
    const rooms = this.listRooms ? this.listRooms() : [];
    if (rooms.length === 0) throw new Error("No rooms available - cameras cannot be resolved.");

    const paths = {};
    const cameras = [];
    // The service is disabled only if EVERY room says so - one room opting out
    // must not silence the others.
    let anyRoomEnabled = false;

    for (const room of rooms) {
      const store = this.storeFor(room);
      store.load();
      if (store.isServiceEnabled()) anyRoomEnabled = true;

      const built = store.buildMediaMtxPaths();
      Object.assign(paths, built.paths);
      // Tag each camera with its room so status, logging and the UI can tell
      // which room a tile belongs to once several rooms are on one machine.
      for (const camera of built.cameras) cameras.push({ ...camera, roomId: room.id });
    }

    // Active recordings must survive a config rewrite, or MediaMTX would
    // reload the file and quietly switch them off.
    this.cameraPaths = this.recorder.applyToPaths(paths);
    this.cameras = cameras;

    this.pathStates = new Map();
    this.monitoredPaths = [];

    if (this.cameras.length === 0) {
      console.log(`${LOG_PREFIX} No cameras configured in any room.`);
      return;
    }
    if (!anyRoomEnabled) {
      console.warn(`${LOG_PREFIX} The camera service is disabled in configuration - no camera paths generated.`);
      return;
    }

    for (const camera of this.cameras) {
      const label = `"${camera.name}" (${camera.id})`;

      if (camera.state === "disabled") {
        console.log(`${LOG_PREFIX} Camera ${label} is disabled - no paths generated.`);
        continue;
      }
      if (camera.error) {
        // Per-camera failure (most often an undecryptable password). It costs
        // this camera its paths and nothing else - every other camera is
        // configured exactly as normal.
        console.error(`${LOG_PREFIX} Camera ${label} is unavailable: ${camera.error}`);
        continue;
      }

      if (camera.source === "homeassistant") {
        // A Home Assistant camera has no MediaMTX path, so there is nothing
        // here to configure and nothing to monitor. Registering it anyway made
        // the path monitor look for a path MediaMTX was never given and report
        // the camera "offline" / "RTSP source unavailable" forever. Its real
        // liveness is the renderer's WebRTC session, which reports itself
        // through CameraStream's onState.
        console.log(`${LOG_PREFIX} Camera ${label} streams from Home Assistant - no MediaMTX path.`);
        continue;
      }

      // Carry a known state across a reload so a config change doesn't
      // re-announce "online" for a camera that never went away.
      // Watch the path the views actually stream. Every view streams the main
      // path now, and nothing asks for the substream - so watching the
      // substream would report every camera "offline" while its tile played
      // perfectly.
      const watched = streamedPathName(camera);
      this.pathStates.set(watched, previousStates.get(watched) || "unknown");
      this.monitoredPaths.push({ cameraId: camera.id, pathName: watched });

      console.log(
        `${LOG_PREFIX} Configured path "${watched}" <- ${
          camera.mainPathName ? camera.redactedMainSource : camera.redactedSubSource
        }`
      );
      if (camera.mainPathName) {
        console.log(
          `${LOG_PREFIX} Fallback path "${camera.subPathName}" <- ${camera.redactedSubSource} (on demand)`
        );
      }
    }
  }

  // ---- hot reload (Phase C3) ----------------------------------------------

  // Regenerates the MediaMTX config from the camera store and waits for
  // MediaMTX to apply it IN PLACE. MediaMTX is not restarted for an ordinary
  // add / edit / delete.
  //
  // Resolves (never rejects) with:
  //   { ok, hotReloaded, restarted, pidBefore, pidAfter, error? }
  reloadCameras(reason = "camera configuration change") {
    this.reloadChain = this.reloadChain.then(
      () => this._doReload(reason),
      () => this._doReload(reason)
    );
    return this.reloadChain;
  }

  async _doReload(reason) {
    const pidBefore = this.process ? this.process.getPid() : null;

    console.log(`${LOG_PREFIX} Applying ${reason}...`);
    try {
      this._loadCameras();
    } catch (error) {
      const message = `Could not resolve the active room's cameras: ${error.message}`;
      console.error(`${LOG_PREFIX} ${message}`);
      this.lastError = message;
      return { ok: false, hotReloaded: false, restarted: false, pidBefore, pidAfter: pidBefore, error: message };
    }

    try {
      await this._writeConfigSpaced();
    } catch (error) {
      const message = `Could not write MediaMTX config: ${error.message}`;
      console.error(`${LOG_PREFIX} ${message}`);
      this.lastError = message;
      return { ok: false, hotReloaded: false, restarted: false, pidBefore, pidAfter: pidBefore, error: message };
    }

    if (!this.isRunning()) {
      // Nothing to hot reload into. The regenerated config is on disk and will
      // be used the next time MediaMTX starts.
      console.warn(`${LOG_PREFIX} MediaMTX is not running - the new configuration will apply when it next starts.`);
      this._startPathMonitor();
      return {
        ok: true,
        hotReloaded: false,
        restarted: false,
        pidBefore,
        pidAfter: null,
        error: null,
        note: "MediaMTX was not running",
      };
    }

    let verification = await this._waitForConfigApplied();

    if (!verification.ok && this.isRunning()) {
      // Belt and braces for the watcher window above, and for any other reason
      // MediaMTX might not have seen the change: rewrite the identical config
      // (spaced clear of the last write) so a FRESH event is delivered, and
      // verify once more before reporting a failure. Phase C6 could only tell
      // the operator to "save again"; this does it for them.
      console.warn(
        `${LOG_PREFIX} MediaMTX has not applied the new configuration ` +
          `(${verification.error}) - rewriting it to force a fresh reload.`
      );
      try {
        await this._writeConfigSpaced();
        verification = await this._waitForConfigApplied(HOT_RELOAD_RETRY_TIMEOUT_MS);
      } catch (error) {
        verification = { ok: false, error: `could not rewrite the config: ${error.message}` };
      }
    }

    const pidAfter = this.process ? this.process.getPid() : null;

    // Restart the monitor last, so the grace window covers cameras that were
    // just added and are still dialling.
    this._startPathMonitor();

    if (!verification.ok) {
      // Reported, not swallowed: CAMERA_PLAN.md requires a failed hot reload to
      // surface rather than silently leaving MediaMTX on the old config.
      const message = `MediaMTX did not apply the new configuration: ${verification.error}`;
      console.error(`${LOG_PREFIX} ${message}`);
      this.lastError = message;
      return { ok: false, hotReloaded: false, restarted: false, pidBefore, pidAfter, error: message };
    }

    this.lastError = null;
    const restarted = pidBefore !== null && pidAfter !== null && pidBefore !== pidAfter;
    console.log(
      `${LOG_PREFIX} MediaMTX hot-reloaded its configuration ` +
        `(${verification.pathNames.length} path(s), pid ${pidAfter}${restarted ? " - PROCESS RESTARTED" : " unchanged"}).`
    );

    return { ok: true, hotReloaded: true, restarted, pidBefore, pidAfter, error: null };
  }

  // Writes the MediaMTX config atomically (temp file + rename, so MediaMTX can
  // never observe a half-written file), never less than
  // MIN_CONFIG_WRITE_INTERVAL_MS after the previous write - see that constant
  // for why a closer write would simply be ignored.
  async _writeConfigSpaced() {
    const sinceLast = Date.now() - this.lastConfigWriteAt;
    if (this.lastConfigWriteAt && sinceLast < MIN_CONFIG_WRITE_INTERVAL_MS) {
      await delay(MIN_CONFIG_WRITE_INTERVAL_MS - sinceLast);
    }
    this.configPath = mediamtxConfig.writeConfig(this.userDataPath, { paths: this.cameraPaths });
    this.lastConfigWriteAt = Date.now();
    return this.configPath;
  }

  // Polls the Control API until the paths MediaMTX is configured with match the
  // ones we just wrote. Comparing names alone would miss an edit that only
  // changes a source (a different stream path, host or port), so the REDACTED
  // source is compared too - never the credentialed one.
  async _waitForConfigApplied(timeoutMs = HOT_RELOAD_TIMEOUT_MS) {
    const expected = new Map();
    for (const camera of this.cameras) {
      if (camera.state === "disabled" || camera.error) continue;
      // A Home Assistant camera is never written into the MediaMTX config, so
      // waiting for MediaMTX to report a path for it would never succeed. It
      // used to time out here and tell the operator the save had half-failed
      // and to "Save again" - advice that could not possibly help, on a save
      // that had in fact worked.
      if (camera.source === "homeassistant") continue;
      expected.set(camera.subPathName, camera.redactedSubSource);
      if (camera.mainPathName) expected.set(camera.mainPathName, camera.redactedMainSource);
    }

    const deadline = Date.now() + timeoutMs;
    let lastProblem = "the Control API never answered";

    while (Date.now() < deadline) {
      const result = await this._apiGet(mediamtxConfig.CONTROL_API_CONFIG_PATHS_LIST);
      if (!result.ok) {
        lastProblem = result.error;
      } else {
        const items = Array.isArray(result.body && result.body.items) ? result.body.items : [];
        const actual = new Map(
          items
            .filter((item) => item && typeof item.name === "string")
            .map((item) => [item.name, mediamtxConfig.redactStreamUrl(item.source || "")])
        );

        const problem = compareConfiguredPaths(expected, actual);
        if (!problem) {
          return { ok: true, pathNames: [...expected.keys()] };
        }
        lastProblem = problem;
      }
      await delay(HOT_RELOAD_INTERVAL_MS);
    }

    return { ok: false, error: `${lastProblem} (gave up after ${timeoutMs}ms)` };
  }

  // ---- camera mutations (main process only) -------------------------------
  //
  // Phase C4 puts an IPC layer on top of these. They deliberately take and
  // return nothing that could leak a credential: the plaintext password goes
  // in, is encrypted, and is never readable again.

  // Creates a camera (no `id`) or edits one (`id` present). Pass
  // `password: KEEP_EXISTING_PASSWORD` (or omit it) on an edit to keep the
  // stored password.
  // Every mutation names its room. A change to a room this machine does not
  // stream is written to disk and stops there - there is nothing running to
  // reload, and reloading the ACTIVE room because a different room changed
  // would restart video for no reason.
  async _afterChange(room, reason, result) {
    // Every room is streamed, so every room's change needs a live reload.
    if (!this._isStreamedRoom(room)) return { ...result, reload: null };
    this._suppressStoreWatch();
    const reload = await this.reloadCameras(reason);
    return { ...result, reload };
  }

  async saveCamera(room, input) {
    const store = this.storeFor(room);
    const id = input && input.id;
    const result = id ? store.updateCamera(id, input) : store.addCamera(input);
    if (!result.ok) return result;

    return this._afterChange(room, `camera "${result.camera.name}" save`, result);
  }

  async deleteCamera(room, id) {
    const result = this.storeFor(room).deleteCamera(id);
    if (!result.ok) return result;

    return this._afterChange(room, `camera "${id}" removal`, result);
  }

  // Reorder needs no MediaMTX reload at all: paths are keyed by camera id, so
  // the generated config is byte-identical whatever order the list is in. That
  // is what makes reordering cheap enough to do on a drag - no stream anywhere
  // is interrupted.
  //
  // But getStatus() answers from the in-memory `this.cameras`, not the store,
  // so that list is put into the new order here. Without it every console's
  // next poll reported the OLD order and applyCameraOrder() dragged the tile
  // straight back - for good in any room but the active one, whose folder is
  // the only one the store watcher reloads from.
  reorderCameras(room, ids) {
    const result = this.storeFor(room).reorderCameras(ids);
    if (!result.ok) return result;

    // Our own write; the watcher would only reload an identical config.
    this._suppressStoreWatch();

    const roomId = room && room.id;
    const position = new Map(result.order.map((id, index) => [id, index]));
    const inRoom = (camera) => camera.roomId === roomId && position.has(camera.id);
    const reordered = this.cameras
      .filter(inRoom)
      .sort((a, b) => position.get(a.id) - position.get(b.id));
    // Other rooms' cameras keep their slots; this room's fill its own slots in
    // the new order.
    let next = 0;
    this.cameras = this.cameras.map((camera) => (inRoom(camera) ? reordered[next++] : camera));

    return result;
  }

  async setCameraEnabled(room, id, enabled) {
    const result = this.storeFor(room).setCameraEnabled(id, enabled);
    if (!result.ok) return result;

    return this._afterChange(room, `camera "${id}" ${enabled ? "enable" : "disable"}`, result);
  }

  // ---- camera store watching ----------------------------------------------
  //
  // The store file is the source of truth for cameras. Watching it means a
  // change made anywhere - by the Phase C6 settings UI, by another part of the
  // main process, or by an operator editing the JSON - reaches MediaMTX without
  // restarting ScreenGod. Our own saves suppress the watcher briefly so a save
  // doesn't reload twice.

  _startStoreWatcher() {
    this._stopStoreWatcher();

    // The identity file lives in the active room's folder now, so that is what
    // is watched. Credentials are deliberately NOT watched: they only ever
    // change through this service, and a secrets file is not something to
    // re-read on every filesystem event.
    let storeDir;
    try {
      storeDir = this.activeRoom().folderPath;
      fs.mkdirSync(storeDir, { recursive: true });
    } catch {
      /* no active room yet, or unwritable - the store simply won't be watched */
      return;
    }

    try {
      // The directory is watched rather than the file: the store is replaced by
      // rename (atomic write), which would break a watch bound to the old inode.
      this.storeWatcher = fs.watch(storeDir, (eventType, filename) => {
        if (filename && filename !== "cameras.json") return;
        if (Date.now() < this.suppressStoreWatchUntil) return;

        if (this.storeWatchTimer) clearTimeout(this.storeWatchTimer);
        this.storeWatchTimer = setTimeout(() => {
          this.storeWatchTimer = null;
          this.reloadCameras("camera configuration change on disk").catch(() => {
            /* _doReload never rejects; belt and braces */
          });
        }, STORE_WATCH_DEBOUNCE_MS);
        this.storeWatchTimer.unref?.();
      });
      this.storeWatcher.unref?.();
    } catch (error) {
      console.warn(
        `${LOG_PREFIX} Could not watch ${storeDir} for camera configuration changes: ${error.message}. ` +
          `Changes will still apply, but only when they are saved through the camera service.`
      );
      this.storeWatcher = null;
    }
  }

  _stopStoreWatcher() {
    if (this.storeWatchTimer) {
      clearTimeout(this.storeWatchTimer);
      this.storeWatchTimer = null;
    }
    if (this.storeWatcher) {
      try {
        this.storeWatcher.close();
      } catch {
        /* already closed */
      }
      this.storeWatcher = null;
    }
  }

  _suppressStoreWatch() {
    this.suppressStoreWatchUntil = Date.now() + STORE_WATCH_SUPPRESS_MS;
  }

  // ---- path monitoring (Phase C2) -----------------------------------------

  _startPathMonitor() {
    this._stopPathMonitor();
    if (this.monitoredPaths.length === 0) return;

    const poll = () => {
      this.pollPathStates().catch(() => {
        /* pollPathStates never rejects; belt and braces */
      });
    };

    // MediaMTX starts dialling the camera at the same moment we start polling,
    // and an RTSP handshake takes a moment. Without this window the very first
    // poll reports "offline" for a camera that is simply still connecting, and
    // the log reads "offline" then "online" on every single startup. Within the
    // window a not-yet-ready path stays quiet; after it, or once the path has
    // been online at least once, offline is announced normally.
    this.pathGraceDeadline = Date.now() + SOURCE_CONNECT_GRACE_MS;

    this.pathPollTimer = setInterval(poll, PATH_POLL_INTERVAL_MS);
    // A status poll must never be the reason the process stays alive.
    this.pathPollTimer.unref?.();
    poll(); // first check immediately rather than after a full interval
  }

  _stopPathMonitor() {
    if (this.pathPollTimer) {
      clearInterval(this.pathPollTimer);
      this.pathPollTimer = null;
    }
  }

  // Asks the Control API which paths are actually receiving their camera and
  // logs only the transitions. Resolves (never rejects).
  async pollPathStates() {
    if (!this.isRunning()) return;

    const result = await this.checkHealth();
    if (!result.ok) {
      // The API being briefly unreachable is not evidence that a camera went
      // away, so states are left alone. A genuinely dead MediaMTX is handled by
      // mediamtxProcess's exit detection, not here.
      return;
    }

    const items = Array.isArray(result.body && result.body.items) ? result.body.items : [];
    const byName = new Map(items.map((item) => [item.name, item]));

    const withinGrace = Date.now() < this.pathGraceDeadline;

    for (const monitored of this.monitoredPaths) {
      const item = byName.get(monitored.pathName);
      const next = isPathOnline(item) ? "online" : "offline";
      const previous = this.pathStates.get(monitored.pathName);
      if (next === previous) continue;

      // A path that has never been up yet, and is still inside the startup
      // window, is "connecting" rather than "offline". Don't announce it.
      if (next === "offline" && previous === "unknown" && withinGrace) continue;

      this.pathStates.set(monitored.pathName, next);
      // The exact log shape CAMERA_PLAN.md Phase C2 asks for.
      console.log(`${LOG_PREFIX} ${monitored.pathName} ${next}`);
    }
  }

  // ---- health check -------------------------------------------------------

  // One shot against the Control API's path list. Resolves (never rejects)
  // with { ok, status?, pathCount?, body?, error? }.
  async checkHealth() {
    const result = await this._apiGet(mediamtxConfig.CONTROL_API_PATHS_LIST);
    if (!result.ok) return result;
    return {
      ok: true,
      status: result.status,
      pathCount: Array.isArray(result.body.items) ? result.body.items.length : 0,
      body: result.body,
    };
  }

  // Minimal JSON GET against the loopback Control API. Resolves (never
  // rejects). Response bodies can contain credentialed source URLs, so they are
  // returned to the caller but never logged from here.
  _apiGet(url) {
    return new Promise((resolve) => {
      const request = http.get(url, { timeout: HEALTH_CHECK_REQUEST_TIMEOUT_MS }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("end", () => {
          if (response.statusCode !== 200) {
            resolve({ ok: false, error: `Control API returned HTTP ${response.statusCode}` });
            return;
          }
          try {
            resolve({ ok: true, status: response.statusCode, body: JSON.parse(body) });
          } catch (error) {
            resolve({ ok: false, error: `Control API returned invalid JSON: ${error.message}` });
          }
        });
      });

      request.on("timeout", () => {
        request.destroy(new Error("Control API request timed out"));
      });
      request.on("error", (error) => {
        resolve({ ok: false, error: error.message });
      });
    });
  }

  // Polls until the API answers or the timeout expires. MediaMTX needs a
  // moment after spawn before its listeners are bound, so the first few
  // ECONNREFUSEDs are entirely normal and are not logged.
  async waitForHealthy(timeoutMs = HEALTH_CHECK_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    let last = { ok: false, error: "Health check never ran" };

    while (Date.now() < deadline) {
      if (this.process && !this.process.isRunning()) {
        return { ok: false, error: "MediaMTX exited before its Control API became reachable" };
      }
      last = await this.checkHealth();
      if (last.ok) return last;
      await delay(HEALTH_CHECK_INTERVAL_MS);
    }

    return { ok: false, error: `${last.error} (gave up after ${timeoutMs}ms)` };
  }

  // ---- internals ----------------------------------------------------------

  // Maps a camera onto the renderer-facing states Phase C4 expects:
  // disabled | connecting | online | offline | error.
  _cameraState(camera) {
    if (camera.state === "disabled") return "disabled";
    if (camera.error) return "error";
    // A Home Assistant camera is deliberately absent from pathStates (see
    // _loadCameras). The service genuinely cannot say whether it is up - that
    // is settled by the renderer's WebRTC negotiation - so "connecting" is the
    // honest answer, and the tile replaces it the moment the stream reports in.
    if (camera.source === "homeassistant") return "connecting";
    const state = this.pathStates.get(streamedPathName(camera));
    if (state === "online" || state === "offline") return state;
    return "connecting";
  }

  _fail(state, error) {
    this.state = state;
    this.lastError = error;
    return this.getStatus();
  }

  // Safety net for exit paths that never reach app.on("before-quit") - an
  // uncaught exception, or an explicit process.exit(). These handlers can only
  // do synchronous work, hence killSync().
  //
  // Note: this cannot help if Electron itself is SIGKILLed. That case is
  // covered instead by the PID file check in mediamtxProcess.js, which reaps
  // the orphan on the next ScreenGod start.
  _installExitHooks() {
    if (this.exitHooksInstalled) return;
    this.exitHooksInstalled = true;

    const kill = () => {
      this._stopPathMonitor();
      this._stopStoreWatcher();
      if (this.process) this.process.killSync();
    };

    process.on("exit", kill);
    process.on("SIGINT", () => {
      kill();
      process.exit(0);
    });
    process.on("SIGTERM", () => {
      kill();
      process.exit(0);
    });
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A MediaMTX v3 path item looks like:
//
//   { name, confName, source: { type, id } | null, ready: bool, readyTime,
//     tracks: [...], bytesReceived, bytesSent, readers: [...] }
//
// "online" means MediaMTX has an attached source AND has finished negotiating
// it. `ready` alone is the authoritative flag, but a path can also appear with
// source: null while it is still dialling the camera, so both are checked.
// The MediaMTX path a view actually streams. Every view streams the main
// stream now (FORCE_MAIN_STREAM in control_section/cameraStream.js); the
// substream only carries cameras with no main path configured.
function streamedPathName(camera) {
  return camera.mainPathName || camera.subPathName;
}

function isPathOnline(item) {
  if (!item) return false;
  return item.ready === true && item.source !== null && item.source !== undefined;
}

// Compares what we wrote against what MediaMTX says it is configured with.
// Returns null when they agree, or a short human-readable difference.
// Both sides hold REDACTED sources, so nothing here can leak a credential.
function compareConfiguredPaths(expected, actual) {
  const missing = [...expected.keys()].filter((name) => !actual.has(name));
  if (missing.length > 0) return `MediaMTX is missing path(s): ${missing.join(", ")}`;

  const stale = [...actual.keys()].filter((name) => name.startsWith("cam-") && !expected.has(name));
  if (stale.length > 0) return `MediaMTX still has removed path(s): ${stale.join(", ")}`;

  for (const [name, redactedSource] of expected) {
    if (!redactedSource) continue;
    if (actual.get(name) !== redactedSource) {
      return `path "${name}" still points at the previous source`;
    }
  }
  return null;
}

module.exports = { CameraService, isPathOnline, compareConfiguredPaths, streamedPathName };
