// Seeding puzzle solutions into a venue's clue files, once.
//
// The things that must hold:
//   1. Missing solutions are added, existing ones kept, unmatched names ignored,
//      and nothing but `solution` changes in the file.
//   2. A missing room or file is skipped and NOT recorded, so it seeds later.
//   3. It runs once per room: a second boot does nothing, and a solution staff
//      deleted on purpose is not put back.
//   4. A file that does not parse is never written.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { seedSolutions, MARKER_FILE } = require("../server/seedSolutions.js");

function setup(seed, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seed-solutions-"));
  const seedPath = path.join(dir, "seed.json");
  fs.writeFileSync(seedPath, JSON.stringify(seed));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, "rooms", rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, "rooms", rel), text);
  }
  const logs = [];
  const run = () => seedSolutions({ dataDir: dir, seedPath, log: (m) => logs.push(m) });
  const read = (rel) => JSON.parse(fs.readFileSync(path.join(dir, "rooms", rel), "utf8"));
  const marker = () => JSON.parse(fs.readFileSync(path.join(dir, MARKER_FILE), "utf8"));
  return { dir, run, read, marker, logs };
}

const SEED = { jp: { file: "Jackpot.json", solutions: { "Map": "Do the map", "Safe": "Code 1234" } } };
const clues = (extra) => [
  { uniqueID: 1, name: "Map ", clues: [{ id: 1, text: "hi" }] },
  { uniqueID: 2, name: "safe", clues: [] },
  { uniqueID: 3, name: "Other", clues: [] },
  ...(extra || []),
];

test("adds missing solutions by trimmed, case-insensitive name and touches nothing else", () => {
  const t = setup(SEED, { "jp/Jackpot.json": JSON.stringify(clues(), null, 2) + "\n" });
  assert.deepEqual(t.run(), ["jp"]);
  const after = t.read("jp/Jackpot.json");
  assert.equal(after[0].solution, "Do the map");
  assert.equal(after[1].solution, "Code 1234");
  assert.equal("solution" in after[2], false);
  assert.deepEqual(after[0].clues, [{ id: 1, text: "hi" }]);
  assert.deepEqual(t.marker().rooms, ["jp"]);
  assert.match(t.logs[0], /jp: added 2, kept 0 existing, 0 sections unmatched/);
  // Original formatting survives: 2-space indent and a trailing newline.
  const text = fs.readFileSync(path.join(t.dir, "rooms/jp/Jackpot.json"), "utf8");
  assert.ok(text.endsWith("}\n]\n"));
});

test("keeps an existing solution and reports unmatched seed sections", () => {
  const data = clues();
  data[0].solution = "staff wrote this";
  const t = setup(
    { jp: { file: "Jackpot.json", solutions: { Map: "seed map", Safe: "s", Gone: "x" } } },
    { "jp/Jackpot.json": JSON.stringify(data) }
  );
  t.run();
  const after = t.read("jp/Jackpot.json");
  assert.equal(after[0].solution, "staff wrote this");
  assert.equal(after[1].solution, "s");
  assert.match(t.logs[0], /added 1, kept 1 existing, 1 sections unmatched/);
  // No trailing newline in the original, none added.
  assert.equal(fs.readFileSync(path.join(t.dir, "rooms/jp/Jackpot.json"), "utf8").endsWith("\n"), false);
});

test("a missing room folder or file is skipped and not marked", () => {
  const t = setup(SEED);
  assert.deepEqual(t.run(), []);
  assert.equal(fs.existsSync(path.join(t.dir, MARKER_FILE)), false);

  fs.mkdirSync(path.join(t.dir, "rooms", "jp"), { recursive: true });
  assert.deepEqual(t.run(), []);
  assert.equal(fs.existsSync(path.join(t.dir, MARKER_FILE)), false);

  // Once the file appears it seeds.
  fs.writeFileSync(path.join(t.dir, "rooms/jp/Jackpot.json"), JSON.stringify(clues()));
  assert.deepEqual(t.run(), ["jp"]);
  assert.equal(t.read("jp/Jackpot.json")[0].solution, "Do the map");
});

test("a second run does nothing, and a deleted solution is not re-added", () => {
  const t = setup(SEED, { "jp/Jackpot.json": JSON.stringify(clues()) });
  t.run();
  const after = t.read("jp/Jackpot.json");
  delete after[0].solution;
  fs.writeFileSync(path.join(t.dir, "rooms/jp/Jackpot.json"), JSON.stringify(after));
  const before = fs.readFileSync(path.join(t.dir, "rooms/jp/Jackpot.json"), "utf8");

  assert.deepEqual(t.run(), []);
  assert.equal(fs.readFileSync(path.join(t.dir, "rooms/jp/Jackpot.json"), "utf8"), before);
});

test("malformed JSON is left untouched and not marked", () => {
  const bad = '[{"uniqueID": 1, "name": "Map",';
  const t = setup(SEED, { "jp/Jackpot.json": bad });
  assert.deepEqual(t.run(), []);
  assert.equal(fs.readFileSync(path.join(t.dir, "rooms/jp/Jackpot.json"), "utf8"), bad);
  assert.equal(fs.existsSync(path.join(t.dir, MARKER_FILE)), false);
});
