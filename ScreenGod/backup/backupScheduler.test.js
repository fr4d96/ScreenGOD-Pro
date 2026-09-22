const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const scheduler = require("./backupScheduler.js");

// What these tests are for.
//
// The scheduler's whole job is to fire each backup AT MOST ONCE per slot,
// catch up a slot missed while the venue PC was off, and never let a thrown
// error inside the zip step take the timer down with it. All three are
// invisible in a manual check - you would have to leave the PC running for a
// week to notice a doubled or skipped backup - so this exercises the clock
// math and the run bookkeeping directly, with a fake archive that never
// touches a real file.
//
// backupArchive.js and backupRestore.js have their own tests; every test
// here injects fakes for createBackupZip/listBackups/pruneBackups/
// restoreFromZip so this file only ever exercises the scheduling.

function tmpDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "screengod-backup-test-"));
}

function fakeZip(calls) {
  return async (opts) => {
    calls.push(opts);
    return { path: opts.outPath, bytes: 123, fileCount: 4, mediaSkipped: 0 };
  };
}

function silentLog() {
  return { log: () => {}, warn: () => {}, error: () => {} };
}

function configureWith(dataDir, overrides = {}) {
  const calls = { zip: [], prune: [], list: [] };
  const now = { value: overrides.now || new Date(2026, 8, 22, 10, 0) };

  scheduler.resetForTests();
  scheduler.configure({
    dataDir,
    envPath: path.join(dataDir, ".env"),
    now: () => now.value,
    log: silentLog(),
    createBackupZip: overrides.createBackupZip || fakeZip(calls.zip),
    listBackups: overrides.listBackups || (async () => []),
    pruneBackups:
      overrides.pruneBackups ||
      (async (dir, kind, keep) => {
        calls.prune.push({ dir, kind, keep });
        return [];
      }),
    ...overrides.configure,
  });

  return { calls, now };
}

// ---- dueSlot (pure) --------------------------------------------------------

test("dueSlot daily: steps back a day only when today's time is still ahead", () => {
  const settings = { ...scheduler.DEFAULT_SETTINGS, dailyTime: "03:00" };

  const atTen = scheduler.dueSlot("daily", new Date(2026, 8, 22, 10, 0), settings);
  assert.equal(atTen.getTime(), new Date(2026, 8, 22, 3, 0, 0, 0).getTime());

  const atTwoAm = scheduler.dueSlot("daily", new Date(2026, 8, 22, 2, 0), settings);
  assert.equal(atTwoAm.getTime(), new Date(2026, 8, 21, 3, 0, 0, 0).getTime());
});

test("dueSlot weekly: most recent weeklyDay at weeklyTime, stepping back a full week if needed", () => {
  const settings = { ...scheduler.DEFAULT_SETTINGS, weeklyDay: 1, weeklyTime: "03:30" };

  // Wed 2026-09-23 10:00 -> Mon 2026-09-21 03:30 (this week's Monday, already past)
  const wed = scheduler.dueSlot("weekly", new Date(2026, 8, 23, 10, 0), settings);
  assert.equal(wed.getTime(), new Date(2026, 8, 21, 3, 30, 0, 0).getTime());

  // Mon 2026-09-21 03:00 -> this week's slot (03:30) is still ahead -> last week's Monday
  const monBeforeSlot = scheduler.dueSlot("weekly", new Date(2026, 8, 21, 3, 0), settings);
  assert.equal(monBeforeSlot.getTime(), new Date(2026, 8, 14, 3, 30, 0, 0).getTime());

  // Mon 2026-09-21 03:30 exactly -> that same Monday, not stepped back
  const monAtSlot = scheduler.dueSlot("weekly", new Date(2026, 8, 21, 3, 30), settings);
  assert.equal(monAtSlot.getTime(), new Date(2026, 8, 21, 3, 30, 0, 0).getTime());
});

// ---- isDue / tick -----------------------------------------------------------

