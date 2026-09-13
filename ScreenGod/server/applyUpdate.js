// Replaces the running portable exe with a downloaded one.
//
// WHY A SEPARATE PROCESS
//   Windows will not let a running exe be moved or overwritten, and the
//   portable launcher keeps ScreenGod's exe locked until the app has quit AND
//   it has cleaned up its %TEMP% unpack. So the app hands the swap to a small
//   PowerShell script and quits. The script waits for the lock to go, then:
//
//     1. moves the old exe into data/backup/   (never deletes it)
//     2. moves the downloaded exe into the ScreenGod folder
//     3. starts the new exe
//
//   If step 1 or 2 fails, the old exe is put back and started again, so a
//   failed update leaves the venue on the build it had rather than on none.
//   Everything is logged to data/update/apply-update.log.
//
// HOW IT IS STARTED: cmd's `start`, NOT a detached spawn
//   v1.7.1 spawned powershell.exe with Node's `detached: true`. On Windows that
//   is DETACHED_PROCESS - a console program started with no console at all -
//   and at the venue PowerShell exited with code 0 in 113ms, before running a
//   line of the script and without printing a thing.
//
//   `cmd /c start "" /min powershell ...` is the ordinary way to leave a
//   program running behind you: `start` gives PowerShell a console of its own
//   (minimised), exactly as a double-click would. cmd itself is a normal,
//   non-detached child, which Node puts in a job object that is killed when
//   ScreenGod exits - but that job allows silent breakaway, so the PowerShell
//   that `start` creates is not in it and outlives the app. cmd exits at once,
//   with 0, by design.
//
// THE APP DOES NOT QUIT UNTIL THE HELPER SAYS IT IS RUNNING
//   waitForHelper() holds the quit until the script has logged a line carrying
//   this launch's token. There is no process handle to kill if it never does -
//   cmd is already gone - so instead the app writes the token to a cancel file,
//   and the script checks it before touching anything. The script also refuses
//   to act while ScreenGod is still running, so a helper that starts late can
//   never swap files under a live app.
//
// WHY THE SCRIPT AND ITS SETTINGS ARE FILES
//   The app ships inside app.asar, which only Electron can read, so the script
//   is written out beside the download. Its settings (every exe path, the pid,
//   the token) go in a JSON file next to it rather than on the command line:
//   the command line passes through cmd, which reads & ^ % specially, and the
//   fewer venue paths it carries the fewer ways it can be misread.
//
// The download happens BEFORE the app quits (see main.js): a venue that loses
// its connection halfway through should still have a running app.

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const SCRIPT_NAME = "apply-update.ps1";
const CONFIG_NAME = "apply-update.json";
const CANCEL_NAME = "apply-update.cancel";
const LOG_NAME = "apply-update.log";

// PowerShell's cold start on a slow venue PC can take several seconds.
const HELPER_START_TIMEOUT_MS = 20000;

const SCRIPT = String.raw`param(
  [Parameter(Mandatory=$true)][string]$ConfigFile
)

$cfg = Get-Content -LiteralPath $ConfigFile -Raw -Encoding UTF8 | ConvertFrom-Json

function Log([string]$Message) {
  $line = "{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
  Add-Content -LiteralPath $cfg.logFile -Value $line -Encoding UTF8
}

# The app is waiting for exactly this line before it quits - see waitForHelper.
Log "Helper started $($cfg.token)"

# The app gave up waiting for this launch and stayed open: do nothing.
if ((Test-Path -LiteralPath $cfg.cancelFile) -and
    ((Get-Content -LiteralPath $cfg.cancelFile -Raw) -match $cfg.token)) {
  Log "The app cancelled this update before it closed - nothing changed"
  exit 1
}

$movedOld = $false
try {
  Log "Update: $($cfg.currentExe) -> $($cfg.targetExe)"
  Log "Waiting for ScreenGod (pid $($cfg.waitPid)) to exit"
  Wait-Process -Id $cfg.waitPid -Timeout 120 -ErrorAction SilentlyContinue

  # Never swap files under a running app, and never start a second copy.
  if (Get-Process -Id $cfg.waitPid -ErrorAction SilentlyContinue) {
    Log "ScreenGod is still running - nothing changed"
    exit 1
  }

  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $cfg.backupExe) | Out-Null

  # The portable launcher still holds the exe for a few seconds after the app
  # itself has gone, so retry rather than fail on the first sharing violation.
  for ($i = 0; $i -lt 90 -and -not $movedOld; $i++) {
    try {
      Move-Item -LiteralPath $cfg.currentExe -Destination $cfg.backupExe -Force -ErrorAction Stop
      $movedOld = $true
    } catch {
      Start-Sleep -Seconds 1
    }
  }
  if (-not $movedOld) { throw "The old exe stayed locked - is ScreenGod still running?" }
  Log "Backed up to $($cfg.backupExe)"

  Move-Item -LiteralPath $cfg.stagedExe -Destination $cfg.targetExe -Force -ErrorAction Stop
  Log "Installed $($cfg.targetExe)"

  Start-Process -FilePath $cfg.targetExe -WorkingDirectory (Split-Path -Parent $cfg.targetExe)
  Log "Started the new build"
} catch {
  Log "FAILED: $($_.Exception.Message)"
  try {
    if ($movedOld -and -not (Test-Path -LiteralPath $cfg.currentExe)) {
      Move-Item -LiteralPath $cfg.backupExe -Destination $cfg.currentExe -Force -ErrorAction Stop
      Log "Restored the old exe"
    }
    if (Test-Path -LiteralPath $cfg.currentExe) {
      Start-Process -FilePath $cfg.currentExe -WorkingDirectory (Split-Path -Parent $cfg.currentExe)
      Log "Restarted the old build"
    }
  } catch {
    Log "Could not restore the old build: $($_.Exception.Message)"
  }
  exit 1
}
`;

