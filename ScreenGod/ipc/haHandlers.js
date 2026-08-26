const fs = require("fs");
const path = require("path");
const { loadConfig } = require("../fileManager.js");
const { getDataFolderPath } = require("../path.js");

// Resolves the currently configured Home Assistant links file inside the data folder
function getHALinksPath() {
  const config = loadConfig();
  const fileName = config.haLinksFile || "ha-links.json";
  return path.join(getDataFolderPath(), fileName);
}

// Stores the active links so the main-process HA event listener can match
// incoming state changes against them. Kept as a `global` for now (same as
// before this module split) — becomes per-room in the multi-room phase.
function setupHAEventListeners(links, haClient) {
  if (!haClient || !haClient.isAuthenticated) {
    console.log("HA Client not connected, skipping event listener setup");
    return;
  }
  console.log("Setting up HA event listeners for", links.length, "links");
  global.haLinks = links;
}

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

// Registers Home Assistant integration IPC handlers.
// `getHaClient` is a getter (not a value) because the client is created
// asynchronously in app.whenReady(), after this module is registered.
function register(ipcMain, { getHaClient }) {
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
      setupHAEventListeners(links, getHaClient());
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

  ipcMain.handle("get-ha-entities", () => getHaEntities(getHaClient()));

  // Get all areas from Home Assistant
  ipcMain.handle("get-ha-areas", () => getHaAreas(getHaClient()));
}

// Extracted (taking haClient as a param rather than closing over a getter)
// so the WS server (Phase 1) can call the same logic with its own reference
// to the same haClient singleton, without duplicating the logic.
async function getHaEntities(haClient) {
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
}

async function getHaAreas(haClient) {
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
}

module.exports = {
  register,
  getHALinksPath,
  setupHAEventListeners,
  getPossibleStates,
  getHaEntities,
  getHaAreas,
};
