require("dotenv").config();

const {
  app,
  BrowserWindow,
  screen,
  Menu,
  ipcMain,
  powerMonitor,
} = require("electron");
const path = require("path");
const { createMenu } = require("./menu.js"); // Import the createMenu function from menu.js
const { getDataFolderPath } = require("./path.js");
const HomeAssistantClient = require("./automation/homeAssistantClient.js");
const clueHandlers = require("./ipc/clueHandlers.js");
const mediaHandlers = require("./ipc/mediaHandlers.js");
const haHandlers = require("./ipc/haHandlers.js");
const { startLocalServer } = require("./server/localServer.js");
const roomRegistry = require("./server/roomRegistry.js");
const displayHub = require("./server/displayHub.js");
const lifecycleLogger = require("./lifecycleLogger.js");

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

// app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

clueHandlers.register(ipcMain);
mediaHandlers.register(ipcMain, {
  getMainWindow: () => mainWindow,
  getSecondWindow: () => secondWindow,
});
haHandlers.register(ipcMain, { getHaClient: () => haClient });

// The window title names the active room, so it has to be rebuilt whenever
// that changes - not just at startup.
function applyWindowTitle() {
  if (!mainWindow) return;

  const room = roomRegistry.getActiveRoom();
  const relativePath = room.loadConfig().lastOpenedFile;
  const fileLabel = relativePath ? path.parse(relativePath).name : "No file selected";

  mainWindow.setTitle(`Screen Human - ${room.name} - ${fileLabel}`);
}

app.whenReady().then(() => {
  lifecycleLogger.watchPower(powerMonitor);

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

  // The renderer loads its pages from disk (file://), so it cannot derive the
  // local server's address itself - the display preview iframe needs it.
  ipcMain.handle("get-server-origin", () => `http://localhost:${LOCAL_SERVER_PORT}`);

  // Phase 1: local HTTP+WS server (see PLAN.md) - additive, runs alongside
  // the Electron windows below, not instead of them.
  localServer = startLocalServer({
    port: LOCAL_SERVER_PORT,
    appRootPath: __dirname,
    getHaClient: () => haClient,
  });

  // Get the primary display (screen)
  const primaryDisplay = screen.getPrimaryDisplay();
  const { width: screenWidth, height: screenHeight } =
    primaryDisplay.workAreaSize; // Get the usable screen area
  // Check if there are other displays
  const displays = screen.getAllDisplays();

  // Find the first display that is NOT the primary
  const secondDisplay = displays.find((d) => d.id !== primaryDisplay.id);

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
        x: Math.floor(screenWidth / 2),
        y: 0,
        width: Math.floor(screenWidth / 2),
        height: screenHeight,
        webPreferences: {
          preload: path.join(__dirname, "preload.js"),
          contextIsolation: true,
          nodeIntegration: false,
        },
      };

  mainWindow = new BrowserWindow(mainWindowOptions);
  haClient.setMainWindow(mainWindow);

  // Makes sure the room and file name are in the window title
  applyWindowTitle();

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

  mainWindow.loadFile(path.join(__dirname, "index.html")); // Correct path
  secondWindow.loadFile("secondWindow.html");

  // The room owns the clock and the clue state, so push the current values
  // once each window's renderer is ready. WS clients get this on connect
  // (server/localServer.js); the Electron windows have no such moment, and
  // without it a reloaded window would sit at a blank 60:00 while the room
  // is actually mid-game.
  mainWindow.webContents.on("did-finish-load", () => {
    const room = roomRegistry.getActiveRoom();
    mainWindow.webContents.send("update-timer", room.timerPayload());
    mainWindow.webContents.send("clue-state", room.gameState);
  });

  secondWindow.webContents.on("did-finish-load", () => {
    const room = roomRegistry.getActiveRoom();
    secondWindow.webContents.send("update-timer", room.timerPayload());
    secondWindow.webContents.send("display-clue", room.gameState.clue);
  });

  const menu = createMenu(mainWindow, secondWindow);
  Menu.setApplicationMenu(menu); // Set the custom menu

  if (isDev) {
    mainWindow.webContents.openDevTools(); // Open dev tools for debugging
    secondWindow.webContents.openDevTools();
  }

  lifecycleLogger.watchWindow(mainWindow, "mainWindow");
  lifecycleLogger.watchWindow(secondWindow, "secondWindow");

  // Switching the active room has to actually re-point this machine's windows.
  // displayHub starts routing the new room's events immediately, but the
  // renderers still hold the OLD room's clue list, media config and timer -
  // and if the new room is idle, nothing would ever arrive to correct them, so
  // the window would sit on the old room indefinitely. Reloading re-runs every
  // load-time fetch against the new active room, and the did-finish-load hook
  // above then pushes it the room's live clock and clue.
  roomRegistry.onActiveRoomChange((room) => {
    console.log(`[rooms] Active room is now "${room.id}" - reloading local windows`);
    applyWindowTitle();
    mainWindow?.webContents.reload();
    secondWindow?.webContents.reload();
  });

  mainWindow.on("closed", () => {
    lifecycleLogger.log("mainWindow closed -> app.quit() (this is the symptom, not the cause)");
    app.quit();
  });
  secondWindow.on("closed", () => {
    secondWindow = null;
  });
});

// ============================================================
// APP LIFECYCLE
// ============================================================

app.on("before-quit", async () => {
  if (haClient) {
    console.log("Disconnecting from Home Assistant...");
    await haClient.disconnect();
  }
  if (localServer) {
    console.log("Stopping local server...");
    await localServer.stop();
  }
});
