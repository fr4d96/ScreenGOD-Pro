const test = require("node:test");
const assert = require("node:assert");

const placement = require("./displayPlacement.js");

const ORIGIN = "http://127.0.0.1:4173";
const PRIMARY = { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 } };
const TV = { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 } };

test("the guest screen goes on the monitor that is not the primary", () => {
  assert.strictEqual(placement.guestDisplay([PRIMARY, TV], PRIMARY.id), TV);
  // The order the OS lists them in does not matter.
  assert.strictEqual(placement.guestDisplay([TV, PRIMARY], PRIMARY.id), TV);
});

test("one monitor means no guest screen pops up", () => {
  assert.strictEqual(placement.guestDisplay([PRIMARY], PRIMARY.id), null);
  assert.strictEqual(placement.guestDisplay([], PRIMARY.id), null);
});

test("a console URL names its room", () => {
  assert.strictEqual(placement.consoleRoom(`${ORIGIN}/index.html?room=jackpot&local=1`, ORIGIN), "jackpot");
  assert.strictEqual(
    placement.consoleRoom(`${ORIGIN}/index.html?room=gold%20heist`, ORIGIN),
    "gold heist"
  );
});

test("a console with no room drives the active room", () => {
  assert.strictEqual(placement.consoleRoom(`${ORIGIN}/index.html`, ORIGIN), "");
});

test("anything that is not this server's console is not a console", () => {
  for (const url of [
    `${ORIGIN}/rooms.html`,
    `${ORIGIN}/command.html`,
    `${ORIGIN}/secondWindow.html?room=jackpot`,
    "http://example.com/index.html?room=jackpot",
    "about:blank",
    "not a url",
  ]) {
    assert.strictEqual(placement.consoleRoom(url, ORIGIN), null, url);
  }
});

test("the room a guest window is showing", () => {
  assert.strictEqual(placement.displayRoom(`${ORIGIN}/secondWindow.html?room=jackpot&local=1`), "jackpot");
  assert.strictEqual(placement.displayRoom("about:blank"), null, "a window still loading shows no room");
  assert.strictEqual(placement.displayRoom(""), null);
});

test("a window is only left alone when it covers the monitor exactly", () => {
  assert.strictEqual(placement.coversDisplay({ ...TV.bounds }, TV), true);
  assert.strictEqual(placement.coversDisplay({ x: 1920, y: 0, width: 800, height: 600 }, TV), false);
  assert.strictEqual(placement.coversDisplay({ ...PRIMARY.bounds }, TV), false, "right size, wrong monitor");
  assert.strictEqual(placement.coversDisplay(null, TV), false);
});
