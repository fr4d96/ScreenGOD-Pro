// WHERE .env LIVES: BESIDE THE EXE, next to the data folder.
//
// dotenv's default is process.cwd(), which for a portable build is wherever
// the app happened to be launched from - a double-click, a shortcut with a
// "Start in" field, a Startup-folder entry and a scheduled task can all give
// different answers, and the exe itself unpacks and runs from %TEMP%. Worse,
// a missing .env is SILENT: the app boots with no ACCESS_TOKEN and no
// ADMIN_PASSWORD, which looks exactly like a normal start.
//
// So the search is explicit, it follows the same rule path.js uses for the
// data folder - a portable app's own folder is the one place that survives an
// update - and it says on stdout which file it used. cwd stays last so an
// existing install that relied on the old behaviour keeps working.
//
// And if the search comes up empty, one is WRITTEN rather than warned about.
// A fresh install used to produce a data folder and no .env, which reads as a
// finished setup right up until someone looks for the admin area and finds it
// unprotected, with no file to edit and no hint that one is missing. See
// envBootstrap.js for what goes into the generated file.
const { app: electronApp } = require("electron");
const envBootstrap = require("./envBootstrap.js");

// Hosted demo mode (DEMO_MODE=1, see demo/demoMode.js and DEMO.md). Decided
// before anything else: a demo with no valid DEMO_EXPIRES must not start at
// all, and the network guard goes in before any module that could open a
// socket. With DEMO_MODE unset none of this does anything.
const demoMode = require("./demo/demoMode.js");
const isDemo = demoMode.isDemo();
{
  const demoProblem = demoMode.startupProblem();
  if (demoProblem) {
    console.error(`\nScreenGod cannot start in demo mode.\n\n  ${demoProblem}\n`);
    process.exit(1);
  }
  if (isDemo) require("./demo/networkGuard.js").install();
}

// The product was renamed from "Screen Human" to "ScreenGOD", and Electron
// names the userData folder after productName. Left alone, the first start of
// a renamed build would open an empty %APPDATA%\ScreenGOD: every saved camera
// and relay password gone, and the booking sheet key with them. Worse than
// empty, in fact - safeStorage's key lives in that folder too, so copying the
// credential files across by hand would still leave them unreadable. The
// folder keeps its old name; only what people see was renamed.
if (electronApp.isPackaged) {
  electronApp.setPath(
    "userData",
    require("path").join(electronApp.getPath("appData"), "Screen Human")
  );
}

// Set only on a start that had to generate a .env, and held in memory alone:
// the admin password is offered on the run that created it and never again.
// After that the file on disk is the record, which is the only place it should
// have to live.
let firstRunEnv = null;

// The folder the .env came from. Relative paths in it (HTTPS_CERT, HTTPS_KEY)
// mean "next to .env", not "wherever the app happened to be launched from".
let envDir = null;

(() => {
  // Demo mode reads no .env at all - not the Home Assistant, camera or relay
  // lines, and it never writes one. Anything it needs (LOCAL_SERVER_PORT,
  // LOCAL_SERVER_HOST, ACCESS_TOKEN, DEMO_EXPIRES) comes from the real
  // environment.
  if (isDemo) {
    console.log("[env] Demo mode: .env is not read.");
    return;
  }

  const { join, dirname } = require("path");
  const dotenv = require("dotenv");

  // Deduplicated: in development three of these are the same folder, and a
  // warning that lists it three times reads like a bug in the warning.
  const candidates = envBootstrap.candidateDirs({
    // Portable build: the folder the .exe sits in. Set by the launcher.
    portableDir: process.env.PORTABLE_EXECUTABLE_DIR,
    // Any other packaged build: beside the executable.
    execDir: dirname(process.execPath),
    // Development (`npm start`): the project folder.
    appDir: __dirname,
    // What dotenv did before this, kept so nothing that worked stops working.
    cwd: process.cwd(),
  });

  for (const dir of candidates) {
    const file = join(dir, ".env");
    if (!dotenv.config({ path: file }).error) {
      console.log(`[env] Loaded ${file}`);
      envDir = dir;
      return;
    }
  }

  // Nothing to load, so seed one. The target deliberately mirrors
  // getDataFolderPath() rather than reusing the first search candidate: in
  // development that candidate is Electron's own binary folder inside
  // node_modules, which is the one place a generated .env must never land.
  const targetDir = electronApp.isPackaged
    ? process.env.PORTABLE_EXECUTABLE_DIR || dirname(electronApp.getPath("exe"))
    : __dirname;

  const seeded = envBootstrap.ensureEnvFile({
    dirs: candidates,
    targetDir,
    templatePath: join(__dirname, envBootstrap.TEMPLATE_FILENAME),
  });

  if (seeded.created) {
    dotenv.config({ path: seeded.path });
    firstRunEnv = seeded;
    envDir = dirname(seeded.path);
    console.log(
      `[env] No .env found - generated ${seeded.path} with a new admin ` +
        `password and access token. The Rooms page shows the password once.`
    );
    return;
  }

  console.warn(
    `[env] No .env found, and none could be written (${seeded.reason}) - the ` +
      "app is starting with NO access token and NO admin password. Looked " +
      `in:\n  ${candidates.join("\n  ")}`
  );
})();

const {
  app,
  BrowserWindow,
  screen,
  Menu,
  powerMonitor,
  safeStorage,
  session,
} = require("electron");
const path = require("path");
const net = require("net");
const trayIcon = require("./tray.js");
const { createMenu } = require("./menu.js"); // Import the createMenu function from menu.js
const { getDataFolderPath } = require("./path.js");
const HomeAssistantClient = require("./automation/homeAssistantClient.js");
const { HomeAssistantWebrtcSessions } = require("./camera/homeAssistantWebrtc.js");
const { AppSettingsStore } = require("./settings/appSettingsStore.js");
const { startLocalServer } = require("./server/localServer.js");
const sessionStore = require("./storage/sessionStore.js");
const { ensureConfigDefaults } = require("./fileManager.js");
const { CameraService } = require("./camera/cameraService.js");
const { RelayService } = require("./relay/relayService.js");
const relayStartup = require("./relay/startupAssert.js");
const mediamtxConfig = require("./camera/mediamtxConfig.js");
const roomRegistry = require("./server/roomRegistry.js");
const { seedSolutions } = require("./server/seedSolutions.js");
const displayHub = require("./server/displayHub.js");
const lifecycleLogger = require("./lifecycleLogger.js");
const auth = require("./server/auth.js");
const tlsConfig = require("./server/tlsConfig.js");
const updater = require("./server/updater.js");
const backupScheduler = require("./backup/backupScheduler.js");
const applyUpdate = require("./server/applyUpdate.js");
const displayPlacement = require("./displayPlacement.js");

