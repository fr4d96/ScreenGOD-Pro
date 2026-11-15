// npm run demo
//
// Starts ScreenGOD in demo mode: sets DEMO_MODE=1 and launches Electron on the
// project folder. Written as a node script rather than "DEMO_MODE=1 electron ."
// in package.json because that syntax fails on Windows, where this app lives.
//
// DEMO_EXPIRES (YYYY-MM-DD) must already be in the environment; the app itself
// refuses to start without it (see demo/demoMode.js).

const { spawn } = require("child_process");
const path = require("path");

const electron = require("electron");

const child = spawn(electron, [path.join(__dirname, "..")], {
  stdio: "inherit",
  env: { ...process.env, DEMO_MODE: "1" },
});

child.on("exit", (code, signal) => process.exit(signal ? 1 : code === null ? 1 : code));
