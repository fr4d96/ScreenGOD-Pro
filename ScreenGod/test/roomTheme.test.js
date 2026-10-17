// A clue file's settings record: the console theme, video, sound and music that
// come with a clue set (Room.applyClueFileSettings, server/roomTheme.js).
//
// Driven against a real temp room folder laid out like Jackpot's: a normal
// intro and sound, a Halloween intro and sound, and no Halloween music. The
// point under test is the round trip - assigning a plain clue file again has
// to give back exactly what the room had, and must not undo a choice an
// operator made in between.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { Room, ROOM_THEMES, parseClueFile } = require("../server/room.js");
const roomTheme = require("../server/roomTheme.js");

const SLOTS = roomTheme.THEME_MEDIA_SLOTS;

const CONTAINERS = [{ uniqueID: 1, name: "60-50 Skeleton Heads", clues: [] }];
const RECORD = {
  theme: "halloween",
  video: "_NEW Halloween Intro.mp4",
  sound: "HalloweenSound.mp3",
};

function makeRoom() {
  const folderPath = fs.mkdtempSync(path.join(os.tmpdir(), "room-theme-"));
  for (const name of [
    "Intro.mp4",
    "_NEW Halloween Intro.mp4",
    "Gold Bank.mp3",
    "cash-register.mp3",
    "HalloweenSound.mp3",
  ]) {
    fs.writeFileSync(path.join(folderPath, name), "");
  }
  const room = new Room({ id: "jp", name: "JP", folderPath });
  room.saveConfig({ video: "Intro.mp4", music: "Gold Bank.mp3", sound: "cash-register.mp3" });
  writeClueFile(room, "Halloween.json", { settings: RECORD, containers: CONTAINERS });
  writeClueFile(room, "Normal.json", CONTAINERS);
  return room;
}

function writeClueFile(room, name, content) {
  fs.writeFileSync(path.join(room.folderPath, name), JSON.stringify(content));
}

function readOnDisk(room, name) {
  return JSON.parse(fs.readFileSync(path.join(room.folderPath, name), "utf8"));
}

function assign(room, name) {
  room.updateConfig("lastOpenedFile", name);
  return room.applyClueFileSettings(SLOTS);
}

test("halloween is a known theme", () => {
  assert.ok(ROOM_THEMES.includes("halloween"));
});

// ---- the file format ----------------------------------------------------------

test("both clue file shapes parse to the same containers", () => {
  assert.deepEqual(parseClueFile(JSON.stringify(CONTAINERS)), { containers: CONTAINERS, settings: null });
  assert.deepEqual(parseClueFile(JSON.stringify({ settings: RECORD, containers: CONTAINERS })), {
    containers: CONTAINERS,
    settings: RECORD,
  });
  assert.deepEqual(parseClueFile(""), { containers: [], settings: null });
  assert.throws(() => parseClueFile('{"nope": 1}'));
});

test("a clue file with a record reads as plain containers to the consoles", () => {
  const room = makeRoom();
  room.updateConfig("lastOpenedFile", "Halloween.json");
  assert.deepEqual(room.readClues(), CONTAINERS);
  assert.deepEqual(room.clueFileSettings(), RECORD);
});

test("saving hints keeps the clue file's record", () => {
  const room = makeRoom();
  room.updateConfig("lastOpenedFile", "Halloween.json");
  const edited = [{ ...CONTAINERS[0], name: "Edited" }];
  room.saveClues(edited);
  assert.deepEqual(readOnDisk(room, "Halloween.json"), { settings: RECORD, containers: edited });
});

test("saving a plain clue file keeps it a plain list", () => {
  const room = makeRoom();
  room.updateConfig("lastOpenedFile", "Normal.json");
  room.saveClues(CONTAINERS);
  assert.ok(Array.isArray(readOnDisk(room, "Normal.json")));
});

// ---- assigning ------------------------------------------------------------------