function timestamp(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

// data/backup/<exe name>, or <name>-<timestamp>.exe when a backup of that
// name already exists: a re-installed version must never overwrite the only
// copy of an earlier one.
function backupPathFor(currentExe, backupDir, now = new Date()) {
  const name = path.basename(currentExe);
  const plain = path.join(backupDir, name);
  if (!fs.existsSync(plain)) return plain;

  const ext = path.extname(name);
  return path.join(backupDir, `${path.basename(name, ext)}-${timestamp(now)}${ext}`);
}

// Everything the script needs, worked out in one testable place.
function planSwap({ currentExe, stagedExe, dataDir, now = new Date() }) {
  if (!currentExe) throw new Error("No running exe to replace");
  const updateDir = path.dirname(stagedExe);

  return {
    currentExe,
    stagedExe,
    backupExe: backupPathFor(currentExe, path.join(dataDir, "backup"), now),
    // Beside the old exe, under the NEW release's own file name.
    targetExe: path.join(path.dirname(currentExe), path.basename(stagedExe)),
    scriptPath: path.join(updateDir, SCRIPT_NAME),
    configFile: path.join(updateDir, CONFIG_NAME),
    cancelFile: path.join(updateDir, CANCEL_NAME),
    logFile: path.join(updateDir, LOG_NAME),
  };
}

function appendLog(file, message) {
  try {
    fs.appendFileSync(file, `${new Date().toISOString()} ScreenGod: ${message}\r\n`);
  } catch {
    // The log is for diagnosis; failing to write it must not stop the install.
  }
}

// What cmd runs. Only two paths are on it, both inside data/update, both
// quoted. A Windows path cannot contain a double quote, so quoting cannot be
// broken out of.
function helperCommand(plan) {
  return (
    `start "" /min powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass ` +
    `-File "${plan.scriptPath}" -ConfigFile "${plan.configFile}"`
  );
}

// Writes the script and its settings, then starts it through cmd's `start`.
// Returns { child, token }, where child is cmd - pass both to waitForHelper()
// before quitting.
function launchSwap(
  plan,
  { waitPid = process.pid, spawnImpl = spawn, token = crypto.randomBytes(8).toString("hex") } = {}
) {
  fs.writeFileSync(plan.scriptPath, SCRIPT);
  fs.writeFileSync(
    plan.configFile,
    JSON.stringify(
      {
        currentExe: plan.currentExe,
        stagedExe: plan.stagedExe,
        backupExe: plan.backupExe,
        targetExe: plan.targetExe,
        logFile: plan.logFile,
        cancelFile: plan.cancelFile,
        waitPid,
        token,
      },
      null,
      2
    )
  );
  // A cancel file left by an earlier attempt names a different token, but
  // there is no reason to leave it lying around.
  fs.rmSync(plan.cancelFile, { force: true });
  appendLog(plan.logFile, `starting the update helper (token ${token})`);

  // shell: true is Node's own `cmd.exe /d /s /c "<command>"`, which is exactly
  // the quoting `start` needs. Not detached - see the header.
  const child = spawnImpl(helperCommand(plan), {
    shell: true,
    windowsHide: true,
    stdio: "ignore",
  });
  return { child, token };
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

// Resolves once the helper has logged "Helper started <token>". Rejects if cmd
// cannot start it, or nothing is heard within the timeout - and in that case
// writes the cancel file first, so a helper that starts late does nothing.
function waitForHelper(
  plan,
  { child, token },
  { timeoutMs = HELPER_START_TIMEOUT_MS, pollMs = 250 } = {}
) {
  const marker = `Helper started ${token}`;

  return new Promise((resolve, reject) => {
    let settled = false;
    let poll = null;
    let timer = null;

    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
      if (!error) return resolve();

      try {
        fs.writeFileSync(plan.cancelFile, token);
      } catch {
        // The script also refuses to act while the app is running.
      }
      appendLog(plan.logFile, error.message);
      reject(error);
    };

    const check = () => {
      if (readText(plan.logFile).includes(marker)) finish();
    };
    // cmd exits as soon as `start` has launched PowerShell, so exit code 0 is
    // the normal case and says nothing either way. Anything else means `start`
    // itself failed.
    const onExit = (code) => {
      if (code === 0) return;
      check();
      finish(new Error(`The update helper could not be started (cmd exit code ${code}).`));
    };
    const onError = (error) => finish(new Error(`The update helper could not be started: ${error.message}`));

    child.on("exit", onExit);
    child.on("error", onError);
    poll = setInterval(check, pollMs);
    timer = setTimeout(() => {
      check();
      finish(
        new Error(
          `The update helper did not start within ${Math.round(timeoutMs / 1000)}s. ` +
            "Nothing was changed."
        )
      );
    }, timeoutMs);
    check();
  });
}

module.exports = { planSwap, launchSwap, waitForHelper, helperCommand, backupPathFor, SCRIPT };