// Diagnostics for the recurring unattended self-close. Started before
// app.whenReady() so process-level events are covered from the very start.
// Writes to data/lifecycle.log - remove once the cause is found.
lifecycleLogger.init({ app, getDataFolderPath });

// PLAN.md Phase 2: tell the room registry where the data root lives. Must
// happen before anything touches a room, but after `app` exists - the
// registry itself initialises lazily on first use.
roomRegistry.configure({
  getDataFolderPath,
  // Which room THIS machine's Electron windows drive. See .env.example.
  preferredRoom: process.env.ACTIVE_ROOM,
});

const isDev = !app.isPackaged; // true if running with `electron .`

// Settings edited from the Admin window's Settings tab, each falling back to
// its .env line - see settings/appSettingsStore.js. Built this early because
// the startup switches just below are read at module scope. Safe before
// app.whenReady(): the constructor only reads a file, and safeStorage is not
// touched until a secret is actually decrypted, long after ready.
// Demo mode: settings and credentials live inside demo-data/ (never the
// real userData folder), nothing is read from .env-derived environment, and
// the keychain is replaced by a stand-in - see demo/fakeSafeStorage.js.
const demoSafeStorage = isDemo ? require("./demo/fakeSafeStorage.js") : null;
const demoUserDataPath = isDemo
  ? require("./demo/demoData.js").userDataDir(getDataFolderPath())
  : null;
const appSettings = new AppSettingsStore({
  userDataPath: isDemo ? demoUserDataPath : app.getPath("userData"),
  safeStorage: isDemo ? demoSafeStorage : safeStorage,
  ...(isDemo ? { env: {} } : {}),
});
const startupSettings = appSettings.getStartup();

// Phase 1 (PLAN.md): local HTTP+WS server, running alongside the existing
// Electron IPC path. Not exposed beyond localhost yet - see PLAN.md before
// changing that.
const LOCAL_SERVER_PORT = process.env.LOCAL_SERVER_PORT
  ? parseInt(process.env.LOCAL_SERVER_PORT)
  : 4173;

// PLAN.md Phase 4: where the server listens. Defaults to loopback; set
// LOCAL_SERVER_HOST=0.0.0.0 to serve the LAN, which requires ACCESS_TOKEN -
// server/auth.js refuses the unauthenticated combination outright.
const LOCAL_SERVER_HOST = process.env.LOCAL_SERVER_HOST || "127.0.0.1";

auth.configure({
  accessToken: process.env.ACCESS_TOKEN,
  // Requests from the server PC itself are trusted by default, so the Electron
  // windows need no token. Set this to require it even there.
  requireAuthOnLoopback: process.env.REQUIRE_AUTH_ON_LOOPBACK === "true",
});

// The second secret: what it takes to CHANGE a room, as opposed to run one.
// Optional - with no ADMIN_PASSWORD set, the admin area says so plainly rather
// than pretending to be locked.
auth.configureAdmin(process.env.ADMIN_PASSWORD);

// Read every room's relay board when the app starts, so the Relays panel shows
// which locks and doors are really open from the first look.
//
// READ ONLY since 2026-09-17. It used to drive every channel to its resting
// state, which re-locked cabinets a team had earned whenever the app restarted
// mid-game - including through the update button. relay/startupAssert.js tells
// that story; the variable keeps its old name because room PCs already carry it.
// ON by default; off just skips the read.
// Saved in the Settings tab ("Read the locks and doors at startup"), else
// RELAY_ASSERT_ON_STARTUP in .env.
const RELAY_ASSERT_ON_STARTUP = startupSettings.relayAssertOnStartup;

// A generated password is worth nothing if nobody ever reads it, so the run
// that created one hands it to auth, which offers it to the Rooms page until
// the operator confirms they have written it down. It is never persisted and
// never survives a restart - see envBootstrap.js.
if (firstRunEnv) {
  auth.noteGeneratedAdminPassword(firstRunEnv.adminPassword, firstRunEnv.path);
}

// Works around GPU compositor crashes (white/blank windows) on remote-desktop
// and virtualized displays, where hardware-accelerated rendering is unstable.
app.disableHardwareAcceleration();

// A right-click menu for text. Electron shows none of its own, so right-click ->
// Paste - the way most people paste on the venue's Windows PCs - did nothing in
// any field. Every window gets it, the HA links editor included, and it only
// offers what applies: editing actions in a text field, Copy on selected text,
// nothing at all anywhere else.
app.on("web-contents-created", (_event, contents) => {
  contents.on("context-menu", (_e, params) => {
    const { isEditable, selectionText, editFlags } = params;
    let template = [];

    if (isEditable) {
      template = [
        { role: "undo", enabled: editFlags.canUndo },
        { role: "redo", enabled: editFlags.canRedo },
        { type: "separator" },
        { role: "cut", enabled: editFlags.canCut },
        { role: "copy", enabled: editFlags.canCopy },
        { role: "paste", enabled: editFlags.canPaste },
        { type: "separator" },
        { role: "selectAll", enabled: editFlags.canSelectAll },
      ];
    } else if (selectionText && selectionText.trim()) {
      template = [{ role: "copy" }];
    }

    if (template.length) Menu.buildFromTemplate(template).popup();
  });
});

let mainWindow;

// True only once a real quit has begun (tray "Quit ScreenGOD", or any app.quit()
// such as a restart or update - see the before-quit listener). Until then the
// main window's X hides it to the tray instead of closing it.
let isQuitting = false;

// Boot straight to the tray with no window shown: "--hidden" / "--tray" on the
// command line, or "Start in the tray" in the Settings tab / START_IN_TRAY=true
// in .env (the server PC). The setting lives in userData, which is per machine.
// Per machine on purpose - the office PC and laptops open the same exe and
// expect a window. Never on a first run: that start offers the generated admin
// password on screen, and hiding it would lose it.
const startHidden =
  !firstRunEnv &&
  (process.argv.includes("--hidden") ||
    process.argv.includes("--tray") ||
    startupSettings.startInTray);

