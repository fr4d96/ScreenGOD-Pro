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
//   Everything is logged to data/update/apply-update.log.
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

const SCRIPT_NAME = "apply-update.ps1";
const LOG_NAME = "apply-update.log";

// Paths arrive as parameters, never interpolated into the script body, so a
// folder name with quotes or spaces cannot change what the script does.
const SCRIPT = String.raw`param(
  [Parameter(Mandatory=$true)][string]$CurrentExe,
  [Parameter(Mandatory=$true)][string]$StagedExe,
  [Parameter(Mandatory=$true)][string]$BackupExe,
  [Parameter(Mandatory=$true)][string]$TargetExe,
  [Parameter(Mandatory=$true)][int]$WaitPid,
  [Parameter(Mandatory=$true)][string]$LogFile
)

function Log([string]$Message) {
  $line = "{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $Message
  Add-Content -LiteralPath $LogFile -Value $line
}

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
  };
}

// Writes the script and starts it, detached, so it outlives this process.
function launchSwap(plan, { waitPid = process.pid, spawnImpl = spawn } = {}) {
  fs.writeFileSync(plan.scriptPath, SCRIPT);

  const child = spawnImpl(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-WindowStyle",
      "Hidden",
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
    ],
    { detached: true, stdio: "ignore", windowsHide: true }
  );
  child.on("error", (error) => console.error(`[update] Could not start the swap: ${error.message}`));
  child.unref();
  return child;
}

module.exports = { planSwap, launchSwap, backupPathFor, SCRIPT };
