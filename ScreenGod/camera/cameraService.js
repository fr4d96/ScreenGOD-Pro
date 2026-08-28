const http = require("http");

const { resolveMediaMtxBinary } = require("./mediamtxBinary.js");
const mediamtxConfig = require("./mediamtxConfig.js");
const { MediaMtxProcess } = require("./mediamtxProcess.js");

// Phase C1 (CAMERA_PLAN.md): the single object main.js talks to for cameras.
//
// It orchestrates the three pieces below it and owns none of their detail:
//   mediamtxBinary.js  - where the executable is
//   mediamtxConfig.js  - what configuration it runs with, and where that lives
//   mediamtxProcess.js - the child process lifecycle
//
// Nothing here starts a camera. C1 brings up MediaMTX with zero paths; camera
// configuration arrives in Phase C2/C3.

const LOG_PREFIX = "[Camera]";

// How long to wait for the Control API to answer after spawning MediaMTX.
const HEALTH_CHECK_TIMEOUT_MS = 10000;
const HEALTH_CHECK_INTERVAL_MS = 250;
const HEALTH_CHECK_REQUEST_TIMEOUT_MS = 2000;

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

    // 2. Generate the config under userData (never into the app directory).
    try {
      mediamtxConfig.ensureMediaMtxDir(this.userDataPath);
      this.configPath = mediamtxConfig.writeConfig(this.userDataPath, { paths: {} });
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
    return this.getStatus();
  }

  async stop() {
    if (!this.process) {
      this.state = "stopped";
      return;
    }
    await this.process.stop();
    this.state = "stopped";
  }

  async restart() {
    if (!this.process) return this.start();
    // Regenerate the config first so a restart always picks up current settings.
    try {
      this.configPath = mediamtxConfig.writeConfig(this.userDataPath, { paths: {} });
    } catch (error) {
      console.error(`${LOG_PREFIX} Could not rewrite MediaMTX config before restart:`, error.message);
    }
    const ok = await this.process.restart();
    if (!ok) return this._fail("unavailable", "MediaMTX failed to restart.");
    const health = await this.waitForHealthy();
    this.state = health.ok ? "online" : "degraded";
    this.lastError = health.ok ? null : health.error;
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
    };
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

module.exports = { CameraService };