// Show, restore and focus the console. A hidden window is the normal case; a
// destroyed one (render crash teardown) is re-pointed at the room's pages.
function openConsole(source) {
  lifecycleLogger.log("open console requested", { source });
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = new BrowserWindow({ width: 1280, height: 800, webPreferences: WEB_PREFERENCES });
    lifecycleLogger.watchWindow(mainWindow, "mainWindow");
    attachMainWindowLifecycle(mainWindow);
    loadRoomIntoWindows();
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function quitFromTray() {
  lifecycleLogger.log("tray quit -> app.quit()");
  isQuitting = true;
  app.quit();
}

// The X hides to the tray; only a real quit lets the window close.
function attachMainWindowLifecycle(win) {
  // Windows shutdown/restart/log-off: let the window close, or the cancelled
  // close below would hold up the OS waiting on ScreenGOD.
  win.on("session-end", () => {
    lifecycleLogger.log("Windows session ending -> letting the window close");
    isQuitting = true;
  });

  win.on("close", (event) => {
    if (isQuitting) return;
    event.preventDefault();
    lifecycleLogger.log("mainWindow close -> hidden to tray (app keeps running)");
    win.hide();
  });

  win.on("closed", () => {
    // Only reached on a real quit (or a destroyed window); a plain X is
    // intercepted above.
    lifecycleLogger.log("mainWindow closed -> app.quit() (this is the symptom, not the cause)");
    app.quit();
  });
}

// One copy per PC. With the console hidden in the tray, staff who can't see it
// will launch it again - so a second launch opens the running copy's console
// and exits, instead of dying on the port check in app.whenReady() (which
// stays as the backstop for a copy with a different userData folder).
// Restarts and updates are unaffected: app.relaunch() and the update swap both
// start the new process only after this one has exited and let go of the lock.
if (!app.requestSingleInstanceLock()) {
  lifecycleLogger.log("second launch -> handed to the running copy, exiting");
  app.exit(0);
} else {
  app.on("second-instance", (_event, argv) => {
    // Still booting (no window yet) or already shutting down: nothing to show.
    if (!mainWindow || isQuitting) return;
    // A repeated --hidden startup entry must not pop the console open.
    if (argv.includes("--hidden") || argv.includes("--tray")) return;
    openConsole("second launch");
  });
}
let secondWindow;
let haClient;
let haWebrtcSessions;

// The Settings tab just saved (or cleared) the Home Assistant details: point
// both clients at the new ones without a restart. Resolves with the outcome
// of the first connection attempt, capped so the page is not left waiting on
// a host that never answers - the client keeps retrying in the background.
async function applyHomeAssistantSettings() {
  const config = appSettings.getHomeAssistant();
  if (haWebrtcSessions) haWebrtcSessions.setConfig(config);
  if (!haClient) return { connected: false };
  const attempt = haClient.reconfigure(config).then(
    () => ({ connected: true }),
    (error) => ({ connected: false, error: error.message })
  );
  const timeout = new Promise((resolve) =>
    setTimeout(
      () => resolve({ connected: haClient.isAuthenticated, pending: true }),
      HomeAssistantClient.CONNECT_TEST_TIMEOUT_MS
    )
  );
  return Promise.race([attempt, timeout]);
}
let localServer;

// Phase C1/C3 (CAMERA_PLAN.md): managed MediaMTX runtime plus the persistent
// camera configuration. All MediaMTX and camera detail (binary resolution,
// config generation, process lifecycle, health checks, encrypted credentials)
// lives under camera/ - main.js only starts and stops the service.
//
// `safeStorage` is handed in from here because it is only usable in the main
// process; camera/cameraConfigStore.js is the single place that touches it, and
// decrypted passwords never leave the main process.
// RELAY_PLAN.md R4/R5: the LonHand relay boards - one per room, or two where a
// second board was added in relay settings. The service reads and drives both.
//
// Constructed here for the same reason CameraService is - it needs userDataPath
// and safeStorage, which only the main process has. Unlike CameraService it is
// NOT started, because there is nothing to start: it opens no connection, runs
// no timer and sends nothing until a human asks it to. Rooms are passed per
// call rather than injected, so it needs no registry getter.
// DEMO MODE SWAP (relay boards): the real RelayService, driven through pretend
// boards instead of sockets - see demo/fakeRelay.js.
const relayService = isDemo
  ? new (require("./demo/fakeRelay.js").DemoRelayService)({
      userDataPath: demoUserDataPath,
      safeStorage: demoSafeStorage,
    })
  : new RelayService({
      userDataPath: app.getPath("userData"),
      safeStorage,
    });

// AI Assist reads its key at every question, so pointing it at the store is
// all it takes for a key saved in the Settings tab to apply at once.
require("./ipc/agentHandlers.js").setConfigSource(() => appSettings.getAgent());
// Home Assistant camera tiles and the camera picker open their own short
// Home Assistant sockets; they must follow the Settings tab like haClient.
require("./ipc/cameraHandlers.js").setHaConfigSource(() => appSettings.getHomeAssistant());

// DEMO MODE SWAP (cameras): an in-memory service with simulated feeds. It
// never locates or spawns MediaMTX and never contacts a camera - see
// demo/fakeCameras.js. The real service is not even constructed.
const cameraService = isDemo
  ? new (require("./demo/fakeCameras.js").FakeCameraService)({
      userDataPath: demoUserDataPath,
      safeStorage: demoSafeStorage,
      getActiveRoom: () => roomRegistry.getActiveRoom(),
      listRooms: () => roomRegistry.listRooms(),
    })
  : new CameraService({
    userDataPath: app.getPath("userData"),
    appRootPath: __dirname,
    resourcesPath: process.resourcesPath,
    packaged: app.isPackaged,
    safeStorage,
    // Cameras belong to a room, so the service needs the registry. Passed as
    // getters, like getHaClient elsewhere: the registry initialises lazily on
    // first use and there are no rooms yet at module scope.
    //
    // MediaMTX streams EVERY room's cameras, because every room can be playing at
    // the same time - the venue runs one server PC holding all rooms with a thin
    // control PC per room. `getActiveRoom` remains only for the one-off .env
    // camera migration and for resolving a default room folder.
    getActiveRoom: () => roomRegistry.getActiveRoom(),
    listRooms: () => roomRegistry.listRooms(),
    // Recordings go under the same data folder as hint-events.json.
    getDataDir: getDataFolderPath,
    });

// Camera streams are loopback-only unless explicitly exposed, and exposure
// requires a password - mediamtxConfig refuses to write a LAN-bound config
// without one. This carries live video and microphone audio of players in a
// locked room, so it is the same "make the bad state impossible" treatment
// server/auth.js gives the app's own LAN bind.
//
// Saved in the Settings tab, else the CAMERA_STREAM_* lines in .env.
mediamtxConfig.configureStreamAccess(appSettings.getCameraStream());

// The Settings tab saved new streaming settings: rewrite MediaMTX's config
// and restart it. Every camera tile reconnects, which is why the tab asks
// first; tiles fetch the login afresh on reconnect (get-camera-stream-info).
async function applyCameraStreamSettings() {
  mediamtxConfig.configureStreamAccess(appSettings.getCameraStream());
  const status = await cameraService.restart();
  return { state: status && status.state, error: (status && status.lastError) || null };
}

// HTTPS (server/tlsConfig.js). Loaded here, before anything is written or
// started, but a bad configuration is only REPORTED once the app is ready -
// see the check at the top of app.whenReady(). The camera WHEP endpoint gets the
// same certificate: an https:// page cannot fetch video from http://.
let serverTls = null;
let serverTlsError = null;
try {
  serverTls = tlsConfig.loadTls({
    certPath: process.env.HTTPS_CERT,
    keyPath: process.env.HTTPS_KEY,
    baseDir: envDir || __dirname,
  });
  mediamtxConfig.configureWebrtcTls(serverTls || {});
  console.log(`[https] ${tlsConfig.describeTls(serverTls)}`);
  if (serverTls && serverTls.expired) {
    console.warn(
      "[https] The certificate has EXPIRED. Room PCs will refuse to connect until it is\n" +
        "  replaced - run the same mkcert command again and restart ScreenGOD."
    );
  }
} catch (error) {
  serverTlsError = error;
}

// app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

// No preload: the windows load their pages from the local server now, so
// webShim.js sets up window.clueAPI/electronAPI/mediaAPI over the WebSocket
// exactly as it does for any browser client.
const WEB_PREFERENCES = {
  contextIsolation: true,
  nodeIntegration: false,
};

// Is the port already taken - i.e. is another copy of ScreenGod running?
//
// Checked BEFORE anything with side effects. Starting a second copy used to get
// as far as the camera service, which found the first copy's MediaMTX, decided
// it was an orphan and killed it - blacking out every room's cameras until the
// first copy noticed and restarted it. An accidental double-launch must not
// touch the running instance at all.
function portInUse(port, host) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", (error) => resolve(error.code === "EADDRINUSE"));
    probe.once("listening", () => probe.close(() => resolve(false)));
    probe.listen(port, host);
  });
}

