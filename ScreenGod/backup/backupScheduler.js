// Runs the two backup jobs (daily state-only, weekly everything) on a timer
// and remembers what happened, so a restart does not repeat or lose a slot.
//
// Pure Node - no Electron import here - so it can be unit tested the same way
// server/updater.js is: an injectable clock, injectable archive functions,
// and a settings/status pair persisted as JSON next to the data it protects.
//
// The archive functions come from ./backupArchive.js but are looked up
// inside configure() rather than at module load, so a test can inject fakes
// and never touch the real code that walks the data folder and writes zips.

const fs = require("fs");
const path = require("path");

const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  dailyTime: "03:00", // HH:MM local, 24h
  weeklyDay: 1, // 0=Sun … 6=Sat
  weeklyTime: "03:30",
  localDir: "", // "" → <dataDir>/backups/daily
  driveDir: "", // "" → weekly cannot run; status explains why
  keepDaily: 14,
  keepWeekly: 8,
});

let config = null;
let state = null;
let initialTimer = null;
let tickTimer = null;

// Chains every runNow() call onto the one before it, so a tick that lands
// while a run is still zipping ~1.3 GB of media waits its turn instead of
// racing it. The catch handler is defensive only: performRun() never
// actually rejects, everything inside it is try/caught.
let chain = Promise.resolve();

function defaultStatusForKind() {
  return {
    lastAttemptAt: null,
    lastRunAt: null,
    lastResult: null,
    lastError: null,
    lastFile: null,
    lastBytes: null,
  };
}

function defaultState() {
  return {
    settings: { ...DEFAULT_SETTINGS },
    status: {
      daily: defaultStatusForKind(),
      weekly: defaultStatusForKind(),
      restore: defaultStatusForKind(),
    },
    // Which kind is mid-run, or null. Deliberately NOT persisted: a process
    // that died mid-run is not "running" once it restarts, and reloading
    // that flag from disk would wedge the status forever.
    running: null,
  };
}

function defaultConfig() {
  return {
    dataDir: null,
    envPath: null,
    settingsPath: null,
    statusPath: null,
    now: () => new Date(),
    tickMs: 60_000,
    initialDelayMs: 30_000,
    appVersion: "dev",
    log: console,
    createBackupZip: null,
    listBackups: null,
    pruneBackups: null,
    backupFileName: null,
    parseBackupFileName: null,
    restoreFromZip: null,
  };
}

function configure(overrides = {}) {
  const merged = { ...defaultConfig(), ...(config || {}), ...overrides };
  if (!merged.dataDir) throw new Error("backupScheduler.configure() requires dataDir");

  if (!merged.settingsPath) merged.settingsPath = path.join(merged.dataDir, "backup-settings.json");
  if (!merged.statusPath) merged.statusPath = path.join(merged.dataDir, "backup-status.json");

  // Only reach for the real archive module when a caller did not inject its
  // own - see the file header for why this cannot be a top-level require.
  const archive = require("./backupArchive.js");
  for (const name of ["createBackupZip", "listBackups", "pruneBackups", "backupFileName", "parseBackupFileName"]) {
    if (!merged[name]) merged[name] = archive[name];
  }
  if (!merged.restoreFromZip) merged.restoreFromZip = require("./backupRestore.js").restoreFromZip;

  config = merged;
  state = defaultState();
  state.settings = loadSettings();
  state.status = loadStatus();
  return config;
}

function resetForTests() {
  stop();
  config = null;
  state = null;
  chain = Promise.resolve();
}

// ---------------------------------------------------------------------------
// Settings / status persistence
// ---------------------------------------------------------------------------

