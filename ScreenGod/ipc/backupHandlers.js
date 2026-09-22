// Backup channels for the WebSocket router.
//
// Thin on purpose, like the other ipc/*Handlers modules: the scheduling,
// zipping and retention all live in backup/, and these just expose them to
// the Rooms page. None of them take a room - a backup covers the whole data
// folder, every room at once, so the connected room is not an input.
const scheduler = require("../backup/backupScheduler.js");
const { listBackups } = require("../backup/backupArchive.js");

const invokeHandlers = {
  // Everything the Backups card draws in one round trip: the settings form,
  // the last-run lines and the recent-file lists. The lists come from the
  // folders themselves rather than from status, so a zip an admin deleted
  // by hand (or one Drive has not synced back) is reported as it really is.
  "backup-status": async () => {
    const status = scheduler.getStatus();
    const [daily, weekly] = await Promise.all([
      listBackups(status.dailyDir, "daily"),
      status.weeklyDir ? listBackups(status.weeklyDir, "weekly") : Promise.resolve([]),
    ]);
    return { settings: scheduler.getSettings(), status, daily, weekly };
  },

  "backup-save-settings": async (patch) => scheduler.saveSettings(patch),

  // "daily" or "weekly", validated in runNow. Waits for the zip to finish so
  // the reply carries the outcome; the card polls in the meantime because a
  // full weekly image of the media can take minutes.
  "backup-run-now": async (kind) => scheduler.runNow(kind),
};

module.exports = { invokeHandlers };
