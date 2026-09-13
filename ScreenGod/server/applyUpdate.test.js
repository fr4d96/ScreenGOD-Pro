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

test("the helper is started through cmd's start, with its settings in a file", () => {
  const root = tempDir();
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(dataDir, "update"), { recursive: true });
  const plan = applyUpdate.planSwap({
    currentExe: path.join(root, "Venue & Co 100%", "old.exe"),
    stagedExe: path.join(dataDir, "update", "new.exe"),
    dataDir,
  });

  let spawned = null;
  const helper = applyUpdate.launchSwap(plan, {
    waitPid: 4242,
    token: "abc123",
    spawnImpl: (command, options) => {
      spawned = { command, options };
      return { on() {}, removeListener() {} };
    },
  });

  assert.strictEqual(helper.token, "abc123");
  assert.strictEqual(fs.readFileSync(plan.scriptPath, "utf8"), applyUpdate.SCRIPT);
  assert.strictEqual(
    spawned.command,
    `start "" /min powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass ` +
      `-File "${plan.scriptPath}" -ConfigFile "${plan.configFile}"`
  );
  assert.strictEqual(spawned.options.shell, true);
  assert.notStrictEqual(
    spawned.options.detached,
    true,
    "a detached powershell exited in 113ms at the venue without running the script"
  );
  assert.ok(!spawned.command.includes("old.exe"), "exe paths go in the settings file, not through cmd");

  const config = JSON.parse(fs.readFileSync(plan.configFile, "utf8"));
  assert.deepStrictEqual(config, {
    currentExe: plan.currentExe,
    stagedExe: plan.stagedExe,
    backupExe: plan.backupExe,
    targetExe: plan.targetExe,
    logFile: plan.logFile,
    cancelFile: plan.cancelFile,
    waitPid: 4242,
    token: "abc123",
  });
});

// ---- the helper handshake ----------------------------------------------------
//
// v1.7.0 quit on trust, and a helper that never ran left the venue with the
// app closed and nothing replaced. These use REAL child processes - Node
// standing in for cmd - so the log-file handshake runs as it does for real, on
// any OS.

const { spawn } = require("node:child_process");

function stagedPlan() {
  const root = tempDir();
  const dataDir = path.join(root, "data");
  fs.mkdirSync(path.join(dataDir, "update"), { recursive: true });
  return applyUpdate.planSwap({
    currentExe: path.join(root, "old.exe"),
    stagedExe: path.join(dataDir, "update", "new.exe"),
    dataDir,
  });
}

// Runs `body` under Node in place of cmd. It reads the same settings file the
// real script would, so it knows the log path and the token.
function launchWith(plan, body) {
  return applyUpdate.launchSwap(plan, {
    spawnImpl: (command, options) =>
      spawn(process.execPath, ["-e", body, "--", plan.configFile], { stdio: "ignore" }),
  });
}

const CONFIG = `const fs = require("fs");
  const cfg = JSON.parse(fs.readFileSync(process.argv[process.argv.length - 1], "utf8"));`;

const WAIT = { timeoutMs: 10000, pollMs: 50 };

test("the app waits for the helper to say it has started", async () => {
  const plan = stagedPlan();
  const helper = launchWith(
    plan,
    `${CONFIG}
     setTimeout(() => fs.appendFileSync(cfg.logFile, "Helper started " + cfg.token + "\\n"), 300);`
  );

  await applyUpdate.waitForHelper(plan, helper, WAIT);
  assert.ok(!fs.existsSync(plan.cancelFile));
});

test("cmd exiting with 0 straight away is normal - start has handed off", async () => {
  const plan = stagedPlan();
  const helper = launchWith(plan, `process.exit(0);`);
  // The PowerShell that `start` launched speaks up after cmd has gone.
  helper.child.once("exit", () =>
    setTimeout(() => fs.appendFileSync(plan.logFile, `Helper started ${helper.token}\n`), 300)
  );

  await applyUpdate.waitForHelper(plan, helper, WAIT);
});

test("cmd failing to start the helper is reported at once", async () => {
  const plan = stagedPlan();
  const helper = launchWith(plan, `process.exit(1);`);

  await assert.rejects(
    applyUpdate.waitForHelper(plan, helper, WAIT),
    /could not be started \(cmd exit code 1\)/
  );
  assert.strictEqual(fs.readFileSync(plan.cancelFile, "utf8"), helper.token);
});

test("a helper that never speaks is cancelled, so a late start does nothing", async () => {
  const plan = stagedPlan();
  const helper = launchWith(plan, `process.exit(0);`);

  await assert.rejects(
    applyUpdate.waitForHelper(plan, helper, { timeoutMs: 500, pollMs: 50 }),
    /did not start within 1s\. Nothing was changed\./
  );
  assert.strictEqual(fs.readFileSync(plan.cancelFile, "utf8"), helper.token);
});

test("a marker from an EARLIER attempt does not count", async () => {
  const plan = stagedPlan();
  fs.writeFileSync(plan.logFile, "2026-09-13 10:00:00 Helper started 0000000000000000\n");
  const helper = launchWith(plan, `process.exit(0);`);

  await assert.rejects(
    applyUpdate.waitForHelper(plan, helper, { timeoutMs: 500, pollMs: 50 }),
    /did not start within/
  );
});

test("a new attempt clears an old cancel file", () => {
  const plan = stagedPlan();
  fs.writeFileSync(plan.cancelFile, "0000000000000000");
  applyUpdate.launchSwap(plan, { spawnImpl: () => ({ on() {}, removeListener() {} }) });
  assert.ok(!fs.existsSync(plan.cancelFile));
});

// The script cannot run here. These pin the two guards that stop a late or
// confused helper from doing damage, so an edit that drops one fails a test.
test("the script checks the cancel file and a still-running app before touching anything", () => {
  const script = applyUpdate.SCRIPT;
  const started = script.indexOf('Log "Helper started');
  const cancel = script.indexOf("$cfg.cancelFile");
  const stillRunning = script.indexOf("Get-Process -Id $cfg.waitPid");
  const firstMove = script.indexOf("Move-Item");

  assert.ok(started > 0 && started < cancel, "the marker is logged first");
  assert.ok(cancel < firstMove, "the cancel check comes before any file moves");
  assert.ok(stillRunning > 0 && stillRunning < firstMove, "the running-app check comes before any file moves");
});