function quitBecause(message) {
  console.error(`\nScreenGod cannot start.\n\n  ${message}\n`);
  lifecycleLogger.log("startup refused", { message });
  app.exit(1);
}

// What the CONTROL window shows when the app is first opened.
//
// Not the active room's console. A machine that is not a fixed room console -
// the office PC, a laptop, whichever machine someone happens to open the app
// on - has no business assuming it should be driving whatever room was last
// made active. Opening on the room list makes the first action a choice rather
// than a room silently acquiring another controller.
//
// The exception is a machine that has DECLARED which room it runs, with
// ACTIVE_ROOM in .env. That setting already means "this install always comes up
// on this room" (see roomRegistry's precedence list), and the three venue
// consoles use it - asking those to pick a room on every boot would be the
// wrong end of the same argument.
//
// The DISPLAY window is unaffected either way: it is the guest-facing screen,
// and a room's TV showing a room chooser would be worse than useless.
function loadStartupPages() {
  const pinnedRoom = (process.env.ACTIVE_ROOM || "").trim();
  if (pinnedRoom) {
    console.log(`[rooms] ACTIVE_ROOM is set - opening straight into "${pinnedRoom}".`);
    return loadRoomIntoWindows();
  }

  const room = roomRegistry.getActiveRoom();
  mainWindow?.loadURL(`${localServer.origin}/rooms.html`);
  secondWindow?.loadURL(
    `${localServer.origin}/secondWindow.html?room=${encodeURIComponent(room.id)}&local=1`
  );
  // Not applyWindowTitle(): that names the ACTIVE room, and this window is not
  // showing a room yet. Saying so beats naming a room nobody has chosen.
  mainWindow?.setTitle("ScreenGOD - Rooms");
}

// The guest display window.
//
// Fullscreen on a second monitor when there is one - that is the room's TV.
// Otherwise a small framed window on the primary display, which is what a
// single-screen machine gets when it asks for one: the old 800x600 test window,
// now opened on demand rather than at every startup.
function createDisplayWindow() {
  const external = displayPlacement.guestDisplay(
    screen.getAllDisplays(),
    screen.getPrimaryDisplay().id
  );

  secondWindow = new BrowserWindow(
    external
      ? {
          x: external.bounds.x,
          y: external.bounds.y,
          width: external.bounds.width,
          height: external.bounds.height,
          frame: false,
          fullscreen: true,
          // Shown inactive below: the console keeps focus, so a GM who has
          // just opened it can type straight away.
          show: false,
          alwaysOnTop: true,
          skipTaskbar: true,
          webPreferences: WEB_PREFERENCES,
        }
      : {
          width: 800,
          height: 600,
          frame: true,
          skipTaskbar: false,
          webPreferences: WEB_PREFERENCES,
        }
  );

  lifecycleLogger.watchWindow(secondWindow, "secondWindow");
  secondWindow.on("closed", () => {
    secondWindow = null;
  });
  // `fullscreen: true` in the options is not always honoured for a window
  // created off the primary monitor, so it is applied again explicitly.
  if (external) {
    placeOnDisplay(secondWindow, external);
    secondWindow.showInactive();
  }
  return secondWindow;
}

// Makes `win` fullscreen on `display`. A window already covering it is left
// alone: re-applying fullscreen makes the guest screen flicker.
//
// A fullscreen window cannot be moved, so one on the wrong monitor - or the
// small window a single-screen machine opened before a TV was plugged in -
// comes out of fullscreen, moves, and goes back in.
function placeOnDisplay(win, display) {
  if (win.isFullScreen() && displayPlacement.coversDisplay(win.getBounds(), display)) return;

  if (win.isFullScreen()) win.setFullScreen(false);
  win.setBounds(display.bounds);
  win.setAlwaysOnTop(true);
  win.setSkipTaskbar(true);
  win.setFullScreen(true);
}