function loadSettings() {
  let onDisk = null;
  try {
    onDisk = JSON.parse(fs.readFileSync(config.settingsPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") {
      config.log.warn(
        `[backup] backup-settings.json is unreadable, using defaults: ${error.message}`
      );
    }
    onDisk = null;
  }

  const patch = onDisk && typeof onDisk === "object" && !Array.isArray(onDisk) ? onDisk : {};
  return { ...DEFAULT_SETTINGS, ...patch };
}

function normalizeStatus(parsed) {
  const base = defaultState().status;
  if (!parsed || typeof parsed !== "object") return base;
  return {
    daily: { ...base.daily, ...(parsed.daily && typeof parsed.daily === "object" ? parsed.daily : {}) },
    weekly: { ...base.weekly, ...(parsed.weekly && typeof parsed.weekly === "object" ? parsed.weekly : {}) },
    restore: { ...base.restore, ...(parsed.restore && typeof parsed.restore === "object" ? parsed.restore : {}) },
  };
}

function loadStatus() {
  try {
    const parsed = JSON.parse(fs.readFileSync(config.statusPath, "utf8"));
    return normalizeStatus(parsed);
  } catch (error) {
    if (error.code !== "ENOENT") {
      config.log.warn(
        `[backup] backup-status.json is unreadable, starting fresh: ${error.message}`
      );
    }
    return normalizeStatus(null);
  }
}

// Same shape as storage/sessionStore.js's atomic write, minus the async
// fsync: this fires at most once a minute and status.json is a few hundred
// bytes, so the sync call is not a stall worth avoiding.
function writeJsonAtomicSync(targetPath, value) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmpPath, targetPath);
}

function saveStatus() {
  try {
    writeJsonAtomicSync(config.statusPath, state.status);
  } catch (error) {
    // A status write failing must not stop the backup that just succeeded
    // from being reported to whoever called runNow() - only logged.
    config.log.error(`[backup] could not persist backup-status.json: ${error.message}`);
  }
}

function getSettings() {
  return { ...state.settings };
}

function isValidTime(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(value || "");
  if (!match) return false;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours >= 0 && hours <= 23 && minutes >= 0 && minutes <= 59;
}

function saveSettings(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { success: false, error: "Settings patch must be an object." };
  }

  const next = { ...state.settings };

  if ("dailyTime" in patch) {
    if (!isValidTime(patch.dailyTime)) {
      return { success: false, error: `Invalid dailyTime: ${patch.dailyTime}` };
    }
    next.dailyTime = patch.dailyTime;
  }
  if ("weeklyTime" in patch) {
    if (!isValidTime(patch.weeklyTime)) {
      return { success: false, error: `Invalid weeklyTime: ${patch.weeklyTime}` };
    }
    next.weeklyTime = patch.weeklyTime;
  }
  if ("weeklyDay" in patch) {
    if (!Number.isInteger(patch.weeklyDay) || patch.weeklyDay < 0 || patch.weeklyDay > 6) {
      return { success: false, error: `Invalid weeklyDay: ${patch.weeklyDay}` };
    }
    next.weeklyDay = patch.weeklyDay;
  }
  if ("keepDaily" in patch) {
    if (!Number.isInteger(patch.keepDaily) || patch.keepDaily < 1 || patch.keepDaily > 365) {
      return { success: false, error: `Invalid keepDaily: ${patch.keepDaily}` };
    }
    next.keepDaily = patch.keepDaily;
  }
  if ("keepWeekly" in patch) {
    if (!Number.isInteger(patch.keepWeekly) || patch.keepWeekly < 1 || patch.keepWeekly > 365) {
      return { success: false, error: `Invalid keepWeekly: ${patch.keepWeekly}` };
    }
    next.keepWeekly = patch.keepWeekly;
  }
  if ("localDir" in patch) {
    if (typeof patch.localDir !== "string") return { success: false, error: "localDir must be a string." };
    next.localDir = patch.localDir.trim();
  }
  if ("driveDir" in patch) {
    if (typeof patch.driveDir !== "string") return { success: false, error: "driveDir must be a string." };
    next.driveDir = patch.driveDir.trim();
  }
  if ("enabled" in patch) {
    if (typeof patch.enabled !== "boolean") return { success: false, error: "enabled must be a boolean." };
    next.enabled = patch.enabled;
  }

  state.settings = next;
  try {
    writeJsonAtomicSync(config.settingsPath, next);
  } catch (error) {
    config.log.error(`[backup] could not persist backup-settings.json: ${error.message}`);
  }

  return { success: true, settings: { ...next } };
}

function resolveDailyDir() {
  return state.settings.localDir || path.join(config.dataDir, "backups", "daily");
}

