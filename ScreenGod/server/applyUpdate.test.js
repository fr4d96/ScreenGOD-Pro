const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const applyUpdate = require("./applyUpdate.js");

// The swap itself is PowerShell and only runs on the venue PC. What CAN be
// held still here is the plan it is handed: a wrong path in it either
// overwrites the only copy of the old build or starts nothing.

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sg-apply-"));
}

test("the old exe is backed up into data/backup and the new one lands beside it", () => {
  const root = tempDir();
  const dataDir = path.join(root, "data");
  const currentExe = path.join(root, "ScreenHuman-v1.0.0-portable.exe");
  const stagedExe = path.join(dataDir, "update", "ScreenHuman-v1.2.0-portable.exe");

  const plan = applyUpdate.planSwap({ currentExe, stagedExe, dataDir });

  assert.strictEqual(plan.backupExe, path.join(dataDir, "backup", "ScreenHuman-v1.0.0-portable.exe"));
  assert.strictEqual(plan.targetExe, path.join(root, "ScreenHuman-v1.2.0-portable.exe"));
  assert.strictEqual(plan.scriptPath, path.join(dataDir, "update", "apply-update.ps1"));
});

test("an existing backup of the same name is never overwritten", () => {
  const backupDir = tempDir();
  fs.writeFileSync(path.join(backupDir, "ScreenHuman.exe"), "older copy");

  const backup = applyUpdate.backupPathFor(
    path.join("C:", "venue", "ScreenHuman.exe"),
    backupDir,
    new Date(2026, 8, 13, 7, 5, 9)
  );

  assert.strictEqual(backup, path.join(backupDir, "ScreenHuman-20260913-070509.exe"));
});

test("paths reach the script as arguments, not spliced into its text", () => {
  const root = tempDir();
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(dataDir, "update"), { recursive: true });
  const plan = applyUpdate.planSwap({
    currentExe: path.join(root, "it's a \"venue\"", "old.exe"),
    stagedExe: path.join(dataDir, "update", "new.exe"),
    dataDir,
  });

  let spawned = null;
  applyUpdate.launchSwap(plan, {
    waitPid: 4242,
    spawnImpl: (command, args, options) => {
      spawned = { command, args, options };
      return { on() {}, unref() {} };
    },
  });

  assert.strictEqual(fs.readFileSync(plan.scriptPath, "utf8"), applyUpdate.SCRIPT);
  assert.strictEqual(spawned.command, "powershell.exe");
  assert.strictEqual(spawned.args[spawned.args.indexOf("-CurrentExe") + 1], plan.currentExe);
  assert.strictEqual(spawned.args[spawned.args.indexOf("-WaitPid") + 1], "4242");
  assert.strictEqual(spawned.options.detached, true, "the swap must outlive the app it replaces");
});
