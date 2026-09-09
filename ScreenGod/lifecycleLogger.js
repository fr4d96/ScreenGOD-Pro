const fs = require("fs");
const path = require("path");

// Diagnostic instrumentation for the recurring "the app closed itself" problem.
//
// Symptom: an idle app exits cleanly (code 0) with no user action. The exit
// trace always points at `mainWindow.on("closed") -> app.quit()`, which is the
// SYMPTOM - something destroyed the window. This records what happened just
// before that, so the cause can be identified rather than guessed at.
//
// Everything is appended to data/lifecycle.log as well as stdout, because the
// app has died unattended and overnight, when nobody is watching the terminal.
//
// Remove this module once the cause is found.

let logFilePath = null;
const startedAt = Date.now();

function uptime() {
  const seconds = Math.round((Date.now() - startedAt) / 1000);
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m${String(s).padStart(2, "0")}s`;
}

function log(event, detail) {
  const line =
    `[lifecycle] ${new Date().toISOString()} (+${uptime()}) ${event}` +
    (detail ? ` ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : "");

  console.log(line);

  if (logFilePath) {
    try {
      fs.appendFileSync(logFilePath, line + "\n", "utf8");
    } catch {
      /* logging must never be the thing that breaks the app */
    }
  }
}

// Called before app.whenReady() so process-level events are covered from the
// very start.
function init({ app, getDataFolderPath }) {
  try {
    const folder = getDataFolderPath();
    if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true });
    logFilePath = path.join(folder, "lifecycle.log");
  } catch (error) {
    console.error("[lifecycle] Could not open the log file:", error.message);
  }

  log("=== app start", { pid: process.pid, electron: process.versions.electron, platform: process.platform });

  // --- process level ------------------------------------------------------
  // If something outside the app is killing it, a signal is how that arrives.
  // Each handler logs and then quits normally, so behaviour is unchanged.
  //
  // NOTE (measured, not assumed): Electron handles SIGTERM natively and these
  // Node handlers do NOT reliably fire - a `kill` produced "app before-quit"
  // with no "process signal received" line. Do not read the absence of a
  // signal line as proof that no signal was sent. The ORDER of events is the
  // reliable discriminator instead:
  //   * "app before-quit" FIRST, then windows close  -> something quit the app
  //     (external signal, macOS logout/restart, Cmd-Q).
  //   * "<window> close/closed" FIRST, then before-quit -> something destroyed
  //     the window and our own mainWindow "closed" handler quit the app.
  // And on render-process-gone, `reason` separates a crash ("crashed"/"oom")
  // from a deliberate teardown ("killed", exitCode 15).
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"]) {
    process.on(signal, () => {
      log("process signal received", { signal });
      app.quit();
    });
  }

  process.on("exit", (code) => log("process exit", { code }));

  // Log and then DIE.
  //
  // Registering an uncaughtException handler overrides Node's default of
  // exiting, so this diagnostic was keeping genuinely-broken processes alive:
  // a port conflict at startup left the app running with no server - windows
  // dead, nothing reported - instead of failing. An observer must not change
  // what it observes. Log it, then exit as Node would have.
  process.on("uncaughtException", (error) => {
    log("uncaughtException (fatal)", { message: error.message, stack: error.stack });
    try {
      app.exit(1);
    } catch {
      process.exit(1);
    }
  });
  process.on("unhandledRejection", (reason) =>
    log("unhandledRejection", { reason: String(reason && reason.message ? reason.message : reason) })
  );

  // --- app level ----------------------------------------------------------
  app.on("before-quit", () => log("app before-quit"));
  app.on("will-quit", () => log("app will-quit"));
  app.on("quit", (event, exitCode) => log("app quit", { exitCode }));
  app.on("window-all-closed", () => log("app window-all-closed"));

  // A GPU or utility process dying is a prime suspect: it can take a renderer
  // with it, which destroys the window and fires "closed".
  app.on("child-process-gone", (event, details) => log("child-process-gone", details));
  app.on("render-process-gone", (event, webContents, details) =>
    log("render-process-gone (app)", details)
  );
}

// Called once the app is ready - powerMonitor is only available then. System
// sleep/shutdown is the other prime suspect for an unattended exit.
function watchPower(powerMonitor) {
  for (const event of [
    "suspend",
    "resume",
    "on-ac",
    "on-battery",
    "shutdown",
    "lock-screen",
    "unlock-screen",
  ]) {
    try {
      powerMonitor.on(event, () => log("powerMonitor", { event }));
    } catch {
      /* not every event exists on every platform */
    }
  }
}

// Per-window instrumentation. `close` is the one that matters: it fires BEFORE
// the window goes, and the stack tells us whether our own code asked for it.
function watchWindow(win, label) {
  if (!win) return;

  win.on("close", () => {
    log(`${label} close`, { stack: new Error("close called from").stack.split("\n").slice(1, 6).join(" | ") });
  });
  win.on("closed", () => log(`${label} closed`));
  win.on("unresponsive", () => log(`${label} unresponsive`));
  win.on("responsive", () => log(`${label} responsive`));

  win.webContents.on("render-process-gone", (event, details) =>
    log(`${label} render-process-gone`, details)
  );
  win.webContents.on("destroyed", () => log(`${label} webContents destroyed`));
  win.webContents.on("did-fail-load", (event, errorCode, errorDescription) =>
    log(`${label} did-fail-load`, { errorCode, errorDescription })
  );
}

module.exports = { init, watchPower, watchWindow, log };
