// Builds and resets the demo's data folder.
//
// demo-data/ is generated on the first demo start from the committed seed in
// seed/demo/, and is the ONLY data folder demo mode ever uses (path.js asks
// dataDir() here; it never returns data/). Electron-free, so
// scripts/demo-reset.js and the tests run it under plain node.

const fs = require("fs");
const path = require("path");

const DEMO_FOLDER_NAME = "demo-data";
const SEED_DIR = path.join(__dirname, "..", "seed", "demo");
// Written last, so a start that died half-way through copying is rebuilt
// rather than treated as finished.
const MARKER = ".demo-seeded";
// Per-machine state that normally lives in Electron's userData folder
// (encrypted credentials, saved settings). Kept INSIDE demo-data so it is
// wiped by a reset and never mixes with the real install's.
const USER_DATA_FOLDER = ".userdata";

// demo-data sits beside where data/ would: the project folder in development,
// the exe's folder when packaged - the same rule path.js uses for data/.
function dataDir(baseDir) {
  return path.join(baseDir, DEMO_FOLDER_NAME);
}

function userDataDir(demoDataDir) {
  return path.join(demoDataDir, USER_DATA_FOLDER);
}

// The reset deletes a folder, so it refuses anything that is not named
// demo-data. That is what stops a wrong argument ever pointing it at data/.
function assertIsDemoFolder(dir) {
  const resolved = path.resolve(dir);
  if (path.basename(resolved) !== DEMO_FOLDER_NAME) {
    throw new Error(`Refusing to touch "${resolved}": the demo data folder must be named ${DEMO_FOLDER_NAME}.`);
  }
  return resolved;
}

function copyRecursive(src, dest) {
  const stats = fs.statSync(src);
  if (stats.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) copyRecursive(path.join(src, entry), path.join(dest, entry));
    return;
  }
  fs.copyFileSync(src, dest);
}

const DAY_MS = 86400000;

function dayNumber(isoDate) {
  const [y, m, d] = isoDate.split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / DAY_MS);
}

function shiftIso(value, deltaDays) {
  if (typeof value !== "string") return value;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return new Date((dayNumber(value) + deltaDays) * DAY_MS).toISOString().slice(0, 10);
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    const time = Date.parse(value);
    return Number.isNaN(time) ? value : new Date(time + deltaDays * DAY_MS).toISOString();
  }
  return value;
}

// The seed's sample games are dated around manifest.referenceDate. Moving
// them all forward by the same number of whole days keeps every relationship
// (hint times, ordering, session ids per day) and makes the newest game
// recent, so the leaderboard never looks abandoned.
function shiftDates(dataDirPath, referenceDate, today = new Date()) {
  const delta = dayNumber(today.toISOString().slice(0, 10)) - dayNumber(referenceDate);
  if (!delta) return 0;

  const stamp = (date) => date.replace(/-/g, "");
  const idMap = new Map();

  const sessionsFile = path.join(dataDirPath, "sessions.json");
  const sessions = JSON.parse(fs.readFileSync(sessionsFile, "utf8"));
  const perDay = new Map();
  for (const session of sessions.sessions) {
    const newDate = shiftIso(session.gameDate, delta);
    const count = (perDay.get(newDate) || 0) + 1;
    perDay.set(newDate, count);
    const newId = `SG-${stamp(newDate)}-${String(count).padStart(4, "0")}`;
    idMap.set(session.sessionId, newId);
    session.sessionId = newId;
    session.gameDate = newDate;
    for (const key of ["sessionCreatedAt", "timerStartedAt", "gameEndedAt"]) {
      session[key] = shiftIso(session[key], delta);
    }
  }
  fs.writeFileSync(sessionsFile, `${JSON.stringify(sessions, null, 2)}\n`, "utf8");

  const hintsFile = path.join(dataDirPath, "hint-events.json");
  const hints = JSON.parse(fs.readFileSync(hintsFile, "utf8"));
  for (const event of hints.hintEvents) {
    event.sessionId = idMap.get(event.sessionId) || event.sessionId;
    event.sentAt = shiftIso(event.sentAt, delta);
  }
  fs.writeFileSync(hintsFile, `${JSON.stringify(hints, null, 2)}\n`, "utf8");

  return delta;
}

function isSeeded(dir) {
  return fs.existsSync(path.join(dir, MARKER));
}

// Builds demo-data/ from the seed when it is missing or unfinished. A folder
// that is already seeded is left exactly as the visitor left it.
// Returns { created: boolean, dir }.
function ensureDemoData({ dir, seedDir = SEED_DIR, today = new Date() } = {}) {
  const target = assertIsDemoFolder(dir);
  if (isSeeded(target)) return { created: false, dir: target };

  if (!fs.existsSync(seedDir)) {
    throw new Error(`The demo seed is missing (${seedDir}). Run "node demo/buildSeed.js" to generate it.`);
  }

  // A half-built folder from an interrupted start would mix old and new.
  fs.rmSync(target, { recursive: true, force: true });
  copyRecursive(seedDir, target);

  let referenceDate = null;
  try {
    referenceDate = JSON.parse(fs.readFileSync(path.join(target, "manifest.json"), "utf8")).referenceDate;
  } catch {
    // No manifest: leave the dates as they are.
  }
  if (referenceDate) shiftDates(target, referenceDate, today);

  fs.mkdirSync(userDataDir(target), { recursive: true });
  fs.writeFileSync(path.join(target, MARKER), `${new Date().toISOString()}\n`, "utf8");
  return { created: true, dir: target };
}

// Throws the demo's data away and builds it again from the seed.
function resetDemoData(options = {}) {
  const target = assertIsDemoFolder(options.dir);
  fs.rmSync(target, { recursive: true, force: true });
  return ensureDemoData({ ...options, dir: target });
}

module.exports = {
  DEMO_FOLDER_NAME,
  SEED_DIR,
  MARKER,
  dataDir,
  userDataDir,
  ensureDemoData,
  resetDemoData,
  shiftDates,
  assertIsDemoFolder,
};