// Opening a room's console brings that room's guest screen up on the second
// monitor, fullscreen, without taking focus from the console.
//
// No second monitor: nothing. A fullscreen guest window on the only screen
// would cover the console it was opened from. (Start still opens a display
// when the room has none - see control_section/displayWindow.js.)
//
// The same room already on screen is not reloaded, for the reason
// showDisplayWindow gives: it would restart an intro in front of the players.
function showGuestScreenFor(roomId) {
  const external = displayPlacement.guestDisplay(
    screen.getAllDisplays(),
    screen.getPrimaryDisplay().id
  );
  if (!external) {
    console.log("[windows] No second monitor - not opening the guest screen for this console.");
    return;
  }

  const url = `${localServer.origin}/secondWindow.html?room=${encodeURIComponent(roomId)}&local=1`;

  if (!secondWindow || secondWindow.isDestroyed()) {
    createDisplayWindow().loadURL(url);
    return;
  }

  if (displayPlacement.displayRoom(secondWindow.webContents.getURL()) !== roomId) {
    secondWindow.loadURL(url);
  }
  if (secondWindow.isMinimized()) secondWindow.restore();
  placeOnDisplay(secondWindow, external);
  if (!secondWindow.isVisible()) secondWindow.showInactive();
}

// Shows the display for the room in `url`, opening the window if it is closed.
//
// An open window is only re-pointed when it is showing a DIFFERENT room.
// Reloading the same room's display would restart an intro in front of the
// players, and "Open display" on a room already on screen should just bring
// it forward.
function showDisplayWindow(url) {
  const target = new URL(url);
  // Same reason as the console links below: local=1 routes room audio here.
  target.searchParams.set("local", "1");

  if (secondWindow && !secondWindow.isDestroyed()) {
    let currentRoom = null;
    try {
      currentRoom = new URL(secondWindow.webContents.getURL()).searchParams.get("room");
    } catch {
      // Not loaded yet - fall through and load it.
    }
    if (currentRoom !== target.searchParams.get("room")) {
      secondWindow.loadURL(target.toString());
    }
    if (secondWindow.isMinimized()) secondWindow.restore();
    secondWindow.show();
    secondWindow.focus();
    return;
  }

  createDisplayWindow().loadURL(target.toString());
}

// Points both windows at the active room's pages on the local server.
// Re-navigating (rather than reloading) is what makes an active-room switch
// take effect: the room is in the URL now.
function loadRoomIntoWindows() {
  const room = roomRegistry.getActiveRoom();
  const query = `?room=${encodeURIComponent(room.id)}&local=1`;

  mainWindow?.loadURL(`${localServer.origin}/index.html${query}`);
  secondWindow?.loadURL(`${localServer.origin}/secondWindow.html${query}`);
  applyWindowTitle();
}

// The window title names the active room, so it has to be rebuilt whenever
// that changes - not just at startup.
function applyWindowTitle() {
  if (!mainWindow) return;

  const room = roomRegistry.getActiveRoom();
  const relativePath = room.loadConfig().lastOpenedFile;
  const fileLabel = relativePath ? path.parse(relativePath).name : "No file selected";

  mainWindow.setTitle(`ScreenGOD - ${room.name} - ${fileLabel}`);
}

