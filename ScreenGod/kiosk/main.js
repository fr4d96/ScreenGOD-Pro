// ScreenGOD Kiosk - a window onto a ScreenGOD server, and nothing else.
//
// WHY THIS EXISTS
//   A browser tab on http:// shows "Not secure" beside the address, and an
//   operator sees it every time. Over Tailscale the warning is not even true -
//   the tunnel is encrypted end to end - but it is on screen all the same. This
//   app is a browser with no address bar, no tabs and no menus: just the page.
//
// WHY IT NEVER NEEDS UPDATING
//   It knows one thing: the server's address, typed in once on first launch and
//   kept in its own config file. Every page, feature and fix comes from the
//   server, so a new ScreenGOD release reaches every kiosk the next time the
//   page loads, with nothing reinstalled on the kiosk. The rules for addresses
//   and what gets remembered are in lib/config.js.
//
// A ROOM PC'S TWO SCREENS
//   Opening a room's console also opens that room's guest screen on the other
//   monitor - the players' TV. The first time, the Game Master drags a small
//   window onto the TV and presses a button, and both monitors are remembered.
//   The rules for recognising them again are in lib/screens.js.
//
//   A computer with one screen never gets a guest screen by itself - it would
//   cover the console. A computer that is NOT a room PC but has a second monitor
//   (an operator's laptop) answers "this computer has no guest screen" once;
//   otherwise the room's screen, and the room's audio, which plays from every
//   guest display, would land on the operator's desk.
//
// WHAT IT DELIBERATELY DOES NOT DO
//   - Go anywhere but the configured server. It is a window onto one server, not
//     a browser.
//   - Store the operator passphrase. The server's own sign-in page sets a cookie,
//     and Electron keeps cookies across restarts.

"use strict";

const { app, BrowserWindow, Menu, ipcMain, net, powerSaveBlocker, screen, session, shell } = require("electron");
const fs = require("fs");
const path = require("path");

const config = require("./lib/config.js");
const placement = require("./lib/placement.js");
const screens = require("./lib/screens.js");
const { createLog } = require("./lib/log.js");
const { createKioskPageCheck } = require("./lib/pagesPath.js");

// The intro video plays on the guest display with sound, and camera audio can
// be listened to from the console. A kiosk has nobody to click "allow" first.
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

// The players' screen must never be treated as a background page. Chromium
// suspends media in pages it considers hidden, and pauses video it thinks
// nobody can see; a fullscreen window on a second monitor, shown without focus,
// is exactly the kind of window it can misjudge. Neither optimisation has any
// value on a kiosk, and either can stop the intro in front of the players.
app.commandLine.appendSwitch("disable-background-media-suspend");
if (process.platform === "win32") {
  // Windows' native occlusion tracking is what marks a window "hidden" when it
  // believes another window covers it. Merged with anything already set, rather
  // than replacing it.
  const disabled = app.commandLine.getSwitchValue("disable-features");
  app.commandLine.appendSwitch(
    "disable-features",
    [disabled, "CalculateNativeWinOcclusion"].filter(Boolean).join(",")
  );
}

// One kiosk per machine. A second launch brings the first forward instead of
// opening a second window onto the same server. app.quit() is asynchronous, so
// the flag also stops this losing copy from building a window before it goes.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) app.quit();

const PAGES_DIR = path.join(__dirname, "pages");

// Compares locations, not spellings - see lib/pagesPath.js for the Windows PC
// where comparing spellings refused every setup button.
const isKioskPage = createKioskPageCheck({
  pagesDir: PAGES_DIR,
  realpath: (p) => fs.realpathSync.native(p),
});
const RETRY_PROBE_TIMEOUT_MS = 6000;

// Created once the data folder is known (app ready); until then, the terminal.
let log = (message, details) => console.log(message, details === undefined ? "" : details);

function logPath() {
  return path.join(app.getPath("userData"), "kiosk.log");
}

let current = config.sanitizeConfig({});
let mainWindow = null;
let displayWindow = null;
let keepAwakeId = null;

// --- config on disk ----------------------------------------------------------