test("tick runs a fresh daily slot once, not twice, then again after the next slot", async () => {
  const dataDir = tmpDataDir();
  const { calls, now } = configureWith(dataDir, { now: new Date(2026, 8, 22, 3, 0) });

  await scheduler.tick();
  assert.equal(calls.zip.length, 1, "first tick at the slot runs the backup");

  const firstCall = calls.zip[0];
  assert.equal(firstCall.includeMedia, false);
  const dailyDir = scheduler.resolveDailyDir();
  assert.equal(path.dirname(firstCall.outPath), dailyDir);
  assert.ok(firstCall.exclude.includes(dailyDir), "excludes the daily output dir");

  await scheduler.tick();
  assert.equal(calls.zip.length, 1, "a second tick at the same time does not run again");

  // Advance past tomorrow's slot.
  now.value = new Date(2026, 8, 23, 4, 0);
  await scheduler.tick();
  assert.equal(calls.zip.length, 2, "a tick after the next slot runs again");

  const status = JSON.parse(fs.readFileSync(path.join(dataDir, "backup-status.json"), "utf8"));
  assert.equal(status.daily.lastResult, "ok");
  assert.ok(status.daily.lastRunAt);
  assert.equal(status.daily.lastFile, calls.zip[1].outPath);
  assert.equal(status.daily.lastBytes, 123);
});

// ---- weekly edge cases -------------------------------------------------------

test("weekly with no Drive folder set is off: never due, no next run, and only a manual press explains why", async () => {
  const dataDir = tmpDataDir();
  const { calls, now } = configureWith(dataDir, { now: new Date(2026, 8, 21, 3, 30) });

  // Its slot is now, and it still is not due: off is not "failed".
  assert.equal(scheduler.isDue("weekly"), false);
  const before = scheduler.getStatus().weekly;
  assert.equal(before.configured, false);
  assert.equal(before.nextRunAt, null);

  await scheduler.tick();
  const after = scheduler.getStatus().weekly;
  assert.equal(after.lastAttemptAt, null, "tick left the weekly alone");
  assert.equal(after.lastResult, null);
  assert.equal(calls.zip.filter((c) => c.includeMedia).length, 0);

  // A week later, still off, still not due.
  now.value = new Date(2026, 8, 28, 3, 30);
  assert.equal(scheduler.isDue("weekly"), false);

  // Pressing the button by hand is the one place the reason is spelled out.
  const result = await scheduler.runNow("weekly");
  assert.equal(result.success, false);
  assert.match(result.error, /not set/i);

  // Setting a folder turns it on: due immediately for the current slot.
  const driveDir = path.join(dataDir, "drive");
  fs.mkdirSync(driveDir);
  scheduler.saveSettings({ driveDir });
  assert.equal(scheduler.getStatus().weekly.configured, true);
  assert.ok(scheduler.getStatus().weekly.nextRunAt);
  assert.equal(scheduler.isDue("weekly"), true);
});

test("weekly with a missing Drive folder fails and does not create it", async () => {
  const dataDir = tmpDataDir();
  const missing = path.join(dataDir, "drive-not-mounted");
  const { calls } = configureWith(dataDir);
  scheduler.saveSettings({ driveDir: missing });

  const result = await scheduler.runNow("weekly");
  assert.equal(result.success, false);
  assert.match(result.error, /not found/i);
  assert.equal(calls.zip.length, 0);
  assert.equal(fs.existsSync(missing), false, "a missing Drive folder is never created");
});

test("weekly with an existing folder zips with media and prunes keepWeekly", async () => {
  const dataDir = tmpDataDir();
  const driveDir = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-drive-"));
  const { calls } = configureWith(dataDir);
  scheduler.saveSettings({ driveDir, keepWeekly: 3 });

  const result = await scheduler.runNow("weekly");
  assert.equal(result.success, true);
  assert.equal(calls.zip.length, 1);
  assert.equal(calls.zip[0].includeMedia, true);
  assert.equal(path.dirname(calls.zip[0].outPath), driveDir);

  assert.equal(calls.prune.length, 1);
  assert.equal(calls.prune[0].dir, driveDir);
  assert.equal(calls.prune[0].kind, "weekly");
  assert.equal(calls.prune[0].keep, 3);
});

