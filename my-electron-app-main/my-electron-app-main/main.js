require("dotenv").config();

const {
  app,
  BrowserWindow,
  desktopCapturer,
  session,
  screen,
  Menu,
  ipcMain,
  dialog,
} = require("electron");
const path = require("path");
const fs = require("fs");
const { createMenu } = require("./menu.js"); // Import the createMenu function from menu.js
const {
  saveClues,
  readClues,
  loadConfig,
  updateConfig,
  saveDateTimes,
} = require("./fileManager.js");
const { getDataFolderPath } = require("./path.js");
const dataFolderPath = getDataFolderPath();
const { getOrCreateThumbnail } = require("./thumbnailLoader.js");
const HomeAssistantClient = require("./automation/homeAssistantClient.js");

const isDev = !app.isPackaged; // true if running with `electron .`

// Works around GPU compositor crashes (white/blank windows) on remote-desktop
// and virtualized displays, where hardware-accelerated rendering is unstable.
app.disableHardwareAcceleration();

let mainWindow;
let secondWindow;
let haClient;

// app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

// Resolves the currently configured Home Assistant links file inside the data folder
function getHALinksPath() {
  const config = loadConfig();
  const fileName = config.haLinksFile || "ha-links.json";
  return path.join(getDataFolderPath(), fileName);
}

app.whenReady().then(() => {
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
      const haLinksPath = getHALinksPath();
      if (fs.existsSync(haLinksPath)) {
        const savedLinks = JSON.parse(fs.readFileSync(haLinksPath, "utf8"));
        setupHAEventListeners(savedLinks);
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
});

// Handle IPC to save clues
ipcMain.on("save-clues", (event, collection) => {
  saveClues(collection); // Call saveClue function from fileManager
  event.reply("clues-saved", "Clues saved successfully!"); // Send response back to renderer
});

// Handle IPC to get clues
ipcMain.handle("get-clues", () => {
  return readClues(); // Return the current list of clues
});

// Handle when browsing for image clue on the UI
ipcMain.handle("dialog:openImage", async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog({
    properties: ["openFile"],
    filters: [{ name: "Images", extensions: ["jpg", "png", "gif"] }],
  });

  if (canceled || filePaths.length === 0) return null;

  const selectedPath = filePaths[0];

  if (selectedPath.startsWith(dataFolderPath)) {
    // ✅ Return path relative to data folder only (no "data/" prefix)
    return path.relative(dataFolderPath, selectedPath); // e.g., 'my-image.png'
  } else {
    // Optional: Copy image into the data folder automatically
    const fileName = path.basename(selectedPath);
    const destinationPath = path.join(dataFolderPath, fileName);

    // Avoid overwriting existing file
    if (!fs.existsSync(destinationPath)) {
      fs.copyFileSync(selectedPath, destinationPath);
    }

    // ✅ Return just the relative file name
    return fileName; // e.g., 'my-image.png
  }
});

// Listen for timer updates from main window
ipcMain.on("timer-update", (event, data) => {
  secondWindow?.webContents.send("update-timer", data);
});
// Listen for video updates from main window
ipcMain.on("to-second-window", (event, { channel, data }) => {
  secondWindow?.webContents.send(channel, data);
});
ipcMain.on("to-main-window", (event, { channel, data }) => {
  mainWindow?.webContents.send(channel, data);
});
// Listen for clue updates from main window
ipcMain.on("send-clue", (event, clueObject) => {
  secondWindow?.webContents.send("display-clue", clueObject);
});

ipcMain.handle("get-data-folder-path", () => {
  return getDataFolderPath(); // returns full data folder path
});

ipcMain.handle("load-config", () => {
  const config = loadConfig();
  const dataFolder = getDataFolderPath();

  // Resolve full paths
  return {
    wallpaper: config.wallpaper
      ? path.join(dataFolder, config.wallpaper)
      : null,
    music: config.music ? path.join(dataFolder, config.music) : null,
    sound: config.sound ? path.join(dataFolder, config.sound) : null,
    video: config.video ? path.join(dataFolder, config.video) : null,
    volume_music:
      typeof config.volume_music === "number" ? config.volume_music : 50,
    volume_sound:
      typeof config.volume_sound === "number" ? config.volume_sound : 50,
    volume_video:
      typeof config.volume_video === "number" ? config.volume_video : 50,
  };
});

ipcMain.on("save-volumes", (event, volumes) => {
  const { volume_music, volume_sound, volume_video } = volumes;

  // Save to config
  updateConfig("volume_music", volume_music);
  updateConfig("volume_sound", volume_sound);
  updateConfig("volume_video", volume_video);

  console.log("Volume levels updated in config:", volumes);
});

ipcMain.handle("get-thumbnail-path", async (event, fullImagePath) => {
  const thumbnailPath = await getOrCreateThumbnail(fullImagePath);
  return thumbnailPath;
});

ipcMain.handle("save-times", (event, start, end, time) => {
  saveDateTimes(start, end, time);
});

// ============================================================
// IPC HANDLERS - Home Assistant Integration
// ============================================================

ipcMain.handle("load-ha-links", () => {
  try {
    const haLinksPath = getHALinksPath();
    console.log("Loading HA links from:", haLinksPath);

    if (fs.existsSync(haLinksPath)) {
      const data = fs.readFileSync(haLinksPath, "utf8");
      return JSON.parse(data);
    }

    console.log("No HA links file found, returning empty array");
    return [];
  } catch (error) {
    console.error("Error loading HA links:", error);
    return [];
  }
});

