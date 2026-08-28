const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const { redactCredentialsInText } = require("./mediamtxConfig.js");

// Owns the MediaMTX child process and nothing else: spawning it, stopping it,
// noticing when it dies on its own, and making sure there is never more than
// one of it.
//
// It knows nothing about Electron, cameras or configuration content - it is
// handed a binary path and a config path by cameraService.js.

const LOG_PREFIX = "[Camera]";

// How long to wait for MediaMTX to exit after a polite SIGTERM before
// escalating to SIGKILL.
const STOP_GRACE_MS = 5000;

// Capped exponential backoff for unexpected exits. After the last entry is
// used up ScreenGod stops trying, so a MediaMTX that crashes on startup (bad
// config, port already taken) can never become an infinite respawn loop.
const RESTART_BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];

// A process that stayed up this long is considered healthy, and the backoff
// counter resets - so an unrelated crash next week gets a full set of retries
// rather than inheriting an exhausted counter from today.
const HEALTHY_UPTIME_MS = 60000;

class MediaMtxProcess {
  constructor({ binaryPath, configPath, workingDir, pidFilePath }) {
    this.binaryPath = binaryPath;
    this.configPath = configPath;
    this.workingDir = workingDir;
    this.pidFilePath = pidFilePath;

    this.child = null;
    this.running = false;

    // Distinguishes "we asked it to stop" from "it fell over".
    this.expectedExit = false;

    // Set once stop() is called; blocks every restart path so a crash during
    // app shutdown can never resurrect MediaMTX while Electron is quitting.
    this.shuttingDown = false;

    this.restartAttempts = 0;
    this.restartTimer = null;
    this.healthyTimer = null;

    // Serialises concurrent start() calls (e.g. cameraService.start() called
    // twice) onto one in-flight spawn instead of racing two spawns.
    this.startPromise = null;
  }

  // -------------------------------------------------------------------------
  // Public API (CAMERA_PLAN.md Phase C1)
  // -------------------------------------------------------------------------

  isRunning() {
    return this.running && this.child !== null;
  }

  getPid() {
    return this.isRunning() ? this.child.pid : null;
  }

  async start() {
    if (this.isRunning()) {
      console.log(`${LOG_PREFIX} MediaMTX already running (pid ${this.getPid()}) - not starting a second one.`);
      return true;
    }
    if (this.startPromise) return this.startPromise;

    this.startPromise = this._doStart().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async stop() {
    this.shuttingDown = true;
    this._cancelRestartTimer();
    this._cancelHealthyTimer();

    if (!this.isRunning()) {
      this._clearPidFile();
      return;
    }

    const child = this.child;
    const pid = child.pid;
    this.expectedExit = true;
    console.log(`${LOG_PREFIX} Stopping MediaMTX (pid ${pid})...`);

    await new Promise((resolve) => {
      let settled = false;
      let killTimer = null;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (killTimer) clearTimeout(killTimer);
        resolve();
      };

      child.once("exit", finish);

      try {
        if (process.platform === "win32") {
          // Windows console applications don't get a usable SIGTERM from
          // child.kill(), and MediaMTX may have spawned helpers, so kill the
          // whole tree. /T = tree, /F = force.
          execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
        } else {
          child.kill("SIGTERM");
        }
      } catch (error) {
        console.warn(`${LOG_PREFIX} Failed to signal MediaMTX (pid ${pid}):`, error.message);
      }

      killTimer = setTimeout(() => {
        console.warn(`${LOG_PREFIX} MediaMTX did not exit within ${STOP_GRACE_MS}ms - forcing.`);
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        finish();
      }, STOP_GRACE_MS);
    });

    this._clearPidFile();
    console.log(`${LOG_PREFIX} MediaMTX stopped.`);
  }

  async restart() {
    console.log(`${LOG_PREFIX} Restarting MediaMTX...`);
    await this.stop();
    // stop() latched shuttingDown; an explicit restart is not a shutdown.
    this.shuttingDown = false;
    this.expectedExit = false;
    this.restartAttempts = 0;
    return this.start();
  }

