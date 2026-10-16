// The players' display background, set from the Rooms page's "Room setup".
//
// It is config.wallpaper - the key the server PC's Media > Wallpaper menu has
// always set - reached through the same listRoomMedia / assignRoomMedia the
// console's music and video pickers use, so there is one route that checks the
// file name and tells the display. These pin: what the picker lists, that a
// pick is saved per room and reaches that room's display at once, that Reset
// clears it, that names outside the room folder are refused, and that the
// display page paints and un-paints the image without a reload.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const {
  listRoomMedia,
  assignRoomMedia,
  ADMIN_ONLY_CHANNELS,
  ROOM_LOCKED_CHANNELS,
} = require("../server/localServer.js");
const displayHub = require("../server/displayHub.js");

function fakeRoom(id = "jp") {
  const folderPath = fs.mkdtempSync(path.join(os.tmpdir(), `wallpaper-${id}-`));
  let config = {};
  const room = {
    id,
    folderPath,
    loadConfig: () => ({ ...config }),
    updateConfig: (key, value) => {
      config = { ...config, [key]: value };
    },
    displayClients: new Set(),
    controlClients: new Set(),
  };
  return room;
}

// Records what the hub would send, by audience.
function captureHub() {
  const sent = [];
  const originals = {};
  for (const name of ["toDisplay", "toControl", "sendMediaToDisplay", "sendMediaToControl"]) {
    originals[name] = displayHub[name];
    displayHub[name] = (channel, data, room) => sent.push({ via: name, channel, data, room: room.id });
  }
  const restore = () => Object.assign(displayHub, originals);
  return { sent, restore };
}

test("the picker lists the room's images only, with the one set now", () => {
  const room = fakeRoom();
  for (const name of ["sky.png", "Cave.JPG", "intro.mp4", "music.mp3", "clues.json", "config.json"]) {
    fs.writeFileSync(path.join(room.folderPath, name), "x");
  }
  room.updateConfig("wallpaper", "sky.png");

  const result = listRoomMedia(room, "wallpaper");
  assert.equal(result.success, true);
  assert.deepEqual(result.files, ["Cave.JPG", "sky.png"]);
  assert.equal(result.current, "sky.png");
});

test("picking an image saves it for that room and tells its display and consoles", () => {
  const room = fakeRoom("jp");
  fs.writeFileSync(path.join(room.folderPath, "my bg.png"), "x");
  const { sent, restore } = captureHub();
  try {
    const result = assignRoomMedia(room, "wallpaper", "my bg.png");
    assert.deepEqual(result, { success: true, fileName: "my bg.png" });
    assert.equal(room.loadConfig().wallpaper, "my bg.png");
    assert.deepEqual(sent, [
      { via: "sendMediaToDisplay", channel: "wallpaper-selected", data: "my bg.png", room: "jp" },
      { via: "sendMediaToControl", channel: "wallpaper-selected", data: "my bg.png", room: "jp" },
    ]);
  } finally {
    restore();
  }
});

test("Reset clears the saved background and sends null so the display goes back to default", () => {
  const room = fakeRoom();
  room.updateConfig("wallpaper", "sky.png");
  const { sent, restore } = captureHub();
  try {
    assert.deepEqual(assignRoomMedia(room, "wallpaper", null), { success: true, fileName: null });
    assert.equal(room.loadConfig().wallpaper, null);
    assert.deepEqual(
      sent.map((s) => [s.via, s.channel, s.data]),
      [
        ["toDisplay", "wallpaper-selected", null],
        ["toControl", "wallpaper-selected", null],
      ]
    );
  } finally {
    restore();
  }
});

test("names that are not an image in the room folder are refused and change nothing", () => {
  const room = fakeRoom();
  fs.writeFileSync(path.join(room.folderPath, "intro.mp4"), "x");
  room.updateConfig("wallpaper", "keep.png");
  const { sent, restore } = captureHub();
  try {
    for (const name of ["../../.env", "../other/sky.png", "intro.mp4", "missing.png", ".hidden.png", "config.json"]) {
      const result = assignRoomMedia(room, "wallpaper", name);
      assert.equal(result.success, false, name);
    }
    assert.equal(room.loadConfig().wallpaper, "keep.png");
    assert.deepEqual(sent, []);
  } finally {
    restore();
  }
});

test("the Rooms page's set is admin-gated like assign-room-media, and names its room", () => {
  assert.equal(ADMIN_ONLY_CHANNELS.has("set-room-wallpaper"), true);
  assert.equal(ADMIN_ONLY_CHANNELS.has("assign-room-media"), true);
  // Not pinned: the Rooms page's socket belongs to no room, so the room id is
  // an argument (like assign-clue-file), not the connection's own room.
  assert.equal(ROOM_LOCKED_CHANNELS.has("set-room-wallpaper"), false);
  assert.equal(ADMIN_ONLY_CHANNELS.has("get-room-wallpaper"), false);
});

// --- the display page ------------------------------------------------------

// Anything the page touches at load that this test does not care about: every
// property is a no-op function that returns another of these.
function anything() {
  const fn = function () {
    return anything();
  };
  return new Proxy(fn, {
    get: (target, key) => {
      if (key === Symbol.toPrimitive) return () => "";
      if (key === "then") return undefined; // not a promise
      if (!(key in target)) target[key] = anything();
      return target[key];
    },
    set: (target, key, value) => {
      target[key] = value;
      return true;
    },
  });
}

async function loadDisplay(initialWallpaper) {
  const background = { style: { backgroundImage: "" } };
  const listeners = {};
  let onWallpaper = null;

  const context = {
    console: { log() {}, warn() {}, error() {} },
    location: { search: "?room=jp" },
    URLSearchParams,
    Audio: function Audio() {
      return anything();
    },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    document: {
      getElementById: () => anything(),
      querySelector: (selector) => (selector === ".timer-and-text" ? background : anything()),
      querySelectorAll: () => [],
    },
    window: {
      addEventListener(type, fn) {
        (listeners[type] ||= []).push(fn);
      },
      removeEventListener() {},
      electronAPI: anything(),
      mediaAPI: new Proxy(
        {
          getMediaConfig: async () => ({ wallpaper: initialWallpaper }),
          onWallpaperSelected: (fn) => {
            onWallpaper = fn;
          },
        },
        { get: (target, key) => (key in target ? target[key] : () => {}) }
      ),
    },
  };
  vm.createContext(context);
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, "..", "control_section", "secondWindow.js"), "utf8"),
    context
  );
  for (const fn of listeners.DOMContentLoaded || []) await fn();
  return { background, wallpaperSelected: (value) => onWallpaper(value) };
}

test("the display paints the saved background when it loads", async () => {
  const { background } = await loadDisplay("/media/jp/sky.png");
  assert.equal(background.style.backgroundImage, 'url("/media/jp/sky.png")');
});

test("the display has no image when the room has none (the default)", async () => {
  const { background } = await loadDisplay(null);
  assert.equal(background.style.backgroundImage, "");
});

test("a change reaches the open display at once, and Reset takes the image away", async () => {
  const { background, wallpaperSelected } = await loadDisplay("/media/jp/sky.png");

  wallpaperSelected("/media/jp/my%20bg.png");
  assert.equal(background.style.backgroundImage, 'url("/media/jp/my%20bg.png")');

  // Before, a null here threw (null.replace) and the old image stayed up.
  wallpaperSelected(null);
  assert.equal(background.style.backgroundImage, "");
});