// ---- a throwing archive never poisons the chain -----------------------------

test("a createBackupZip that throws is reported as a failure, and a later run still works", async () => {
  const dataDir = tmpDataDir();
  let shouldThrow = true;
  const { calls } = configureWith(dataDir, {
    createBackupZip: async (opts) => {
      if (shouldThrow) throw new Error("disk is full");
      calls.zip.push(opts);
      return { path: opts.outPath, bytes: 42, fileCount: 1, mediaSkipped: 0 };
    },
  });

  const before = scheduler.getStatus().daily.lastRunAt;
  const failed = await scheduler.runNow("daily");
  assert.equal(failed.success, false);
  assert.match(failed.error, /disk is full/);
  assert.equal(scheduler.getStatus().daily.lastRunAt, before, "a failed run leaves lastRunAt untouched");
  assert.match(scheduler.getStatus().daily.lastError, /disk is full/);

  shouldThrow = false;
  const ok = await scheduler.runNow("daily");
  assert.equal(ok.success, true, "the chain is not poisoned by the earlier throw");
  assert.equal(calls.zip.length, 1);
});

// ---- saveSettings validation --------------------------------------------------

test("saveSettings rejects malformed input and never persists it", () => {
  const dataDir = tmpDataDir();
  configureWith(dataDir);

  assert.equal(scheduler.saveSettings({ dailyTime: "25:00" }).success, false);
  assert.equal(scheduler.saveSettings({ weeklyDay: 7 }).success, false);
  assert.equal(scheduler.saveSettings({ weeklyDay: -1 }).success, false);
  assert.equal(scheduler.saveSettings({ keepDaily: 0 }).success, false);
  assert.equal(scheduler.saveSettings({ keepWeekly: 366 }).success, false);
  assert.equal(scheduler.saveSettings(null).success, false);
  assert.equal(scheduler.saveSettings("nope").success, false);
  assert.equal(scheduler.saveSettings([1, 2]).success, false);

  // None of the rejected patches should have reached disk.
  const settingsPath = path.join(dataDir, "backup-settings.json");
  assert.equal(fs.existsSync(settingsPath), false);
});

test("saveSettings accepts and persists a valid patch across a reconfigure", () => {
  const dataDir = tmpDataDir();
  configureWith(dataDir);

  const result = scheduler.saveSettings({
    dailyTime: "04:15",
    weeklyDay: 3,
    keepDaily: 20,
    driveDir: "  G:/Shared/ScreenGOD-backups  ",
  });
  assert.equal(result.success, true);
  assert.equal(result.settings.driveDir, "G:/Shared/ScreenGOD-backups", "trimmed");

  scheduler.resetForTests();
  scheduler.configure({
    dataDir,
    envPath: path.join(dataDir, ".env"),
    log: silentLog(),
    createBackupZip: async () => ({ path: "x", bytes: 1, fileCount: 1, mediaSkipped: 0 }),
    listBackups: async () => [],
    pruneBackups: async () => [],
  });

  const settings = scheduler.getSettings();
  assert.equal(settings.dailyTime, "04:15");
  assert.equal(settings.weeklyDay, 3);
  assert.equal(settings.keepDaily, 20);
  assert.equal(settings.driveDir, "G:/Shared/ScreenGOD-backups");
});

// ---- disabled ------------------------------------------------------------

test("enabled:false stops tick from running anything and reports no next run", async () => {
  const dataDir = tmpDataDir();
  const { calls } = configureWith(dataDir);
  scheduler.saveSettings({ enabled: false });

  await scheduler.tick();
  assert.equal(calls.zip.length, 0);

  const status = scheduler.getStatus();
  assert.equal(status.daily.nextRunAt, null);
  assert.equal(status.weekly.nextRunAt, null);
});

// ---- restore ---------------------------------------------------------------