  // Last-resort synchronous kill, for process-level exit handlers where there
  // is no opportunity to await anything.
  killSync() {
    this._cancelRestartTimer();
    this._cancelHealthyTimer();
    if (!this.isRunning()) return;
    this.expectedExit = true;
    this.shuttingDown = true;
    try {
      if (process.platform === "win32") {
        execFileSync("taskkill", ["/PID", String(this.child.pid), "/T", "/F"], { stdio: "ignore" });
      } else {
        this.child.kill("SIGKILL");
      }
    } catch {
      /* best effort */
    }
    this._clearPidFile();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  async _doStart() {
    // Guards against a MediaMTX orphaned by a previous ScreenGod run that
    // didn't get to run its shutdown path (crash, SIGKILL, force quit).
    this._reapOrphanFromPreviousRun();

    this.shuttingDown = false;
    this.expectedExit = false;

    let child;
    try {
      child = spawn(this.binaryPath, [this.configPath], {
        cwd: this.workingDir,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true, // no console window on Windows
        detached: false,
      });
    } catch (error) {
      console.error(`${LOG_PREFIX} Failed to spawn MediaMTX:`, error.message);
      return false;
    }

    this.child = child;
    this.running = true;

    child.stdout.on("data", (chunk) => logMediaMtxOutput(chunk, "stdout"));
    child.stderr.on("data", (chunk) => logMediaMtxOutput(chunk, "stderr"));

    child.on("error", (error) => {
      // Fires for spawn-level problems (ENOENT, EACCES) that surface async.
      console.error(`${LOG_PREFIX} MediaMTX process error:`, error.message);
    });

    child.on("exit", (code, signal) => this._handleExit(code, signal, child));

    // spawn() is async: an ENOENT/EACCES shows up as an 'error' event, not a
    // throw. Give it a moment to fail before declaring success.
    await delay(300);

    if (!this.isRunning()) {
      console.error(`${LOG_PREFIX} MediaMTX exited immediately after starting.`);
      return false;
    }

    this._writePidFile(child.pid);
    this._startHealthyTimer();

    console.log(`${LOG_PREFIX} MediaMTX started (pid ${child.pid}).`);
    return true;
  }

  _handleExit(code, signal, child) {
    // Ignore exits from a superseded child (can only happen if a restart
    // raced an exit).
    if (child !== this.child) return;

    this.running = false;
    this.child = null;
    this._cancelHealthyTimer();
    this._clearPidFile();

    const how = signal ? `signal ${signal}` : `code ${code}`;

    if (this.expectedExit) {
      console.log(`${LOG_PREFIX} MediaMTX exited as expected (${how}).`);
      return;
    }

    console.error(`${LOG_PREFIX} MediaMTX exited unexpectedly (${how}).`);
    this._scheduleRestart();
  }

  _scheduleRestart() {
    if (this.shuttingDown) {
      console.log(`${LOG_PREFIX} Not restarting MediaMTX - ScreenGod is shutting down.`);
      return;
    }
    if (this.restartAttempts >= RESTART_BACKOFF_MS.length) {
      console.error(
        `${LOG_PREFIX} MediaMTX failed ${this.restartAttempts} times - giving up. ` +
          `Cameras will stay offline until ScreenGod is restarted.`
      );
      return;
    }

    const waitMs = RESTART_BACKOFF_MS[this.restartAttempts];
    this.restartAttempts += 1;
    console.warn(
      `${LOG_PREFIX} Restarting MediaMTX in ${waitMs}ms ` +
        `(attempt ${this.restartAttempts}/${RESTART_BACKOFF_MS.length}).`
    );

    this._cancelRestartTimer();
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.shuttingDown) return;
      this.start();
    }, waitMs);
    // Don't hold the event loop open just for a pending retry.
    this.restartTimer.unref?.();
  }

  _cancelRestartTimer() {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  _startHealthyTimer() {
    this._cancelHealthyTimer();
    this.healthyTimer = setTimeout(() => {
      this.healthyTimer = null;
      this.restartAttempts = 0;
    }, HEALTHY_UPTIME_MS);
    this.healthyTimer.unref?.();
  }

  _cancelHealthyTimer() {
    if (this.healthyTimer) {
      clearTimeout(this.healthyTimer);
      this.healthyTimer = null;
    }
  }

  // ---- PID file -----------------------------------------------------------
  //
  // The PID file is how "only one MediaMTX" survives a ScreenGod restart. It
  // is not authoritative on its own: PIDs get reused, so the recorded PID is
  // verified against the running process's command line before anything is
  // killed.

  _writePidFile(pid) {
    try {
      fs.mkdirSync(path.dirname(this.pidFilePath), { recursive: true });
      fs.writeFileSync(
        this.pidFilePath,
        JSON.stringify({ pid, binaryPath: this.binaryPath, startedAt: new Date().toISOString() }),
        "utf8"
      );
    } catch (error) {
      console.warn(`${LOG_PREFIX} Could not write MediaMTX pid file:`, error.message);
    }
  }

  _clearPidFile() {
    try {
      fs.rmSync(this.pidFilePath, { force: true });
    } catch {
      /* best effort */
    }
  }

  _readPidFile() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.pidFilePath, "utf8"));
      return Number.isInteger(parsed.pid) ? parsed : null;
    } catch {
      return null;
    }
  }

  _reapOrphanFromPreviousRun() {
    const record = this._readPidFile();
    if (!record) return;

    if (!isMediaMtxProcess(record.pid)) {
      // Stale entry - the process is gone, or the PID was reused by something
      // unrelated that we must not touch.
      this._clearPidFile();
      return;
    }

    console.warn(
      `${LOG_PREFIX} Found an orphaned MediaMTX from a previous ScreenGod run (pid ${record.pid}) - terminating it.`
    );
    try {
      if (process.platform === "win32") {
        execFileSync("taskkill", ["/PID", String(record.pid), "/T", "/F"], { stdio: "ignore" });
      } else {
        process.kill(record.pid, "SIGTERM");
        // Brief grace period, then make sure.
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && isProcessAlive(record.pid)) {
          sleepSync(100);
        }
        if (isProcessAlive(record.pid)) process.kill(record.pid, "SIGKILL");
      }
    } catch (error) {
      console.warn(`${LOG_PREFIX} Could not terminate orphaned MediaMTX:`, error.message);
    }
    this._clearPidFile();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Only used inside the orphan-reaping path, which runs once at startup before