function configPath() {
  return path.join(app.getPath("userData"), "kiosk.json");
}

function loadConfig() {
  try {
    const { config: raw, migrated } = config.migrateConfig(JSON.parse(fs.readFileSync(configPath(), "utf8")));
    current = config.sanitizeConfig(raw);
    if (migrated) {
      saveConfig(current);
      log("settings updated from an older kiosk", { fullscreen: current.fullscreen });
    }
  } catch {
    // Missing or unreadable: this kiosk has not been set up yet.
    current = config.sanitizeConfig({});
  }
}

// Written to a temporary file and renamed, so a power cut mid-write leaves the
// old config rather than half of a new one - which would read as "not set up"
// on a screen nobody is standing at.
function saveConfig(next) {
  current = config.sanitizeConfig(next);
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(current, null, 2));
  fs.renameSync(temp, file);
}

// --- what the window shows ---------------------------------------------------

function showSetup(reason) {
  mainWindow.loadFile(path.join(PAGES_DIR, "setup.html"), reason ? { query: { reason } } : undefined);
}

function showOffline(detail) {
  mainWindow.loadFile(path.join(PAGES_DIR, "offline.html"), {
    query: { server: current.server || "", error: detail || "" },
  });
}

function openServer() {
  const url = config.startUrl(current);
  if (!url) return showSetup("first-run");
  mainWindow.loadURL(url);
}

// Checks the server answers AND is ScreenGOD, without navigating. Used by the
// setup page's Test button and by the offline page's retry, so a retry against
// a server that is still down updates a message instead of flashing a Chromium
// error page between attempts.
async function probe(origin) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RETRY_PROBE_TIMEOUT_MS);
  try {
    const response = await net.fetch(`${origin}/login.html`, {
      signal: controller.signal,
      cache: "no-store",
    });
    const html = await response.text();
    if (!response.ok) return { ok: false, error: `The server answered with HTTP ${response.status}.` };
    if (!config.looksLikeScreenGod(html)) {
      return { ok: false, error: "Something answered at that address, but it is not ScreenGOD." };
    }
    return { ok: true };
  } catch (error) {
    const reason = error && error.name === "AbortError" ? "no answer" : (error && error.message) || "unknown error";
    return { ok: false, error: `Could not reach ${origin} (${reason}).` };
  } finally {
    clearTimeout(timer);
  }
}

// The server's rooms, as the kiosk's current sign-in sees them.
//
// Rooms are only available over ScreenGOD's WebSocket, behind the operator
// sign-in. The kiosk does not hold the passphrase, so it cannot authenticate
// itself - but its cookie jar may already be signed in. A WebSocket from the
// setup page would not carry that cookie: the page is file://, so the request
// is cross-site and the SameSite=Lax session cookie is withheld.
//
// So the question is asked from the server's OWN origin: a hidden window loads
// the public sign-in page and opens the WebSocket from there, where the cookie
// is sent exactly as it is for any ScreenGOD page. Nothing is added to the
// server, and nothing about the protocol beyond list-rooms is assumed.
//
// It connects as a preview, the one role that joins nothing it could disturb:
// not counted as a room's display, and never sent room audio.
const ROOM_LIST_TIMEOUT_MS = 8000;

