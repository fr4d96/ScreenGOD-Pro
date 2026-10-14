// One-time seeding of puzzle solutions into a venue's clue files.
//
// Solutions are written on the dev Mac, but data/ never ships, so the venue
// server's clue files have none - and their hints may have been edited there,
// so replacing whole files would throw that work away. Instead the exe carries
// seed/puzzle-solutions.json (made by scripts/export-solutions.js) and this
// adds ONLY the `solution` string to matching sections, once per room.
//
// The rules that keep it safe:
//   - a section that already has a non-empty solution is never overwritten;
//   - nothing but `solution` is touched, and the file is rewritten only when
//     something changed, in the indent and line endings it already had;
//   - a file that does not parse is left alone;
//   - each room is recorded in data/seeded-solutions.json once its file has
//     been handled, so a solution staff delete on purpose is not re-added on
//     the next boot. A room whose folder or file is missing is NOT recorded,
//     so it seeds when it appears.

const fs = require("node:fs");
const path = require("node:path");

// Bump after regenerating the seed with solutions that rooms already seeded
// should receive (it re-runs every room whose marker carries an older number).
const SEED_VERSION = 1;

const MARKER_FILE = "seeded-solutions.json";
// Resolved from __dirname, never from package.json: this works inside the asar.
const SEED_PATH = path.join(__dirname, "..", "seed", "puzzle-solutions.json");

const norm = (s) => String(s == null ? "" : s).trim().toLowerCase();

function readMarker(markerPath) {
  try {
    const m = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    if (m && Array.isArray(m.rooms) && Number(m.seedVersion) >= SEED_VERSION) return m.rooms;
  } catch {
    // Missing or unreadable: nothing is recorded as seeded yet.
  }
  return [];
}

// Temp file in the same folder + rename, so a crash mid-write cannot leave a
// half-written clue file (the same pattern room.js uses for translations).
function writeAtomic(target, text) {
  const tempPath = `${target}.${Date.now()}.part`;
  try {
    fs.writeFileSync(tempPath, text, "utf8");
    fs.renameSync(tempPath, target);
  } catch (err) {
    fs.rmSync(tempPath, { force: true });
    throw err;
  }
}

// Re-serialise the way the file was written: its indent, its line endings, and
// a trailing newline only if it had one.
function serialise(original, data) {
  const indent = (original.match(/^[\[{]\s*?\r?\n([ \t]+)\S/) || [])[1] || 2;
  let text = JSON.stringify(data, null, indent);
  if (/\r?\n$/.test(original)) text += "\n";
  if (original.includes("\r\n")) text = text.replace(/\r?\n/g, "\r\n");
  return text;
}

/**
 * @param {{ dataDir: string, seedPath?: string, log?: (msg: string) => void }} opts
 * @returns {string[]} ids of the rooms that were seeded on this call
 */
function seedSolutions({ dataDir, seedPath = SEED_PATH, log = console.log }) {
  const seed = JSON.parse(fs.readFileSync(seedPath, "utf8"));
  const markerPath = path.join(dataDir, MARKER_FILE);
  const done = new Set(readMarker(markerPath));
  const seededNow = [];

  for (const [roomId, entry] of Object.entries(seed)) {
    if (done.has(roomId)) continue;

    const filePath = path.join(dataDir, "rooms", roomId, entry.file);
    if (!fs.existsSync(filePath)) {
      log(`[solutions] ${roomId}: ${entry.file} not found, skipped`);
      continue;
    }

    let original;
    let data;
    try {
      original = fs.readFileSync(filePath, "utf8");
      data = JSON.parse(original);
    } catch (err) {
      log(`[solutions] ${roomId}: ${entry.file} could not be read (${err.message}), left untouched`);
      continue;
    }
    // Either a bare array of sections or { settings, containers }.
    const containers = Array.isArray(data) ? data : data && data.containers;
    if (!Array.isArray(containers)) {
      log(`[solutions] ${roomId}: ${entry.file} has no sections, left untouched`);
      continue;
    }

    const wanted = new Map(Object.entries(entry.solutions).map(([name, sol]) => [norm(name), sol]));
    const matched = new Set();
    let added = 0;
    let kept = 0;
    for (const c of containers) {
      if (!c || typeof c !== "object") continue;
      const key = norm(c.name);
      if (!wanted.has(key)) continue;
      matched.add(key);
      if (typeof c.solution === "string" && c.solution.trim()) {
        kept++;
      } else {
        c.solution = wanted.get(key);
        added++;
      }
    }

    if (added > 0) {
      try {
        writeAtomic(filePath, serialise(original, data));
      } catch (err) {
        // Not marked, so the next boot tries again.
        log(`[solutions] ${roomId}: could not write ${entry.file} (${err.message})`);
        continue;
      }
    }
    log(
      `[solutions] ${roomId}: added ${added}, kept ${kept} existing, ` +
        `${wanted.size - matched.size} sections unmatched`
    );
    done.add(roomId);
    seededNow.push(roomId);
  }

  if (seededNow.length > 0) {
    writeAtomic(markerPath, JSON.stringify({ seedVersion: SEED_VERSION, rooms: [...done] }, null, 2) + "\n");
  }
  return seededNow;
}

module.exports = { seedSolutions, SEED_VERSION, MARKER_FILE };
