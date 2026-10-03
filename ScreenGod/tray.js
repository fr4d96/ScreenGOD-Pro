// System tray icon: lets the app live without an open console window, so staff
// closing the window no longer stops the server.
const { Tray, Menu, nativeImage } = require("electron");
const path = require("path");

let tray = null;

// Resolved from __dirname, like the other bundled files: electron-builder's
// "**/*" file glob puts assets/ inside the asar, and Electron reads the asar
// transparently in a packaged build. Deliberately NOT read from package.json's
// build.* - that block is stripped from the packaged copy.
// macOS can't read .ico, so a dev Mac gets the PNG app icon instead.
const ICON_PATH =
  process.platform === "darwin"
    ? path.join(__dirname, "assets", "icons", "icon-192.png")
    : path.join(__dirname, "assets", "ScreenGOD.ico");

// openConsole: show/focus the main window. quit: the real exit (sets the
// isQuitting flag, then app.quit() so before-quit teardown runs).
function createTray({ version, openConsole, quit, log }) {
  if (tray && !tray.isDestroyed()) return tray;

  let icon = nativeImage.createFromPath(ICON_PATH);
  if (process.platform === "darwin") icon = icon.resize({ width: 18, height: 18 });
  if (icon.isEmpty()) {
    // A missing icon must not stop the server from booting.
    log?.("tray icon missing or unreadable", { path: ICON_PATH });
  }

  tray = new Tray(icon);
  tray.setToolTip(`ScreenGOD ${version}`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Open Console", click: () => openConsole("tray menu") },
      { type: "separator" },
      { label: "Quit ScreenGOD", click: () => quit() },
    ])
  );
  tray.on("click", () => openConsole("tray click"));
  tray.on("double-click", () => openConsole("tray double-click"));
  return tray;
}

function destroyTray() {
  if (tray && !tray.isDestroyed()) tray.destroy();
  tray = null;
}

module.exports = { createTray, destroyTray };