async function listRooms(origin) {
  const hidden = new BrowserWindow({ show: false, webPreferences: REMOTE_PAGE_PREFERENCES });
  hidden.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  hidden.webContents.on("will-navigate", (event) => event.preventDefault());

  try {
    await hidden.loadURL(`${origin}/login.html`);

    // A fixed script: nothing typed by a person or sent by the server is
    // spliced into it.
    const reply = await hidden.webContents.executeJavaScript(
      `new Promise((resolve) => {
        const scheme = location.protocol === "https:" ? "wss:" : "ws:";
        const ws = new WebSocket(scheme + "//" + location.host + "/ws?role=preview");
        const finish = (value) => { try { ws.close(); } catch (e) {} resolve(value); };
        const timer = setTimeout(() => finish({ error: "timeout" }), ${ROOM_LIST_TIMEOUT_MS});
        ws.onopen = () => ws.send(JSON.stringify({ type: "invoke", id: "kiosk-rooms", channel: "list-rooms", args: [] }));
        ws.onmessage = (event) => {
          let msg;
          try { msg = JSON.parse(event.data); } catch (e) { return; }
          if (msg.type !== "invoke-reply" || msg.id !== "kiosk-rooms") return;
          clearTimeout(timer);
          finish(msg.ok ? { result: msg.result } : { error: msg.error || "refused" });
        };
        ws.onclose = (event) => {
          clearTimeout(timer);
          finish(event.code === 4401 ? { signedOut: true } : { error: "closed " + event.code });
        };
        ws.onerror = () => {};
      })`,
      true
    );

    if (reply && reply.signedOut) return { ok: false, signedOut: true };
    if (!reply || reply.error) {
      return { ok: false, error: `The server did not list its rooms (${(reply && reply.error) || "no reply"}).` };
    }
    return { ok: true, rooms: config.roomChoices(reply.result) };
  } catch (error) {
    return { ok: false, error: `Could not ask ${origin} for its rooms (${error.message}).` };
  } finally {
    if (!hidden.isDestroyed()) hidden.destroy();
  }
}

function applyKeepAwake() {
  if (current.keepAwake && keepAwakeId === null) {
    keepAwakeId = powerSaveBlocker.start("prevent-display-sleep");
  } else if (!current.keepAwake && keepAwakeId !== null) {
    powerSaveBlocker.stop(keepAwakeId);
    keepAwakeId = null;
  }
}

// --- windows -----------------------------------------------------------------

const REMOTE_PAGE_PREFERENCES = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  // A console left behind another window must keep its clock and camera wall
  // live, and an unattended guest display must not be throttled either.
  backgroundThrottling: false,
};

// Rules every window shares: stay on the configured server, recover from a
// renderer crash rather than leave a dead screen up.
function guard(win, { allowKioskPages }) {
  win.webContents.on("will-navigate", (event, url) => {
    if (config.isServerUrl(url, current.server)) return;
    if (allowKioskPages && isKioskPage(url)) return;
    event.preventDefault();
    log("refused to navigate", { url });
  });

  win.webContents.on("render-process-gone", (_event, details) => {
    log("page crashed - reloading in 2s", { window: win === mainWindow ? "console" : "other", reason: details.reason });
    setTimeout(() => {
      if (win.isDestroyed()) return;
      if (win === mainWindow) openServer();
      else win.webContents.reload();
    }, 2000);
  });
}

// --- the guest screen ------------------------------------------------------------

let guestHelper = null; // the "drag me onto the players' screen" window, while it is open
let pendingGuest = null; // { url, asked } waiting on that choice

// Where the console and the guest screen belong right now. A remembered monitor
// that is no longer recognised has already been swapped for "the other screen";
// that answer is saved so the new monitor is recognised next time.
function currentScreens() {
  const resolved = screens.resolveScreens(
    current.screens,
    screen.getAllDisplays(),
    screen.getPrimaryDisplay().id
  );
  if (resolved.changed) {
    saveConfig({ ...current, screens: screens.rememberScreens(current.screens, resolved) });
  }
  return resolved;
}

// Fullscreen on `display`, above everything, without taking focus from the
// console.
//
// Left completely alone when it is ALREADY fullscreen on that monitor. This used
// to compare exact pixel bounds, and on Windows with display scaling a
// fullscreen window's bounds do not always match its monitor's to the pixel - so
// a correctly placed window was taken out of fullscreen and put back. That
// changes the taskbar, which Windows reports as a screen change, which ran this
// again: a loop, with the players' screen dropping in and out of fullscreen.
function placeOnDisplay(win, display) {
  const onThatMonitor = screen.getDisplayMatching(win.getBounds()).id === display.id;
  if (win.isFullScreen() && onThatMonitor) return;

  log("guest screen: placing fullscreen", { monitor: display.id, label: display.label, wasFullscreen: win.isFullScreen() });
  if (win.isFullScreen()) win.setFullScreen(false);
  win.setBounds(display.bounds);
  win.setAlwaysOnTop(true);
  win.setSkipTaskbar(true);
  win.setFullScreen(true);
}

