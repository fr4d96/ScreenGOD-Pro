// Settings channels for the WebSocket router - the Admin window's Settings tab.
//
// Thin on purpose, like the other ipc/*Handlers modules: validation and
// storage live in settings/appSettingsStore.js. Venue-wide, so none of them
// take a room. Every channel here is admin-only (see ADMIN_ONLY_CHANNELS in
// server/localServer.js), reading included: the Home Assistant address is
// the way into every bulb and camera in the building.
//
// No reply from here ever carries a token - the store's describe*() leave
// them out, and a test result only says whether the details worked.
const HomeAssistantClient = require("../automation/homeAssistantClient.js");
const updater = require("../server/updater.js");
const agentHandlers = require("./agentHandlers.js");

function buildSettingsHandlers({
  appSettings,
  applyHomeAssistantSettings,
  applyCameraStreamSettings,
  getHaClient,
}) {
  const unavailable = { success: false, error: "Settings are not available on this server." };
  // Captured when the server is built, which is during startup - the values
  // main.js read at module scope a moment earlier.
  const runningStartup = appSettings ? appSettings.getStartup() : null;

  const haStatus = () => {
    const client = getHaClient ? getHaClient() : null;
    return { connected: !!(client && client.isAuthenticated) };
  };

  return {
    "settings-get": async () => {
      if (!appSettings) return unavailable;
      return {
        success: true,
        homeAssistant: { ...appSettings.describeHomeAssistant(), status: haStatus() },
        update: appSettings.describeUpdate(),
        agent: appSettings.describeAgent(),
        cameraStream: appSettings.describeCameraStream(),
        // What this run actually started with, so the tab can tell a saved
        // change apart from one that is in effect.
        startup: { ...appSettings.describeStartup(), running: runningStartup },
      };
    },

    // Checks the details typed into the form, without saving them. A blank
    // token tests with the one already in effect.
    "settings-test-ha": async (input) => {
      if (!appSettings) return unavailable;
      const draft = appSettings.resolveHomeAssistantDraft(input);
      if (!draft.ok) return { success: false, error: draft.error };
      return HomeAssistantClient.testConnection(draft.value);
    },

    "settings-save-ha": async (input) => {
      if (!appSettings) return unavailable;
      const saved = appSettings.saveHomeAssistant(input);
      if (!saved.success) return saved;
      const applied = applyHomeAssistantSettings ? await applyHomeAssistantSettings() : null;
      return { success: true, applied };
    },

    "settings-reset-ha": async () => {
      if (!appSettings) return unavailable;
      appSettings.resetHomeAssistant();
      const applied = applyHomeAssistantSettings ? await applyHomeAssistantSettings() : null;
      return { success: true, applied };
    },

    // Software update (server/updater.js). Saving re-points the updater at
    // once and starts a fresh check; the Update card shows its answer.
    "settings-test-update": async (input) => {
      if (!appSettings) return unavailable;
      const draft = appSettings.resolveUpdateDraft(input);
      if (!draft.ok) return { success: false, error: draft.error };
      return updater.testSettings(draft.value);
    },

    "settings-save-update": async (input) => {
      if (!appSettings) return unavailable;
      const saved = appSettings.saveUpdate(input);
      if (!saved.success) return saved;
      await updater.reconfigure(appSettings.getUpdate());
      return { success: true };
    },

    "settings-reset-update": async () => {
      if (!appSettings) return unavailable;
      appSettings.resetUpdate();
      await updater.reconfigure(appSettings.getUpdate());
      return { success: true };
    },

    // AI Assist (ipc/agentHandlers.js). It reads the store at every question,
    // so a save needs no restart - only the old conversations dropped.
    "settings-test-agent": async (input) => {
      if (!appSettings) return unavailable;
      const draft = appSettings.resolveAgentDraft(input);
      if (!draft.ok) return { success: false, error: draft.error };
      return agentHandlers.testConnection(draft.value);
    },

    "settings-save-agent": async (input) => {
      if (!appSettings) return unavailable;
      const saved = appSettings.saveAgent(input);
      if (!saved.success) return saved;
      agentHandlers.resetConversations();
      return { success: true };
    },

    "settings-reset-agent": async () => {
      if (!appSettings) return unavailable;
      appSettings.resetAgent();
      agentHandlers.resetConversations();
      return { success: true };
    },

    // Camera streaming (camera/mediamtxConfig.js). No Test button: the only
    // way to check it is to restart MediaMTX, which is what Save does.
    "settings-save-camera-stream": async (input) => {
      if (!appSettings) return unavailable;
      const saved = appSettings.saveCameraStream(input);
      if (!saved.success) return saved;
      const applied = applyCameraStreamSettings ? await applyCameraStreamSettings() : null;
      return { success: true, applied };
    },

    // Startup switches: saved now, used from the next start.
    "settings-save-startup": async (input) => {
      if (!appSettings) return unavailable;
      return appSettings.saveStartup(input);
    },

    "settings-reset-startup": async () => {
      if (!appSettings) return unavailable;
      return appSettings.resetStartup();
    },

    "settings-reset-camera-stream": async () => {
      if (!appSettings) return unavailable;
      const reset = appSettings.resetCameraStream();
      if (!reset.success) return reset;
      const applied = applyCameraStreamSettings ? await applyCameraStreamSettings() : null;
      return { success: true, applied };
    },
  };
}

module.exports = { buildSettingsHandlers };
