// Regenerates seed/puzzle-solutions.json from the clue files on THIS machine.
//
//   node scripts/export-solutions.js
//
// seed/puzzle-solutions.json is what ships in the exe; server/seedSolutions.js
// copies those solutions into a venue's clue files once. data/ never ships, so
// the dev Mac is where solutions get written and this is how they travel.
// Re-run it after editing solutions here, and bump SEED_VERSION in
// server/seedSolutions.js if rooms that were already seeded should get them again.
//
// Only sections that have a non-empty `solution` are exported, keyed by the
// section name TRIMMED (the files carry stray trailing spaces). Add a room by
// adding its id and clue file name to ROOMS below.

const fs = require("node:fs");
const path = require("node:path");

const ROOMS = {
  "gh-gold-heist-in-the-gold-rush": "Gold Heist.json",
  "jp-jackpot-in-the-miner-s-cottage": "Jackpot.json",
  "pow-murder-in-the-prince-of-wales-hotel-2": "Prince of Wales.json",
};

const appRoot = path.join(__dirname, "..");
const out = {};

for (const [roomId, file] of Object.entries(ROOMS)) {
  const full = path.join(appRoot, "data", "rooms", roomId, file);
  const data = JSON.parse(fs.readFileSync(full, "utf8"));
  const containers = Array.isArray(data) ? data : data.containers;
  const solutions = {};
  for (const c of containers) {
    if (typeof c.solution === "string" && c.solution.trim()) {
      solutions[String(c.name).trim()] = c.solution;
    }
  }
  out[roomId] = { file, solutions };
  console.log(`${roomId}: ${Object.keys(solutions).length} sections`);
}

const target = path.join(appRoot, "seed", "puzzle-solutions.json");
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, JSON.stringify(out, null, 2) + "\n", "utf8");
console.log(`Wrote ${target}`);