function restoreSetup(dataDir, restoreImpl) {
  const restores = [];
  const setup = configureWith(dataDir, {
    configure: {
      restoreFromZip:
        restoreImpl ||
        (async (opts) => {
          restores.push(opts);
          return { fileCount: 7, envRestored: true, manifest: { kind: "daily" } };
        }),
    },
  });
  const dailyDir = scheduler.resolveDailyDir();
  fs.mkdirSync(dailyDir, { recursive: true });
  const name = "ScreenGOD-daily-2026-09-20_0300.zip";
  fs.writeFileSync(path.join(dailyDir, name), "not really a zip");
  return { ...setup, restores, dailyDir, name };
}

test("runRestore refuses a bad kind, a foreign file name and a missing file without taking a snapshot", async () => {
  const dataDir = tmpDataDir();
  const { calls, restores, name } = restoreSetup(dataDir);

  const badKind = await scheduler.runRestore({ kind: "nope", name });
  assert.equal(badKind.success, false);

  // A weekly name asked for as a daily, and a path rather than a name: both
  // are exactly what a hand-crafted request would try.
  const wrongKind = await scheduler.runRestore({ kind: "daily", name: "ScreenGOD-weekly-2026-09-20_0300.zip" });
  assert.equal(wrongKind.success, false);
  const pathy = await scheduler.runRestore({ kind: "daily", name: "../../.env" });
  assert.equal(pathy.success, false);

  const missing = await scheduler.runRestore({ kind: "daily", name: "ScreenGOD-daily-2020-01-01_0000.zip" });
  assert.equal(missing.success, false);
  assert.match(missing.error, /not found/);

  assert.equal(calls.zip.length, 0, "no snapshot for a refused request");
  assert.equal(restores.length, 0);
  assert.equal(scheduler.getStatus().restore.lastAttemptAt, null);
});

test("runRestore takes a state-only snapshot first, then restores, then asks for a restart", async () => {
  const dataDir = tmpDataDir();
  const { calls, restores, dailyDir, name } = restoreSetup(dataDir);

  const result = await scheduler.runRestore({ kind: "daily", name });

  assert.equal(result.success, true);
  assert.equal(result.restartRequired, true);
  assert.equal(result.restoredFrom, name);
  assert.equal(result.fileCount, 7);

  assert.equal(calls.zip.length, 1);
  assert.equal(calls.zip[0].includeMedia, false);
  assert.equal(path.dirname(calls.zip[0].outPath), dailyDir);
  assert.equal(result.snapshot, path.basename(calls.zip[0].outPath));

  assert.equal(restores.length, 1);
  assert.equal(restores[0].zipPath, path.join(dailyDir, name));
  assert.equal(restores[0].dataDir, dataDir);
  assert.equal(restores[0].tempRoot, dailyDir);

  const status = scheduler.getStatus();
  assert.equal(status.running, null);
  assert.equal(status.restore.lastResult, "ok");
  assert.equal(status.restore.lastFile, name);
  const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, "backup-status.json"), "utf8"));
  assert.equal(onDisk.restore.lastResult, "ok");
});

test("runRestore restores nothing when the snapshot before it fails", async () => {
  const dataDir = tmpDataDir();
  const { restores, name } = restoreSetup(dataDir);
  scheduler.configure({
    createBackupZip: async () => {
      throw new Error("disk full");
    },
  });

  const result = await scheduler.runRestore({ kind: "daily", name });

  assert.equal(result.success, false);
  assert.match(result.error, /nothing was restored/);
  assert.match(result.error, /disk full/);
  assert.equal(restores.length, 0);
  assert.equal(scheduler.getStatus().restore.lastResult, "error");
});

test("a restore that throws is reported, and a later backup still runs on the same chain", async () => {
  const dataDir = tmpDataDir();
  const { calls, name } = restoreSetup(dataDir, async () => {
    throw new Error("Could not replace data/rooms/x/intro.mp4: EBUSY");
  });

  const result = await scheduler.runRestore({ kind: "daily", name });
  assert.equal(result.success, false);
  assert.match(result.error, /EBUSY/);

  const later = await scheduler.runNow("daily");
  assert.equal(later.success, true);
  assert.equal(calls.zip.length, 2, "snapshot + the later daily");
});
