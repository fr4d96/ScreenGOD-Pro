#!/usr/bin/env node
//
// Camera soak sampler.
//
// Records what a running ScreenGod costs while MediaMTX ingests every room's
// cameras. Written because the Phase C7 harness was never committed and its
// numbers could not be reproduced - this one is committed so the venue run and
// this one are measured the same way.
//
//   node scripts/camera-soak.js [--minutes 30] [--interval 15] [--out FILE]
//
// Samples the same metrics C7 reported, so results are comparable:
//   MediaMTX RSS/CPU, Electron RSS/CPU (all processes), process count,
//   configured vs ready paths, WebRTC session count, and ingest throughput
//   derived from MediaMTX's own per-path byte counters.
//
// Reads the Control API on loopback, where auth grants full local access.
// Safe to run against a live system: it only reads.

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const API = "http://127.0.0.1:9997";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const MINUTES = Number(arg("minutes", 30));
const INTERVAL_S = Number(arg("interval", 15));
const OUT = arg("out", path.join(process.cwd(), `camera-soak-${Date.now()}.csv`));

async function api(endpoint) {
  try {
    const res = await fetch(`${API}${endpoint}`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null; // MediaMTX not up yet, or endpoint absent on this version
  }
}

// One ps call, parsed per process family. RSS in KB, CPU as a percentage.
function processStats() {
  let out = "";
  try {
    out = execFileSync("ps", ["-axo", "pid=,rss=,pcpu=,comm="], { encoding: "utf8" });
  } catch {
    return { mediamtx: null, electron: null, electronProcs: 0 };
  }

  const acc = {
    mediamtx: { rss: 0, cpu: 0, n: 0 },
    electron: { rss: 0, cpu: 0, n: 0 },
  };

  for (const line of out.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/);
    if (!m) continue;
    const [, , rss, cpu, comm] = m;
    const name = comm.toLowerCase();

    // Only this project's processes - not another Electron app on the machine.
    if (name.includes("mediamtx")) {
      acc.mediamtx.rss += Number(rss);
      acc.mediamtx.cpu += Number(cpu);
      acc.mediamtx.n += 1;
    } else if (name.includes("screengod") || name.includes("/electron")) {
      acc.electron.rss += Number(rss);
      acc.electron.cpu += Number(cpu);
      acc.electron.n += 1;
    }
  }

  return {
    mediamtx: acc.mediamtx.n ? acc.mediamtx : null,
    electron: acc.electron.n ? acc.electron : null,
    electronProcs: acc.electron.n,
  };
}

const HEADERS = [
  "iso", "elapsed_s",
  "paths_configured", "paths_ready",
  "webrtc_sessions", "rtsp_conns",
  "mediamtx_rss_mb", "mediamtx_cpu_pct",
  "electron_rss_mb", "electron_cpu_pct", "electron_procs",
  "ingest_kib_s",
];

let previous = null;
const rows = [];

async function sample(startedAt) {
  const now = Date.now();
  const paths = await api("/v3/paths/list");
  const webrtc = await api("/v3/webrtcsessions/list");
  const rtsp = await api("/v3/rtspconns/list");
  const ps = processStats();

  let ready = 0;
  let bytes = 0;
  if (paths && Array.isArray(paths.items)) {
    for (const item of paths.items) {
      if (item.ready) ready += 1;
      bytes += Number(item.bytesReceived || 0);
    }
  }

  // Throughput from MediaMTX's own counters rather than interface stats, so
  // other traffic on the machine cannot contaminate it.
  let ingest = "";
  if (previous && bytes >= previous.bytes) {
    const seconds = (now - previous.at) / 1000;
    if (seconds > 0) ingest = ((bytes - previous.bytes) / seconds / 1024).toFixed(1);
  }
  previous = { at: now, bytes };

  const row = {
    iso: new Date(now).toISOString(),
    elapsed_s: Math.round((now - startedAt) / 1000),
    paths_configured: paths && paths.items ? paths.items.length : "",
    paths_ready: paths && paths.items ? ready : "",
    webrtc_sessions: webrtc && webrtc.items ? webrtc.items.length : "",
    rtsp_conns: rtsp && rtsp.items ? rtsp.items.length : "",
    mediamtx_rss_mb: ps.mediamtx ? (ps.mediamtx.rss / 1024).toFixed(1) : "",
    mediamtx_cpu_pct: ps.mediamtx ? ps.mediamtx.cpu.toFixed(1) : "",
    electron_rss_mb: ps.electron ? (ps.electron.rss / 1024).toFixed(1) : "",
    electron_cpu_pct: ps.electron ? ps.electron.cpu.toFixed(1) : "",
    electron_procs: ps.electronProcs,
    ingest_kib_s: ingest,
  };

  rows.push(row);
  fs.appendFileSync(OUT, HEADERS.map((h) => row[h]).join(",") + "\n");
  return row;
}