function resolveWeeklyDir() {
  return state.settings.driveDir || null;
}

// ---------------------------------------------------------------------------
// Scheduling math - pure, exported so the calendar logic can be tested
// without a clock, a filesystem, or a zip.
// ---------------------------------------------------------------------------

// The most recent scheduled moment <= now.
function dueSlot(kind, now, settings) {
  const time = kind === "daily" ? settings.dailyTime : settings.weeklyTime;
  const [hours, minutes] = time.split(":").map(Number);

  const slot = new Date(now);
  slot.setHours(hours, minutes, 0, 0);

  if (kind === "weekly") {
    // Walk back to the most recent occurrence of weeklyDay within this week
    // (0 days back if today already is it).
    const daysSinceTarget = (slot.getDay() - settings.weeklyDay + 7) % 7;
    slot.setDate(slot.getDate() - daysSinceTarget);
  }

  if (slot.getTime() > now.getTime()) {
    slot.setDate(slot.getDate() - (kind === "daily" ? 1 : 7));
  }

  return slot;
}

function nextRunAfter(kind, now, settings) {
  const last = dueSlot(kind, now, settings);
  const next = new Date(last);
  next.setDate(next.getDate() + (kind === "daily" ? 1 : 7));
  return next.getTime();
}

// Whether the weekly has anywhere to go. With no Drive folder set it is
// simply off - a venue that syncs its whole ScreenGod folder to Drive has
// no use for it - and "off" must never read as "failed" on the card, or the
// one red line that matters would be lost among Mondays of noise. Pressing
// the button by hand still explains why nothing happened; see runWeekly().
function weeklyConfigured() {
  return Boolean(resolveWeeklyDir());
}

// Attempted at most once per slot, success or failure - a slot missed
// because the venue PC was off gets caught up on the next tick, not skipped.
function isDue(kind) {
  if (kind === "weekly" && !weeklyConfigured()) return false;
  const slot = dueSlot(kind, config.now(), state.settings);
  const lastAttemptAt = state.status[kind].lastAttemptAt;
  return slot.getTime() > (lastAttemptAt || 0);
}

// ---------------------------------------------------------------------------
// Running a backup
// ---------------------------------------------------------------------------

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "? bytes";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

async function runDaily(startedAt) {
  const dailyDir = resolveDailyDir();
  const weeklyDir = resolveWeeklyDir();
  const outPath = path.join(dailyDir, config.backupFileName("daily", startedAt));

  const zipResult = await config.createBackupZip({
    dataDir: config.dataDir,
    envPath: config.envPath,
    outPath,
    includeMedia: false,
    exclude: [dailyDir, weeklyDir].filter(Boolean),
    meta: { kind: "daily", appVersion: config.appVersion },
  });

  await config.pruneBackups(dailyDir, "daily", state.settings.keepDaily);

  return {
    success: true,
    file: zipResult.path,
    bytes: zipResult.bytes,
    fileCount: zipResult.fileCount,
  };
}

async function runWeekly(startedAt) {
  const weeklyDir = resolveWeeklyDir();
  if (!weeklyDir) {
    return { success: false, error: "Google Drive folder is not set." };
  }
  if (!fs.existsSync(weeklyDir)) {
    // Not created here on purpose - see backup-contract.md: a missing Drive
    // folder means Drive is not running or not mounted, and conjuring a
    // local folder in its place would make a "backup" Drive never syncs.
    return { success: false, error: `Google Drive folder not found: ${weeklyDir}` };
  }

  const dailyDir = resolveDailyDir();
  const outPath = path.join(weeklyDir, config.backupFileName("weekly", startedAt));

  const zipResult = await config.createBackupZip({
    dataDir: config.dataDir,
    envPath: config.envPath,
    outPath,
    includeMedia: true,
    exclude: [dailyDir, weeklyDir].filter(Boolean),
    meta: { kind: "weekly", appVersion: config.appVersion },
  });

  await config.pruneBackups(weeklyDir, "weekly", state.settings.keepWeekly);

  return {
    success: true,
    file: zipResult.path,
    bytes: zipResult.bytes,
    fileCount: zipResult.fileCount,
  };
}