test("assigning the Halloween clue file switches theme, video and sound to what it names", () => {
  const room = makeRoom();
  const result = assign(room, "Halloween.json");
  assert.equal(result.theme, "halloween");
  assert.deepEqual(result.changed, { video: "_NEW Halloween Intro.mp4", sound: "HalloweenSound.mp3" });
  assert.deepEqual(result.missing, []);

  const config = room.loadConfig();
  assert.equal(config.theme, "halloween");
  assert.equal(config.music, "Gold Bank.mp3");
  assert.equal(room.toJSON().theme, "halloween");
});

test("assigning the normal clue file again puts everything back", () => {
  const room = makeRoom();
  assign(room, "Halloween.json");
  const result = assign(room, "Normal.json");
  assert.equal(result.theme, null);
  assert.deepEqual(result.changed, { video: "Intro.mp4", sound: "cash-register.mp3" });

  const config = room.loadConfig();
  assert.equal(config.theme, null);
  assert.equal(config.video, "Intro.mp4");
  assert.equal(config.sound, "cash-register.mp3");
  assert.deepEqual(config.themeRestore, {});
});

test("assigning the Halloween file twice does not lose the original video", () => {
  const room = makeRoom();
  assign(room, "Halloween.json");
  assign(room, "Halloween.json");
  assign(room, "Normal.json");
  assert.equal(room.loadConfig().video, "Intro.mp4");
});

test("a video picked by hand in between is kept when the normal file comes back", () => {
  const room = makeRoom();
  assign(room, "Halloween.json");
  fs.writeFileSync(path.join(room.folderPath, "Other.mp4"), "");
  room.updateConfig("video", "Other.mp4");

  // The video stays as picked; the sound, untouched, still goes back.
  assert.deepEqual(assign(room, "Normal.json").changed, { sound: "cash-register.mp3" });
  assert.equal(room.loadConfig().video, "Other.mp4");
});

test("a record naming a file the room folder lacks reports it and leaves that slot alone", () => {
  const room = makeRoom();
  writeClueFile(room, "Broken.json", {
    settings: { theme: "halloween", video: "Not There.mp4", sound: "HalloweenSound.mp3" },
    containers: CONTAINERS,
  });
  const result = assign(room, "Broken.json");
  assert.deepEqual(result.missing, ["Not There.mp4"]);
  assert.deepEqual(result.changed, { sound: "HalloweenSound.mp3" });
  assert.equal(room.loadConfig().video, "Intro.mp4");
});

test("a plain clue file in a room that never had a record changes nothing", () => {
  const room = makeRoom();
  assert.equal(assign(room, "Normal.json"), null);
});

test("an unknown theme in config reads as no theme", () => {
  const room = makeRoom();
  room.updateConfig("theme", "bogus");
  assert.equal(room.toJSON().theme, null);
});

// ---- editing and creating from the Rooms page -------------------------------------

test("setClueFileSettings writes a record and leaves the hints alone", () => {
  const room = makeRoom();
  room.setClueFileSettings("Normal.json", { theme: "halloween" });
  assert.deepEqual(readOnDisk(room, "Normal.json"), { settings: { theme: "halloween" }, containers: CONTAINERS });
});

test("clearing a record turns the file back into a plain list", () => {
  const room = makeRoom();
  room.setClueFileSettings("Halloween.json", null);
  assert.deepEqual(readOnDisk(room, "Halloween.json"), CONTAINERS);
});

test("createClueFile copies hints, adds the record, and refuses to overwrite", () => {
  const room = makeRoom();
  room.createClueFile("Copy.json", CONTAINERS, RECORD);
  assert.deepEqual(readOnDisk(room, "Copy.json"), { settings: RECORD, containers: CONTAINERS });
  assert.throws(() => room.createClueFile("Copy.json", []));

  room.createClueFile("Empty.json");
  assert.deepEqual(readOnDisk(room, "Empty.json"), []);
});

test("the settings form offers the room folder's files for each slot", () => {
  const room = makeRoom();
  const { themes, media } = roomTheme.settingsChoices(room);
  assert.deepEqual(themes, ROOM_THEMES);
  assert.deepEqual(media.video, ["_NEW Halloween Intro.mp4", "Intro.mp4"]);
  assert.ok(media.sound.includes("HalloweenSound.mp3"));
  assert.ok(media.music.includes("Gold Bank.mp3"));
});