// Least-squares slope, so "is memory climbing?" is answered by the trend rather
// than by eyeballing the first and last sample.
function slopePerHour(values) {
  const points = values
    .map((v, i) => [i, Number(v)])
    .filter(([, v]) => Number.isFinite(v));
  if (points.length < 3) return null;

  const n = points.length;
  const sx = points.reduce((a, [x]) => a + x, 0);
  const sy = points.reduce((a, [, y]) => a + y, 0);
  const sxy = points.reduce((a, [x, y]) => a + x * y, 0);
  const sxx = points.reduce((a, [x]) => a + x * x, 0);
  const denom = n * sxx - sx * sx;
  if (denom === 0) return null;

  const perSample = (n * sxy - sx * sy) / denom;
  return perSample * (3600 / INTERVAL_S);
}

function summarise() {
  if (rows.length < 2) return console.log("\nNot enough samples for a summary.");

  const first = rows[0];
  const last = rows[rows.length - 1];
  const num = (key) => rows.map((r) => r[key]);
  const avg = (key) => {
    const v = num(key).map(Number).filter(Number.isFinite);
    return v.length ? (v.reduce((a, b) => a + b, 0) / v.length).toFixed(1) : "-";
  };

  console.log(`\n${"=".repeat(64)}`);
  console.log(`Samples ${rows.length} over ${last.elapsed_s}s   ->  ${OUT}`);
  console.log("=".repeat(64));
  console.log(`paths configured / ready   ${last.paths_configured} / ${last.paths_ready}`);
  console.log(`ingest                     avg ${avg("ingest_kib_s")} KiB/s`);
  console.log(`MediaMTX CPU               avg ${avg("mediamtx_cpu_pct")}%`);
  console.log(`Electron CPU               avg ${avg("electron_cpu_pct")}%  (${last.electron_procs} procs)`);
  console.log(`MediaMTX RSS               ${first.mediamtx_rss_mb} -> ${last.mediamtx_rss_mb} MB`);
  console.log(`Electron RSS               ${first.electron_rss_mb} -> ${last.electron_rss_mb} MB`);

  const mediamtxSlope = slopePerHour(num("mediamtx_rss_mb"));
  const electronSlope = slopePerHour(num("electron_rss_mb"));
  if (mediamtxSlope !== null) console.log(`MediaMTX RSS trend         ${mediamtxSlope >= 0 ? "+" : ""}${mediamtxSlope.toFixed(1)} MB/hour`);
  if (electronSlope !== null) console.log(`Electron RSS trend         ${electronSlope >= 0 ? "+" : ""}${electronSlope.toFixed(1)} MB/hour`);

  console.log(
    "\nA trend is only meaningful over hours. A short run cannot separate a\n" +
      "plateau from a slow leak - see CAMERA_PLAN.md's C7 entry, which hit\n" +
      "exactly this limit."
  );
}

(async () => {
  fs.writeFileSync(OUT, HEADERS.join(",") + "\n");

  const startedAt = Date.now();
  const endAt = startedAt + MINUTES * 60 * 1000;
  console.log(`Sampling every ${INTERVAL_S}s for ${MINUTES} min -> ${OUT}`);
  console.log("Ctrl-C stops early and still prints the summary.\n");

  process.on("SIGINT", () => {
    summarise();
    process.exit(0);
  });

  while (Date.now() < endAt) {
    const row = await sample(startedAt);
    console.log(
      `  ${String(row.elapsed_s).padStart(5)}s  ready ${row.paths_ready}/${row.paths_configured}` +
        `  ingest ${String(row.ingest_kib_s).padStart(7)} KiB/s` +
        `  mtx ${row.mediamtx_cpu_pct}% ${row.mediamtx_rss_mb}MB` +
        `  elec ${row.electron_cpu_pct}% ${row.electron_rss_mb}MB` +
        `  sessions ${row.webrtc_sessions}`
    );
    await new Promise((r) => setTimeout(r, INTERVAL_S * 1000));
  }

  summarise();
})();
