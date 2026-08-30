// Stage 1 config tests: officialDurationSeconds defaults to 3600 and no
// existing key is ever disturbed.
//
// fileManager.js resolves the data folder through path.js, which reaches into
// Electron's `app` at require time. To exercise it under plain `node --test`
// we seed the module cache with a minimal fake `electron` before requiring it.
// That is the only stub in this suite - fileManager itself is the real thing.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const appRoot = path.join(__dirname, "..");
const tempAppRoot = fs.mkdtempSync(path.join(os.tmpdir(), "screengod-config-"));
const dataFolderPath = path.join(tempAppRoot, "data");
const configFilePath = path.join(dataFolderPath, "config.json");

const electronId = require.resolve("electron", { paths: [appRoot] });
require.cache[electronId] = new Module(electronId, null);
require.cache[electronId].filename = electronId;
require.cache[electronId].loaded = true;
require.cache[electronId].exports = {
  app: { isPackaged: false, getAppPath: () => tempAppRoot },
};

const fileManager = require("../fileManager.js");

function writeConfig(value) {
  fs.mkdirSync(dataFolderPath, { recursive: true });
  fs.writeFileSync(configFilePath, JSON.stringify(value, null, 2));
}

test("getOfficialDurationSeconds defaults to 3600 when config.json is absent", () => {
  if (fs.existsSync(configFilePath)) fs.rmSync(configFilePath);
  assert.equal(fileManager.DEFAULT_OFFICIAL_DURATION_SECONDS, 3600);
  assert.equal(fileManager.getOfficialDurationSeconds(), 3600);
});

test("getOfficialDurationSeconds defaults to 3600 when the key is missing", () => {
  writeConfig({ lastOpenedFile: "clues.json" });
  assert.equal(fileManager.getOfficialDurationSeconds(), 3600);
});

test("getOfficialDurationSeconds returns a configured value", () => {
  writeConfig({ lastOpenedFile: "clues.json", officialDurationSeconds: 4500 });
  assert.equal(fileManager.getOfficialDurationSeconds(), 4500);
});

test("a nonsensical configured value falls back to the default", () => {
  for (const bad of [0, -1, "sixty", null, ""]) {
    writeConfig({ officialDurationSeconds: bad });
    assert.equal(fileManager.getOfficialDurationSeconds(), 3600, `for ${JSON.stringify(bad)}`);
  }
});

test("ensureConfigDefaults writes the default without disturbing other keys", () => {
  writeConfig({ lastOpenedFile: "clues.json", wallpaper: "bg.png", volume: 0.4 });

  assert.equal(fileManager.ensureConfigDefaults(), 3600);

  const config = JSON.parse(fs.readFileSync(configFilePath, "utf8"));
  assert.deepEqual(config, {
    lastOpenedFile: "clues.json",
    wallpaper: "bg.png",
    volume: 0.4,
    officialDurationSeconds: 3600,
  });
});

test("ensureConfigDefaults leaves an existing value alone", () => {
  writeConfig({ officialDurationSeconds: 5400 });
  assert.equal(fileManager.ensureConfigDefaults(), 5400);
  assert.equal(
    JSON.parse(fs.readFileSync(configFilePath, "utf8")).officialDurationSeconds,
    5400
  );
});

test("setOfficialDurationSeconds persists and validates", () => {
  writeConfig({ lastOpenedFile: "clues.json" });
  fileManager.setOfficialDurationSeconds(2700);

  const config = JSON.parse(fs.readFileSync(configFilePath, "utf8"));
  assert.equal(config.officialDurationSeconds, 2700);
  assert.equal(config.lastOpenedFile, "clues.json");

  assert.throws(() => fileManager.setOfficialDurationSeconds(0));
  assert.throws(() => fileManager.setOfficialDurationSeconds("an hour"));
});

test.after(() => {
  fs.rmSync(tempAppRoot, { recursive: true, force: true });
});
