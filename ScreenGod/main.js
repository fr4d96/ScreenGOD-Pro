require("dotenv").config();

const {
  app,
  BrowserWindow,
  desktopCapturer,
  session,
  screen,
  Menu,
  ipcMain,
  safeStorage,
} = require("electron");
const path = require("path");
const fs = require("fs");
const { createMenu } = require("./menu.js"); // Import the createMenu function from menu.js
const { loadConfig, ensureConfigDefaults } = require("./fileManager.js");
const { getDataFolderPath } = require("./path.js");
const HomeAssistantClient = require("./automation/homeAssistantClient.js");
const clueHandlers = require("./ipc/clueHandlers.js");
const mediaHandlers = require("./ipc/mediaHandlers.js");
const haHandlers = require("./ipc/haHandlers.js");
const cameraHandlers = require("./ipc/cameraHandlers.js");
const sessionHandlers = require("./ipc/sessionHandlers.js");
const { startLocalServer } = require("./server/localServer.js");
const { CameraService } = require("./camera/cameraService.js");
const sessionStore = require("./storage/sessionStore.js");

const isDev = !app.isPackaged; // true if running with `electron .`

// Phase 1 (PLAN.md): local HTTP+WS server, running alongside the existing
// Electron IPC path. Not exposed beyond localhost yet - see PLAN.md before
// changing that.
const LOCAL_SERVER_PORT = process.env.LOCAL_SERVER_PORT
  ? parseInt(process.env.LOCAL_SERVER_PORT)
  : 4173;

// Works around GPU compositor crashes (white/blank windows) on remote-desktop
// and virtualized displays, where hardware-accelerated rendering is unstable.
app.disableHardwareAcceleration();

let mainWindow;
let secondWindow;
let haClient;
let localServer;

// Phase C1/C3 (CAMERA_PLAN.md): managed MediaMTX runtime plus the persistent
// camera configuration. All MediaMTX and camera detail (binary resolution,
// config generation, process lifecycle, health checks, encrypted credentials)
// lives under camera/ - main.js only starts and stops the service.
//
// `safeStorage` is handed in from here because it is only usable in the main
// process; camera/cameraConfigStore.js is the single place that touches it, and
// decrypted passwords never leave the main process.
const cameraService = new CameraService({
  userDataPath: app.getPath("userData"),
  appRootPath: __dirname,
  resourcesPath: process.resourcesPath,
  packaged: app.isPackaged,
  safeStorage,
});

// app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

clueHandlers.register(ipcMain);
mediaHandlers.register(ipcMain, {
  getMainWindow: () => mainWindow,
  getSecondWindow: () => secondWindow,
});
haHandlers.register(ipcMain, { getHaClient: () => haClient });
// Phase C4: the renderer-facing camera API. Configuration, status and commands
// only - camera video goes from the renderer straight to MediaMTX over WHEP and
// never through IPC, localServer or the WebSocket.
cameraHandlers.register(ipcMain, { getCameraService: () => cameraService });
// Stage 2 (LEADERBOARD_PLAN.md): the live game session and the authoritative
// clock. The same handler bodies are spread into server/localServer.js's WS
// router, so a browser control tab records games identically.
sessionHandlers.register(ipcMain);

