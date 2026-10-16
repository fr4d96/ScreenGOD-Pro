const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  SOUND_EFFECTS,
  ROOM_LOCKED_CHANNELS,
  ADMIN_ONLY_CHANNELS,
  sfxToggle,
  sfxState,
} = require("../server/localServer.js");
const displayHub = require("../server/displayHub.js");

function fakeRoom(displays = 1) {
  const sent = [];
  const room = {
    displayClients: new Set(Array.from({ length: displays }, (_, i) => ({ send: (m) => sent.push(JSON.parse(m)), readyState: 1, i }))),
    previewClients: new Set(),
    loadConfig: () => ({ special_effects: true }),
  };
  return { room, sent };
}

test("the sound files ship in assets/sfx", () => {
  for (const file of Object.values(SOUND_EFFECTS)) {
    assert.ok(fs.existsSync(path.join(__dirname, "..", "assets", "sfx", file)), file);
  }
});

test("play and stop track state per room and tell the display", () => {
  const { room } = fakeRoom();
  const calls = [];
  const original = displayHub.toDisplay;
  displayHub.toDisplay = (channel, data) => calls.push([channel, data]);
  try {
    assert.deepEqual(sfxToggle(room, "knocking", "play").playing, ["knocking"]);
    assert.deepEqual(sfxToggle(room, "ghostMoan", "play").playing, ["ghostMoan"]);
    assert.deepEqual(sfxToggle(room, "ghostMoan", "stop").playing, []);
    assert.deepEqual(sfxState(fakeRoom().room).playing, []);
    assert.deepEqual(calls[0], ["sfx", { action: "play", name: "knocking", url: "/assets/sfx/Knocking.mp3" }]);
    assert.deepEqual(calls[1], ["sfx", { action: "stop", name: "knocking" }]);
    assert.deepEqual(calls[3], ["sfx", { action: "stop", name: "ghostMoan" }]);
  } finally {
    displayHub.toDisplay = original;
  }
});

test("only the four known names are accepted, never a path", () => {
  const { room } = fakeRoom();
  for (const name of ["../../.env", "Knocking.mp3", "__proto__", "toString", undefined]) {
    assert.throws(() => sfxToggle(room, name, "play"), /not one of the room's sound effects/);
  }
});

test("playing with no display connected is refused with a message for the GM", () => {
  const { room } = fakeRoom(0);
  assert.throws(() => sfxToggle(room, "scratching", "play"), /room display is not connected/);
  assert.deepEqual(sfxState(room).playing, []);
});

test("a display that went away shows nothing playing", () => {
  const { room } = fakeRoom();
  const original = displayHub.toDisplay;
  displayHub.toDisplay = () => {};
  try {
    sfxToggle(room, "creepyLaugh", "play");
    room.displayClients.clear();
    assert.deepEqual(sfxState(room).playing, []);
  } finally {
    displayHub.toDisplay = original;
  }
});

test("the channels are pinned to the connected room and open to operators", () => {
  for (const channel of ["sfx-toggle", "sfx-state"]) {
    assert.equal(ROOM_LOCKED_CHANNELS.has(channel), true);
    assert.equal(ADMIN_ONLY_CHANNELS.has(channel), false);
  }
});

test("starting a sound effect stops the one playing, on the server and the display", () => {
  const { room } = fakeRoom();
  const calls = [];
  const original = displayHub.toDisplay;
  displayHub.toDisplay = (channel, data) => calls.push([channel, data]);
  try {
    sfxToggle(room, "knocking", "play");
    calls.length = 0;
    assert.deepEqual(sfxToggle(room, "scratching", "play").playing, ["scratching"]);
    assert.deepEqual(calls[0], ["sfx", { action: "stop", name: "knocking" }]);
    assert.equal(calls[1][1].action, "play");
    assert.equal(calls[1][1].name, "scratching");
    // Pressing the active one again just stops it.
    assert.deepEqual(sfxToggle(room, "scratching", "stop").playing, []);
    assert.deepEqual(sfxState(room).playing, []);
  } finally {
    displayHub.toDisplay = original;
  }
});

// The display preloads these from its media config, so the first press plays
// without fetching the file (control_section/secondWindow.js).
test("the display's media config lists every effect sound to preload", () => {
  const { resolveMediaConfig } = require("../ipc/mediaHandlers.js");
  const config = resolveMediaConfig((p) => p, { loadConfig: () => ({}) });
  assert.deepEqual(Object.keys(config.sfx).sort(), Object.keys(SOUND_EFFECTS).sort());
  for (const [name, url] of Object.entries(config.sfx)) {
    assert.equal(url, `/assets/sfx/${SOUND_EFFECTS[name]}`);
  }
});
