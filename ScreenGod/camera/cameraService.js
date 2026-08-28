const http = require("http");

const { resolveMediaMtxBinary } = require("./mediamtxBinary.js");
const mediamtxConfig = require("./mediamtxConfig.js");
const { MediaMtxProcess } = require("./mediamtxProcess.js");
const testCameraSource = require("./testCameraSource.js");

// Phase C1/C2 (CAMERA_PLAN.md): the single object main.js talks to for cameras.
//
// It orchestrates the pieces below it and owns none of their detail:
//   mediamtxBinary.js    - where the executable is
//   mediamtxConfig.js    - what configuration it runs with, and where that lives
//   mediamtxProcess.js   - the child process lifecycle
//   testCameraSource.js  - TEMPORARY: which camera(s) to configure (Phase C2)
//
// Phase C2 adds exactly one camera path (`camera-test-sub`) and watches the
// Control API to report it online/offline. Phase C3 replaces
// testCameraSource.js with a real persisted config store; the only thing that
// changes here is the `_loadCameras()` call below.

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

class CameraService {
  // `userDataPath`, `appRootPath`, `resourcesPath` and `packaged` are passed
  // in rather than read from Electron here, so the camera modules stay
  // testable and free of an Electron import.
  constructor({ userDataPath, appRootPath, resourcesPath, packaged }) {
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

    // Phase C2: configured path names, and the last known online/offline state
    // of each. Credentials live only inside `this.cameraPaths` (which goes
    // straight into the generated YAML) and are never read back out for
    // logging - `this.cameraDescriptions` holds the redacted form.
    this.cameraPaths = {};
    this.cameraDescriptions = [];
    // pathName -> "unknown" | "online" | "offline"
    this.pathStates = new Map();
    this.pathPollTimer = null;
    this.pathGraceDeadline = 0;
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

    // 2. Work out which camera paths to configure, then generate the config
    //    under userData (never into the app directory).
    this._loadCameras();

    try {
      mediamtxConfig.ensureMediaMtxDir(this.userDataPath);
      this.configPath = mediamtxConfig.writeConfig(this.userDataPath, { paths: this.cameraPaths });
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

    // 5. Watch the configured paths and report online/offline transitions.
    this._startPathMonitor();

    return this.getStatus();
  }

  async stop() {
    this._stopPathMonitor();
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
    this._loadCameras();
    try {
      this.configPath = mediamtxConfig.writeConfig(this.userDataPath, { paths: this.cameraPaths });
    } catch (error) {
      console.error(`${LOG_PREFIX} Could not rewrite MediaMTX config before restart:`, error.message);
    }
    const ok = await this.process.restart();
    if (!ok) return this._fail("unavailable", "MediaMTX failed to restart.");
    const health = await this.waitForHealthy();
    this.state = health.ok ? "online" : "degraded";
    this.lastError = health.ok ? null : health.error;
    if (health.ok) this._startPathMonitor();
    return this.getStatus();
  }

  isRunning() {
    return !!this.process && this.process.isRunning();
  }

  getStatus() {
    return {
      state: this.state,
      running: this.isRunning(),
      pid: this.process ? this.process.getPid() : null,
      version: this.binary && this.binary.ok ? this.binary.version : null,
      binaryPath: this.binary ? this.binary.binaryPath || null : null,
      configPath: this.configPath,
      controlApi: mediamtxConfig.CONTROL_API_BASE,
      lastError: this.lastError,
      // Credential-free by construction: cameraDescriptions never holds a
      // password (see _loadCameras).
      cameras: this.cameraDescriptions.map((camera) => ({
        ...camera,
        state: this.pathStates.get(camera.pathName) || "unknown",
      })),
    };
  }

  // ---- camera configuration -----------------------------------------------

  // The seam Phase C3 replaces. Today: one temporary path read from `.env`.
  // Tomorrow: cameraConfigStore.js returning many paths from persisted,
  // safeStorage-encrypted records. Everything downstream of here already
  // handles an arbitrary number of paths.
  _loadCameras() {
    const previousStates = this.pathStates;
    this.cameraPaths = {};
    this.cameraDescriptions = [];
    this.pathStates = new Map();

    const camera = testCameraSource.readTestCamera();

    if (!camera.configured) {
      // Entirely normal - a clone with no `.env`, or a machine with no test
      // camera. MediaMTX still comes up, just with no paths.
      console.log(`${LOG_PREFIX} No camera paths configured: ${camera.reason}.`);
      return;
    }

    this.cameraPaths = camera.paths;
    this.cameraDescriptions = [
      {
        pathName: camera.pathName,
        // Redacted at the source - the credentialed URL exists only inside
        // this.cameraPaths, on its way to the generated YAML.
        source: camera.redactedSource,
        whepUrl: `${mediamtxConfig.WEBRTC_BASE}/${camera.pathName}/whep`,
        playerUrl: `${mediamtxConfig.WEBRTC_BASE}/${camera.pathName}`,
      },
    ];

    for (const description of this.cameraDescriptions) {
      // Carry a known state across a restart so a reload doesn't re-announce
      // "online" for a camera that never went away.
      this.pathStates.set(description.pathName, previousStates.get(description.pathName) || "unknown");
      console.log(`${LOG_PREFIX} Configured path "${description.pathName}" <- ${description.source}`);
    }
  }

  // ---- path monitoring (Phase C2) -----------------------------------------

  _startPathMonitor() {
    this._stopPathMonitor();
    if (this.cameraDescriptions.length === 0) return;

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

    for (const description of this.cameraDescriptions) {
      const item = byName.get(description.pathName);
      const next = isPathOnline(item) ? "online" : "offline";
      const previous = this.pathStates.get(description.pathName);
      if (next === previous) continue;

      // A path that has never been up yet, and is still inside the startup
      // window, is "connecting" rather than "offline". Don't announce it.
      if (next === "offline" && previous === "unknown" && withinGrace) continue;

      this.pathStates.set(description.pathName, next);
      // The exact log shape CAMERA_PLAN.md Phase C2 asks for.
      console.log(`${LOG_PREFIX} ${description.pathName} ${next}`);
    }
  }

  // ---- health check -------------------------------------------------------

  // One shot against the Control API. Resolves (never rejects) with
  // { ok, status?, pathCount?, error? }.
  checkHealth() {
    return new Promise((resolve) => {
      const request = http.get(
        mediamtxConfig.CONTROL_API_PATHS_LIST,
        { timeout: HEALTH_CHECK_REQUEST_TIMEOUT_MS },
        (response) => {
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
              const parsed = JSON.parse(body);
              resolve({
                ok: true,
                status: response.statusCode,
                pathCount: Array.isArray(parsed.items) ? parsed.items.length : 0,
                body: parsed,
              });
            } catch (error) {
              resolve({ ok: false, error: `Control API returned invalid JSON: ${error.message}` });
            }
          });
        }
      );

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
      await new Promise((resolve) => setTimeout(resolve, HEALTH_CHECK_INTERVAL_MS));
    }

    return { ok: false, error: `${last.error} (gave up after ${timeoutMs}ms)` };
  }

  // ---- internals ----------------------------------------------------------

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

// A MediaMTX v3 path item looks like:
//
//   { name, confName, source: { type, id } | null, ready: bool, readyTime,
//     tracks: [...], bytesReceived, bytesSent, readers: [...] }
//
// "online" means MediaMTX has an attached source AND has finished negotiating
// it. `ready` alone is the authoritative flag, but a path can also appear with
// source: null while it is still dialling the camera, so both are checked.
function isPathOnline(item) {
  if (!item) return false;
  return item.ready === true && item.source !== null && item.source !== undefined;
}

module.exports = { CameraService, isPathOnline };