app.whenReady().then(async () => {
  // Initialize Home Assistant client
  haClient = new HomeAssistantClient({
    host: process.env.HA_HOST,
    port: parseInt(process.env.HA_PORT),
    token: process.env.HA_TOKEN,
    ssl: process.env.HA_SSL === "true",
  });

  // Handle Home Assistant events
  haClient.on("event", async (event) => {
    console.log("Home Assistant event:", event);

    if (event.event_type !== "state_changed") return;

    const { entity_id, new_state, old_state } = event.data;

    // Handle configured links
    if (global.haLinks && global.haLinks.length > 0) {
      const matchingLinks = global.haLinks.filter(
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
            console.log(`Executing action: ${link.action} on ${link.containerId}`);

            switch (link.action) {
              case "minimize":
                mainWindow?.webContents.send("do-minimize-container", link.containerId);
                break;
              case "maximize":
                mainWindow?.webContents.send("do-maximize-container", link.containerId);
                break;
              case "toggle":
                mainWindow?.webContents.send("do-toggle-container", link.containerId);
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

    // Load saved links on startup
    try {
      const haLinksPath = haHandlers.getHALinksPath();
      if (fs.existsSync(haLinksPath)) {
        const savedLinks = JSON.parse(fs.readFileSync(haLinksPath, "utf8"));
        haHandlers.setupHAEventListeners(savedLinks, haClient);
        console.log(`Loaded ${savedLinks.length} HA links from: ${path.basename(haLinksPath)}`);
      } else {
        console.log("No HA links file found at:", haLinksPath);
      }
    } catch (error) {
      console.error("Error loading HA links on startup:", error);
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

  // Stage 1 (LEADERBOARD_PLAN.md): create data/sessions.json,
  // data/hint-events.json, data/staff.json and data/backups/ if they are
  // missing, and add officialDurationSeconds to config.json if absent.
  //
  // This is the ONLY thing Stage 1 wires into the running app - the storage
  // modules are otherwise dormant infrastructure that nothing calls yet.
  // Failing to create them must never stop the app booting: a game that can't
  // be recorded is still a game that has to run.
  try {
    const created = await sessionStore.init();
    if (created.created.length > 0) {
      console.log("[sessions] Created:", created.created.join(", "));
    }
    ensureConfigDefaults();
  } catch (error) {
    console.error("[sessions] Failed to initialize session storage:", error);
  }

  // Phase 1: local HTTP+WS server (see PLAN.md) - additive, runs alongside
  // the Electron windows below, not instead of them.
  localServer = startLocalServer({
    port: LOCAL_SERVER_PORT,
    getDataFolderPath,
    appRootPath: __dirname,
    getHaClient: () => haClient,
    getCameraService: () => cameraService,
  });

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
        webPreferences: {
          preload: path.join(__dirname, "preload.js"), // Add preload script
          contextIsolation: true, // Keeps it secure
          nodeIntegration: false, // Allows using Node.js in the renderer
        },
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
        webPreferences: {
          preload: path.join(__dirname, "preload.js"),
          contextIsolation: true,
          nodeIntegration: false,
        },
      };

  mainWindow = new BrowserWindow(mainWindowOptions);
  haClient.setMainWindow(mainWindow);

  // Makes sure the file name is in the window title
  const config = loadConfig();
  const relativePath = config.lastOpenedFile;

  if (relativePath) {
    const fileNameWithoutExt = path.parse(relativePath).name;
    mainWindow.setTitle(`Screen Human - ${fileNameWithoutExt}`);
  } else {
    mainWindow.setTitle("Screen Human - No file selected");
  }

  // Create the second window
  // If there is a second display the second window will go there in full size, else will be small window on primary display for test
  const secondWindowOptions = secondDisplay
    ? {
        x: secondDisplay.bounds.x,
        y: secondDisplay.bounds.y,
        width: secondDisplay.bounds.width,
        height: secondDisplay.bounds.height,
        frame: false,
        fullscreen: true,
        alwaysOnTop: true,
        skipTaskbar: true,
        webPreferences: {
          //backgroundThrottling: false,
          preload: path.join(__dirname, "preload.js"),
        },
      }
    : {
        width: 800,
        height: 600,
        frame: true,
        // alwaysOnTop: true,
        skipTaskbar: false,
        webPreferences: {
          //backgroundThrottling: false,
          preload: path.join(__dirname, "preload.js"),
        },
      };

  secondWindow = new BrowserWindow(secondWindowOptions);

  // Screen capturer to capture second display if there is one else capture primary display
  session.defaultSession.setDisplayMediaRequestHandler(
    (request, callback) => {
      const displays = screen.getAllDisplays(); // Move this inside to get latest list
      const targetDisplay =
        displays.length > 1 ? secondDisplay : screen.getPrimaryDisplay();
      desktopCapturer.getSources({ types: ["screen"] }).then((sources) => {
        const matchedSource = sources.find(
          (source) => source.display_id === targetDisplay.id.toString()
        );

        if (matchedSource) {
          callback({
            video: matchedSource,
            audio: "loopback", // Optional
          });
        } else {
          console.warn(
            "No matching display found, defaulting to first screen."
          );
          callback({
            video: sources[0],
            audio: "loopback",
          });
        }
      });
    },
    { useSystemPicker: true }
  );

  mainWindow.loadFile(path.join(__dirname, "index.html")); // Correct path
  secondWindow.loadFile("secondWindow.html");

  const menu = createMenu(mainWindow, secondWindow);
  Menu.setApplicationMenu(menu); // Set the custom menu

  if (isDev) {
    mainWindow.webContents.openDevTools(); // Open dev tools for debugging
    secondWindow.webContents.openDevTools();
  }

  mainWindow.on("closed", () => {
    app.quit();
  });
  secondWindow.on("closed", () => {
    secondWindow = null;
  });

  // Started last so a slow/failing MediaMTX never delays the UI coming up.
  // cameraService.start() never throws - a missing or broken MediaMTX logs
  // loudly and leaves the rest of ScreenGod fully functional.
  await cameraService.start();
});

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

  if (haClient) {
    await runShutdownStep("Disconnecting from Home Assistant", 5000, () => haClient.disconnect());
  }
  if (localServer) {
    await runShutdownStep("Stopping local server", 5000, () => localServer.stop());
  }
}

app.on("before-quit", (event) => {
  if (teardownDone) return; // second pass: let the quit through
  event.preventDefault();
  if (!teardownPromise) {
    teardownPromise = shutdownServices().finally(() => {
      teardownDone = true;
      app.quit();
    });
  }
});
