// Backup channels for the WebSocket router.
//
// Thin on purpose, like the other ipc/*Handlers modules: the scheduling,
// zipping and retention all live in backup/, and these just expose them to
// the Rooms page. None of them take a room - a backup covers the whole data
// folder, every room at once, so the connected room is not an input.
const scheduler = require("../backup/backupScheduler.js");
const { listBackups } = require("../backup/backupArchive.js");

const invokeHandlers = {
  // Everything the Backups tab draws in one round trip: the settings form,
  // the last-run line and the recent-file list. The list comes from the
  // folder itself rather than from status, so a zip an admin deleted by hand
  // is reported as it really is.
  "backup-status": async () => {
    const status = scheduler.getStatus();
    const daily = await listBackups(status.dailyDir, "daily");
    return { settings: scheduler.getSettings(), status, daily };
  },

  "backup-save-settings": async (patch) => scheduler.saveSettings(patch),

  // "daily" - the only kind since the Google Drive weekly was removed -
  // validated in runNow. Waits for the zip to finish so the reply carries
  // the outcome; the card polls in the meantime.
  "backup-run-now": async (kind) => scheduler.runNow(kind),
};

module.exports = { invokeHandlers };