// Shows `url` in the guest window - on `display` when given, otherwise as an
// ordinary window, the same as the popup a browser would open.
function openOrReuseDisplay(url, display) {
  if (displayWindow && !displayWindow.isDestroyed()) {
    // Only re-pointed for a DIFFERENT room: reloading the same room's display
    // would restart an intro in front of the players.
    if (placement.displayRoom(displayWindow.webContents.getURL()) !== placement.displayRoom(url)) {
      log("guest screen: switching room", { from: displayWindow.webContents.getURL(), to: url });
      displayWindow.loadURL(url);
    }
    if (displayWindow.isMinimized()) displayWindow.restore();
    if (display) {
      placeOnDisplay(displayWindow, display);
      displayWindow.showInactive();
    } else {
      displayWindow.show();
    }
    return;
  }

  displayWindow = new BrowserWindow(
    display
      ? {
          ...display.bounds,
          frame: false,
          fullscreen: true,
          alwaysOnTop: true,
          skipTaskbar: true,
          show: false,
          backgroundColor: "#000000",
          webPreferences: REMOTE_PAGE_PREFERENCES,
        }
      : {
          width: 800,
          height: 450,
          autoHideMenuBar: true,
          backgroundColor: "#000000",
          webPreferences: REMOTE_PAGE_PREFERENCES,
        }
  );

  log("guest screen: opening", { url, monitor: display ? display.id : "ordinary window" });

  guard(displayWindow, { allowKioskPages: false });
  displayWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  // Shown without taking focus, so the Game Master can carry on typing.
  displayWindow.once("ready-to-show", () => displayWindow.showInactive());
  displayWindow.on("closed", () => {
    log("guest screen: closed");
    displayWindow = null;
  });

  // What the players' screen itself reports. If the intro ever stops again,
  // these lines say whether the video paused, the page reloaded, or the window
  // went away - instead of anyone having to guess.
  const wc = displayWindow.webContents;
  wc.on("media-started-playing", () => log("guest screen: media playing"));
  wc.on("media-paused", () => log("guest screen: media paused", { visible: displayWindow && !displayWindow.isDestroyed() && displayWindow.isVisible() }));
  wc.on("did-navigate", (_e, navigated) => log("guest screen: page loaded", { url: navigated }));
  wc.on("console-message", (_e, level, message) => {
    // Warnings and errors only; the page is chatty at info level. Electron's
    // own security notices about http:// are printed on every page load and
    // would bury the lines that matter - the ones from the page itself.
    const text = String(message);
    if (level < 2 || text.includes("Electron Security Warning")) return;
    log("guest screen: page says", { message: text.slice(0, 300) });
  });
  displayWindow.on("unresponsive", () => log("guest screen: not responding"));
  displayWindow.on("responsive", () => log("guest screen: responding again"));
  displayWindow.on("leave-full-screen", () => log("guest screen: left fullscreen"));

  displayWindow.loadURL(url);
}

// The guest screen for a room, by either route:
//
//   asked: false - a room's console has just opened, so this is a room PC
//                  bringing up its players' screen.
//   asked: true  - a page asked for a display: Start with none connected
//                  (control_section/displayWindow.js) or the Rooms page's Open
//                  display. Without a window, Start waits fifteen seconds for a
//                  display that never comes and then refuses to start the game,
//                  so an asked-for display always opens - as an ordinary window
//                  if there is no guest screen to put it on.
function showGuestScreen(url, { asked }) {
  const resolved = currentScreens();
  log("guest screen: requested", {
    url,
    by: asked ? "page" : "console opened",
    guestMonitor: resolved.guest ? resolved.guest.id : null,
    needsChoice: resolved.needsChoice,
  });

  if (resolved.needsChoice) {
    pendingGuest = { url, asked };
    openGuestHelper(resolved);
    return;
  }

  if (resolved.guest) return openOrReuseDisplay(url, resolved.guest);

  // One monitor, or a computer with no guest screen: nothing opens by itself.
  if (asked) openOrReuseDisplay(url, null);
}