// any window exists.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// Confirms a PID really belongs to MediaMTX before we kill it, so a reused PID
// can't cause ScreenGod to terminate an unrelated process.
function isMediaMtxProcess(pid) {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH", "/FO", "CSV"], {
        encoding: "utf8",
        timeout: 5000,
      });
      return out.toLowerCase().includes("mediamtx.exe");
    }
    const out = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 5000,
    });
    return out.toLowerCase().includes("mediamtx");
  } catch {
    // Non-zero exit means no such process.
    return false;
  }
}

// MediaMTX logs one line per event; forward them with a prefix so they're
// distinguishable from ScreenGod's own output.
//
// MediaMTX quotes source URLs back in some of its own messages, and from Phase
// C2 those URLs carry Foscam credentials - so every line is redacted before it
// reaches ScreenGod's log (CAMERA_PLAN.md: never print rtsp://user:pass@...).
function logMediaMtxOutput(chunk, stream) {
  const text = redactCredentialsInText(chunk.toString().trimEnd());
  if (!text) return;
  for (const line of text.split("\n")) {
    if (stream === "stderr") console.error(`${LOG_PREFIX} [mediamtx] ${line}`);
    else console.log(`${LOG_PREFIX} [mediamtx] ${line}`);
  }
}

module.exports = { MediaMtxProcess, RESTART_BACKOFF_MS, STOP_GRACE_MS };