test("normaliseSettings drops blanks and refuses unknown themes or files", () => {
  const room = makeRoom();
  assert.deepEqual(
    roomTheme.normaliseSettings(room, { theme: "halloween", video: "", sound: "HalloweenSound.mp3", music: "" }),
    { settings: { theme: "halloween", sound: "HalloweenSound.mp3" } }
  );
  assert.deepEqual(roomTheme.normaliseSettings(room, { theme: "", video: "" }), { settings: null });
  assert.ok(roomTheme.normaliseSettings(room, { theme: "christmas" }).error);
  assert.ok(roomTheme.normaliseSettings(room, { video: "Not There.mp4" }).error);
  assert.ok(roomTheme.normaliseSettings(room, { video: "HalloweenSound.mp3" }).error);
});

// ---- the theme colour ------------------------------------------------------------

test("a record's theme colour goes onto the room, and the next plain file clears it", () => {
  const room = makeRoom();
  writeClueFile(room, "Green Halloween.json", {
    settings: { theme: "halloween", accent: "#4CAF50" },
    containers: CONTAINERS,
  });

  const on = assign(room, "Green Halloween.json");
  assert.equal(on.accent, "#4caf50");
  assert.equal(room.toJSON().accent, "#4caf50");
  assert.equal(room.toJSON().theme, "halloween");

  const off = assign(room, "Normal.json");
  assert.equal(off.accent, null);
  assert.equal(room.toJSON().accent, null);
});

test("a colour on its own, with no theme, is a record too", () => {
  const room = makeRoom();
  writeClueFile(room, "Blue.json", { settings: { accent: "#3d8fe0" }, containers: CONTAINERS });
  const result = assign(room, "Blue.json");
  assert.equal(result.theme, null);
  assert.equal(result.accent, "#3d8fe0");
});

test("a malformed colour in a record reads as none", () => {
  const room = makeRoom();
  writeClueFile(room, "Odd.json", { settings: { accent: "orange" }, containers: CONTAINERS });
  assert.equal(assign(room, "Odd.json").accent, null);
  room.updateConfig("accent", "red; background: url(x)");
  assert.equal(room.toJSON().accent, null);
});

test("normaliseSettings keeps a #rrggbb colour and refuses anything else", () => {
  const room = makeRoom();
  assert.deepEqual(roomTheme.normaliseSettings(room, { accent: "#FF7F1F" }), { settings: { accent: "#ff7f1f" } });
  assert.deepEqual(roomTheme.normaliseSettings(room, { accent: "" }), { settings: null });
  assert.ok(roomTheme.normaliseSettings(room, { accent: "orange" }).error);
  assert.ok(roomTheme.normaliseSettings(room, { accent: "#fff" }).error);
});

// ---- the dock figure ---------------------------------------------------------------

test("a record's dock figure goes onto the room, and the next plain file clears it", () => {
  const room = makeRoom();
  writeClueFile(room, "Zombie Jackpot.json", { settings: { figure: "zombie" }, containers: CONTAINERS });

  const on = assign(room, "Zombie Jackpot.json");
  assert.equal(on.figure, "zombie");
  assert.equal(on.theme, null);
  assert.equal(room.toJSON().figure, "zombie");

  const off = assign(room, "Normal.json");
  assert.equal(off.figure, null);
  assert.equal(room.toJSON().figure, null);
});

test("an unknown figure in a record or config reads as the theme's own", () => {
  const room = makeRoom();
  writeClueFile(room, "Odd.json", { settings: { figure: "dragon" }, containers: CONTAINERS });
  assert.equal(assign(room, "Odd.json").figure, null);
  room.updateConfig("figure", "dragon");
  assert.equal(room.toJSON().figure, null);
});

test("normaliseSettings keeps a known figure and refuses anything else", () => {
  const room = makeRoom();
  assert.deepEqual(roomTheme.normaliseSettings(room, { figure: "none" }), { settings: { figure: "none" } });
  assert.deepEqual(roomTheme.normaliseSettings(room, { figure: "" }), { settings: null });
  assert.ok(roomTheme.normaliseSettings(room, { figure: "dragon" }).error);
  assert.deepEqual(roomTheme.settingsChoices(room).figures, ["miner", "zombie", "none"]);
});

