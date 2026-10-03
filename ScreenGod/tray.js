// System tray icon: lets the app live without an open console window, so staff
// closing the window no longer stops the server.
const { Tray, Menu, nativeImage } = require("electron");
const path = require("path");

let tray = null;

// Resolved from __dirname, like the other bundled files: electron-builder's
// "**/*" file glob puts assets/ inside the asar. Deliberately NOT read from
// package.json's build.* - that block is stripped from the packaged copy.
//
// PNG on every platform, never the .ico. Windows decodes .ico with the Win32
// icon loader, which needs a real file on disk and cannot see inside the asar,
// so the packaged exe got an empty image and the tray showed a blank slot
// (2.7.2-2.7.4). PNG goes through Electron's own decoder, which reads the asar.
const ICON_PATH = path.join(__dirname, "assets", "icons", "icon-192.png");

// Tray sizes: 16px at 100% scaling, 32px for 200%. Windows and the macOS
// menu bar pick the representation that matches the display, so a scaled
// laptop screen gets a sharp icon instead of a blown-up 16px one.
function loadTrayIcon() {
  const source = nativeImage.createFromPath(ICON_PATH);
  if (source.isEmpty()) return source;
  const size = process.platform === "darwin" ? 18 : 16;
  const icon = source.resize({ width: size, height: size, quality: "best" });
  icon.addRepresentation({
    scaleFactor: 2,
    buffer: source.resize({ width: size * 2, height: size * 2, quality: "best" }).toPNG(),
  });
  return icon;
}

// openConsole: show/focus the main window. quit: the real exit (sets the
// isQuitting flag, then app.quit() so before-quit teardown runs).
function createTray({ version, openConsole, quit, log }) {
  if (tray && !tray.isDestroyed()) return tray;

  const icon = loadTrayIcon();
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
