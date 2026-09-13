// Replaces the running portable exe with a downloaded one.
//
// WHY A SEPARATE PROCESS
//   Windows will not let a running exe be moved or overwritten, and the
//   portable launcher keeps ScreenGod's exe locked until the app has quit AND
//   it has cleaned up its %TEMP% unpack. So the app hands the swap to a small
//   PowerShell script, starts it detached, and quits. The script waits for the
//   lock to go, then:
//
//     1. moves the old exe into data/backup/   (never deletes it)
//     2. moves the downloaded exe into the ScreenGod folder
//     3. starts the new exe
//
//   If step 1 or 2 fails, the old exe is put back and started again, so a
//   failed update leaves the venue on the build it had rather than on none.
//   Everything is logged to data/update/apply-update.log, and anything
//   PowerShell itself prints (a blocked script, a bad parameter) to
//   data/update/apply-update.err.log.
//
// THE APP DOES NOT QUIT UNTIL THE HELPER SAYS IT IS RUNNING
//   v1.7.0 started the helper and quit 1.5s later on trust. When the helper
//   never ran - a script policy, antivirus stopping a hidden PowerShell - the
//   venue was left with the app closed, nothing replaced and nothing to bring
//   it back. waitForHelper() now holds the quit until the helper has written
//   a line carrying this launch's token; if it exits or stays silent instead,
//   it is killed and the install reports an error with the app still up.
//
// WHY THE SCRIPT IS WRITTEN AT RUNTIME
//   The app ships inside app.asar, which only Electron can read. PowerShell
//   needs a real file, so the script is written beside the download.
//
// The download happens BEFORE the app quits (see main.js): a venue that loses
// its connection halfway through should still have a running app.

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const crypto = require("crypto");

const SCRIPT_NAME = "apply-update.ps1";
const LOG_NAME = "apply-update.log";
const ERR_LOG_NAME = "apply-update.err.log";

// PowerShell's cold start on a slow venue PC can take several seconds.
const HELPER_START_TIMEOUT_MS = 20000;

// Paths arrive as parameters, never interpolated into the script body, so a
// folder name with quotes or spaces cannot change what the script does.
const SCRIPT = String.raw`param(
  [Parameter(Mandatory=$true)][string]$CurrentExe,
  [Parameter(Mandatory=$true)][string]$StagedExe,
  [Parameter(Mandatory=$true)][string]$BackupExe,
  [Parameter(Mandatory=$true)][string]$TargetExe,
  [Parameter(Mandatory=$true)][int]$WaitPid,
  [Parameter(Mandatory=$true)][string]$LogFile,
  [Parameter(Mandatory=$true)][string]$Token
)

function Log([string]$Message) {
  $line = "{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
  Add-Content -LiteralPath $LogFile -Value $line
}

# The app is waiting for exactly this line before it quits - see waitForHelper.
Log "Helper started $Token"

$movedOld = $false
try {
  Log "Update: $CurrentExe -> $TargetExe"
  Log "Waiting for ScreenGod (pid $WaitPid) to exit"
  Wait-Process -Id $WaitPid -Timeout 120 -ErrorAction SilentlyContinue

  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $BackupExe) | Out-Null

  # The portable launcher still holds the exe for a few seconds after the app
  # itself has gone, so retry rather than fail on the first sharing violation.
  for ($i = 0; $i -lt 90 -and -not $movedOld; $i++) {
    try {
      Move-Item -LiteralPath $CurrentExe -Destination $BackupExe -Force -ErrorAction Stop
      $movedOld = $true
    } catch {
      Start-Sleep -Seconds 1
    }
  }
  if (-not $movedOld) { throw "The old exe stayed locked - is ScreenGod still running?" }
  Log "Backed up to $BackupExe"

  Move-Item -LiteralPath $StagedExe -Destination $TargetExe -Force -ErrorAction Stop
  Log "Installed $TargetExe"

  Start-Process -FilePath $TargetExe -WorkingDirectory (Split-Path -Parent $TargetExe)
  Log "Started the new build"
} catch {
  Log "FAILED: $($_.Exception.Message)"
  try {
    if ($movedOld -and -not (Test-Path -LiteralPath $CurrentExe)) {
      Move-Item -LiteralPath $BackupExe -Destination $CurrentExe -Force -ErrorAction Stop
      Log "Restored the old exe"
    }
    if (Test-Path -LiteralPath $CurrentExe) {
      Start-Process -FilePath $CurrentExe -WorkingDirectory (Split-Path -Parent $CurrentExe)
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
    logFile: path.join(updateDir, LOG_NAME),
    errLogFile: path.join(updateDir, ERR_LOG_NAME),
  };
}

function appendLog(file, message) {
  try {
    fs.appendFileSync(file, `${new Date().toISOString()} ScreenGod: ${message}\r\n`);
  } catch {
    // The log is for diagnosis; failing to write it must not stop the install.
  }
}

// Writes the script and starts it, detached, so it outlives this process.
// Returns { child, token }; pass both to waitForHelper() before quitting.
function launchSwap(
  plan,
  { waitPid = process.pid, spawnImpl = spawn, token = crypto.randomBytes(8).toString("hex") } = {}
) {
  fs.writeFileSync(plan.scriptPath, SCRIPT);
  appendLog(plan.logFile, `starting the update helper (token ${token})`);

  // Not "ignore": PowerShell reports a blocked script or a parameter it could
  // not bind on stderr, before the script's own logging can run. That message
  // is the only record of why a helper never started.
  const errFd = fs.openSync(plan.errLogFile, "w");

  const child = spawnImpl(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      // Bypass: the default policy on Windows client is Restricted, which
      // refuses every -File script. No "-WindowStyle Hidden": windowsHide and
      // the detached (console-less) start already show nothing, and that flag
      // beside Bypass is a pattern antivirus heuristics flag.
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      plan.scriptPath,
      "-CurrentExe",
      plan.currentExe,
      "-StagedExe",
      plan.stagedExe,
      "-BackupExe",
      plan.backupExe,
      "-TargetExe",
      plan.targetExe,
      "-WaitPid",
      String(waitPid),
      "-LogFile",
      plan.logFile,
      "-Token",
      token,
    ],
    { detached: true, stdio: ["ignore", errFd, errFd], windowsHide: true }
  );
  // The child holds its own copy of the handle.
  fs.closeSync(errFd);
  child.unref();
  return { child, token };
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

// Resolves once the helper has logged "Helper started <token>". Rejects - after
// killing the helper, so it cannot later swap files under a running app - if
// it fails to spawn, exits first, or says nothing within the timeout.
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
        child.kill();
      } catch {
        // Already gone.
      }
      const stderr = readText(plan.errLogFile).trim();
      const detail = stderr ? ` PowerShell said: ${stderr.slice(0, 500)}` : "";
      appendLog(plan.logFile, `${error.message}${detail}`);
      reject(new Error(`${error.message}${detail}`));
    };

    const check = () => {
      if (readText(plan.logFile).includes(marker)) finish();
    };
    const onExit = (code) => {
      // It may have logged the marker and then failed fast; the log decides.
      check();
      finish(new Error(`The update helper stopped before it started (exit code ${code}).`));
    };
    const onError = (error) => finish(new Error(`The update helper could not be started: ${error.message}`));

    child.on("exit", onExit);
    child.on("error", onError);
    poll = setInterval(check, pollMs);
    timer = setTimeout(() => {
      check();
      finish(new Error(`The update helper did not start within ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    check();
  });
}

module.exports = { planSwap, launchSwap, waitForHelper, backupPathFor, SCRIPT };