// Every path through here is try/caught: this is called off a timer with
// nothing above it to catch a rejection, and a failed backup is a status to
// show an admin, not a crash.
async function performRun(kind) {
  const startedAt = config.now();
  const startedMs = startedAt.getTime();
  const statusForKind = state.status[kind];

  // Not an attempt, and not recorded as one: an admin who presses the button,
  // reads "not set", and fills the folder in a minute later must get this
  // week's run, not next week's.
  if (kind === "weekly" && !weeklyConfigured()) {
    return { success: false, error: "Google Drive folder is not set." };
  }

  statusForKind.lastAttemptAt = startedMs;
  state.running = kind;
  saveStatus();
  config.log.log(`[backup] ${kind} starting…`);

  try {
    const result = kind === "daily" ? await runDaily(startedAt) : await runWeekly(startedAt);

    if (result.success) {
      const durationMs = config.now().getTime() - startedMs;
      statusForKind.lastRunAt = startedMs;
      statusForKind.lastResult = "ok";
      statusForKind.lastError = null;
      statusForKind.lastFile = result.file;
      statusForKind.lastBytes = result.bytes;

      config.log.log(
        `[backup] ${kind} → ${result.file} (${formatBytes(result.bytes)}, ${result.fileCount} files, ${(durationMs / 1000).toFixed(1)} s)`
      );

      return { success: true, file: result.file, bytes: result.bytes, fileCount: result.fileCount, durationMs };
    }

    statusForKind.lastResult = "error";
    statusForKind.lastError = result.error;
    config.log.error(`[backup] ${kind} failed: ${result.error}`);
    return { success: false, error: result.error };
  } catch (error) {
    statusForKind.lastResult = "error";
    statusForKind.lastError = error.message;
    config.log.error(`[backup] ${kind} threw: ${error.message}`);
    return { success: false, error: error.message };
  } finally {
    state.running = null;
    saveStatus();
  }
}

// Restoring is the one destructive thing this module does, so it is fenced
// three ways. The zip is named, not pathed: the page can only ask for a file
// that listBackups() would have shown it, inside the daily or weekly folder,
// never an arbitrary path off the wire. A fresh state-only backup is taken
// FIRST, into the daily folder, so that a restore picked in error is itself
// undone by restoring the newest daily - and if that snapshot cannot be
// written, nothing is restored at all. And it rides the same chain as the
// backups, so a scheduled run can never interleave with it.
//
// "Is a game running" is deliberately NOT checked here: this module knows
// nothing about rooms. The channel in server/localServer.js refuses before
// calling in, with the same guard update-install uses.
function resolveRestoreSource(kind, name) {
  if (kind !== "daily" && kind !== "weekly") {
    return { error: `Unknown backup kind: ${kind}` };
  }
  const parsed = typeof name === "string" ? config.parseBackupFileName(name) : null;
  if (!parsed || parsed.kind !== kind) {
    return { error: `Not a ${kind} backup file name: ${name}` };
  }
  const dir = kind === "daily" ? resolveDailyDir() : resolveWeeklyDir();
  if (!dir) return { error: "Google Drive folder is not set." };

  const zipPath = path.join(dir, name);
  if (!fs.existsSync(zipPath)) return { error: `Backup not found: ${zipPath}` };
  return { zipPath };
}