// The first-time question: a small window on the screen the console is not on,
// to be dragged onto the players' screen if that guess is wrong.
function openGuestHelper(resolved) {
  if (guestHelper && !guestHelper.isDestroyed()) {
    guestHelper.show();
    guestHelper.focus();
    return;
  }

  const area = (resolved.suggestion || resolved.console).workArea;
  // Sized for its content plus a Windows title bar, which comes out of the
  // window's height, not on top of it.
  const width = 540;
  const height = 410;

  guestHelper = new BrowserWindow({
    x: Math.round(area.x + (area.width - width) / 2),
    y: Math.round(area.y + (area.height - height) / 2),
    width,
    height,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    // Above the console, which is usually fullscreen.
    alwaysOnTop: true,
    title: "ScreenGOD - Which screen do the players see?",
    autoHideMenuBar: true,
    backgroundColor: "#121111",
    webPreferences: { ...REMOTE_PAGE_PREFERENCES, preload: path.join(__dirname, "preload.js") },
  });

  guard(guestHelper, { allowKioskPages: true });
  guestHelper.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  guestHelper.on("closed", () => {
    guestHelper = null;
    // Closed without an answer. A console opening can wait to ask again next
    // time; a page that asked for a display cannot - it gets an ordinary window.
    const waiting = pendingGuest;
    pendingGuest = null;
    if (waiting && waiting.asked) openOrReuseDisplay(waiting.url, null);
  });
  guestHelper.loadFile(path.join(PAGES_DIR, "screen.html"));
}

// A monitor plugged in, unplugged or rearranged while running.
//
// Two things here are deliberately slow to react.
//
// - A change in a monitor's WORK AREA alone is ignored. That is the taskbar
//   hiding or showing - which Windows does every time a window goes fullscreen
//   on that monitor - not a monitor changing. Reacting to it is what fed the
//   fullscreen loop described at placeOnDisplay.
//
// - A players' screen whose monitor has gone is only closed once it has stayed
//   gone for a while. TVs re-sync their HDMI signal when a video starts or the
//   refresh rate changes, and Windows can report that as the monitor being
//   removed and added again seconds later. Closing on that would stop the intro
//   in front of the players. Left alone for longer, Windows would move the
//   window onto the console's monitor, so it IS closed if the TV stays away.
const SCREEN_SETTLE_MS = 1500;
const GUEST_GONE_CLOSE_MS = 8000;
let screenChangeTimer = null;
let guestGoneTimer = null;

function onScreenEvent(kind, _event, display, changedMetrics) {
  if (kind === "metrics" && Array.isArray(changedMetrics) && changedMetrics.every((m) => m === "workArea")) {
    return;
  }
  log(`screens: ${kind}`, { monitor: display && display.id, label: display && display.label, changedMetrics });

  clearTimeout(screenChangeTimer);
  screenChangeTimer = setTimeout(onScreensSettled, SCREEN_SETTLE_MS);
}

function onScreensSettled() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const resolved = currentScreens();

  const guestOpenFullscreen = displayWindow && !displayWindow.isDestroyed() && displayWindow.isFullScreen();
  if (!resolved.guest && guestOpenFullscreen) {
    if (!guestGoneTimer) {
      log("screens: players' screen monitor missing - waiting before closing", { waitMs: GUEST_GONE_CLOSE_MS });
      guestGoneTimer = setTimeout(() => {
        guestGoneTimer = null;
        if (!displayWindow || displayWindow.isDestroyed()) return;
        if (currentScreens().guest) {
          log("screens: players' screen monitor came back - keeping the window");
          return;
        }
        log("screens: players' screen monitor still missing - closing its window");
        displayWindow.close();
      }, GUEST_GONE_CLOSE_MS);
    }
    return;
  }

  if (resolved.guest && guestGoneTimer) {
    clearTimeout(guestGoneTimer);
    guestGoneTimer = null;
    log("screens: players' screen monitor back before the wait ran out");
  }

  const room = screens.consoleRoom(mainWindow.webContents.getURL(), current.server);
  if (room !== null && resolved.guest) {
    showGuestScreen(screens.guestScreenUrl(current.server, room), { asked: false });
  }
}

