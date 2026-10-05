// Room.setTheme: the seasonal console theme, and the media it swaps in.
//
// Driven against a real temp room folder, laid out like Jackpot's: a normal
// intro and sound, a Halloween intro and sound, and no Halloween music. The point under test is
// the round trip - turning the theme off has to give back exactly what the
// room had, and must not undo a choice an operator made while it was on.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { Room, ROOM_THEMES } = require("../server/room.js");

// The same shape as localServer's THEME_MEDIA_SLOTS.
const AUDIO = new Set([".mp3", ".wav", ".ogg", ".m4a"]);
const SOUND_NAME = /sound|sfx/i;
const KINDS = {
  video: { extensions: new Set([".mp4"]) },
  music: { extensions: AUDIO, exclude: SOUND_NAME },
  sound: { extensions: AUDIO, require: SOUND_NAME },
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
  return room;
}

test("halloween is a known theme", () => {
  assert.ok(ROOM_THEMES.includes("halloween"));
});

test("turning Halloween on swaps in the Halloween video and sound, and leaves music alone", () => {
  const room = makeRoom();
  const changed = room.setTheme("halloween", KINDS);
  // Music is NOT HalloweenSound.mp3: it is an .mp3 with "halloween" in the
  // name, but "sound" marks it as the sound effect.
  assert.deepEqual(changed, { video: "_NEW Halloween Intro.mp4", sound: "HalloweenSound.mp3" });

  const config = room.loadConfig();
  assert.equal(config.theme, "halloween");
  assert.equal(config.video, "_NEW Halloween Intro.mp4");
  assert.equal(config.music, "Gold Bank.mp3");
  assert.equal(room.toJSON().theme, "halloween");
});

test("turning it off puts the original video and sound back", () => {
  const room = makeRoom();
  room.setTheme("halloween", KINDS);
  const changed = room.setTheme(null, KINDS);
  assert.deepEqual(changed, { video: "Intro.mp4", sound: "cash-register.mp3" });

  const config = room.loadConfig();
  assert.equal(config.theme, null);
  assert.equal(config.video, "Intro.mp4");
  assert.equal(config.sound, "cash-register.mp3");
  assert.deepEqual(config.themeRestore, {});
});

test("a video picked by hand while the theme was on is kept when it goes off", () => {
  const room = makeRoom();
  room.setTheme("halloween", KINDS);
  room.updateConfig("video", "Intro.mp4");
  fs.writeFileSync(path.join(room.folderPath, "Other.mp4"), "");
  room.updateConfig("video", "Other.mp4");

  // The video stays as picked; the sound, untouched, still goes back.
  assert.deepEqual(room.setTheme(null, KINDS), { sound: "cash-register.mp3" });
  assert.equal(room.loadConfig().video, "Other.mp4");
});

test("Halloween music and a Halloween sound in one folder each go to their own slot", () => {
  const room = makeRoom();
  fs.writeFileSync(path.join(room.folderPath, "Halloween Theme.mp3"), "");
  const changed = room.setTheme("halloween", KINDS);
  assert.equal(changed.music, "Halloween Theme.mp3");
  assert.equal(changed.sound, "HalloweenSound.mp3");
});

test("a room with no Halloween files only changes its look", () => {
  const room = makeRoom();
  fs.unlinkSync(path.join(room.folderPath, "_NEW Halloween Intro.mp4"));
  fs.unlinkSync(path.join(room.folderPath, "HalloweenSound.mp3"));
  assert.deepEqual(room.setTheme("halloween", KINDS), {});
  assert.equal(room.loadConfig().video, "Intro.mp4");
  assert.equal(room.loadConfig().theme, "halloween");
});

test("an unknown theme in config reads as no theme", () => {
  const room = makeRoom();
  room.updateConfig("theme", "bogus");
  assert.equal(room.toJSON().theme, null);
});