ipcMain.handle("save-ha-links", (event, links) => {
  try {
    const haLinksPath = getHALinksPath();
    console.log("Saving HA links to:", haLinksPath);

    fs.writeFileSync(haLinksPath, JSON.stringify(links, null, 2), "utf8");
    console.log("HA links saved successfully");
    setupHAEventListeners(links);
    return { success: true };
  } catch (error) {
    console.error("Error saving HA links:", error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle("get-ha-links-file", () => {
  const config = loadConfig();
  return config.haLinksFile || "ha-links.json";
});

ipcMain.handle("get-ha-entities", async () => {
  if (!haClient || !haClient.isAuthenticated) {
    console.log("HA Client not authenticated");
    return [];
  }

  try {
    const states = await haClient.getStates();
    return states.map((state) => ({
      id: state.entity_id,
      name: state.attributes.friendly_name || state.entity_id,
      currentState: state.state,
      domain: state.entity_id.split(".")[0], // Add domain for filtering
      // Determine possible states based on entity domain
      possibleStates: getPossibleStates(state),
    }));
  } catch (error) {
    console.error("Error getting HA entities:", error);
    return [];
  }
});

// Get all areas from Home Assistant
ipcMain.handle("get-ha-areas", async () => {
  if (!haClient || !haClient.isAuthenticated) {
    console.log("HA Client not authenticated");
    return [{ id: "all", name: "All Areas" }];
  }

  try {
    console.log("Attempting to get areas/domains from HA...");

    // Get all entities with their states
    const states = await haClient.getStates();

    // Since Home Assistant doesn't expose area info in states,
    // let's organize by domain (entity type) instead
    const domainSet = new Set();
    states.forEach((state) => {
      const domain = state.entity_id.split(".")[0];
      domainSet.add(domain);
    });

    // Convert to array and format with friendly names
    const domainNames = {
      switch: "Switches",
      light: "Lights",
      sensor: "Sensors",
      binary_sensor: "Binary Sensors",
      automation: "Automations",
      input_boolean: "Input Booleans",
      button: "Buttons",
      cover: "Covers",
      climate: "Climate",
      media_player: "Media Players",
      lock: "Locks",
      scene: "Scenes",
      script: "Scripts",
      fan: "Fans",
      alarm_control_panel: "Alarm Panels",
      device_tracker: "Device Trackers",
      person: "People",
    };

    const domains = Array.from(domainSet)
      .map((domain) => ({
        id: domain,
        name: domainNames[domain] || domain.charAt(0).toUpperCase() + domain.slice(1).replace("_", " "),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    console.log("Found domains:", domains);

    // Return with "All" option
    return [{ id: "all", name: "All Entities" }, ...domains];
  } catch (error) {
    console.error("Error getting HA areas:", error);
    return [{ id: "all", name: "All Entities" }];
  }
});

// Determine possible states based on entity type
function getPossibleStates(entityState) {
  const domain = entityState.entity_id.split(".")[0];
  const currentState = entityState.state;

  // Common state options based on domain
  const stateMap = {
    switch: ["on", "off"],
    light: ["on", "off"],
    binary_sensor: ["on", "off"],
    input_boolean: ["on", "off"],
    lock: ["locked", "unlocked"],
    cover: ["open", "closed", "opening", "closing"],
    fan: ["on", "off"],
    climate: ["heat", "cool", "auto", "off"],
    media_player: ["playing", "paused", "idle", "off"],
    alarm_control_panel: ["armed_away", "armed_home", "disarmed", "pending", "triggered"],
    device_tracker: ["home", "not_home"],
    person: ["home", "not_home"],
    sensor: [currentState], // Sensors vary, just show current
    button: ["pressed"], // Buttons trigger on press
    scene: ["on"], // Scenes activate
    script: ["on"], // Scripts run
    automation: ["on", "off"],
  };

  // Get possible states or default to current state
  let states = stateMap[domain] || [currentState];

  // Always include the current state if not already in list
  if (!states.includes(currentState) && currentState !== "unavailable" && currentState !== "unknown") {
    states.push(currentState);
  }

  return states;
}

ipcMain.handle("get-containers", () => {
  try {
    const clues = readClues();

    const containers = [];

    if (!clues) {
      console.log("No clues data found");
      return [];
    }

    // Try different possible structures
    if (clues.containers && Array.isArray(clues.containers)) {
      clues.containers.forEach((container) => {
        if (container.uniqueID) {
          containers.push({
            id: container.uniqueID,
            name: container.name || `Container ${container.uniqueID}`,
          });
        }
      });
    } else if (Array.isArray(clues)) {
      clues.forEach((container) => {
        if (container.uniqueID) {
          containers.push({
            id: container.uniqueID,
            name: container.name || `Container ${container.uniqueID}`,
          });
        }
      });
    } else {
      console.log("Unexpected clues structure. Keys:", Object.keys(clues));
    }

    return containers;
  } catch (error) {
    console.error("Error getting containers:", error);
    return [];
  }
});

function setupHAEventListeners(links) {
  if (!haClient || !haClient.isAuthenticated) {
    console.log("HA Client not connected, skipping event listener setup");
    return;
  }
  console.log("Setting up HA event listeners for", links.length, "links");
  global.haLinks = links;
}

// ============================================================
// APP LIFECYCLE
// ============================================================

app.on("before-quit", async () => {
  if (haClient) {
    console.log("Disconnecting from Home Assistant...");
    await haClient.disconnect();
  }
});