function createMainWindow() {
  // Back on the console's own monitor, once one has been remembered - otherwise
  // a room PC could come up with the console on the TV and the guest screen on
  // the Game Master's desk.
  const consoleArea = current.screens.console ? currentScreens().console.workArea : null;

  mainWindow = new BrowserWindow({
    ...(consoleArea
      ? {
          x: consoleArea.x,
          y: consoleArea.y,
          width: Math.min(1400, consoleArea.width),
          height: Math.min(900, consoleArea.height),
        }
      : { width: 1400, height: 900 }),
    show: false,
    title: "ScreenGOD",
    backgroundColor: "#121111",
    autoHideMenuBar: true,
    fullscreen: current.fullscreen,
    webPreferences: {
      ...REMOTE_PAGE_PREFERENCES,
      // Only the kiosk's own setup and offline pages use this; the preload
      // exposes nothing to a page served from the network.
      preload: path.join(__dirname, "preload.js"),
    },
  });

  mainWindow.once("ready-to-show", () => {
    if (!current.fullscreen) mainWindow.maximize();
    mainWindow.show();
  });

  guard(mainWindow, { allowKioskPages: true });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (config.isDisplayUrl(url, current.server)) {
      showGuestScreen(url, { asked: true });
    } else if (config.isServerUrl(url, current.server)) {
      // target=_blank links on the server's pages open in this window rather
      // than in a second one nobody asked for.
      mainWindow.loadURL(url);
    } else {
      log("refused to open a window", { url });
    }
    return { action: "deny" };
  });

  // Never Chromium's own error page: a kiosk that loses its server shows a
  // message that says so and keeps trying.
  mainWindow.webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return; // -3: aborted by a newer navigation
    if (!config.isServerUrl(url, current.server)) return;
    log("console: could not load", { url, code, description });
    showOffline(description);
  });

  // Remember where the kiosk was, so a restart - or a power cut - brings it back
  // to the same page. This is how a display PC is set up: open its display once
  // and it stays there.
  const remember = (_event, url) => {
    const pathToKeep = config.rememberablePath(url, current.server);
    if (pathToKeep && pathToKeep !== current.lastPath) saveConfig({ ...current, lastPath: pathToKeep });
  };
  mainWindow.webContents.on("did-navigate", remember);
  mainWindow.webContents.on("did-navigate-in-page", remember);

  // A room's console has opened - from setup, the Rooms page, the command
  // centre, or reopening where it was - so its players' screen comes up too.
  // Hooked on the navigation rather than on each way in, so a new way cannot
  // forget. A console that bounced to the sign-in page is not a console yet.
  mainWindow.webContents.on("did-navigate", (_event, url) => {
    const room = screens.consoleRoom(url, current.server);
    if (room === null) return;
    showGuestScreen(screens.guestScreenUrl(current.server, room), { asked: false });
  });

  // Keyboard, since there is no menu. Checked on keyDown before the page sees
  // it; everything else - Ctrl+S to save clues, say - passes straight through.
  mainWindow.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const mod = input.control || input.meta;
    const key = String(input.key || "").toLowerCase();

    if (mod && input.shift && key === "k") {
      event.preventDefault();
      showSetup();
    } else if (input.key === "F11") {
      event.preventDefault();
      mainWindow.setFullScreen(!mainWindow.isFullScreen());
      saveConfig({ ...current, fullscreen: mainWindow.isFullScreen() });
    } else if ((mod && !input.shift && key === "r") || input.key === "F5") {
      event.preventDefault();
      if (isKioskPage(mainWindow.webContents.getURL())) openServer();
      else mainWindow.webContents.reload();
    } else if (mod && input.shift && key === "i") {
      event.preventDefault();
      mainWindow.webContents.toggleDevTools();
    } else if (mod && key === "q") {
      event.preventDefault();
      app.quit();
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
    if (displayWindow && !displayWindow.isDestroyed()) displayWindow.close();
    if (guestHelper && !guestHelper.isDestroyed()) guestHelper.close();
  });
}

