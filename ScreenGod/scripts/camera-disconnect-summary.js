#!/usr/bin/env node
//
// Camera disconnect summary.
//
// Reads data/camera-disconnects.log (written by camera/cameraDisconnectLog.js,
// one JSON object per line) and prints, per camera: how many times it went
// down, total downtime, median and longest outage, and a breakdown by reason.
// Written to answer "are these disconnects fixable?" - one camera dominating
// points at that camera or its cable, one reason dominating points at a
// setting (a stall watchdog, an ICE timeout), an even spread points at the
// network.
//
//   node scripts/camera-disconnect-summary.js [--file PATH]
//
// Default file: data/camera-disconnects.log under the current directory.
// Read-only: it never writes or truncates the log.
//
// An outage is a "down" line matched to an "up" or "abandoned" line by
// disconnectId. A "down" with neither is reported as UNRECOVERED - the app was
// closed (or crashed) while the camera was still down - and counted with no
// duration, because how long it stayed down is genuinely unknown.

const fs = require("fs");
const path = require("path");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const FILE = arg("file", path.join(process.cwd(), "data", "camera-disconnects.log"));

let raw;
try {
  raw = fs.readFileSync(FILE, "utf8");
} catch (error) {
  console.error(`Could not read ${FILE}: ${error.message}`);
  process.exit(1);
}

const downs = new Map();   // disconnectId -> down line
const ends = new Map();    // disconnectId -> up / abandoned line
let skipped = 0;

for (const text of raw.split("\n")) {
  if (!text.trim()) continue;
  let line;
  try {
    line = JSON.parse(text);
  } catch {
    skipped += 1; // a torn last line from a crash is expected, not fatal
    continue;
  }
  if (!line || !line.disconnectId) { skipped += 1; continue; }
  if (line.event === "down") downs.set(line.disconnectId, line);
  else if (line.event === "up" || line.event === "abandoned") ends.set(line.disconnectId, line);
}

const cameras = new Map();
for (const [id, down] of downs) {
  const key = `${down.room || "?"} / ${down.cameraId || down.label || "?"}`;
  if (!cameras.has(key)) cameras.set(key, { outages: [], reasons: new Map(), unrecovered: 0, abandoned: 0 });
  const cam = cameras.get(key);
  cam.reasons.set(down.reason || "unknown", (cam.reasons.get(down.reason || "unknown") || 0) + 1);

  const end = ends.get(id);
  if (!end) cam.unrecovered += 1;
  else if (end.event === "abandoned") cam.abandoned += 1;
  else if (Number.isFinite(end.downMs)) cam.outages.push(end.downMs);
}

function sum(map) {
  return [...map.values()].reduce((a, b) => a + b, 0);
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function fmt(ms) {
  if (ms == null || !Number.isFinite(ms)) return "-";
  return ms < 10000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

if (cameras.size === 0) {
  console.log(`No disconnects in ${FILE}.`);
} else {
  for (const [key, cam] of [...cameras].sort((a, b) => sum(b[1].reasons) - sum(a[1].reasons))) {
    const total = sum(cam.reasons);
    console.log(`${key}: ${total} disconnect${total === 1 ? "" : "s"}`);
    console.log(
      `  downtime ${fmt(cam.outages.reduce((a, b) => a + b, 0))} over ${cam.outages.length} recovered` +
        (cam.outages.length ? `, median ${fmt(median(cam.outages))}, longest ${fmt(Math.max(...cam.outages))}` : "")
    );
    if (cam.unrecovered) console.log(`  UNRECOVERED: ${cam.unrecovered} (still down when the app closed)`);
    if (cam.abandoned) console.log(`  abandoned: ${cam.abandoned} (stream closed mid-outage, recovery unknown)`);
    for (const [reason, n] of [...cam.reasons].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${String(n).padStart(4)}  ${reason}`);
    }
  }
}
if (skipped) console.log(`\n${skipped} unreadable line(s) skipped.`);