app.whenReady().then(async () => {
  // A second copy is already exiting (see the single-instance lock); start nothing.
  if (!app.hasSingleInstanceLock()) return;

  lifecycleLogger.watchPower(powerMonitor);

  // Fail fast, before the camera service or any window exists.
  if (await portInUse(LOCAL_SERVER_PORT, LOCAL_SERVER_HOST)) {
    return quitBecause(
      `Port ${LOCAL_SERVER_PORT} is already in use - ScreenGod is probably ` +
        `already running.\n  Close the other copy, or set LOCAL_SERVER_PORT in .env.`
    );
  }

  // Refused rather than falling back to HTTP: every room shortcut points at an
  // https:// address, and a server quietly answering http:// instead would
  // leave them all broken with nothing on the server PC saying why.
  if (serverTlsError) {
    return quitBecause(serverTlsError.message);
  }

  // This machine's own windows load from https://localhost, and the camera
  // tiles in them fetch from https://localhost:<webrtcPort>. Chromium on Windows
  // already trusts the certificate when `mkcert -install` was run on this PC,
  // but the console must not go blank because that step was skipped - so
  // THIS certificate, and only this one, is accepted on the loopback names.
  // Every other host keeps Chromium's normal verification (-3).
  if (serverTls) {
    const loopbackNames = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
    session.defaultSession.setCertificateVerifyProc((request, callback) => {
      const ours =
        loopbackNames.has(request.hostname) &&
        tlsConfig.matchesCertificate(serverTls, request.certificate && request.certificate.data);
      callback(ours ? 0 : -3);
    });
  }

  // Add the shipped puzzle solutions to the clue files once, BEFORE the first
  // roomRegistry call below loads them. A failure here must never stop boot.
  try {
    // The demo's clue files already carry their own (invented) solutions.
    if (!isDemo) seedSolutions({ dataDir: getDataFolderPath() });
  } catch (err) {
    console.error("[solutions] seeding failed:", err);
  }

  // Initialize Home Assistant client
  // Saved in the Settings tab, else the HA_* lines in .env.
  //
  // DEMO MODE SWAP (Home Assistant): an in-memory client with pretend lights
  // and plugs - no host, no token, no socket. See demo/fakeHomeAssistant.js.
  const fakeHomeAssistant = isDemo ? require("./demo/fakeHomeAssistant.js") : null;
  haClient = isDemo
    ? new fakeHomeAssistant.FakeHomeAssistantClient()
    : new HomeAssistantClient(appSettings.getHomeAssistant());

  // Same Home Assistant connection details, but a second, separate object:
  // haClient is the long-lived reconnecting client for state/events/services,
  // while this one only ever opens short-lived sockets to negotiate a
  // camera's WebRTC session (ipc/cameraHandlers.js startWebrtc/closeWebrtc).
  // One instance for the whole app, same as cameraService/relayService above,
  // so every room's sessions are tracked (and torn down) in one place.
  haWebrtcSessions = isDemo
    ? new fakeHomeAssistant.FakeHaWebrtcSessions()
    : new HomeAssistantWebrtcSessions(appSettings.getHomeAssistant());

  // Handle Home Assistant events
  haClient.on("event", async (event) => {
    console.log("Home Assistant event:", event);

    if (event.event_type !== "state_changed") return;

    const { entity_id, new_state, old_state } = event.data;

    // PLAN.md Phase 2: links are per-room now. One Home Assistant instance
    // serves the whole venue, so a single state change has to be resolved
    // against every room's own link list - a room reacts only to the links it
    // actually configured, and two rooms may legitimately watch the same
    // entity. Actions are then sent to that room's control clients, never
    // broadcast to all of them.
    for (const room of roomRegistry.listRooms()) {
      const matchingLinks = (room.haLinks || []).filter(
        (link) => link.triggerEntityId === entity_id
      );

      for (const link of matchingLinks) {
        // Check if the trigger state matches
        if (
          new_state.state === link.triggerState &&
          old_state?.state !== link.triggerState
        ) {
          console.log(`Trigger matched: ${entity_id} became ${link.triggerState}`);

          // Check condition if it exists
          let conditionMet = true;
          if (link.hasCondition && link.conditionEntityId) {
            try {
              const conditionStates = await haClient.getStates();
              const conditionEntity = conditionStates.find(
                (s) => s.entity_id === link.conditionEntityId
              );

              if (conditionEntity) {
                conditionMet = conditionEntity.state === link.conditionState;
                console.log(
                  `Condition check: ${link.conditionEntityId} is ${conditionEntity.state}, expected ${link.conditionState} = ${conditionMet}`
                );
              } else {
                console.warn(`Condition entity not found: ${link.conditionEntityId}`);
                conditionMet = false;
              }
            } catch (error) {
              console.error("Error checking condition:", error);
              conditionMet = false;
            }
          }

          // Execute action if condition is met
          if (conditionMet) {
            console.log(
              `[room:${room.id}] Executing action: ${link.action} on ${link.containerId}`
            );

            // Routed through displayHub so the action reaches this room's
            // control clients on BOTH transports (Electron's mainWindow when
            // this is the active room, plus any WS control clients), instead
            // of only the local Electron window.
            switch (link.action) {
              case "minimize":
                displayHub.toControl("do-minimize-container", link.containerId, room);
                break;
              case "maximize":
                displayHub.toControl("do-maximize-container", link.containerId, room);
                break;
              case "toggle":
                displayHub.toControl("do-toggle-container", link.containerId, room);
                break;
            }
          } else {
            console.log("Condition not met, skipping action");
          }
        }
      }
    }
  });

  // Handle authentication success
  haClient.on("authenticated", async () => {
    console.log("Connected to Home Assistant!");
    haClient.subscribeEvents();

    // Load saved links on startup - for EVERY room, not just the active one.
    // A background room's automations must keep firing even while the
    // operator machine is showing a different room (PLAN.md Phase 2).
    for (const room of roomRegistry.listRooms()) {
      try {
        const savedLinks = room.primeHaLinks();
        console.log(
          `[room:${room.id}] Loaded ${savedLinks.length} HA link(s) from: ${path.basename(room.haLinksPath)}`
        );
      } catch (error) {
        console.error(`[room:${room.id}] Error loading HA links on startup:`, error);
      }
    }
  });

  // Connect to Home Assistant
  haClient
    .connect()
    .then(() => {
      console.log("Home Assistant connection initiated...");
    })
    .catch((error) => {
      console.error("Failed to connect to Home Assistant:", error);
    });

  // PLAN.md Phase 3: the local HTTP+WS server is no longer "additive" - it now
  // serves the Electron windows their pages too, so nothing below may load
  // until it is actually listening.
  // LEADERBOARD_PLAN.md Stage 1: create sessions.json / hint-events.json /
  // staff.json and data/backups/ if missing, and seed officialDurationSeconds.
  //
  // The journals stay at the DATA ROOT, not inside a room folder: analytics is
  // cross-room by design, and a leaderboard sharded per room could never rank
  // two rooms against each other. ensureConfigDefaults() does write to the
  // ACTIVE room's config, which is right - the duration is per room.
  //
  // Failing here must never stop the app booting: a game that cannot be
  // recorded is still a game that has to run.
  try {
    const created = await sessionStore.init();
    if (created.created.length > 0) {
      console.log("[sessions] Created:", created.created.join(", "));
    }
    ensureConfigDefaults();
  } catch (error) {
    console.error("[sessions] Failed to initialize session storage:", error);
  }

  // Backups run inside the app rather than from Windows Task Scheduler
  // because the app is the thing that is always running on the venue PC, and
  // it is the one place that knows where the data folder and .env actually
  // are on this install. Like session storage above, a backup that cannot
  // start must never stop the app booting.
  try {
    backupScheduler.configure({
      dataDir: getDataFolderPath(),
      envPath: envDir ? path.join(envDir, ".env") : null,
      appVersion: app.getVersion(),
    });
    // Demo mode has no scheduled backups (backups are locked as well).
    if (!isDemo) backupScheduler.start();
  } catch (error) {
    console.error("[backup] Failed to start the backup scheduler:", error);
  }

  localServer = startLocalServer({
    port: LOCAL_SERVER_PORT,
    host: LOCAL_SERVER_HOST,
    appRootPath: __dirname,
    getHaClient: () => haClient,
    getCameraService: () => cameraService,
    getRelayService: () => relayService,
    getHaWebrtcSessions: () => haWebrtcSessions,
    appSettings,
    applyHomeAssistantSettings,
    applyCameraStreamSettings,
    installUpdate,
    restartApp,
    tls: serverTls,
    // Never in the demo: nothing there should react to a (pretend) bulb.
    autoMineLights: isDemo
      ? false
      : require("./ipc/lightHandlers.js").mineAutoStartAllowed({ packaged: app.isPackaged, env: process.env }),
  });

  // PLAN.md Phase 8a. Watching for a newer release is unattended and safe at
  // any time - it reads the GitHub API and writes nothing. Installing one is
  // an admin pressing the update button; see installUpdate() below.
  //
  // app.getVersion() rather than package.json: in a packaged build it is the
  // version that was actually shipped.
  // Demo mode never checks for or installs updates (it would be a request to
  // GitHub, and the update buttons are locked).
  if (!isDemo) {
    updater.configure({
      // Saved in the Settings form on the Update tab, else the UPDATE_* lines
      // in .env - see settings/appSettingsStore.js.
      ...appSettings.getUpdate(),
      currentVersion: app.getVersion(),
      applyUnavailableReason: portableExePath()
        ? null
        : "Updates can only be installed from the packaged portable build.",
    });
    updater.start();
  } else {
    updater.configure({ repo: "", currentVersion: app.getVersion() });
  }

  // Get the primary display (screen)
  const primaryDisplay = screen.getPrimaryDisplay();
  const { width: screenWidth, height: screenHeight } =
    primaryDisplay.workAreaSize; // Get the usable screen area
  // Check if there are other displays
  const displays = screen.getAllDisplays();

  // Find the first display that is NOT the primary
  const secondDisplay = displays.find((d) => d.id !== primaryDisplay.id);

  // Phase C5 follow-up: the packaged window used to take only the RIGHT HALF of
  // the primary display (x = screenWidth/2, width = screenWidth/2), because the
  // Foscam desktop app owned the left half of the venue's 1920x1080 monitor.
  // ScreenGod now carries the cameras itself, so it takes the whole work area -
  // a 960px-wide window cannot show four monitoring-size camera tiles. Dev mode
  // already did this, so both branches now agree and only differ in the minimum
  // size guard. The window is still a normal, movable, resizable window: an
  // operator who wants the old side-by-side arrangement can drag it back.
  const mainWindowOptions = isDev
    ? {
        width: screenWidth,
        height: screenHeight,
        webPreferences: WEB_PREFERENCES,
      }
    : {
        x: 0,
        y: 0,
        width: screenWidth,
        height: screenHeight,
        // Below this the camera grid stops being "monitoring" size (verified at
        // 1024x640: four tiles at 279x140, nothing clipped, controls reachable).
        minWidth: 1024,
        minHeight: 640,
        webPreferences: WEB_PREFERENCES,
      };

  mainWindow = new BrowserWindow({ ...mainWindowOptions, show: !startHidden });
  if (startHidden) lifecycleLogger.log("started hidden (--hidden/--tray or START_IN_TRAY) -> console not shown");

  // Makes sure the room and file name are in the window title
  applyWindowTitle();

  // The guest display window.
  //
  // ONLY when there is a second monitor to put it on. With one monitor this
  // used to open an 800x600 window on top of the console - the comment here
  // called it "for test", and on a real single-screen machine it is just a
  // window in the way at every startup.
  //
  // Nothing is lost by not creating it. Since PLAN.md Phase 3 these windows
  // are ordinary WebSocket clients of the local server, so the guest screen is
  // reachable at /secondWindow.html from any browser or display PC - which is
  // how a venue drives a TV on another machine anyway. DISPLAY_WINDOW=always
  // brings the local test window back.
  // Saved in the Settings tab, else DISPLAY_WINDOW=always in .env.
  const forceDisplayWindow = startupSettings.displayWindowAlways;

  if (secondDisplay || forceDisplayWindow) {
    createDisplayWindow();
  } else {
    console.log(
      "[windows] No second monitor - not opening a guest display window.\n" +
        `  The guest screen is served at ${localServer.origin}/secondWindow.html?room=<id>\n` +
        "  Tick \"Open the guest screen even with one monitor\" in Admin > Settings to open a local one anyway."
    );
  }

  // PLAN.md Phase 3: these are now ordinary clients of the local server, exactly
  // like a LAN display PC or a remote operator's browser - same URLs, same
  // webShim.js, same WebSocket protocol. `local=1` marks them as running on the
  // server PC (see displayHub.toLocalControl).
  //
  // The did-finish-load state push that used to live here is gone: every WS
  // client is handed the room's live clock and clue on connect, and these
  // windows are now WS clients.
  localServer.ready
    .then(() => {
      loadStartupPages();
    })
    .catch((error) => {
      // Without the local server there is no app: every window loads its page
      // from it. Carrying on would leave a venue PC that looks running and
      // does nothing, which is the worst of both - so say why, clearly, and
      // stop. A supervisor or the operator can then restart it.
      console.error(
        `\nScreenGod cannot start.\n\n  ${error.message}\n\n` +
          `  The most common cause is another copy already running on port ` +
          `${LOCAL_SERVER_PORT}.\n  Close it, or set LOCAL_SERVER_PORT in .env, then start again.\n`
      );
      lifecycleLogger.log("local server failed to start - quitting", {
        message: error.message,
      });
      app.exit(1);
    });

  const menu = createMenu(mainWindow, secondWindow, localServer.origin);
  // The native menu opens file dialogs that create and import clue files on
  // this PC; the demo has no menu (clue files are locked).
  Menu.setApplicationMenu(isDemo ? null : menu); // Set the custom menu

  if (isDev) {
    mainWindow.webContents.openDevTools(); // Open dev tools for debugging
    secondWindow?.webContents.openDevTools();
  }

  // The Rooms page's way into a room console carries target=_blank,
  // which is right in a browser and dead in Electron - window.open is denied by
  // default, so those links did nothing at all in this window. That did not
  // matter while the app opened straight into a room; now that it opens ON the
  // room list, they are the whole point of the page.
  //
  // Same-origin links navigate THIS window instead of opening another. Anything
  // else is denied outright rather than handed to a new BrowserWindow - a
  // console that can be made to open arbitrary pages is a console with a
  // browser in it.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // The guest display is the exception: it gets its own window, as it did
    // before the single-monitor change stopped opening one at startup. Asked
    // for by Start when the room has no display
    // (control_section/displayWindow.js) - the Rooms page no longer offers it,
    // since every room's display is its own kiosk PC. Navigating THIS window to
    // it would have replaced the console with the players' screen.
    if (url.startsWith(`${localServer.origin}/`) && new URL(url).pathname === "/secondWindow.html") {
      showDisplayWindow(url);
      return { action: "deny" };
    }

    if (url.startsWith(`${localServer.origin}/`)) {
      // `local=1` marks a client as being ON the server PC, which is what
      // routes room audio and the native Save menu to it (displayHub's
      // toLocalControl). loadRoomIntoWindows() adds it; a link does not, so a
      // console opened this way would look right and silently play no sound.
      const target = new URL(url);
      target.searchParams.set("local", "1");
      mainWindow.loadURL(target.toString());
    } else {
      console.warn(`[main] Refused to open a window for ${url}`);
    }
    return { action: "deny" };
  });

  // Whenever this window lands on a room's console - a Rooms page link, the
  // command centre, ACTIVE_ROOM at startup, an active-room switch - that room's
  // guest screen comes up on the second monitor. Hooked on the navigation
  // rather than on each way of opening a console, so a new way cannot forget.
  mainWindow.webContents.on("did-navigate", (_event, url) => {
    const room = displayPlacement.consoleRoom(url, localServer.origin);
    if (room === null) return;
    showGuestScreenFor(room || roomRegistry.getActiveRoom().id);
  });

  lifecycleLogger.watchWindow(mainWindow, "mainWindow");

  // Switching the active room re-points this machine's windows. In Phase 2 this
  // was a reload, because the room was implicit; now the room is in the URL, so
  // it is a straight re-navigation to the new room's pages.
  roomRegistry.onActiveRoomChange((room) => {
    console.log(`[rooms] Active room is now "${room.id}" - re-pointing local windows`);
    loadRoomIntoWindows();
  });

  attachMainWindowLifecycle(mainWindow);

  trayIcon.createTray({
    version: app.getVersion(),
    openConsole,
    quit: quitFromTray,
    log: lifecycleLogger.log,
  });

  // Started last so a slow/failing MediaMTX never delays the UI coming up.
  // cameraService.start() never throws - a missing or broken MediaMTX logs
  // loudly and leaves the rest of ScreenGod fully functional.
  await cameraService.start();

  // Put every room's relays back to their resting state.
  //
  // NOT awaited. A board that is switched off or unplugged would otherwise
  // hold the console up for its whole timeout, and the room is operable by
  // hand either way - the same position it was in before this existed. See
  // relay/startupAssert.js for why this reverses R4's no-automatic-behaviour
  // rule, and RELAY_ASSERT_ON_STARTUP in .env.example for turning it off.
  if (RELAY_ASSERT_ON_STARTUP) {
    relayStartup
      .assertAllRooms(relayService, roomRegistry.listRooms())
      .catch((error) => console.warn(`[relay] Startup assertion failed: ${error.message}`));
  } else {
    console.log("[relay] Reading the boards at startup is off - the Relays panel shows what this run sends until a board is read.");
  }
});