// --- the kiosk's own pages ---------------------------------------------------

// Only the setup and offline pages bundled with this app may call these. A page
// from the network gets nothing from the preload in the first place; this is
// the second lock on the same door.
function fromKioskPage(event) {
  const sender = event.senderFrame && event.senderFrame.url;
  if (isKioskPage(sender)) return true;
  // Logged with both locations, so a refusal on some machine names itself
  // instead of surfacing only as "Not allowed." on the setup screen.
  log("refused a call not from the kiosk's own pages", { sender: sender || null, pagesDir: PAGES_DIR });
  return false;
}

function registerIpc() {
  ipcMain.handle("kiosk:get-config", (event) => {
    if (!fromKioskPage(event)) return null;
    return { ...current, version: app.getVersion(), platform: process.platform };
  });

  ipcMain.handle("kiosk:test-server", async (event, input) => {
    if (!fromKioskPage(event)) return { ok: false, error: "Not allowed." };
    const normalized = config.normalizeServer(input);
    if (!normalized.ok) return normalized;
    const result = await probe(normalized.origin);
    return { ...result, origin: normalized.origin };
  });

  ipcMain.handle("kiosk:save", (event, form) => {
    if (!fromKioskPage(event)) return { ok: false, error: "Not allowed." };
    const result = config.applySetup(current, form || {});
    if (!result.ok) return result;

    saveConfig(result.config);
    applyKeepAwake();
    if (mainWindow.isFullScreen() !== current.fullscreen) mainWindow.setFullScreen(current.fullscreen);
    openServer();
    return { ok: true };
  });

  ipcMain.handle("kiosk:list-rooms", async (event, address) => {
    if (!fromKioskPage(event)) return { ok: false, error: "Not allowed." };
    const normalized = config.normalizeServer(address);
    if (!normalized.ok) return normalized;
    return listRooms(normalized.origin);
  });

  // Picking a room in setup: save the form, then open that room's console.
  // The console becomes the page this screen reopens on.
  ipcMain.handle("kiosk:open-room", (event, form, roomId) => {
    if (!fromKioskPage(event)) return { ok: false, error: "Not allowed." };
    const result = config.applyRoomChoice(current, form || {}, roomId);
    if (!result.ok) return result;

    saveConfig(result.config);
    applyKeepAwake();
    if (mainWindow.isFullScreen() !== current.fullscreen) mainWindow.setFullScreen(current.fullscreen);
    mainWindow.loadURL(result.url);
    return { ok: true };
  });

  // Signed out, so no room list: save the form and hand over to the server's
  // own sign-in page, which returns to Rooms afterwards. The kiosk never sees
  // the passphrase.
  ipcMain.handle("kiosk:sign-in", (event, form) => {
    if (!fromKioskPage(event)) return { ok: false, error: "Not allowed." };
    const result = config.applySetup(current, { ...(form || {}), startPage: "last" });
    if (!result.ok) return result;

    saveConfig(result.config);
    applyKeepAwake();
    if (mainWindow.isFullScreen() !== current.fullscreen) mainWindow.setFullScreen(current.fullscreen);
    mainWindow.loadURL(`${current.server}/login.html?next=${encodeURIComponent("/rooms.html")}`);
    return { ok: true };
  });

  // The first-time screen question. Only the helper window itself may answer,
  // and the answer is read from where that window actually is - not from
  // anything the page says.
  const fromHelper = (event) =>
    fromKioskPage(event) && guestHelper && !guestHelper.isDestroyed() &&
    BrowserWindow.fromWebContents(event.sender) === guestHelper;

  ipcMain.handle("kiosk:guest-screen-here", (event) => {
    if (!fromHelper(event)) return { ok: false, error: "Not allowed." };

    const guest = screen.getDisplayMatching(guestHelper.getBounds());
    const consoleDisplay = screen.getDisplayMatching(mainWindow.getBounds());
    if (guest.id === consoleDisplay.id) {
      return {
        ok: false,
        error: "This window is still on the console's screen. Drag it onto the screen the players see first.",
      };
    }

    saveConfig({
      ...current,
      screens: { console: screens.displayRef(consoleDisplay), guest: screens.displayRef(guest), noGuestScreen: false },
    });
    log("players' screen chosen", { console: consoleDisplay.id, guest: guest.id, guestLabel: guest.label });

    const waiting = pendingGuest;
    pendingGuest = null;
    guestHelper.close();
    if (waiting) openOrReuseDisplay(waiting.url, guest);
    return { ok: true };
  });

  ipcMain.handle("kiosk:no-guest-screen", (event) => {
    if (!fromHelper(event)) return { ok: false, error: "Not allowed." };

    const consoleDisplay = screen.getDisplayMatching(mainWindow.getBounds());
    saveConfig({
      ...current,
      screens: { console: screens.displayRef(consoleDisplay), guest: null, noGuestScreen: true },
    });
    log("this computer has no players' screen");

    const waiting = pendingGuest;
    pendingGuest = null;
    guestHelper.close();
    // Nothing by itself - but a page that asked for a display still gets one.
    if (waiting && waiting.asked) openOrReuseDisplay(waiting.url, null);
    return { ok: true };
  });

  // From setup: forget both screens, so the next console opened asks again.
  ipcMain.handle("kiosk:reset-screens", (event) => {
    if (!fromKioskPage(event)) return { ok: false, error: "Not allowed." };
    saveConfig({ ...current, screens: null });
    return { ok: true };
  });

  // "Show the log" in setup: opens the folder with kiosk.log selected, so it can
  // be sent to whoever is looking into a problem.
  ipcMain.handle("kiosk:show-log", (event) => {
    if (!fromKioskPage(event)) return { ok: false, error: "Not allowed." };
    log("log shown from setup");
    shell.showItemInFolder(logPath());
    return { ok: true };
  });

  ipcMain.handle("kiosk:retry", async (event) => {
    if (!fromKioskPage(event)) return { ok: false, error: "Not allowed." };
    if (!current.server) {
      showSetup("first-run");
      return { ok: true };
    }
    const result = await probe(current.server);
    if (result.ok) openServer();
    return result;
  });

  ipcMain.handle("kiosk:close-setup", (event) => {
    if (!fromKioskPage(event)) return { ok: false };
    openServer();
    return { ok: true };
  });
}

