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

// ---- the helper handshake ----------------------------------------------------
//
// v1.7.0 quit on trust, and a helper that never ran left the venue with the
// app closed and nothing replaced. These use REAL child processes - Node
// standing in for PowerShell, handed the same arguments - so the log-file
// handshake and the stderr capture are exercised as they run, on any OS.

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

// Launches `body` under Node in place of PowerShell. `args` is the argument
// list launchSwap built, so a stand-in reads -LogFile and -Token exactly as the
// real script's param() block would.
function launchWith(plan, body) {
  const helper = applyUpdate.launchSwap(plan, {
    spawnImpl: (command, args, options) =>
      spawn(process.execPath, ["-e", body, "--", ...args], options),
  });
  // launchSwap unref()s the helper so ScreenGod can quit while it runs. A test
  // process has nothing else keeping it alive, and on Windows a killed child's
  // exit arrives late enough that the runner saw an empty event loop and
  // failed the test as still pending. Re-ref'd here only.
  helper.child.ref();
  return helper;
}

const ARG = `const arg = (name) => process.argv[process.argv.indexOf(name) + 1];`;

test("the app waits for the helper to say it has started", async () => {
  const plan = stagedPlan();
  const helper = launchWith(
    plan,
    `${ARG}
     setTimeout(() => {
       require("fs").appendFileSync(arg("-LogFile"), "Helper started " + arg("-Token") + "\\n");
       setTimeout(() => {}, 300);
     }, 300);`
  );

  await applyUpdate.waitForHelper(plan, helper, { timeoutMs: 10000, pollMs: 50 });
  assert.match(fs.readFileSync(plan.logFile, "utf8"), new RegExp(`Helper started ${helper.token}`));
});

test("a helper that dies before starting is reported with what it printed", async () => {
  const plan = stagedPlan();
  const helper = launchWith(
    plan,
    `process.stderr.write("running scripts is disabled on this system"); process.exit(1);`
  );

  await assert.rejects(
    applyUpdate.waitForHelper(plan, helper, { timeoutMs: 10000, pollMs: 50 }),
    /stopped before it started \(exit code 1\).*running scripts is disabled/
  );
});

test("a helper that never speaks is killed, not left to swap files later", async () => {
  const plan = stagedPlan();
  const helper = launchWith(plan, `setTimeout(() => {}, 60000);`);
  const exited = new Promise((resolve) => helper.child.once("exit", resolve));

  await assert.rejects(
    applyUpdate.waitForHelper(plan, helper, { timeoutMs: 500, pollMs: 50 }),
    /did not start within/
  );
  await exited;
});

test("a marker from an EARLIER attempt does not count", async () => {
  const plan = stagedPlan();
  fs.writeFileSync(plan.logFile, "2026-09-13 10:00:00 Helper started 0000000000000000\n");
  const helper = launchWith(plan, `setTimeout(() => {}, 60000);`);

  await assert.rejects(
    applyUpdate.waitForHelper(plan, helper, { timeoutMs: 500, pollMs: 50 }),
    /did not start within/
  );
});