// ============================================================
// SOFTWARE UPDATE
// ============================================================

// The exe the venue double-clicks. Set by electron-builder's portable
// launcher; process.execPath is the copy it unpacked into %TEMP%, which is
// deleted on exit and is not the file to replace.
function portableExePath() {
  return app.isPackaged ? process.env.PORTABLE_EXECUTABLE_FILE || null : null;
}

let installingUpdate = false;

// Called by the "update-install" channel, which has already checked the admin
// password and that every room is clear. Downloads FIRST, while the app is
// still running, so a dropped connection costs nothing; only a verified exe
// gets as far as closing the app.
// After a backup restore. The portable build must relaunch the OUTER exe
// (PORTABLE_EXECUTABLE_FILE), not the copy electron-builder unpacked to a
// temp folder, or the restarted app comes up in a folder that is about to be
// deleted. app.quit() rather than exit(): the normal teardown must run so the
// local server lets go of its port before the new process asks for it.
function restartApp() {
  console.log("[backup] Restarting to load the restored data");
  const outerExe = process.env.PORTABLE_EXECUTABLE_FILE;
  app.relaunch(outerExe ? { execPath: outerExe } : undefined);
  app.quit();
}

async function installUpdate() {
  const currentExe = portableExePath();
  if (!currentExe) {
    return { success: false, error: "Updates can only be installed from the packaged portable build." };
  }
  if (installingUpdate) return { success: false, error: "An update is already being installed." };
  installingUpdate = true;

  try {
    const dataDir = getDataFolderPath();
    const stagedExe = await updater.downloadLatest(path.join(dataDir, "update"));
    const plan = applyUpdate.planSwap({ currentExe, stagedExe, dataDir });
    const helper = applyUpdate.launchSwap(plan);

    // Nothing is closed until the helper has proved it is running. If it
    // never does, this throws and the app stays up - see applyUpdate.js.
    await applyUpdate.waitForHelper(plan, helper);
    console.log(`[update] Swap started: ${currentExe} -> ${plan.targetExe}, backup ${plan.backupExe}`);

    // Long enough for this reply to reach the page that asked; the swap
    // script waits for this process to exit before it touches anything.
    setTimeout(() => app.quit(), 1500);
    return { success: true, backupExe: plan.backupExe, targetExe: plan.targetExe };
  } catch (error) {
    installingUpdate = false;
    console.error(`[update] Install failed: ${error.message}`);
    return { success: false, error: error.message };
  }
}

