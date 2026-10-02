const fs = require("fs");
const path = require("path");

// Persistent record of every camera disconnect, for the recurring "cameras
// briefly drop and reconnect" problem.
//
// Symptom: a tile goes to Offline for a few seconds and comes back, and nobody
// can say whether it is the camera, the network, Home Assistant or our own
// stall watchdog. The renderer knows the reason (the string handed to
// CameraStream.fail()) but the console is not looked at when it happens, so it
// is written down here instead of guessed at afterwards.
//
// One JSON object per line (JSONL) in data/camera-disconnects.log, so the log
// can be aggregated later - scripts/camera-disconnect-summary.js answers
// "which camera, how often, what reason, how long". Three events share a
// disconnectId so a down can be matched to what became of it:
//   down       the moment CameraStream.fail() first ran for an outage
//   up         the picture held for MIN_STABLE_LIVE_MS again; carries downMs,
//              attempts and the backoff delay used
//   abandoned  the stream was closed (page left, camera switched) while the
//              outage was still open
// A "down" with neither an "up" nor an "abandoned" after it is an outage still
// open when the app closed, and the summary reports it as unrecovered rather
// than dropping it. That is why "down" is written immediately and not held
// until recovery: an app that dies mid-outage cannot write anything later.
//
// Same rule as lifecycleLogger.js: logging must never be the thing that
// breaks the app. Every path here swallows its own failure.

const LOG_FILE_NAME = "camera-disconnects.log";
const EVENTS = new Set(["down", "up", "abandoned"]);
const MAX_STRING_LENGTH = 300;
const MOVED_BY = new Set(["frames", "clock", "both"]);

let resolveFolder = null;

// The data folder comes from path.js, which needs Electron, so it is looked up
// on first write instead of at require time - that keeps this module loadable
// (and testable) outside Electron.
function defaultFolder() {
  return require("../path.js").getDataFolderPath();
}

// For tests: point the log somewhere else. Pass null to restore the default.
function setFolderResolver(fn) {
  resolveFolder = typeof fn === "function" ? fn : null;
}

function text(value) {
  if (value == null) return null;
  const s = String(value);
  return s.length > MAX_STRING_LENGTH ? s.slice(0, MAX_STRING_LENGTH) : s;
}

function count(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

// Renderer input is untrusted (a web client can send anything down the
// socket), so only known fields are copied and every one is bounded. The
// timestamp is the server's own clock for the write; the renderer's `at` is
// kept separately as `downAt` because that is when the camera actually went
// down, which for an "up" line is well before the line is written.
function buildLine(room, record, now = new Date()) {
  if (!record || typeof record !== "object" || !EVENTS.has(record.event)) return null;

  const line = {
    ts: now.toISOString(),
    event: record.event,
    disconnectId: text(record.disconnectId),
    room: text(record.room) || text(room && typeof room === "object" ? room.id : room),
    cameraId: text(record.cameraId),
    label: text(record.label),
    source: text(record.source) || "unknown",
    reason: text(record.reason) || "unknown",
    downAt: text(record.downAt),
  };

  if (record.event === "down") {
    line.wasLive = record.wasLive === true;
  } else {
    line.downMs = count(record.downMs);
    line.attempts = count(record.attempts);
    line.lastDelayMs = count(record.lastDelayMs);
    line.failures = count(record.failures);
    // Which signal showed the picture moving again (see progressOf in
    // control_section/cameraStream.js). Only on "up", only known values.
    if (MOVED_BY.has(record.movedBy)) line.movedBy = record.movedBy;
  }
  return line;
}

// Returns true when a line was written. Never throws.
function logDisconnect(room, record) {
  try {
    const line = buildLine(room, record);
    if (!line) return false;

    const folder = (resolveFolder || defaultFolder)();
    if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true });
    fs.appendFileSync(path.join(folder, LOG_FILE_NAME), JSON.stringify(line) + "\n", "utf8");
    return true;
  } catch (error) {
    try {
      console.warn("[camera] Could not write the disconnect log:", error && error.message);
    } catch {
      /* nothing left to try */
    }
    return false;
  }
}

module.exports = { logDisconnect, buildLine, setFolderResolver, LOG_FILE_NAME };
