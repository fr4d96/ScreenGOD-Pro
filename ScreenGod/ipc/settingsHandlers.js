// Settings channels for the WebSocket router - the Admin window's Settings tab.
//
// Thin on purpose, like the other ipc/*Handlers modules: validation and
// storage live in settings/appSettingsStore.js. Venue-wide, so none of them
// take a room. Every channel here is admin-only (see ADMIN_ONLY_CHANNELS in
// server/localServer.js), reading included: the Home Assistant address is
// the way into every bulb and camera in the building.
//
// No reply from here ever carries a token - describeHomeAssistant() leaves it
// out, and the test result only says whether signing in worked.
const HomeAssistantClient = require("../automation/homeAssistantClient.js");

function buildSettingsHandlers({ appSettings, applyHomeAssistantSettings, getHaClient }) {
  const unavailable = { success: false, error: "Settings are not available on this server." };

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
  };
}

module.exports = { buildSettingsHandlers };