test("the console derives a readable family - accent and backgrounds - from one colour", () => {
  global.window = {};
  require("../control_section/accentColor.js");
  const gold = window.accentPalette("#d6a84c");
  assert.equal(gold["--accent"], "#d6a84c");
  assert.equal(gold["--accent-rgb"], "214, 168, 76");
  // Dark ink on a light fill, white on a dark one.
  assert.equal(gold["--on-accent"], "#1a1208");
  assert.equal(window.accentPalette("#3d8fe0")["--on-accent"], "#ffffff");

  // The backgrounds take the colour too, and stay readable: the console's
  // light text on every panel surface, and dark ink on the hint cards, keep
  // well above WCAG AA (4.5:1) for every preset.
  const luminance = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    const lin = (c) => ((c /= 255) <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  };
  const contrast = (a, b) => {
    const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  };
  for (const preset of ["#d6a84c", "#ff7f1f", "#e04848", "#4caf50", "#2bb5a8", "#3d8fe0", "#9b6be0", "#e05aa0", "#b8c0cc"]) {
    const palette = window.accentPalette(preset);
    for (const surface of ["--bg", "--surface-1", "--surface-2", "--surface-3", "--surface-4", "--surface-5"]) {
      assert.ok(contrast("#f3ebdb", palette[surface]) >= 4.5, `${preset} ${surface}`);
    }
    assert.ok(contrast("#1d170f", palette["--paper"]) >= 4.5, `${preset} --paper`);
  }
  assert.notEqual(window.accentPalette("#3d8fe0")["--surface-2"], window.accentPalette("#e04848")["--surface-2"]);
  delete global.window;
});

// ---- background and Special effects (which brings Mine lights) -----------------

test("a record switches the background and Special effects, and a plain file puts them back", () => {
  const room = makeRoom();
  fs.writeFileSync(path.join(room.folderPath, "Halloween.jpg"), "");
  fs.writeFileSync(path.join(room.folderPath, "Normal.jpg"), "");
  room.updateConfig("wallpaper", "Normal.jpg");
  writeClueFile(room, "Spooky.json", {
    settings: { wallpaper: "Halloween.jpg", special_effects: true },
    containers: CONTAINERS,
  });

  const applied = assign(room, "Spooky.json");
  assert.deepEqual(applied.changed, { special_effects: true, wallpaper: "Halloween.jpg" });
  let config = room.loadConfig();
  assert.equal(config.wallpaper, "Halloween.jpg");
  assert.equal(config.special_effects, true);

  assign(room, "Normal.json");
  config = room.loadConfig();
  assert.equal(config.wallpaper, "Normal.jpg");
  assert.equal(config.special_effects, false);
});

test("a record can switch Special effects off, and the next file turns it back on", () => {
  const room = makeRoom();
  room.updateConfig("special_effects", true);
  writeClueFile(room, "Quiet.json", { settings: { special_effects: false }, containers: CONTAINERS });

  assert.deepEqual(assign(room, "Quiet.json").changed, { special_effects: false });
  assert.equal(room.loadConfig().special_effects, false);
  assert.deepEqual(assign(room, "Normal.json").changed, { special_effects: true });
});

test("the form's on/off/blank switch is checked and kept as true/false", () => {
  const room = makeRoom();
  fs.writeFileSync(path.join(room.folderPath, "Halloween.jpg"), "");
  assert.deepEqual(roomTheme.normaliseSettings(room, { special_effects: "on", wallpaper: "Halloween.jpg" }), {
    settings: { wallpaper: "Halloween.jpg", special_effects: true },
  });
  assert.deepEqual(roomTheme.normaliseSettings(room, { special_effects: "off" }), {
    settings: { special_effects: false },
  });
  assert.deepEqual(roomTheme.normaliseSettings(room, { special_effects: "" }), { settings: null });
  assert.ok(roomTheme.normaliseSettings(room, { special_effects: "maybe" }).error);
  assert.ok(roomTheme.normaliseSettings(room, { wallpaper: "Intro.mp4" }).error);
  assert.deepEqual(roomTheme.settingsChoices(room).media.wallpaper, ["Halloween.jpg"]);
});
