const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { Room } = require("./room.js");

function makeRoom() {
  const folderPath = fs.mkdtempSync(path.join(os.tmpdir(), "room-config-"));
  const room = new Room({ id: "test-room", name: "Test", folderPath });
  return { room, folderPath, cleanup: () => fs.rmSync(folderPath, { recursive: true, force: true }) };
}

test("loadConfig returns {} for a missing file, then sees it once created", () => {
  const { room, folderPath, cleanup } = makeRoom();
  try {
    assert.deepStrictEqual(room.loadConfig(), {});
    fs.writeFileSync(path.join(folderPath, "config.json"), JSON.stringify({ a: 1 }));
    assert.deepStrictEqual(room.loadConfig(), { a: 1 });
  } finally {
    cleanup();
  }
});

test("loadConfig returns equal data twice, and a mutated result does not leak", () => {
  const { room, folderPath, cleanup } = makeRoom();
  try {
    fs.writeFileSync(path.join(folderPath, "config.json"), JSON.stringify({ a: 1, nested: { b: 2 } }));
    const first = room.loadConfig();
    first.a = 99;
    first.nested.b = 99;
    const second = room.loadConfig();
    assert.deepStrictEqual(second, { a: 1, nested: { b: 2 } });
    assert.notStrictEqual(first, second);
  } finally {
    cleanup();
  }
});

test("saveConfig then loadConfig returns the new data, and the saved object is not shared", () => {
  const { room, cleanup } = makeRoom();
  try {
    const config = { a: 1 };
    room.saveConfig(config);
    config.a = 2;
    assert.deepStrictEqual(room.loadConfig(), { a: 1 });
    room.updateConfig("b", "x");
    assert.deepStrictEqual(room.loadConfig(), { a: 1, b: "x" });
  } finally {
    cleanup();
  }
});

test("an external edit with a newer mtime is picked up", () => {
  const { room, folderPath, cleanup } = makeRoom();
  try {
    const file = path.join(folderPath, "config.json");
    room.saveConfig({ a: 1 });
    assert.deepStrictEqual(room.loadConfig(), { a: 1 });
    fs.writeFileSync(file, JSON.stringify({ a: 2 }));
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(file, later, later);
    assert.deepStrictEqual(room.loadConfig(), { a: 2 });
  } finally {
    cleanup();
  }
});

test("a changed folder path is not served from the old cache", () => {
  const first = makeRoom();
  const second = makeRoom();
  try {
    first.room.saveConfig({ from: "first" });
    fs.writeFileSync(path.join(second.folderPath, "config.json"), JSON.stringify({ from: "second" }));
    first.room.folderPath = second.folderPath;
    assert.deepStrictEqual(first.room.loadConfig(), { from: "second" });
  } finally {
    first.cleanup();
    second.cleanup();
  }
});