// --- permissions -------------------------------------------------------------

// Only what the server's pages actually use: the camera view going fullscreen,
// and the Rooms page's Copy buttons. Everything else - camera, microphone,
// location, notifications - is refused, and only this server may have even
// these.
const ALLOWED_PERMISSIONS = new Set(["fullscreen", "clipboard-sanitized-write"]);

function registerPermissions() {
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const origin = (details && details.requestingUrl) || webContents.getURL();
    callback(ALLOWED_PERMISSIONS.has(permission) && config.isServerUrl(origin, current.server));
  });
  session.defaultSession.setPermissionCheckHandler((_webContents, permission, requestingOrigin) =>
    ALLOWED_PERMISSIONS.has(permission) && config.isServerUrl(requestingOrigin, current.server)
  );
}

// --- lifecycle ---------------------------------------------------------------

app.on("second-instance", () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
});

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;

  // No menu bar on Windows, and no default menu whose shortcuts would fight the
  // ones above.
  Menu.setApplicationMenu(null);

  log = createLog(logPath());
  loadConfig();
  log("kiosk starting", {
    version: app.getVersion(),
    platform: process.platform,
    server: current.server,
    monitors: screen.getAllDisplays().map((d) => ({ id: d.id, label: d.label, bounds: d.bounds })),
    remembered: current.screens,
  });
  registerIpc();
  registerPermissions();
  applyKeepAwake();
  createMainWindow();
  openServer();

  screen.on("display-added", (event, display) => onScreenEvent("added", event, display));
  screen.on("display-removed", (event, display) => onScreenEvent("removed", event, display));
  screen.on("display-metrics-changed", (event, display, changed) => onScreenEvent("metrics", event, display, changed));
});

// A kiosk has one window. When it closes the app is done, on macOS too - it
// should not linger in the dock looking like it is still showing something.
app.on("window-all-closed", () => app.quit());