// ============================================================
// APP LIFECYCLE
// ============================================================

// Electron does not await async "before-quit" listeners, so the teardown below
// used to race the app's exit. That was survivable for the HA socket and the
// local server, but MediaMTX is a child process: if we don't actually wait for
// it to die we leave an orphan behind. So the first quit is deferred until
// teardown resolves, then re-issued.
let teardownDone = false;
let teardownPromise = null;

// Now that the quit genuinely waits for teardown, a step that never settles
// would hang the app instead of merely being cut short. localServer.stop()
// does exactly that when a browser tab still holds an open HTTP/WS connection
// (http.Server#close waits for every connection to end), so every step gets a
// deadline. MediaMTX is stopped first and has its own SIGTERM->SIGKILL
// escalation, so it is never the step that gets cut off.
function withTimeout(promise, ms, label) {
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) =>
      setTimeout(() => {
        console.warn(`${label} did not finish within ${ms}ms - continuing with shutdown.`);
        resolve();
      }, ms).unref?.()
    ),
  ]);
}

async function runShutdownStep(label, ms, fn) {
  console.log(`${label}...`);
  try {
    await withTimeout(fn(), ms, label);
  } catch (error) {
    console.error(`Error during "${label}":`, error);
  }
}

async function shutdownServices() {
  // MediaMTX first: it's the only external process, so it must not be left
  // behind if a later step misbehaves.
  await runShutdownStep("Stopping camera service", 10000, () => cameraService.stop());
  // Closes each room's transport. Does not change a single relay: the boards
  // latch, so a cabinet locked when ScreenGod quits stays locked.
  await runShutdownStep("Closing relay service", 5000, () => relayService.close());

  if (haClient) {
    await runShutdownStep("Disconnecting from Home Assistant", 5000, () => haClient.disconnect());
  }
  if (haWebrtcSessions) {
    // Synchronous (closeAll() just calls .close() on each socket), but routed
    // through the same runShutdownStep/withTimeout machinery as every other
    // step here so a hung socket can never be the thing that stalls quit.
    await runShutdownStep("Closing Home Assistant WebRTC sessions", 5000, () =>
      haWebrtcSessions.closeAll()
    );
  }
  updater.stop();
  backupScheduler.stop();
  if (localServer) {
    await runShutdownStep("Stopping local server", 5000, () => localServer.stop());
  }
}

// Any app.quit() (restart, update, backup restore, tray Quit) lands here first.
// Flagging it keeps the window's close handler from hiding instead of closing.
app.on("before-quit", (event) => {
  isQuitting = true;
  if (teardownDone) {
    trayIcon.destroyTray(); // no ghost icon left in the Windows tray
    return; // second pass: let the quit through
  }
  event.preventDefault();
  if (!teardownPromise) {
    teardownPromise = shutdownServices().finally(() => {
      teardownDone = true;
      app.quit();
    });
  }
});

// The tray keeps the app alive with every window hidden, so closing the last
// window must not quit it. (Real quits go through app.quit() directly.)
app.on("window-all-closed", () => {
  lifecycleLogger.log("window-all-closed -> staying alive in the tray");
});