async function performRestore(kind, name) {
  const startedAt = config.now();
  const startedMs = startedAt.getTime();
  const status = state.status.restore;

  const source = resolveRestoreSource(kind, name);
  if (source.error) return { success: false, error: source.error };

  status.lastAttemptAt = startedMs;
  status.lastFile = name;
  state.running = "restore";
  saveStatus();
  config.log.log(`[backup] restore from ${source.zipPath} starting…`);

  try {
    // Step 1: the undo point. runDaily() prunes too, which is right - the
    // snapshot is an ordinary daily backup and is kept like one.
    let snapshot;
    try {
      snapshot = await runDaily(startedAt);
    } catch (error) {
      throw new Error(`Could not take a backup before restoring, so nothing was restored: ${error.message}`);
    }

    // Step 2. The temp folder sits beside the daily zips: same volume as the
    // data folder, so moving the extracted files into place is a rename, not
    // a second copy of a weekly's media.
    const restored = await config.restoreFromZip({
      zipPath: source.zipPath,
      dataDir: config.dataDir,
      envPath: config.envPath,
      tempRoot: resolveDailyDir(),
    });

    status.lastRunAt = startedMs;
    status.lastResult = "ok";
    status.lastError = null;
    config.log.log(
      `[backup] restored ${restored.fileCount} files from ${name} (snapshot ${path.basename(snapshot.file)})`
    );
    return {
      success: true,
      restoredFrom: name,
      snapshot: path.basename(snapshot.file),
      fileCount: restored.fileCount,
      envRestored: restored.envRestored,
      restartRequired: true,
    };
  } catch (error) {
    status.lastResult = "error";
    status.lastError = error.message;
    config.log.error(`[backup] restore failed: ${error.message}`);
    return { success: false, error: error.message };
  } finally {
    state.running = null;
    saveStatus();
  }
}

function runRestore({ kind, name } = {}) {
  const run = () => performRestore(kind, name);
  chain = chain.then(run, run);
  return chain;
}

// Serialises concurrent callers onto one chain so a tick landing mid-run
// waits instead of racing it. `run, run` (not just `run`) matters here: it
// makes the next call proceed even if the previous link somehow rejected,
// rather than staying poisoned forever.
function runNow(kind) {
  // The kind arrives off the wire from the Rooms page, so it is checked here
  // rather than trusted: an unknown one must come back as a reply, not as a
  // rejection thrown from inside the chain.
  if (kind !== "daily" && kind !== "weekly") {
    return Promise.resolve({ success: false, error: `Unknown backup kind: ${kind}` });
  }
  const run = () => performRun(kind);
  chain = chain.then(run, run);
  return chain;
}

// ---------------------------------------------------------------------------
// Status / timer
// ---------------------------------------------------------------------------

function statusView(kind, now) {
  const s = state.status[kind];
  const configured = kind !== "weekly" || weeklyConfigured();
  return {
    configured,
    lastAttemptAt: s.lastAttemptAt,
    lastRunAt: s.lastRunAt,
    lastResult: s.lastResult,
    lastError: s.lastError,
    lastFile: s.lastFile,
    lastBytes: s.lastBytes,
    nextRunAt:
      state.settings.enabled && configured ? nextRunAfter(kind, now, state.settings) : null,
  };
}

function getStatus() {
  const now = config.now();
  const dailyDir = resolveDailyDir();
  const weeklyDir = resolveWeeklyDir();

  return {
    running: state.running,
    daily: statusView("daily", now),
    weekly: statusView("weekly", now),
    restore: { ...state.status.restore },
    dailyDir,
    weeklyDir,
    weeklyDirExists: Boolean(weeklyDir) && fs.existsSync(weeklyDir),
  };
}

async function tick() {
  try {
    if (!state.settings.enabled) return;
    for (const kind of ["daily", "weekly"]) {
      if (isDue(kind)) await runNow(kind);
    }
  } catch (error) {
    // isDue()/runNow() do not throw, but a tick must never take the interval
    // down with it if something upstream of them someday does.
    config.log.error(`[backup] tick failed: ${error.message}`);
  }
}

function start() {
  stop();
  initialTimer = setTimeout(() => {
    initialTimer = null;
    tick();
    tickTimer = setInterval(tick, config.tickMs);
    tickTimer.unref?.();
  }, config.initialDelayMs);
  // The venue PC runs for weeks; a backup timer must never be the reason the
  // app cannot quit.
  initialTimer.unref?.();
}

function stop() {
  if (initialTimer) clearTimeout(initialTimer);
  if (tickTimer) clearInterval(tickTimer);
  initialTimer = null;
  tickTimer = null;
}

module.exports = {
  DEFAULT_SETTINGS,
  configure,
  getSettings,
  saveSettings,
  resolveDailyDir,
  resolveWeeklyDir,
  dueSlot,
  isDue,
  runNow,
  runRestore,
  getStatus,
  start,
  stop,
  tick,
  resetForTests,
};
